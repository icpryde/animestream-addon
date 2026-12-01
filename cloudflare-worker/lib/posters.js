/**
 * Posters with the title on them.
 *
 * The rows use AniList's cover art: clean key visuals, usually with no title
 * or a Japanese one. Rows from other addons (Cinemeta and the like) use the
 * poster that goes with a title's IMDb id, which carries the title, in
 * English where an English poster exists. A user who prefers those can turn
 * them on for this addon's rows too.
 *
 * Not every IMDb id has such a poster, and a missing one is a broken image on
 * the card. So the rows build checks once a day which ids do
 * (findTitledPosters) and stores the list in the rows file; a card whose id
 * is not on it keeps its AniList cover.
 *
 * The choice is saved with the install, not in the addon's address, so it
 * applies on every device without installing the addon again.
 */

const TITLED_BASE = 'https://images.metahub.space/poster/medium';

/** 'tt0388629' or 'tt0388629:2' -> 388629; any other id -> null. */
export function imdbNumber(id) {
  const match = /^tt0*(\d+)(?::\d+)*$/.exec(String(id ?? ''));
  return match ? Number(match[1]) : null;
}

export function titledPosterUrl(id) {
  return `${TITLED_BASE}/${String(id).split(':')[0]}/img`;
}

/**
 * Swap in the titled poster on every card that has one.
 * @param {Array} metas          cards as the catalog returns them
 * @param {Set<number>} titled   IMDb numbers known to have a titled poster
 */
export function withTitledPosters(metas, titled) {
  if (!Array.isArray(metas) || !titled || titled.size === 0) return metas;
  return metas.map(meta => {
    const number = imdbNumber(meta?.id);
    return number != null && titled.has(number) ? { ...meta, poster: titledPosterUrl(meta.id) } : meta;
  });
}

/** What an install may choose for itself. Anything else sent is dropped. */
export function cleanPrefs(input) {
  return { titledPosters: input?.titledPosters === true };
}

export function prefsOf(user) {
  return cleanPrefs(user?.prefs);
}

/**
 * Ask the image host about each id once. Only the headers are fetched.
 * @returns {Promise<Map<number, boolean|null>>} true, false, or null for "could not tell"
 */
async function checkImages(ids, fetchImpl, workers, urlOf = titledPosterUrl) {
  const result = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, workers) }, async () => {
    while (next < ids.length) {
      const id = ids[next++];
      let state = null;
      try {
        const res = await fetchImpl(urlOf(id), { method: 'HEAD' });
        if (res.status === 200) state = true;
        else if (res.status === 404) state = false;
      } catch { /* could not tell */ }
      result.set(imdbNumber(id), state);
    }
  }));
  return result;
}

function imdbIdsOf(values) {
  return [...new Set([...values].filter(id => imdbNumber(id) != null).map(id => String(id).split(':')[0]))];
}

/**
 * Which of these IMDb ids have a titled poster. Runs in the rows build.
 *
 * An id that could not be checked (the image host did not answer) keeps
 * whatever was known about it before, so one bad night does not turn every
 * poster back.
 *
 * @param {Iterable<string>} imdbIds   'tt…' ids
 * @param {object} [options]
 * @param {Set<number>} [options.previous]  what the last build found
 * @returns {Promise<number[]>} IMDb numbers, sorted
 */
export async function findTitledPosters(imdbIds, { fetchImpl = fetch, previous = new Set(), workers = 8, urlOf = titledPosterUrl } = {}) {
  const checked = await checkImages(imdbIdsOf(imdbIds), fetchImpl, workers, urlOf);
  const found = [];
  for (const [number, state] of checked) {
    if (state === true || (state === null && previous.has(number))) found.push(number);
  }
  return found.sort((a, b) => a - b);
}

// ----- shows the rows build never sees -----
//
// The daily check covers the addon's own rows. A user's AniList lists hold
// other shows too (older ones, niche ones). Those are checked by the worker
// the first time a list row asks for them, a few at a time, and remembered.

const EXTRA_KEY = 'posters:extra';
const EXTRA_CHECKS_PER_REQUEST = 12;      // a worker request may make 50 outside calls in all,
                                          // and a list row checks posters, logos and backdrops
const RECHECK_MISSING_AFTER_DAYS = 7;

const today = (now = Date.now()) => Math.floor(now / 86400000);

/**
 * The titled-poster set for a page of list cards: what the rows build knows,
 * plus what was learned here.
 *
 * @param {object} kv            a KV namespace (API_CACHE)
 * @param {Array} metas          the cards about to be returned
 * @param {Set<number>} known    from the rows file
 * @returns {Promise<Set<number>>}
 */
export async function titledForCards(kv, metas, known = new Set(), { fetchImpl = fetch, now = Date.now(), key = EXTRA_KEY, urlOf = titledPosterUrl } = {}) {
  const wanted = imdbIdsOf((metas || []).map(m => m?.id)).filter(id => !known.has(imdbNumber(id)));
  if (wanted.length === 0 || !kv) return known;

  let extra = null;
  try { extra = await kv.get(key, 'json'); } catch { /* read again next time */ }
  const yes = new Set(extra?.yes || []);
  const no = { ...(extra?.no || {}) };

  const day = today(now);
  const unknown = wanted.filter(id => {
    const n = imdbNumber(id);
    if (yes.has(n)) return false;
    return no[n] == null || day - no[n] >= RECHECK_MISSING_AFTER_DAYS;
  }).slice(0, EXTRA_CHECKS_PER_REQUEST);

  if (unknown.length > 0) {
    const checked = await checkImages(unknown, fetchImpl, 6, urlOf);
    let changed = false;
    for (const [n, state] of checked) {
      if (state === true) { yes.add(n); delete no[n]; changed = true; }
      else if (state === false) { no[n] = day; changed = true; }
    }
    if (changed) {
      try { await kv.put(key, JSON.stringify({ yes: [...yes].sort((a, b) => a - b), no })); } catch { /* learned again next time */ }
    }
  }

  return yes.size === 0 ? known : new Set([...known, ...yes]);
}

// ----- the title as artwork -----
//
// The apps show a title's "clear logo" (its name as artwork) over the
// backdrop of the highlighted card. Nuvio normally gets it by fetching the
// title's page from Cinemeta while the card is highlighted, but only while
// its "Prefer meta from external addon" setting is on; with it off, the card
// has to carry the logo itself or the name is shown as plain text. Cinemeta's
// own cards carry it, so this addon's do too. The same host and the same
// daily check as the posters.

const LOGO_BASE = 'https://images.metahub.space/logo/medium';
const LOGO_EXTRA_KEY = 'logos:extra';

export function logoUrl(id) {
  return `${LOGO_BASE}/${String(id).split(':')[0]}/img`;
}

// Some logos are black or near-black lettering made for a white poster, and
// all but vanish on the dark side of the card. scripts/build-logos.mjs saves a
// lighter copy of those in the repository (data/logos/), and the rows file
// lists which titles have one ("light"). Those cards and pages get the copy.
const LIGHT_LOGO_BASE = 'https://raw.githubusercontent.com/icpryde/animestream-addon/personal/data/logos';

/**
 * Where the lighter copy of a title's logo lives.
 * @param {number} number   the IMDb number
 * @param {number} version  from the rows file; in the address so the apps
 *                          fetch the copies afresh when they are remade
 */
export function lightLogoUrl(number, version = 1) {
  return `${LIGHT_LOGO_BASE}/tt${String(number).padStart(7, '0')}.png?v=${version}`;
}

/**
 * Give every card that has none the logo of its IMDb id, where one exists:
 * the lighter copy where the logo is too dark to read, the original otherwise.
 *
 * @param {Array} metas
 * @param {Set<number>} logos            IMDb numbers known to have a logo
 * @param {Set<number>} [light]          those with a lighter copy
 * @param {number} [lightVersion]
 */
export function withLogos(metas, logos, light = null, lightVersion = 1) {
  if (!Array.isArray(metas)) return metas;
  const anyLogo = logos && logos.size > 0;
  const anyLight = light && light.size > 0;
  if (!anyLogo && !anyLight) return metas;
  return metas.map(meta => {
    if (!meta || meta.logo) return meta;
    const number = imdbNumber(meta.id);
    if (number == null) return meta;
    if (anyLight && light.has(number)) return { ...meta, logo: lightLogoUrl(number, lightVersion) };
    return anyLogo && logos.has(number) ? { ...meta, logo: logoUrl(meta.id) } : meta;
  });
}

/** Which of these IMDb ids have a logo. Runs in the rows build, like findTitledPosters. */
export function findLogos(imdbIds, options = {}) {
  return findTitledPosters(imdbIds, { ...options, urlOf: logoUrl });
}

/** The logo set for a page of list cards: what the rows build knows, plus what was learned here. */
export function logosForCards(kv, metas, known = new Set(), options = {}) {
  return titledForCards(kv, metas, known, { ...options, key: LOGO_EXTRA_KEY, urlOf: logoUrl });
}

// ----- the backdrop -----
//
// The wide picture behind the highlighted card. AniList's "banner" is a thin
// strip made for the top of a web page and looks poor stretched over a TV
// screen; the backdrop that goes with a title's IMDb id is proper 16:9 art,
// and is what the apps show when they fetch the page themselves. Cards use
// it wherever one exists.

const BACKDROP_BASE = 'https://images.metahub.space/background/medium';
const BACKDROP_EXTRA_KEY = 'backdrops:extra';

export function backdropUrl(id) {
  return `${BACKDROP_BASE}/${String(id).split(':')[0]}/img`;
}

/** Use the IMDb id's backdrop on every card that has one. */
export function withBackdrops(metas, backdrops) {
  if (!Array.isArray(metas) || !backdrops || backdrops.size === 0) return metas;
  return metas.map(meta => {
    const number = imdbNumber(meta?.id);
    return number != null && backdrops.has(number) ? { ...meta, background: backdropUrl(meta.id) } : meta;
  });
}

/** Which of these IMDb ids have a backdrop. Runs in the rows build. */
export function findBackdrops(imdbIds, options = {}) {
  return findTitledPosters(imdbIds, { ...options, urlOf: backdropUrl });
}

/** The backdrop set for a page of list cards: what the rows build knows, plus what was learned here. */
export function backdropsForCards(kv, metas, known = new Set(), options = {}) {
  return titledForCards(kv, metas, known, { ...options, key: BACKDROP_EXTRA_KEY, urlOf: backdropUrl });
}
