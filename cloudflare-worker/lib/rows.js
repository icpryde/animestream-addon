/**
 * The addon's own rows, built from AniList.
 *
 * The rows a user browses (Trending, Top Rated, this season, what is airing,
 * the film rows) used to come from a catalog file that was built once and
 * only topped up with whatever aired in the current season. Films showed how
 * stale that gets: one film for a whole year, eight entries of one franchise
 * at the top of the only film row.
 *
 * Now a weekly job (scripts/build-rows.mjs) asks AniList for what each row
 * needs and stores the answer in KV as one small file. The worker only reads
 * that file: AniList turns Cloudflare away, so it cannot ask itself. This
 * module is the shared part: the shape of an entry, and how each row is
 * picked and ordered from the entries.
 *
 * An entry opens the same way an AniList list entry does: by IMDb id when
 * the id map knows one, so every other addon can find sources for it.
 * Several seasons of one show share an IMDb id and so share one card.
 */

import { stremioIdForAnilist, stremioEpisodeForAnilist, findByImdb } from './idmap.js';

export const SERIES_FORMATS = ['TV', 'TV_SHORT', 'ONA'];

const SEASONS = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];
const DAY = 86400000;

// A rating means little when few people gave it.
const TOP_SERIES_MIN_POPULARITY = 10000;
const TOP_FILMS_MIN_POPULARITY = 3000;
const TRENDING_MIN_POPULARITY = 2000;
// Shorter than this is a short, not an episode / a feature. Unknown length is kept.
const EPISODE_MINUTES = 12;
const FEATURE_MINUTES = 40;
// How long a film counts as new.
const NEW_FILM_DAYS = 460;

const clean = text => String(text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/** AniList's media object -> the entry kept in the rows file. Runs in the build script. */
export function slimMedia(m) {
  const d = m.startDate || {};
  const pad = n => String(n).padStart(2, '0');
  const title = m.title?.english || m.title?.romaji || 'Untitled';
  const others = [m.title?.romaji, m.title?.native, ...(m.synonyms || [])].filter(t => t && t !== title);
  return {
    id: m.id,
    mal: m.idMal || null,
    format: m.format || null,
    title,
    alt: [...new Set(others)].slice(0, 8),
    episodes: m.episodes || null,
    status: m.status || null,                    // FINISHED, RELEASING, NOT_YET_RELEASED
    airing: m.status === 'RELEASING',
    next: m.nextAiringEpisode?.episode || null,
    nextAt: m.nextAiringEpisode?.airingAt || null,
    season: m.season || null,
    seasonYear: m.seasonYear || null,
    year: d.year || m.seasonYear || null,
    date: d.year && d.month && d.day ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : null,
    min: m.duration || null,
    pop: m.popularity || 0,
    trending: m.trending || 0,
    score: m.averageScore || null,               // 0-100
    genres: (m.genres || []).slice(0, 6),
    country: m.countryOfOrigin || null,
    image: m.coverImage?.extraLarge || m.coverImage?.large || null,
    banner: m.bannerImage || null,
    yt: m.trailer?.site === 'youtube' && m.trailer.id ? m.trailer.id : null,   // trailer, for pages the addon builds itself
    description: clean(m.description).slice(0, 320),
  };
}

// ----- seasons -----

export function seasonOf(date = new Date()) {
  return { season: SEASONS[Math.floor(date.getUTCMonth() / 3)], year: date.getUTCFullYear() };
}

/** n seasons after (or, negative, before) a season. */
export function shiftSeason({ season, year }, n) {
  const index = year * 4 + SEASONS.indexOf(season) + n;
  return { season: SEASONS[((index % 4) + 4) % 4], year: Math.floor(index / 4) };
}

export const seasonLabel = ({ season, year }) => `${year} - ${season[0]}${season.slice(1).toLowerCase()}`;

function parseSeasonLabel(label) {
  const match = String(label || '').match(/(\d{4})\s*-\s*([a-z]+)/i);
  if (!match) return null;
  const season = match[2].toUpperCase();
  return SEASONS.includes(season) ? { season, year: parseInt(match[1], 10) } : null;
}

const seasonIndex = e => (e.seasonYear && e.season ? e.seasonYear * 4 + SEASONS.indexOf(e.season) : null);

// ----- small helpers -----

/** "Action (123)" -> "Action": a filter as the app sends it back. */
const strip = option => String(option || '').replace(/\s*\(\d+\)$/, '').trim();

const isOut = e => e.status === 'FINISHED' || e.status === 'RELEASING';
const fullEpisodes = e => !e.min || e.min >= EPISODE_MINUTES;
const isFeature = e => !e.min || e.min >= FEATURE_MINUTES;
const hasGenre = (e, genre) => !genre || (e.genres || []).some(g => g.toLowerCase() === genre.toLowerCase());
const byPopularity = (a, b) => (b.pop - a.pop) || ((b.score || 0) - (a.score || 0));
const byScore = (a, b) => ((b.score || 0) - (a.score || 0)) || (b.pop - a.pop);

/** When an entry came out, as a time; the first of its year when the day is unknown. */
function releasedAt(e) {
  if (e.date) return Date.parse(e.date);
  return e.year ? Date.UTC(e.year, 0, 1) : null;
}

// ----- series rows -----

/** What people are watching and talking about right now. */
export function trendingSeries(series) {
  return series
    .filter(e => e.trending > 0 && e.pop >= TRENDING_MIN_POPULARITY && fullEpisodes(e))
    .sort((a, b) => (b.trending - a.trending) || byPopularity(a, b));
}

/** The most watched of all time. */
export function popularSeries(series, genre) {
  const wanted = strip(genre);
  return series.filter(e => isOut(e) && fullEpisodes(e) && hasGenre(e, wanted)).sort(byPopularity);
}

/** The best rated, among shows enough people have seen. */
export function topRatedSeries(series, genre) {
  const wanted = strip(genre);
  return series
    .filter(e => isOut(e) && fullEpisodes(e) && e.score && e.pop >= TOP_SERIES_MIN_POPULARITY && hasGenre(e, wanted))
    .sort(byScore);
}

/**
 * One season's shows, the most watched first. No option: the season it is
 * now. "Upcoming": everything announced for later. "2026 - Summer": that one.
 */
export function seasonSeries(series, option, now = new Date()) {
  const current = seasonOf(now);
  const pick = strip(option);
  if (/^upcoming$/i.test(pick)) {
    const after = current.year * 4 + SEASONS.indexOf(current.season);
    return series
      .filter(e => e.status === 'NOT_YET_RELEASED' && (seasonIndex(e) == null || seasonIndex(e) > after))
      .sort(byPopularity);
  }
  const target = parseSeasonLabel(pick) || current;
  return series.filter(e => e.season === target.season && e.seasonYear === target.year).sort(byPopularity);
}

export const AIRING_SOONEST = 'Next episode soonest';

/**
 * Shows with episodes still coming out, the most watched first.
 * "Next episode soonest" orders them by when the next episode airs instead;
 * any other option is a genre.
 */
export function airingSeries(series, option, now = new Date()) {
  const pick = strip(option);
  const airing = series.filter(e => e.status === 'RELEASING');
  if (pick === AIRING_SOONEST) {
    const nowSeconds = now.getTime() / 1000;
    return airing
      // Daily shorts would fill this otherwise.
      .filter(e => e.nextAt && e.nextAt >= nowSeconds && fullEpisodes(e) && e.pop >= TRENDING_MIN_POPULARITY)
      .sort((a, b) => a.nextAt - b.nextAt);
  }
  return airing.filter(e => hasGenre(e, pick)).sort(byPopularity);
}

// ----- film rows -----

/**
 * What a film belongs to: its title up to where a subtitle starts.
 * "Demon Slayer: Kimetsu no Yaiba - Infinity Castle", "Demon Slayer
 * -Kimetsu no Yaiba- The Movie: Mugen Train" -> "demon slayer"
 * "One Piece Film: Red", "One Piece: Stampede" -> "one piece"
 */
export function franchiseKey(name) {
  const title = String(name || '').toLowerCase().replace(/[’']/g, '');
  const cut = title.search(/:\s|\s[-–—]|[-–—]\s|\s+(?:the\s+)?(?:movie|film)s?\b|\s+part\s+\w+|\s+\d+\s*$/);
  const head = (cut > 0 ? title.slice(0, cut) : title).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return head || title.trim();
}

/** The first film of each franchise, in the order given. */
function onePerFranchise(films) {
  const seen = new Set();
  return films.filter(film => {
    const key = franchiseKey(film.title);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Out in roughly the last fifteen months, newest first. */
export function newFilms(films, now = new Date()) {
  const since = now.getTime() - NEW_FILM_DAYS * DAY;
  return films
    .filter(e => isOut(e) && isFeature(e) && releasedAt(e) != null && releasedAt(e) >= since && releasedAt(e) <= now.getTime())
    .sort((a, b) => (releasedAt(b) - releasedAt(a)) || byPopularity(a, b));
}

/** The films most people have seen, the best known of each franchise. */
export function popularFilms(films) {
  return onePerFranchise(films.filter(e => isOut(e) && isFeature(e)).sort(byPopularity));
}

/** The best-rated films enough people have seen, the best of each franchise. */
export function topRatedFilms(films, genre) {
  const wanted = strip(genre);
  return onePerFranchise(films
    .filter(e => isOut(e) && isFeature(e) && e.score && e.pop >= TOP_FILMS_MIN_POPULARITY && hasGenre(e, wanted))
    .sort(byScore));
}

/** Announced and not out yet: the nearest first, then the most awaited. */
export function upcomingFilms(films, now = new Date()) {
  // A film with a day comes before one that only names its year.
  const due = e => (e.date ? Date.parse(e.date) : e.year ? Date.UTC(e.year, 11, 31) : Infinity);
  return films
    .filter(e => e.status === 'NOT_YET_RELEASED')
    .sort((a, b) => (due(a) - due(b)) || byPopularity(a, b));
}

// ----- filters offered on a row -----

/** Genres found in the entries, the commonest first, optionally "Action (123)". */
export function genreOptions(entries, withCounts = true) {
  const counts = new Map();
  for (const e of entries) for (const g of e.genres || []) counts.set(g, (counts.get(g) || 0) + 1);
  return [...counts]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([genre, n]) => (withCounts ? `${genre} (${n})` : genre));
}

/** "Upcoming", then this season and the ones before it that the file holds. */
export function seasonOptions(series, now = new Date(), withCounts = true) {
  const current = seasonOf(now);
  const label = (text, n) => (withCounts ? `${text} (${n})` : text);
  const out = [];
  const upcoming = seasonSeries(series, 'Upcoming', now).length;
  if (upcoming) out.push(label('Upcoming', upcoming));
  // Four seasons are fetched whole; older ones only hold their best-known shows.
  for (let back = 0; back < 4; back++) {
    const season = shiftSeason(current, -back);
    const n = seasonSeries(series, seasonLabel(season), now).length;
    if (n >= 5) out.push(label(seasonLabel(season), n));
  }
  return out;
}

// ----- cards -----

function rating(e) {
  return e.score ? (e.score / 10).toFixed(1) : undefined;
}

function firstLine(e, now) {
  if (e.format === 'MOVIE') {
    if (e.status === 'NOT_YET_RELEASED') return e.date ? `In cinemas ${e.date}` : (e.year ? `Expected ${e.year}` : 'Not out yet');
    return e.date ? `Released ${e.date}` : '';
  }
  const parts = [];
  if (e.status === 'NOT_YET_RELEASED') parts.push(e.date ? `Starts ${e.date}` : 'Not out yet');
  else if (e.episodes) parts.push(`${e.episodes} episodes`);
  if (e.status === 'RELEASING' && e.next && e.nextAt) {
    const days = Math.max(0, Math.round((e.nextAt * 1000 - now.getTime()) / DAY));
    parts.push(`Episode ${e.next} ${days === 0 ? 'airs today' : days === 1 ? 'airs tomorrow' : `in ${days} days`}`);
  }
  // A later season opens on the whole show's page: say where it begins.
  const first = stremioEpisodeForAnilist(e.id, 1);
  if (first && (first.season > 1 || first.episode > 1)) parts.push(`Starts at S${first.season} E${first.episode}`);
  return parts.join(' · ');
}

/** The first season of the show an IMDb id belongs to, if the file holds it. */
function baseEntry(imdbId, byId) {
  const first = findByImdb(imdbId).find(m => m.season === 1 && !m.offset);
  return first ? byId.get(first.anilist) || null : null;
}

/**
 * Catalog cards for a row, in order. Entries that open the same page share a
 * card, the first of them winning.
 *
 * @param {object[]} entries
 * @param {object} [options]
 * @param {Map<number, object>} [options.byId]  every entry in the file by AniList id
 * @param {boolean} [options.showTitle]  name the card after the show's first
 *        season rather than the entry that ranked ("Attack on Titan", not
 *        "Attack on Titan Season 3 Part 2"): for rows that rank whole shows
 */
export function rowMetas(entries, { byId = null, showTitle = false, now = new Date() } = {}) {
  const seen = new Set();
  const metas = [];
  for (const entry of entries) {
    const target = stremioIdForAnilist(entry.id, entry.format);
    if (seen.has(target.id)) continue;
    seen.add(target.id);

    const base = showTitle && byId && target.id.startsWith('tt') && entry.format !== 'MOVIE' ? baseEntry(target.id, byId) : null;
    const shown = base || entry;
    const line = base ? (shown.episodes ? `${shown.episodes} episodes` : '') : firstLine(entry, now);

    const meta = {
      id: target.id,
      type: target.type,
      name: shown.title,
      poster: shown.image || undefined,
      posterShape: 'poster',
      background: shown.banner || shown.image || undefined,
      description: [line, shown.description].filter(Boolean).join('\n\n'),
      genres: shown.genres,
    };
    if (shown.year) meta.releaseInfo = String(shown.year);
    if (rating(shown)) meta.imdbRating = rating(shown);
    // What Cinemeta's own cards carry too. Nuvio shows these for the
    // highlighted card, and only fetches them itself while its "Prefer meta
    // from external addon" setting is on.
    if (shown.min) meta.runtime = `${shown.min} min`;
    const status = cardStatus(entry, target.type);
    if (status) meta.status = status;
    if (shown.date) meta.released = `${shown.date}T00:00:00.000Z`;
    if (COUNTRY_NAMES[shown.country]) meta.country = COUNTRY_NAMES[shown.country];
    if (target.id.startsWith('tt')) meta.imdb_id = target.id;
    metas.push(meta);
  }
  return metas;
}

const COUNTRY_NAMES = { JP: 'Japan', CN: 'China', KR: 'South Korea', TW: 'Taiwan' };

/** AniList's status in the words Cinemeta uses, which the apps turn into a badge. */
function cardStatus(entry, type) {
  if (entry.status === 'NOT_YET_RELEASED') return 'Planned';
  if (type === 'movie') return entry.status === 'FINISHED' || entry.status === 'RELEASING' ? 'Released' : null;
  if (entry.status === 'RELEASING') return 'Continuing';
  if (entry.status === 'FINISHED') return 'Ended';
  return null;
}
