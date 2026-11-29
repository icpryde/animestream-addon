/**
 * The worker's side of the sync job conversation.
 *
 * AniList blocks Cloudflare, so a separate job (lib/agent.js, running on any
 * machine that is not Cloudflare) does the AniList calls. It talks to the
 * worker through two endpoints, both protected by a shared secret:
 *
 *   GET  /api/sync/work    "what needs doing?"  -> logins to check, lists to
 *                                                 fetch, plays to write
 *   POST /api/sync/report  "here is what I did" -> lists, play results
 *
 * The job keeps no state of its own. Several can run at once (a Mac and a
 * cloud host, say): every step is safe to repeat.
 */

import { database, touchAgent, removeAccount } from './db.js';
import { duePlays, applyOutcome } from './tracker.js';
import { storeLists, deleteLists } from './lists.js';
import { dueAdjustments, applyAdjustment } from './adjust.js';

// Lists are refetched this often while a client has asked for a list row in
// the last day, and this often when nobody has.
const LISTS_MAX_AGE_ACTIVE_MS = 10 * 60 * 1000;
const LISTS_MAX_AGE_IDLE_MS = 6 * 3600 * 1000;
const ACTIVE_WINDOW_MS = 24 * 3600 * 1000;

/** Compare two strings without leaking how much of them matched. */
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 'ok', 'unconfigured' (no secret set on the worker) or 'denied'. */
export function checkSyncAuth(request, env) {
  const secret = String(env.SYNC_SECRET || '');
  if (secret.length < 16) return 'unconfigured';
  const header = request.headers.get('Authorization') || '';
  return sameSecret(header, 'Bearer ' + secret) ? 'ok' : 'denied';
}

/**
 * @param {object} env
 * @param {(installKey: string) => Promise<object|null>} getUser
 */
export async function buildWork(env, getUser) {
  const db = await database(env);
  if (!db) return { now: Date.now(), accounts: [], plays: [], adjustments: [], nextDueAt: null };
  await touchAgent(env);

  const now = Date.now();
  const plays = await duePlays(env, now);
  const adjustments = await dueAdjustments(env, now);
  const { results: rows } = await db.prepare('SELECT * FROM accounts').all();

  const accounts = [];
  for (const row of rows || []) {
    const stale = now - row.lists_at;
    const inUse = now - row.lists_requested_at < ACTIVE_WINDOW_MS;
    const refresh = row.refresh_wanted === 1
      || (inUse && stale > LISTS_MAX_AGE_ACTIVE_MS)
      || stale > LISTS_MAX_AGE_IDLE_MS;
    const verify = row.verified !== 1;
    const hasPlays = plays.some(p => p.installKey === row.install_key)
      || adjustments.some(a => a.installKey === row.install_key);
    if (!refresh && !verify && !hasPlays) continue;

    const user = await getUser(row.install_key);
    if (!user?.anilistToken) continue;
    accounts.push({
      key: row.install_key,
      token: user.anilistToken,
      userId: user.anilistUserId,
      verify,
      refresh,
      listsHash: row.lists_hash || '',
    });
  }

  // The earliest queued play that is not due yet, so a run that is already
  // going can wait for it instead of leaving it to the next one.
  const next = await db.prepare(
    `SELECT MIN(due) AS due FROM (
       SELECT MIN(due_at) AS due FROM plays WHERE due_at > ?1
       UNION ALL
       SELECT MIN(due_at) AS due FROM adjustments WHERE due_at > ?1
     )`
  ).bind(now).first();

  return { now, accounts, plays, adjustments, nextDueAt: next?.due ?? null };
}

/**
 * @param {object} env
 * @param {object} report  { accounts: [...], plays: [...] } from lib/agent.js
 * @param {object} deps
 * @param {(key: string) => Promise<object|null>} deps.getUser
 * @param {(key: string, user: object) => Promise<boolean>} deps.saveUser
 * @param {(key: string) => Promise<void>} deps.deleteUser
 * @param {(viewerId: number) => boolean} deps.allowed
 */
export async function applyReport(env, report, deps) {
  const db = await database(env);
  if (!db) return { accounts: 0, plays: 0 };
  const now = Date.now();

  // Plays first: the lists the job fetched afterwards already include them.
  for (const item of report.plays || []) {
    if (!item?.play?.installKey || !item.outcome) continue;
    await applyOutcome(env, item.play, item.outcome);
    if (item.outcome.loginExpired) {
      const user = await deps.getUser(item.play.installKey);
      if (user) await deps.saveUser(item.play.installKey, { ...user, loginExpired: true });
    }
  }

  for (const item of report.adjustments || []) {
    if (!item?.adjustment?.installKey || !item.outcome) continue;
    await applyAdjustment(env, item.adjustment, item.outcome);
    if (item.outcome.loginExpired) {
      const user = await deps.getUser(item.adjustment.installKey);
      if (user) await deps.saveUser(item.adjustment.installKey, { ...user, loginExpired: true });
    }
  }

  for (const a of report.accounts || []) {
    if (!a?.key) continue;
    const user = await deps.getUser(a.key);
    if (!user) continue;

    // AniList rejected the token.
    if (a.invalid) {
      if (user.verified) {
        // A login that used to work has expired: keep the lists, ask to log in again.
        await deps.saveUser(a.key, { ...user, loginExpired: true });
      } else {
        // Never was a valid login: forget it.
        await deps.deleteUser(a.key);
        await deleteLists(env, a.key);
        await removeAccount(env, a.key);
      }
      continue;
    }

    if (a.viewer?.id) {
      if (!deps.allowed(a.viewer.id)) {
        await deps.deleteUser(a.key);
        await deleteLists(env, a.key);
        await removeAccount(env, a.key);
        continue;
      }
      await deps.saveUser(a.key, {
        ...user,
        anilistUserId: a.viewer.id,
        anilistUser: a.viewer.name,
        verified: true,
        loginExpired: false,
      });
      await db.prepare('UPDATE accounts SET verified = 1 WHERE install_key = ?').bind(a.key).run();
    }

    if (Array.isArray(a.lists)) {
      await storeLists(env, a.key, a.lists);
      await db.prepare('UPDATE accounts SET lists_at = ?, lists_hash = ?, refresh_wanted = 0 WHERE install_key = ?')
        .bind(now, String(a.listsHash || ''), a.key).run();
    } else if (a.listsUnchanged) {
      await db.prepare('UPDATE accounts SET lists_at = ?, refresh_wanted = 0 WHERE install_key = ?').bind(now, a.key).run();
    }
    // a.error: AniList could not be reached. Nothing changes; the next pass retries.
  }

  return { accounts: (report.accounts || []).length, plays: (report.plays || []).length };
}
