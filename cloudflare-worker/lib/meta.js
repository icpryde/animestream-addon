/**
 * Detail pages for anime that have no IMDb id.
 *
 * Most rows open by IMDb id and get their page from Cinemeta. OVAs, specials,
 * some films and brand-new shows have no IMDb id, so a row for them carries a
 * Kitsu, MyAnimeList or AniList id instead. Without an addon that answers for
 * that id the page stays blank, which is the "click it and nothing loads"
 * case. This builds the page for any kitsu:, mal: or anilist: id.
 *
 * Sources, in order: Kitsu's public API (episode titles, dates, artwork),
 * then what is already stored from AniList: the user's own lists and the
 * rows file (enough for a page with numbered episodes, and the trailer).
 * AniList itself is not asked: it blocks Cloudflare.
 *
 * These pages are plainer than the ones the apps build from an IMDb id (no
 * cast, no "more like this"). Films get an IMDb id wherever one exists
 * (scripts/find-film-ids.mjs); what is left here is mostly films that have
 * not come out yet, for which a trailer and a date are what there is.
 */

import { findByAnilist, findByKitsu, findByMal } from './idmap.js';

const KITSU_API = 'https://kitsu.io/api/edge';
const KITSU_HEADERS = { Accept: 'application/vnd.api+json' };
const MAX_EPISODE_PAGES = 6; // 20 per page

/**
 * 'kitsu:47132', 'anilist:100049', 'mal:59978', 'mal-59978' (with or without
 * a trailing :episode) -> { baseId, anilist, kitsu }, or null for other ids.
 */
export function parseMetaId(rawId) {
  const match = String(rawId || '').match(/^(kitsu|anilist|mal)[:\-](\d+)/i);
  if (!match) return null;
  const ns = match[1].toLowerCase();
  const num = parseInt(match[2], 10);
  const baseId = String(rawId).slice(0, match[0].length);

  let entry = null;
  if (ns === 'anilist') entry = findByAnilist(num);
  else if (ns === 'kitsu') entry = findByKitsu(num);
  else entry = findByMal(num);

  return {
    baseId,
    anilist: ns === 'anilist' ? num : (entry?.anilist ?? null),
    kitsu: ns === 'kitsu' ? num : (entry?.kitsu ?? null),
  };
}

function cleanText(text) {
  return String(text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\(Source:[^)]*\)\s*$/i, '')
    .trim();
}

/**
 * Everything stored about one AniList entry. The same entry can be in the
 * user's lists and in the rows file, and each knows things the other does
 * not (progress in one, the trailer in the other): the first to have a
 * value keeps it.
 */
function findStoredEntry(record, anilistId) {
  if (!record?.lists || !anilistId) return null;
  let merged = null;
  for (const list of record.lists) {
    const hit = list.entries.find(e => e.id === anilistId);
    if (!hit) continue;
    if (!merged) { merged = { ...hit }; continue; }
    for (const [key, value] of Object.entries(hit)) {
      if (merged[key] == null || merged[key] === '') merged[key] = value;
    }
  }
  return merged;
}

/** A YouTube trailer, in the form Stremio reads and the one Nuvio reads. */
function addTrailer(meta, youtubeId) {
  if (!youtubeId || meta.trailers?.length) return;
  meta.trailers = [{ source: youtubeId, type: 'Trailer' }];
  meta.trailerStreams = [{ title: meta.name, ytId: youtubeId }];
}

/**
 * AniList's trailer for a title, given every AniList entry it covers (the
 * seasons of a show share one IMDb id): the newest entry's that has one.
 */
export function trailerOf(entries) {
  const withTrailer = (entries || []).filter(e => e?.yt);
  if (withTrailer.length === 0) return null;
  const when = e => (e.date ? Date.parse(e.date) : Date.UTC(e.year || 0, 0, 1));
  return [...withTrailer].sort((a, b) => when(b) - when(a))[0].yt;
}

/**
 * Put AniList's trailer on catalog cards that have none of their own.
 *
 * Nuvio looks a trailer up on TMDB first and falls back to the one that
 * comes with the card (home screen previews) or the page. New seasonal shows
 * are often on TMDB without a trailer while AniList has one.
 *
 * @param {Array} metas                       cards as the catalog returns them
 * @param {(id: string) => string|null} find  card id -> YouTube id
 */
export function withCardTrailers(metas, find) {
  if (!Array.isArray(metas) || typeof find !== 'function') return metas;
  return metas.map(meta => {
    if (!meta?.id || meta.trailers?.length || meta.trailerStreams?.length) return meta;
    const youtubeId = find(meta.id);
    if (!youtubeId) return meta;
    const card = { ...meta };
    addTrailer(card, youtubeId);
    return card;
  });
}

/**
 * Look an IMDb id up on Cinemeta and say what this addon should answer.
 *
 * For an IMDb id, Cinemeta's page is the page. This addon steps in only to
 * add the trailer Cinemeta lacks:
 *   page    Cinemeta's own page plus AniList's trailer  -> answer with it
 *   exists  Cinemeta has a page and nothing is missing  -> answer "no page",
 *           so the app uses Cinemeta itself, exactly as before
 *   neither Cinemeta has no page (or did not answer)    -> the caller may
 *           build a page from what it has
 *
 * @param {string} imdbId     'tt…'
 * @param {string} type       'series' | 'movie'
 * @param {Array}  entries    the AniList entries behind this IMDb id
 * @returns {Promise<{ exists: boolean, page: object|null }>}
 */
export async function cinemetaLookup(imdbId, type, entries, { fetchImpl = fetch, logo = null } = {}) {
  let meta = null;
  try {
    const kind = type === 'movie' ? 'movie' : 'series';
    const res = await fetchImpl(`https://v3-cinemeta.strem.io/meta/${kind}/${imdbId}.json`, { headers: { Accept: 'application/json' } });
    if (res.ok) meta = (await res.json())?.meta || null;
  } catch {
    return { exists: false, page: null };
  }
  if (!meta?.id || !meta.name) return { exists: false, page: null };

  const youtubeId = trailerOf(entries);
  const addsTrailer = !!youtubeId && !meta.trailers?.length && !meta.trailerStreams?.length;
  // `logo` is the lighter copy of a logo too dark to read (lib/posters.js).
  if (!addsTrailer && !logo) return { exists: true, page: null };
  if (addsTrailer) addTrailer(meta, youtubeId);
  if (logo) meta.logo = logo;
  return { exists: true, page: meta };
}

/** Cinemeta's page with AniList's trailer added, or null when there is nothing to add. */
export async function cinemetaPageWithTrailer(imdbId, type, entries, options = {}) {
  if (!trailerOf(entries)) return null;
  return (await cinemetaLookup(imdbId, type, entries, options)).page;
}

/** Fill what a page is still missing from the stored AniList data. */
function addStoredDetails(meta, entry) {
  if (!entry) return;
  addTrailer(meta, entry.yt);
  if (!meta.releaseInfo && entry.year) meta.releaseInfo = String(entry.year);
  if (!meta.released && entry.date) meta.released = new Date(entry.date + 'T00:00:00Z').toISOString();
  if (!meta.runtime && entry.min) meta.runtime = entry.min + ' min';
  if (!meta.description && entry.description) meta.description = entry.description;
  if (!meta.background && (entry.banner || entry.image)) meta.background = entry.banner || entry.image;
  if (!meta.imdbRating && entry.score) meta.imdbRating = (entry.score / 10).toFixed(1);
  if (entry.country && !meta.country) meta.country = entry.country;
}

async function kitsuJson(path, fetchImpl) {
  const res = await fetchImpl(KITSU_API + path, { headers: KITSU_HEADERS });
  if (!res.ok) return null;
  return res.json();
}

async function fromKitsu(parsed, fetchImpl) {
  const anime = await kitsuJson(`/anime/${parsed.kitsu}`, fetchImpl);
  const a = anime?.data?.attributes;
  if (!a) return null;

  const isMovie = a.subtype === 'movie';
  const meta = {
    id: parsed.baseId,
    type: isMovie ? 'movie' : 'series',
    name: a.titles?.en || a.canonicalTitle || a.titles?.en_jp || 'Untitled',
    poster: a.posterImage?.large || a.posterImage?.original || undefined,
    posterShape: 'poster',
    background: a.coverImage?.large || a.coverImage?.original || a.posterImage?.original || undefined,
    description: cleanText(a.synopsis),
    genres: [],
  };
  if (a.startDate) {
    meta.releaseInfo = a.startDate.slice(0, 4);
    // Kitsu files "some time that year" as 31 December. For something that
    // is not out yet that is a guess, not a release date.
    const out = a.status === 'finished' || a.status === 'current';
    if (out || !a.startDate.endsWith('-12-31')) meta.released = new Date(a.startDate + 'T00:00:00Z').toISOString();
  }
  if (a.averageRating) meta.imdbRating = (parseFloat(a.averageRating) / 10).toFixed(1);
  const minutes = isMovie ? (a.totalLength || a.episodeLength) : a.episodeLength;
  if (minutes) meta.runtime = minutes + ' min';
  addTrailer(meta, a.youtubeVideoId);
  if (isMovie) return meta;

  const known = new Map();
  for (let page = 0; page < MAX_EPISODE_PAGES; page++) {
    const eps = await kitsuJson(`/anime/${parsed.kitsu}/episodes?page%5Blimit%5D=20&page%5Boffset%5D=${page * 20}&sort=number`, fetchImpl);
    const rows = eps?.data || [];
    for (const row of rows) {
      const e = row.attributes || {};
      if (e.number > 0) known.set(e.number, e);
    }
    if (rows.length < 20) break;
  }

  const count = Math.max(a.episodeCount || 0, ...known.keys(), 0);
  const start = a.startDate ? Date.parse(a.startDate) : Date.UTC(2000, 0, 1);
  meta.videos = [];
  for (let n = 1; n <= count; n++) {
    const e = known.get(n);
    const title = e?.titles?.en_us || e?.titles?.en || e?.canonicalTitle || `Episode ${n}`;
    // Weekly from the start date when Kitsu has no date for the episode.
    const releasedAt = e?.airdate ? Date.parse(e.airdate) : start + (n - 1) * 7 * 86400000;
    meta.videos.push({
      id: `${parsed.baseId}:${n}`,
      title,
      season: 1,
      episode: n,
      released: new Date(releasedAt).toISOString(),
      thumbnail: e?.thumbnail?.original || meta.background || meta.poster,
      overview: cleanText(e?.synopsis || e?.description) || undefined,
    });
  }
  return meta;
}

function fromStoredEntry(parsed, entry) {
  const isMovie = entry.format === 'MOVIE';
  const meta = {
    id: parsed.baseId,
    type: isMovie ? 'movie' : 'series',
    name: entry.title,
    poster: entry.image || undefined,
    posterShape: 'poster',
    background: entry.banner || entry.image || undefined,
    description: entry.description || '',
    genres: entry.genres || [],
  };
  addStoredDetails(meta, entry);
  if (isMovie) return meta;

  const count = Math.max(entry.episodes || 0, entry.next ? entry.next - 1 : 0, entry.progress || 0, 1);
  const start = Date.UTC(entry.year || 2000, 0, 1);
  meta.videos = [];
  for (let n = 1; n <= count; n++) {
    meta.videos.push({
      id: `${parsed.baseId}:${n}`,
      title: `Episode ${n}`,
      season: 1,
      episode: n,
      released: new Date(start + (n - 1) * 7 * 86400000).toISOString(),
      thumbnail: meta.background || meta.poster,
    });
  }
  return meta;
}

/**
 * @param {string} rawId   the id the client asked for
 * @param {object} [options]
 * @param {object} [options.record]  the user's stored lists (lib/lists.js)
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<object|null>} a Stremio meta object, or null when the id
 *          is not one of ours or nothing is known about it
 */
export async function buildFallbackMeta(rawId, { record = null, fetchImpl = fetch } = {}) {
  const parsed = parseMetaId(rawId);
  if (!parsed) return null;

  const stored = findStoredEntry(record, parsed.anilist);

  if (parsed.kitsu) {
    try {
      const meta = await fromKitsu(parsed, fetchImpl);
      if (meta) {
        // AniList has the genres and usually the better English title.
        if (stored) {
          if (meta.genres.length === 0) meta.genres = stored.genres || [];
          if (stored.title) meta.name = stored.title;
          addStoredDetails(meta, stored);
        }
        return meta;
      }
    } catch (err) {
      console.log(`[Meta] Kitsu lookup failed for ${parsed.baseId}: ${err.message}`);
    }
  }

  return stored ? fromStoredEntry(parsed, stored) : null;
}
