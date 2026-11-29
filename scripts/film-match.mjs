/**
 * Deciding which IMDb title a film on AniList is.
 *
 * Stremio and Nuvio build their full page (cast, trailers, more like this)
 * from an IMDb id. The id table from Fribb/anime-lists knows the IMDb id of
 * about two films in three; the rest reach the apps with a Kitsu or AniList
 * id and get a bare page. scripts/find-film-ids.mjs looks the missing ones
 * up, and this file is the part that decides whether a search result really
 * is the same film. A wrong answer would open another film's page and its
 * streams, so the rules lean towards "not sure": no id is better than a
 * wrong one.
 *
 * Nothing here touches the network, so the tests can run it offline.
 */

const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'no', 'movie', 'film', 'gekijouban', 'eiga', 'part', 'and', 'to', 'wa', 'ni']);

export function normalizeFilmTitle(title) {
  return String(title || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function tokens(title) {
  return new Set(normalizeFilmTitle(title).split(' ').filter(t => t && !STOPWORDS.has(t)));
}

/** 0..1: how much two titles share, by words. 1 only for the same words. */
export function titleSimilarity(a, b) {
  const x = tokens(a);
  const y = tokens(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}

function bestSimilarity(film, name) {
  const wanted = normalizeFilmTitle(name);
  let best = 0;
  for (const title of [film.title, ...(film.alt || [])]) {
    if (!title) continue;
    if (normalizeFilmTitle(title) === wanted && wanted) return 1;
    best = Math.max(best, titleSimilarity(title, name));
  }
  // Two titles made of the same words in another order are not "the same".
  return Math.min(best, 0.99);
}

/** true, false, or null when either side does not know the year. */
export function yearsAgree(filmYear, candidateYear) {
  if (!filmYear || !candidateYear) return null;
  return Math.abs(filmYear - candidateYear) <= 1;
}

/** true, false, or null when either side does not know the running time. */
export function runtimesAgree(filmMinutes, candidateMinutes) {
  if (!filmMinutes || !candidateMinutes) return null;
  const slack = Math.max(8, Math.round(filmMinutes * 0.12));
  return Math.abs(filmMinutes - candidateMinutes) <= slack;
}

export function parseYear(text) {
  const match = String(text ?? '').match(/(19|20)\d{2}/);
  return match ? parseInt(match[0], 10) : null;
}

export function parseMinutes(text) {
  const match = String(text ?? '').match(/(\d+)\s*min/i);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Pick the IMDb title for a film, or nothing.
 *
 * @param {object} film         { title, alt, year, min }  (a film from rows.json)
 * @param {Array}  candidates   [{ imdb, name, year, queries, top, known }]
 *                              queries: how many of our searches returned it
 *                              top:     it was the first result of a search
 *                              known:   an id database links it to this film
 * @returns {{ imdb: string, name: string, why: string } | null}
 */
export function pickFilm(film, candidates) {
  const scored = [];
  for (const c of candidates || []) {
    if (!/^tt\d+$/.test(c.imdb || '')) continue;
    const year = yearsAgree(film.year, c.year);
    if (year === false) continue;
    scored.push({ ...c, yearOk: year, sim: bestSimilarity(film, c.name) });
  }
  if (scored.length === 0) return null;

  const answer = (c, why) => ({ imdb: c.imdb, name: c.name, why });

  // An id database that links this very AniList entry is the best evidence.
  const known = scored.filter(c => c.known);
  if (known.length === 1) return answer(known[0], 'linked');

  // A result that led the list for two or more of our titles, while no other
  // candidate came back more than once.
  const leader = list => {
    const lead = list.filter(c => c.top && c.queries >= 2).sort((a, b) => b.queries - a.queries)[0];
    return lead && list.every(c => c === lead || (c.queries <= 1 && !c.top)) ? lead : null;
  };

  // The same title, in a year that fits.
  const exact = scored.filter(c => c.sim === 1);
  if (exact.length === 1) return answer(exact[0], 'same title');
  if (exact.length > 1) {
    // Two films with one name: the year, or which one the search prefers.
    const sameYear = exact.filter(c => c.year && c.year === film.year);
    if (sameYear.length === 1) return answer(sameYear[0], 'same title and year');
    const lead = leader(exact);
    return lead ? answer(lead, 'same title, leading result') : null;
  }

  // From here the titles differ (a romaji title against an English one), so
  // the year has to be known and to fit.
  const dated = scored.filter(c => c.yearOk === true).sort((a, b) => b.sim - a.sim);
  if (dated.length === 0) return null;
  const [first, second] = dated;

  if (first.sim >= 0.6 && (!second || first.sim - second.sim >= 0.15)) return answer(first, 'close title');

  // Hardly a word in common ("Rakuen Tsuihou: Kokoro no Resonance" against
  // "Liberated from Paradise"): the search knows other names for a film that
  // we do not, so trust it only when it is this consistent. The caller still
  // checks the page (film, year, running time, animation).
  const lead = leader(dated);
  if (lead) return answer(lead, 'leading result');
  if (dated.length === 1 && first.top && first.sim >= 0.3) return answer(first, 'only result, similar title');

  return null;
}

/**
 * The last check, against the page the apps will open for that id.
 *
 * @param {object} film  { title, year, min }
 * @param {object} pick  what pickFilm returned
 * @param {object} page  { type, year, minutes, genres }
 */
export function pageFits(film, pick, page) {
  if (!page || page.type !== 'movie') return false;
  if (yearsAgree(film.year, page.year) === false) return false;
  const length = runtimesAgree(film.min, page.minutes);
  if (length === false) return false;

  // Well supported already: an id database links the two, or the titles
  // match and are more than one common word.
  const wordy = tokens(film.title).size >= 2;
  if (pick.why === 'linked' || pick.why === 'close title' || (pick.why === 'same title' && wordy)) return true;

  // Anything weaker (a one-word title such as "Sunny" or "Nobody", a result
  // trusted for its position) could be somebody else's film: the page has to
  // say it is animation, or to run exactly as long.
  const genres = (page.genres || []).map(g => String(g).toLowerCase());
  if (genres.length > 0) return genres.includes('animation');
  return length === true;
}

/**
 * After every film has an answer: an IMDb title can only be one film. Where
 * two films were given the same one, neither keeps it.
 */
export function dropShared(found) {
  const count = new Map();
  for (const f of found) count.set(f.imdb, (count.get(f.imdb) || 0) + 1);
  return found.filter(f => count.get(f.imdb) === 1);
}
