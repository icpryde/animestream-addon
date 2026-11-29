/**
 * The sync job: the only part of the addon that talks to AniList.
 *
 * AniList blocks requests from Cloudflare's addresses, so this cannot run in
 * the worker. It runs anywhere else that has `fetch`: a Mac, a small server,
 * Deno Deploy. One pass asks the worker what needs doing, does it against
 * AniList, and reports back. It keeps nothing between passes.
 *
 * Entry points: agent/sync.mjs (Node, for a Mac or server).
 */

import { AniListError, fetchViewer, fetchListCollection } from './anilist.js';
import { slimLists, hashLists } from './lists.js';
import { decidePlay } from './tracker.js';
import { decideAdjustment } from './adjust.js';

/**
 * Run one pass.
 *
 * @param {object} options
 * @param {string} options.addonUrl   the worker's address
 * @param {string} options.secret     the shared SYNC_SECRET
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<{ plays: number, updated: number, retrying: number, listsFetched: number, listsChanged: number, problems: string[], waitMs: number|null }>}
 *   waitMs: how long until the next queued play is due, or null when nothing is waiting
 */
export async function runSync({ addonUrl, secret, fetchImpl = fetch, log = () => {} }) {
  const base = String(addonUrl).replace(/\/+$/, '');
  const headers = { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' };

  const workRes = await fetchImpl(base + '/api/sync/work', { headers });
  if (!workRes.ok) throw new Error(`The addon answered ${workRes.status} to the sync job`);
  const work = await workRes.json();

  const accounts = new Map((work.accounts || []).map(a => [a.key, a]));
  const report = { accounts: [], plays: [], adjustments: [] };
  const summary = { plays: 0, updated: 0, retrying: 0, listsFetched: 0, listsChanged: 0, problems: [], waitMs: null };
  // Measured on the worker's clock, so this machine's clock does not matter.
  if (work.nextDueAt != null) summary.waitMs = Math.max(0, work.nextDueAt - work.now);
  const touched = new Set();

  for (const play of work.plays || []) {
    const account = accounts.get(play.installKey);
    const outcome = await decidePlay(play, account?.token || null);
    report.plays.push({
      play: { installKey: play.installKey, slot: play.slot, at: play.at, videoId: play.videoId, tries: play.tries },
      outcome,
    });
    summary.plays++;
    if (!outcome.done) {
      summary.retrying++;
      log(`${play.videoId}: AniList not reachable (${outcome.error}), will retry`);
    } else if (outcome.event?.result === 'updated') {
      summary.updated++;
      touched.add(play.installKey);
      log(`${play.videoId}: ${outcome.event.title} -> episode ${outcome.event.episode}${outcome.event.total ? '/' + outcome.event.total : ''} (${outcome.event.status})`);
    } else if (outcome.event) {
      log(`${play.videoId}: ${outcome.event.result} (${outcome.event.reason})`);
    }
  }

  // Counts set by hand on the settings page, after the plays: a press made
  // to correct a play has to be the last word.
  for (const adjustment of work.adjustments || []) {
    const account = accounts.get(adjustment.installKey);
    const outcome = await decideAdjustment(adjustment, account?.token || null);
    report.adjustments.push({ adjustment, outcome });
    summary.plays++;
    if (!outcome.done) {
      summary.retrying++;
      log(`by hand: AniList not reachable (${outcome.error}), will retry`);
    } else if (outcome.event?.result === 'set') {
      summary.updated++;
      touched.add(adjustment.installKey);
      log(`by hand: ${outcome.event.title} -> episode ${outcome.event.episode}${outcome.event.total ? '/' + outcome.event.total : ''} (${outcome.event.status})`);
    } else if (outcome.event) {
      log(`by hand: ${outcome.event.result} (${outcome.event.reason})`);
    }
  }

  for (const account of work.accounts || []) {
    const entry = { key: account.key };
    try {
      let userId = account.userId;
      if (account.verify) {
        const viewer = await fetchViewer(account.token);
        if (!viewer?.id) throw new AniListError('auth', 'AniList returned no user for this login');
        entry.viewer = { id: viewer.id, name: viewer.name };
        userId = viewer.id;
      }
      if (account.refresh || account.verify || touched.has(account.key)) {
        const lists = slimLists(await fetchListCollection(userId, account.token));
        const hash = hashLists(lists);
        summary.listsFetched++;
        if (hash === account.listsHash) {
          entry.listsUnchanged = true;
        } else {
          entry.lists = lists;
          entry.listsHash = hash;
          summary.listsChanged++;
        }
      }
    } catch (err) {
      if (err instanceof AniListError && err.kind === 'auth') {
        entry.invalid = true;
        summary.problems.push('AniList rejected a stored login');
      } else {
        entry.error = err.message;
        summary.problems.push(err.message);
      }
    }
    report.accounts.push(entry);
  }

  if (report.accounts.length > 0 || report.plays.length > 0 || report.adjustments.length > 0) {
    const res = await fetchImpl(base + '/api/sync/report', { method: 'POST', headers, body: JSON.stringify(report) });
    if (!res.ok) throw new Error(`The addon answered ${res.status} to the sync report`);
  }
  return summary;
}

/**
 * Run passes until nothing is queued any more.
 *
 * A play is written a few minutes after it starts (the user's waiting time).
 * A run that was started because of that play arrives early, so it stays and
 * looks again until the play is due. Looking again every `pollMs` rather
 * than sleeping straight through also catches a play that arrives, or is
 * replaced, in the meantime.
 *
 * Stops when nothing is waiting, or when what is waiting is further off than
 * this run may last (a retry an hour away is left to a later run).
 *
 * @param {object} options  everything runSync takes, plus:
 * @param {number} [options.maxMs]   the longest this may run
 * @param {number} [options.pollMs]  the longest sleep between two passes
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {() => number} [options.now]
 */
export async function runUntilIdle({ maxMs = 25 * 60000, pollMs = 20000, sleep, now = Date.now, ...options }) {
  const pause = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const started = now();
  const total = { passes: 0, plays: 0, updated: 0, retrying: 0, listsFetched: 0, listsChanged: 0, problems: [] };

  for (;;) {
    const s = await runSync(options);
    total.passes++;
    for (const key of ['plays', 'updated', 'retrying', 'listsFetched', 'listsChanged']) total[key] += s[key];
    total.problems.push(...s.problems);

    if (s.waitMs == null) break;
    if (now() - started + s.waitMs > maxMs) break;
    await pause(Math.min(s.waitMs + 1500, pollMs));
  }
  return total;
}
