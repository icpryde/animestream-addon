/**
 * Episode tracking: turn "this video started playing" into an AniList
 * progress update that cannot get lost.
 *
 * Stremio and Nuvio have no "finished watching" callback for addons. What
 * they do send is a subtitles request for the video when playback starts, so
 * that request is the signal (the same one every Stremio tracker addon uses).
 *
 * The work is split across two places, because AniList blocks requests that
 * come from Cloudflare:
 *
 *   worker (Cloudflare)   recordPlay()    a play arrives, is mapped to an
 *                                         AniList entry and stored in the queue
 *                         duePlays()      hands the sync job what is ready
 *                         applyOutcome()  records what the sync job did
 *
 *   sync job (anywhere    decidePlay()    asks AniList about the entry, decides
 *   that is not                           what to write, writes it
 *   Cloudflare)
 *
 * A play stays in the queue until the sync job reports that AniList accepted
 * the update (or that no update is needed). If AniList cannot be reached, it
 * stays and is retried with growing gaps for up to three days.
 *
 * A play of the same show replaces that show's queued play, so opening the
 * wrong episode and then the right one inside the waiting time counts only
 * the right one.
 */

import { resolveVideo, findByImdb, parseVideoId } from './idmap.js';
import { AniListError, fetchTrackingMedia, saveListEntry, settleEpisode, planUpdate } from './anilist.js';
import { patchStoredEntry } from './lists.js';
import { database, addHistory, wantRefresh } from './db.js';

const GIVE_UP_AFTER_MS = 3 * 24 * 3600 * 1000;

// A film is marked Completed in one step, a bigger claim than one episode of
// many, so it is not written until this long after it starts, whatever the
// user's waiting time for episodes is.
export const FILM_WAIT_MINUTES = 20;

// Reasons a play can never be tracked. Not anime, or not an episode.
const QUIET_REASONS = new Set(['unmapped-show', 'unsupported-id', 'special', 'unmapped-id', 'no-movie-entry']);

// Stremio repeats the subtitles request for one playback (again on resume,
// again per subtitle lookup). Only the latest video per install is remembered:
// playing A, then B, then A again must queue A a second time.
const lastPlayed = new Map();

function alreadyQueued(installKey, videoId) {
  const last = lastPlayed.get(installKey);
  const now = Date.now();
  if (last && last.videoId === videoId && now - last.at < 120000) return true;
  if (lastPlayed.size > 200) lastPlayed.clear();
  lastPlayed.set(installKey, { videoId, at: now });
  return false;
}

function rowToPlay(row) {
  return {
    installKey: row.install_key,
    slot: row.slot,
    videoId: row.video_id,
    type: row.type,
    candidate: JSON.parse(row.candidate),
    onlyListed: !!row.only_listed,
    at: row.at,
    dueAt: row.due_at,
    tries: row.tries || 0,
    lastError: row.last_error || null,
  };
}

/**
 * A video started playing. Runs on the worker.
 *
 * @param {object} env
 * @param {string} installKey
 * @param {string} videoId      e.g. tt13706018:1:14, kitsu:45619:2
 * @param {string} type         'series' | 'movie' | 'anime'
 * @param {object} settings     { delayMinutes, onlyListed }
 * @param {object} deps         { seasonCounts }
 * @returns {Promise<{ queued: boolean, reason?: string }>}
 */
export async function recordPlay(env, installKey, videoId, type, settings, deps) {
  const parsed = parseVideoId(videoId);
  if (!parsed) return { queued: false, reason: 'unsupported-id' };
  if (alreadyQueued(installKey, videoId)) return { queued: false, reason: 'duplicate-request' };

  let candidate;
  try {
    candidate = await resolveVideo(videoId, type, deps);
  } catch (err) {
    candidate = { ok: false, reason: 'resolve-error', detail: err.message };
  }

  if (!candidate.ok) {
    if (!QUIET_REASONS.has(candidate.reason)) {
      await addHistory(env, installKey, { videoId, result: 'not-tracked', reason: candidate.reason, detail: candidate.detail });
    }
    return { queued: false, reason: candidate.reason };
  }

  const db = await database(env);
  if (!db) return { queued: false, reason: 'no-database' };

  const now = Date.now();
  const minutes = Math.max(0, settings.delayMinutes || 0);
  const delayMs = (candidate.movie ? Math.max(minutes, FILM_WAIT_MINUTES) : minutes) * 60000;
  const slot = candidate.anilist ? 'al' + candidate.anilist : 'mal' + candidate.mal;
  await db.prepare(
    `INSERT OR REPLACE INTO plays (install_key, slot, video_id, type, candidate, only_listed, at, due_at, tries, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`
  ).bind(installKey, slot, videoId, type, JSON.stringify(candidate), settings.onlyListed ? 1 : 0, now, now + delayMs).run();

  return { queued: true, slot };
}

/** Queued plays whose waiting time is over. Runs on the worker. */
export async function duePlays(env, now = Date.now(), limit = 25) {
  const db = await database(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT * FROM plays WHERE due_at <= ? ORDER BY at LIMIT ?').bind(now, limit).all();
  return (results || []).map(rowToPlay);
}

/** Everything queued for one install, for the configure page. */
export async function readQueue(env, installKey) {
  const db = await database(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT * FROM plays WHERE install_key = ? ORDER BY at').bind(installKey).all();
  return (results || []).map(rowToPlay);
}

/**
 * Write one queued play to AniList. Runs in the sync job; touches no storage.
 *
 * @returns {Promise<
 *   { done: true, event: object|null, patch?: { mediaId: number, progress: number, status: string } }
 * | { done: false, error: string }>}
 *   done:false means AniList could not be reached and the play should be retried.
 */
export async function decidePlay(play, token, options = {}) {
  if (!token) return { done: true, event: { result: 'not-tracked', reason: 'no-anilist-login' } };

  try {
    const parsed = parseVideoId(play.videoId);
    const preferIds = parsed?.ns === 'imdb' ? new Set(findByImdb(parsed.id).map(e => e.anilist)) : undefined;
    const getMedia = ref => fetchTrackingMedia(ref, token, options);

    const settled = await settleEpisode(play.candidate, getMedia, { preferIds });
    if (!settled.ok) {
      return { done: true, event: { result: 'not-tracked', reason: settled.reason, detail: settled.detail } };
    }

    const plan = planUpdate(settled.media, settled.episode, { onlyListed: play.onlyListed });
    const title = settled.media.title?.english || settled.media.title?.romaji || String(settled.media.id);
    if (plan.action === 'skip') {
      // "Already counted" is the normal result of rewatching or resuming.
      const quiet = plan.reason === 'already-counted';
      return { done: true, event: quiet ? null : { result: 'skipped', reason: plan.reason, title, episode: settled.episode } };
    }

    const saved = await saveListEntry(plan.variables, token, options);
    return {
      done: true,
      event: {
        result: 'updated',
        title,
        episode: plan.summary.to,
        total: plan.summary.total,
        status: plan.summary.status,
        from: plan.summary.from,
      },
      patch: {
        mediaId: settled.media.id,
        progress: saved?.progress ?? plan.variables.progress,
        status: saved?.status ?? plan.variables.status,
      },
    };
  } catch (err) {
    if (err instanceof AniListError && err.kind === 'auth') {
      return { done: true, event: { result: 'failed', reason: 'anilist-login-expired' }, loginExpired: true };
    }
    const temporary = !(err instanceof AniListError) || err.temporary;
    if (!temporary) return { done: true, event: { result: 'failed', reason: err.message } };
    return { done: false, error: err.message };
  }
}

/**
 * Record what the sync job did with a play. Runs on the worker.
 *
 * The play is only removed if it is still the one the sync job was given
 * (same start time): a newer play of the same show that arrived in the
 * meantime stays in the queue.
 */
export async function applyOutcome(env, play, outcome) {
  const db = await database(env);
  if (!db) return;
  // "The same play": same show slot, same start time, same video.
  const same = [play.installKey, play.slot, play.at, play.videoId];
  const SAME = 'install_key = ? AND slot = ? AND at = ? AND video_id = ?';

  if (!outcome.done) {
    if (Date.now() - play.at > GIVE_UP_AFTER_MS) {
      await db.prepare(`DELETE FROM plays WHERE ${SAME}`).bind(...same).run();
      await addHistory(env, play.installKey, { videoId: play.videoId, result: 'failed', reason: outcome.error || 'gave up after three days' });
      return;
    }
    // Try again later: 2, 4, 8 ... up to 60 minutes apart.
    const tries = (play.tries || 0) + 1;
    const dueAt = Date.now() + Math.min(60, 2 ** tries) * 60000;
    await db.prepare(
      `UPDATE plays SET tries = ?, last_error = ?, due_at = ? WHERE ${SAME}`
    ).bind(tries, String(outcome.error || 'unknown error').slice(0, 200), dueAt, ...same).run();
    return;
  }

  await db.prepare(`DELETE FROM plays WHERE ${SAME}`).bind(...same).run();
  if (outcome.event) await addHistory(env, play.installKey, { videoId: play.videoId, ...outcome.event });
  if (outcome.patch) {
    await patchStoredEntry(env, play.installKey, outcome.patch.mediaId, outcome.patch);
    // The patched copy is a good guess; have the sync job fetch the real thing.
    await wantRefresh(env, play.installKey);
  }
}
