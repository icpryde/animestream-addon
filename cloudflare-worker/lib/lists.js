/**
 * AniList watchlists as Stremio catalogs.
 *
 * AniList blocks requests from Cloudflare, so the worker never asks AniList
 * for a list. The sync job (lib/agent.js) fetches the whole collection, every
 * status list and custom list, in ONE request and hands it to the worker,
 * which keeps it in KV. Catalog requests are answered from that copy: opening
 * the home screen with five list rows costs AniList nothing, and a moment
 * when AniList is unreachable changes nothing on screen. A failed fetch is
 * never turned into an empty list; the previous copy just stays.
 */

import { stremioIdForAnilist, stremioEpisodeForAnilist } from './idmap.js';

// Catalog names that mean "every list with this status". AniList can split
// Completed into "Completed TV", "Completed Movie", ... ; all of those have
// status COMPLETED and show up together under "Completed".
const STATUS_BY_NAME = {
  watching: 'CURRENT',
  current: 'CURRENT',
  planning: 'PLANNING',
  completed: 'COMPLETED',
  paused: 'PAUSED',
  dropped: 'DROPPED',
  rewatching: 'REPEATING',
  repeating: 'REPEATING',
};

const STANDARD_NAMES = {
  CURRENT: 'Watching',
  PLANNING: 'Planning',
  COMPLETED: 'Completed',
  PAUSED: 'Paused',
  DROPPED: 'Dropped',
  REPEATING: 'Rewatching',
};

// A row that is not an AniList list: the shows being watched that have an
// episode out which has not been seen yet.
export const NEW_EPISODES = 'New Episodes';

const listKey = installKey => 'lists:' + installKey;
const normalizeName = name => String(name || '').toLowerCase().replace(/[\s_]+/g, ' ').trim();

function slimEntry(entry) {
  const m = entry.media || {};
  return {
    id: m.id,
    mal: m.idMal || null,
    format: m.format || null,
    episodes: m.episodes || null,
    airing: m.status === 'RELEASING',
    next: m.nextAiringEpisode?.episode || null,
    score: m.averageScore || null,
    genres: (m.genres || []).slice(0, 5),
    title: m.title?.english || m.title?.romaji || 'Untitled',
    image: m.coverImage?.extraLarge || m.coverImage?.large || null,
    banner: m.bannerImage || null,
    year: m.startDate?.year || null,
    description: (m.description || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 400),
    status: entry.status,
    progress: entry.progress || 0,
    updatedAt: entry.updatedAt || entry.createdAt || 0,
  };
}

/** Cut AniList's answer down to what the catalogs need. Runs in the sync job. */
export function slimLists(lists) {
  return (lists || []).map(list => ({
    name: list.name,
    status: list.status || null,
    custom: !!list.isCustomList,
    entries: (list.entries || []).filter(e => e.media?.id).map(slimEntry),
  }));
}

/** A fingerprint of the lists, so an unchanged collection is not re-uploaded. */
export function hashLists(lists) {
  const text = JSON.stringify(lists);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/** The stored collection, or null when the sync job has not delivered one yet. */
export async function readLists(env, installKey) {
  if (!installKey || !env?.USER_TOKENS) return null;
  try {
    return await env.USER_TOKENS.get(listKey(installKey), 'json');
  } catch {
    return null;
  }
}

/** Store a collection delivered by the sync job. */
export async function storeLists(env, installKey, lists) {
  await env.USER_TOKENS.put(listKey(installKey), JSON.stringify({ at: Date.now(), lists }));
}

export async function deleteLists(env, installKey) {
  await env.USER_TOKENS.delete(listKey(installKey));
}

/**
 * Apply a just-written progress update to the stored copy, so the row is
 * right the next time the client asks, without waiting for a refresh.
 */
export async function patchStoredEntry(env, installKey, mediaId, { progress, status }) {
  try {
    const cached = await env.USER_TOKENS.get(listKey(installKey), 'json');
    if (!cached) return;
    let found = null;
    for (const list of cached.lists) {
      const i = list.entries.findIndex(e => e.id === mediaId);
      if (i === -1) continue;
      found = list.entries[i];
      if (list.status !== status && !list.custom) list.entries.splice(i, 1);
    }
    if (found) {
      found.progress = progress;
      found.status = status;
      found.updatedAt = Math.floor(Date.now() / 1000);
      const target = cached.lists.find(l => !l.custom && l.status === status);
      if (target && !target.entries.some(e => e.id === mediaId)) target.entries.unshift(found);
    }
    // A show that was on no list yet cannot be patched in; the refresh the
    // caller requests brings it in.
    if (found) await env.USER_TOKENS.put(listKey(installKey), JSON.stringify(cached));
  } catch { /* the next refresh will catch up */ }
}

/**
 * How many episodes of an entry have aired: everything for a finished show,
 * one less than the next to air for a running one, unknown (null) otherwise.
 */
function airedCount(entry) {
  if (entry.next) return entry.next - 1;
  if (!entry.airing) return entry.episodes || null;
  return null;
}

/** Being watched (or rewatched), with an aired episode still unseen. */
function hasNewEpisode(entry) {
  if (entry.status !== 'CURRENT' && entry.status !== 'REPEATING') return false;
  const aired = airedCount(entry);
  return aired != null && (entry.progress || 0) < aired;
}

/** Entries of the lists a catalog name refers to. */
export function entriesForCatalog(record, catalogName) {
  if (!record?.lists) return [];
  const wanted = normalizeName(catalogName);

  if (wanted === normalizeName(NEW_EPISODES)) {
    const seen = new Set();
    const entries = [];
    for (const list of record.lists) {
      for (const entry of list.entries) {
        if (seen.has(entry.id) || !hasNewEpisode(entry)) continue;
        seen.add(entry.id);
        entries.push(entry);
      }
    }
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // An exact list name wins ("Completed TV", a custom list called "Watching").
  let lists = record.lists.filter(l => normalizeName(l.name) === wanted);
  if (lists.length === 0) {
    const status = STATUS_BY_NAME[wanted];
    if (status) lists = record.lists.filter(l => !l.custom && l.status === status);
  }

  const seen = new Set();
  const entries = [];
  for (const list of lists) {
    for (const entry of list.entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt);
}

function progressLine(entry) {
  if (entry.format === 'MOVIE') return entry.status === 'COMPLETED' ? 'Watched' : '';
  const total = entry.episodes ? `/${entry.episodes}` : '';
  if (entry.status === 'COMPLETED') return entry.episodes ? `Completed · ${entry.episodes} episodes` : 'Completed';
  if (!entry.progress) {
    const count = entry.episodes ? `${entry.episodes} episodes` : '';
    // A later season opens on the whole show's page: say where it begins.
    const first = stremioEpisodeForAnilist(entry.id, 1);
    const where = first && (first.season > 1 || first.episode > 1) ? `Starts at S${first.season} E${first.episode}` : '';
    return [count, where].filter(Boolean).join(' · ');
  }

  let line = `Watched ${entry.progress}${total}`;
  const finished = entry.episodes && entry.progress >= entry.episodes;
  if (!finished) {
    const next = stremioEpisodeForAnilist(entry.id, entry.progress + 1);
    const aired = !entry.next || entry.progress + 1 < entry.next;
    if (next && aired) line += ` · Next: S${next.season} E${next.episode}`;
    else if (!aired) line += ' · Caught up';
  }
  return line;
}

function isFinished(entry) {
  return entry.status === 'COMPLETED' || !!(entry.episodes && entry.progress >= entry.episodes);
}

/**
 * Several list entries that open the same page, put in watch order. `entry`
 * is the one the row is about: the first that is not finished, or the first
 * one when all are finished. Entries the id map cannot place keep their
 * order, at the end.
 */
function pickEntry(entries) {
  if (entries.length === 1) return { entry: entries[0], others: [] };
  const placed = entries.map((entry, index) => {
    const first = stremioEpisodeForAnilist(entry.id, 1);
    return { entry, index, season: first ? first.season : Infinity, episode: first ? first.episode : Infinity };
  });
  placed.sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || (a.index - b.index));
  const entry = (placed.find(p => !isFinished(p.entry)) || placed[0]).entry;
  return { entry, others: placed.map(p => p.entry).filter(e => e !== entry) };
}

/**
 * Catalog rows for a list. Nothing is dropped: an entry the id map knows
 * opens by IMDb id (the page every addon understands), the rest open by
 * Kitsu or AniList id.
 *
 * Several seasons of one show open the same page, so they collapse into one
 * row. The row sits where the most recently updated of them would, and shows
 * the one to watch next: the earliest in watch order that is not finished
 * (Fate/Zero, not Fate/Zero Season 2, when both are planned).
 */
export function metasForCatalog(record, catalogName) {
  const groups = new Map(); // Stremio id -> { target, entries }, in row order
  for (const entry of entriesForCatalog(record, catalogName)) {
    const target = stremioIdForAnilist(entry.id, entry.format);
    const group = groups.get(target.id);
    if (group) group.entries.push(entry);
    else groups.set(target.id, { target, entries: [entry] });
  }

  const metas = [];
  for (const { target, entries } of groups.values()) {
    const { entry, others } = pickEntry(entries);
    const also = others.length ? `Also on this list: ${others.map(e => e.title).join(', ')}` : '';

    const progress = [progressLine(entry), also].filter(Boolean).join('\n');
    const meta = {
      id: target.id,
      type: target.type,
      name: entry.title,
      poster: entry.image || undefined,
      posterShape: 'poster',
      background: entry.banner || entry.image || undefined,
      description: [progress, entry.description].filter(Boolean).join('\n\n'),
      genres: entry.genres,
    };
    if (entry.year) meta.releaseInfo = String(entry.year);
    if (entry.score) meta.imdbRating = (entry.score / 10).toFixed(1);
    metas.push(meta);
  }
  return metas;
}

/**
 * The lists a user can add as catalogs: one merged row per status, plus the
 * split and custom lists under their own names.
 */
export function describeLists(record) {
  if (!record?.lists) return [];
  const out = [];
  const byStatus = new Map();
  for (const list of record.lists) {
    if (list.custom || !list.status) continue;
    byStatus.set(list.status, (byStatus.get(list.status) || 0) + list.entries.length);
  }
  for (const [status, name] of Object.entries(STANDARD_NAMES)) {
    if (byStatus.get(status) > 0) out.push({ name, count: byStatus.get(status) });
    // Offered right after Watching, even when it is empty at the moment.
    if (status === 'CURRENT' && byStatus.get(status) > 0) {
      out.push({ name: NEW_EPISODES, count: entriesForCatalog(record, NEW_EPISODES).length });
    }
  }
  for (const list of record.lists) {
    if (list.entries.length === 0) continue;
    if (out.some(o => normalizeName(o.name) === normalizeName(list.name))) continue;
    out.push({ name: list.name, count: list.entries.length });
  }
  return out;
}

/** The shows being watched or rewatched, newest first, for the settings page. */
export function watchingEntries(record, limit = 60) {
  if (!record?.lists) return [];
  const seen = new Set();
  const out = [];
  for (const list of record.lists) {
    for (const entry of list.entries) {
      if (seen.has(entry.id) || (entry.status !== 'CURRENT' && entry.status !== 'REPEATING')) continue;
      seen.add(entry.id);
      out.push(entry);
    }
  }
  return out
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map(e => ({ id: e.id, title: e.title, progress: e.progress || 0, episodes: e.episodes || null, rewatching: e.status === 'REPEATING' }));
}
