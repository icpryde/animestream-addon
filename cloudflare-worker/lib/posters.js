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
export async function findTitledPosters(imdbIds, { fetchImpl = fetch, previous = new Set(), workers = 8 } = {}) {
  const ids = [...new Set([...imdbIds].filter(id => imdbNumber(id) != null).map(id => String(id).split(':')[0]))];
  const found = new Set();
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, workers) }, async () => {
    while (next < ids.length) {
      const id = ids[next++];
      const number = imdbNumber(id);
      let state = null;                       // true, false, or null for "could not tell"
      try {
        const res = await fetchImpl(titledPosterUrl(id), { method: 'HEAD' });
        if (res.status === 200) state = true;
        else if (res.status === 404) state = false;
      } catch { /* could not tell */ }
      if (state === true || (state === null && previous.has(number))) found.add(number);
    }
  }));
  return [...found].sort((a, b) => a - b);
}
