/**
 * Setting an episode count by hand.
 *
 * Stremio and Nuvio tell an addon when an episode starts and nothing else.
 * "Mark as watched" in the app, an episode watched somewhere else, an
 * episode that was started and abandoned: none of these reach AniList on
 * their own. The settings page has + and - buttons for them. A press stores
 * the count the user wants here, and the sync job writes it, the same way
 * it writes plays (AniList cannot be called from the worker).
 *
 *   worker    queueAdjustment()   the page asked for a count
 *             dueAdjustments()    hands the sync job what is ready
 *             applyAdjustment()   records what the sync job did
 *   sync job  decideAdjustment()  reads the entry, writes the new count
 */

import { AniListError, fetchTrackingMedia, saveListEntry } from './anilist.js';
import { patchStoredEntry } from './lists.js';
import { database, addHistory, wantRefresh } from './db.js';

const GIVE_UP_AFTER_MS = 24 * 3600 * 1000;

function today() {
  const d = new Date();
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function rowToAdjustment(row) {
  return { installKey: row.install_key, mediaId: row.media_id, target: row.target, at: row.at, tries: row.tries || 0, lastError: row.last_error || null };
}

/** The page asked for this count. A newer press for the same show replaces an older one. */
export async function queueAdjustment(env, installKey, mediaId, target) {
  const db = await database(env);
  if (!db) return false;
  const now = Date.now();
  await db.prepare(
    `INSERT OR REPLACE INTO adjustments (install_key, media_id, target, at, due_at, tries, last_error)
     VALUES (?, ?, ?, ?, ?, 0, NULL)`
  ).bind(installKey, mediaId, target, now, now).run();
  return true;
}

export async function dueAdjustments(env, now = Date.now(), limit = 25) {
  const db = await database(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT * FROM adjustments WHERE due_at <= ? ORDER BY at LIMIT ?').bind(now, limit).all();
  return (results || []).map(rowToAdjustment);
}

/** Everything waiting for one install, for the settings page. */
export async function readAdjustments(env, installKey) {
  const db = await database(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT * FROM adjustments WHERE install_key = ? ORDER BY at').bind(installKey).all();
  return (results || []).map(rowToAdjustment);
}

// AniList clears a date when every part of it is sent as null.
const NO_DATE = { year: null, month: null, day: null };

/**
 * What to send AniList so an entry stands at `target` episodes.
 * Unlike a play, this may lower the count. Reaching the last episode
 * completes the show; coming back down from Completed reopens it.
 *
 * Back to 0 means the show was not started after all: it returns to
 * Planning and loses its start date, so the next real start stamps a new
 * one. That holds for a show already standing at 0 in Watching too, which
 * is how one that was started by mistake gets put back. A rewatch, a paused
 * show and a dropped show keep their list.
 */
export function planSetProgress(media, target) {
  const entry = media.mediaListEntry || null;
  const total = media.episodes || null;
  const current = entry?.progress || 0;
  const status = entry?.status || null;

  let progress = Math.max(0, Math.round(Number(target) || 0));
  if (total) progress = Math.min(progress, total);

  const atZeroInWatching = progress === 0 && status === 'CURRENT';
  if (!entry && progress === 0) return { action: 'skip', reason: 'nothing-to-change' };
  if (entry && progress === current && !atZeroInWatching) return { action: 'skip', reason: 'already-there' };

  const variables = { mediaId: media.id, progress };
  if (progress === 0 && (status === 'CURRENT' || status === 'COMPLETED' || status === 'PLANNING')) {
    variables.status = 'PLANNING';
    if (entry.startedAt?.year) variables.startedAt = NO_DATE;
    if (status === 'COMPLETED') variables.completedAt = NO_DATE;
  } else if (total != null && progress >= total) {
    variables.status = 'COMPLETED';
    if (status !== 'COMPLETED') variables.completedAt = today();
  } else if (status === 'REPEATING' || status === 'PAUSED' || status === 'DROPPED') {
    variables.status = status;
  } else {
    variables.status = 'CURRENT';
    if (status !== 'CURRENT' && progress > 0 && !entry?.startedAt?.year) variables.startedAt = today();
  }

  return {
    action: 'save',
    variables,
    summary: {
      title: media.title?.english || media.title?.romaji || String(media.id),
      from: current,
      to: progress,
      total,
      status: variables.status,
    },
  };
}

/** Write one by-hand change to AniList. Runs in the sync job; touches no storage. */
export async function decideAdjustment(adjustment, token, options = {}) {
  if (!token) return { done: true, event: { result: 'not-tracked', reason: 'no-anilist-login' } };
  try {
    const media = await fetchTrackingMedia({ anilist: adjustment.mediaId }, token, options);
    if (!media) return { done: true, event: { result: 'failed', reason: 'AniList does not know this show' } };

    const plan = planSetProgress(media, adjustment.target);
    if (plan.action === 'skip') return { done: true, event: null };

    const saved = await saveListEntry(plan.variables, token, options);
    return {
      done: true,
      event: {
        result: 'set',
        title: plan.summary.title,
        episode: plan.summary.to,
        total: plan.summary.total,
        status: plan.summary.status,
        from: plan.summary.from,
      },
      patch: {
        mediaId: media.id,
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
 * Record what the sync job did. Runs on the worker. Only the change the job
 * was given is removed: a newer press for the same show stays queued.
 */
export async function applyAdjustment(env, adjustment, outcome) {
  const db = await database(env);
  if (!db) return;
  const same = [adjustment.installKey, adjustment.mediaId, adjustment.at];
  const SAME = 'install_key = ? AND media_id = ? AND at = ?';

  if (!outcome.done) {
    if (Date.now() - adjustment.at > GIVE_UP_AFTER_MS) {
      await db.prepare(`DELETE FROM adjustments WHERE ${SAME}`).bind(...same).run();
      await addHistory(env, adjustment.installKey, { result: 'failed', reason: outcome.error || 'gave up after a day' });
      return;
    }
    const tries = (adjustment.tries || 0) + 1;
    const dueAt = Date.now() + Math.min(60, 2 ** tries) * 60000;
    await db.prepare(`UPDATE adjustments SET tries = ?, last_error = ?, due_at = ? WHERE ${SAME}`)
      .bind(tries, String(outcome.error || 'unknown error').slice(0, 200), dueAt, ...same).run();
    return;
  }

  await db.prepare(`DELETE FROM adjustments WHERE ${SAME}`).bind(...same).run();
  if (outcome.event) await addHistory(env, adjustment.installKey, outcome.event);
  if (outcome.patch) {
    await patchStoredEntry(env, adjustment.installKey, outcome.patch.mediaId, outcome.patch);
    await wantRefresh(env, adjustment.installKey);
  }
}
