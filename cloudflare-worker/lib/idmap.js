/**
 * ID mapping between AniList entries and the ids Stremio / Nuvio hand to addons.
 *
 * AniList lists every season (and every cour) of a show as its own entry.
 * Stremio's Cinemeta lists one IMDb show with TVDB-style seasons. Trakt-style
 * trackers get anime wrong exactly here: "season 3 episode 2" on one side is
 * "episode 40" on the other. The table in anime-map.json (see
 * scripts/build-anime-map.js) records, per AniList entry, which IMDb show it
 * belongs to, which TVDB season, and how many episodes into that season it
 * starts. Everything in this file is a lookup over that table.
 */

import mapData from './anime-map.json' with { type: 'json' };

export const TYPE = { TV: 0, MOVIE: 1, OVA: 2, ONA: 3, SPECIAL: 4, OTHER: 5 };

// Season value for entries that use absolute numbering: the AniList entry
// spans several TVDB seasons and its episode N is the show's Nth episode
// (One Piece, Bleach, Hunter x Hunter 2011).
export const ABSOLUTE = -1;

let index = null;

function toEntry(row) {
  return {
    anilist: row[0],
    mal: row[1] || null,
    kitsu: row[2] || null,
    imdb: row[3] ? 'tt' + String(row[3]).padStart(7, '0') : null,
    season: row[4],
    offset: row[5],
    type: row[6],
  };
}

function buildIndex() {
  const byAnilist = new Map();
  const byMal = new Map();
  const byKitsu = new Map();
  const byImdb = new Map();
  for (const row of mapData.rows) {
    const entry = toEntry(row);
    byAnilist.set(entry.anilist, entry);
    if (entry.mal && !byMal.has(entry.mal)) byMal.set(entry.mal, entry);
    if (entry.kitsu && !byKitsu.has(entry.kitsu)) byKitsu.set(entry.kitsu, entry);
    if (entry.imdb) {
      const list = byImdb.get(entry.imdb);
      if (list) list.push(entry);
      else byImdb.set(entry.imdb, [entry]);
    }
  }
  return { byAnilist, byMal, byKitsu, byImdb };
}

function idx() {
  return (index ??= buildIndex());
}

export function mapInfo() {
  return { built: mapData.built, entries: mapData.rows.length };
}

export function findByAnilist(id) {
  return idx().byAnilist.get(Number(id)) || null;
}

export function findByMal(id) {
  return idx().byMal.get(Number(id)) || null;
}

export function findByKitsu(id) {
  return idx().byKitsu.get(Number(id)) || null;
}

/** IMDb ids are stored zero-padded to 7 digits; accept any spelling. */
export function normalizeImdb(id) {
  const match = String(id || '').match(/^tt0*(\d+)$/);
  return match ? 'tt' + match[1].padStart(7, '0') : null;
}

export function findByImdb(id) {
  const key = normalizeImdb(id);
  return (key && idx().byImdb.get(key)) || [];
}

function isEpisodic(entry) {
  return entry.type !== TYPE.MOVIE;
}

/** Main-line entries: the ones a season/episode number can land on. */
function isMainLine(entry) {
  return entry.type === TYPE.TV || entry.type === TYPE.ONA || entry.type === TYPE.OTHER;
}

/**
 * The id a Stremio / Nuvio client should open for an AniList entry.
 *
 * IMDb ids come first because every catalog, metadata and stream addon
 * understands them. Entries with no IMDb link (most OVAs and specials, shows
 * too new for the mapping) fall back to their Kitsu id, which anime stream
 * addons also accept, and only then to the AniList id, which this addon
 * serves metadata for itself.
 *
 * @returns {{ id: string, type: 'series'|'movie', season: number|null }}
 */
export function stremioIdForAnilist(anilistId, format = null) {
  const entry = findByAnilist(anilistId);
  const isMovie = entry ? entry.type === TYPE.MOVIE : format === 'MOVIE';
  const type = isMovie ? 'movie' : 'series';

  if (entry?.imdb) {
    // A special or OVA that only exists inside the parent show's "season 0"
    // is better opened on its own page than as the whole parent series.
    const tuckedIntoSpecials = !isMovie && entry.season === 0;
    if (!tuckedIntoSpecials) {
      return { id: entry.imdb, type, season: entry.season > 0 ? entry.season : null };
    }
  }
  if (entry?.kitsu) return { id: 'kitsu:' + entry.kitsu, type, season: null };
  return { id: 'anilist:' + anilistId, type, season: null };
}

/**
 * Split a video id the way Stremio sends it.
 *   tt0388629            movie, or a series with no episode chosen
 *   tt0388629:21:5       IMDb show, season 21, episode 5
 *   kitsu:7442:3         Kitsu entry 7442, episode 3
 *   mal:16498:3 / anilist:16498:3 / anidb:9541:3
 */
export function parseVideoId(rawId) {
  let id = String(rawId || '');
  try { id = decodeURIComponent(id); } catch { /* keep the raw string */ }
  id = id.split('/')[0].trim();

  const imdb = id.match(/^(tt\d+)(?::(\d+))?(?::(\d+))?$/);
  if (imdb) {
    return {
      ns: 'imdb',
      id: normalizeImdb(imdb[1]),
      season: imdb[2] != null ? parseInt(imdb[2], 10) : null,
      episode: imdb[3] != null ? parseInt(imdb[3], 10) : null,
    };
  }

  const other = id.match(/^(kitsu|mal|anilist|anidb)[:\-](\d+)(?::(\d+))?(?::(\d+))?$/i);
  if (other) {
    // kitsu:ID:EP is the common form; some clients send kitsu:ID:SEASON:EP.
    const last = other[4] != null ? other[4] : other[3];
    return {
      ns: other[1].toLowerCase(),
      id: parseInt(other[2], 10),
      season: null,
      episode: last != null ? parseInt(last, 10) : null,
    };
  }

  return null;
}

/**
 * Work out which AniList entry and which episode of it a played video is.
 *
 * @param {string} rawId  the video id from the stream / subtitles request
 * @param {string} type   'series' | 'movie' | 'anime' as sent by the client
 * @param {object} deps
 * @param {(imdbId: string) => Promise<Object<number, number>|null>} deps.seasonCounts
 *        episodes per season for an IMDb show (from Cinemeta). Only called
 *        for shows the map numbers absolutely.
 * @returns {Promise<{ ok: true, anilist: number, episode: number, movie: boolean, via: string }
 *                  | { ok: false, reason: string, detail?: string }>}
 */
export async function resolveVideo(rawId, type, deps = {}) {
  const parsed = parseVideoId(rawId);
  if (!parsed) return { ok: false, reason: 'unsupported-id', detail: String(rawId) };

  const wantsMovie = type === 'movie';

  if (parsed.ns === 'anilist' || parsed.ns === 'mal' || parsed.ns === 'kitsu') {
    let anilist = null;
    let entry = null;
    if (parsed.ns === 'anilist') {
      anilist = parsed.id;
      entry = findByAnilist(parsed.id);
    } else {
      entry = parsed.ns === 'mal' ? findByMal(parsed.id) : findByKitsu(parsed.id);
      anilist = entry?.anilist ?? null;
    }
    if (!anilist) {
      // A MyAnimeList id can still be looked up on AniList directly.
      if (parsed.ns === 'mal') {
        return { ok: true, anilist: null, mal: parsed.id, episode: parsed.episode ?? 1, movie: wantsMovie, via: 'mal-lookup' };
      }
      return { ok: false, reason: 'unmapped-id', detail: `${parsed.ns}:${parsed.id}` };
    }
    const movie = entry ? entry.type === TYPE.MOVIE : wantsMovie;
    return { ok: true, anilist, episode: movie ? 1 : (parsed.episode ?? 1), movie, via: parsed.ns };
  }

  if (parsed.ns !== 'imdb') {
    return { ok: false, reason: 'unsupported-id', detail: `${parsed.ns}:${parsed.id}` };
  }

  const entries = findByImdb(parsed.id);
  if (entries.length === 0) return { ok: false, reason: 'unmapped-show', detail: parsed.id };

  // Movies: a film has its own IMDb id, so there is normally one entry.
  if (wantsMovie || parsed.episode == null) {
    const movies = entries.filter(e => e.type === TYPE.MOVIE);
    const pick = movies[0] || (entries.length === 1 ? entries[0] : null);
    if (!pick) return { ok: false, reason: 'no-movie-entry', detail: parsed.id };
    return { ok: true, anilist: pick.anilist, episode: 1, movie: true, via: 'movie' };
  }

  const season = parsed.season ?? 1;
  const episode = parsed.episode;
  if (season === 0) return { ok: false, reason: 'special', detail: `${parsed.id}:0:${episode}` };
  if (!(episode >= 1)) return { ok: false, reason: 'bad-episode', detail: String(rawId) };

  const episodic = entries.filter(isEpisodic);
  const mainLine = episodic.filter(isMainLine);

  // Episodes in seasons [from, to) per Cinemeta, or null when unknown.
  let countsPromise = null;
  const episodesBetween = async (from, to) => {
    if (to <= from) return 0;
    countsPromise ??= deps.seasonCounts ? deps.seasonCounts(parsed.id) : Promise.resolve(null);
    const counts = await countsPromise;
    if (!counts) return null;
    let total = 0;
    for (let s = from; s < to; s++) {
      if (!(counts[s] > 0)) return null;
      total += counts[s];
    }
    return total;
  };

  // 1. The season is in the table. Several entries in one season means it
  //    was released in parts: pick the part that contains the episode. A
  //    special or OVA counts only when the table places it partway into the
  //    season (the two Attack on Titan "Final Chapters" specials close out
  //    season 4); one at offset 0 is a side story, not the season itself.
  const inSeason = episodic
    .filter(e => e.season === season && (isMainLine(e) || e.offset > 0))
    .sort((a, b) => (a.offset - b.offset) || (Number(isMainLine(b)) - Number(isMainLine(a))));
  let pick = null;
  for (const e of inSeason) {
    if (e.offset < episode && (!pick || e.offset > pick.offset)) pick = e;
  }
  if (pick) {
    return { ok: true, anilist: pick.anilist, episode: episode - pick.offset, movie: false, via: 'season' };
  }

  // 2. The season is not in the table but an earlier one is: a new season the
  //    table has not caught up with, or one TVDB splits differently. Count
  //    from the start of the nearest earlier season; settleEpisode() then
  //    walks AniList's own sequel links to the entry the episode falls in.
  const earlier = mainLine.filter(e => e.season >= 1 && e.season < season);
  if (earlier.length > 0) {
    const baseSeason = Math.max(...earlier.map(e => e.season));
    const base = earlier.filter(e => e.season === baseSeason).sort((a, b) => a.offset - b.offset)[0];
    const before = await episodesBetween(baseSeason, season);
    if (before == null) return { ok: false, reason: 'no-season-counts', detail: `${parsed.id} season ${season}` };
    return { ok: true, anilist: base.anilist, episode: before - base.offset + episode, movie: false, via: 'chain' };
  }

  // 3. The show is numbered absolutely on AniList: one entry runs across
  //    many TVDB seasons. Count the episodes of the earlier seasons.
  const absolute = mainLine.filter(e => e.season === ABSOLUTE);
  if (absolute.length > 0) {
    const before = await episodesBetween(1, season);
    if (before == null) return { ok: false, reason: 'no-season-counts', detail: `${parsed.id} season ${season}` };
    return { ok: true, anilist: absolute[0].anilist, episode: before + episode, movie: false, via: 'absolute' };
  }

  // 4. A one-entry show whose only season the source did not number.
  if (mainLine.length === 1 && season === 1) {
    return { ok: true, anilist: mainLine[0].anilist, episode, movie: false, via: 'single' };
  }

  return { ok: false, reason: 'season-not-mapped', detail: `${parsed.id} season ${season}` };
}

/**
 * Where a given episode of an AniList entry sits in Stremio's numbering, for
 * "next up" hints on list rows. Null when the entry has no numbered season.
 */
export function stremioEpisodeForAnilist(anilistId, episode) {
  const entry = findByAnilist(anilistId);
  if (!entry?.imdb || entry.type === TYPE.MOVIE || entry.season < 1) return null;
  return { imdb: entry.imdb, season: entry.season, episode: entry.offset + episode };
}
