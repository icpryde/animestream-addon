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

/**
 * Run one pass.
 *
 * @param {object} options
 * @param {string} options.addonUrl   the worker's address
 * @param {string} options.secret     the shared SYNC_SECRET
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<{ plays: number, updated: number, retrying: number, listsFetched: number, listsChanged: number, problems: string[] }>}
 */
export async function runSync({ addonUrl, secret, fetchImpl = fetch, log = () => {} }) {
  const base = String(addonUrl).replace(/\/+$/, '');
  const headers = { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' };

  const workRes = await fetchImpl(base + '/api/sync/work', { headers });
  if (!workRes.ok) throw new Error(`The addon answered ${workRes.status} to the sync job`);
  const work = await workRes.json();

  const accounts = new Map((work.accounts || []).map(a => [a.key, a]));
  const report = { accounts: [], plays: [] };
  const summary = { plays: 0, updated: 0, retrying: 0, listsFetched: 0, listsChanged: 0, problems: [] };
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

  if (report.accounts.length > 0 || report.plays.length > 0) {
    const res = await fetchImpl(base + '/api/sync/report', { method: 'POST', headers, body: JSON.stringify(report) });
    if (!res.ok) throw new Error(`The addon answered ${res.status} to the sync report`);
  }
  return summary;
}
