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
 * then the user's own stored AniList lists (enough for a page with numbered
 * episodes). AniList itself is not asked: it blocks Cloudflare.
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

function findStoredEntry(record, anilistId) {
  if (!record?.lists || !anilistId) return null;
  for (const list of record.lists) {
    const hit = list.entries.find(e => e.id === anilistId);
    if (hit) return hit;
  }
  return null;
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
  if (a.startDate) meta.releaseInfo = a.startDate.slice(0, 4);
  if (a.averageRating) meta.imdbRating = (parseFloat(a.averageRating) / 10).toFixed(1);
  if (a.episodeLength) meta.runtime = a.episodeLength + ' min';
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
  if (entry.year) meta.releaseInfo = String(entry.year);
  if (entry.score) meta.imdbRating = (entry.score / 10).toFixed(1);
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
        }
        return meta;
      }
    } catch (err) {
      console.log(`[Meta] Kitsu lookup failed for ${parsed.baseId}: ${err.message}`);
    }
  }

  return stored ? fromStoredEntry(parsed, stored) : null;
}
