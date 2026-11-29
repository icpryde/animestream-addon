/**
 * Asking for a sync run the moment there is something to do.
 *
 * The sync job runs on GitHub Actions (it cannot run here: AniList turns
 * Cloudflare away). GitHub's own timer is loose, often ten minutes or more
 * between runs, so the worker does not wait for it: when an episode starts,
 * a new login arrives or stale lists are opened, it asks GitHub to start the
 * job now. The timer stays on as a safety net.
 *
 * Needs GITHUB_REPO ("owner/name") and the secret GITHUB_DISPATCH_TOKEN, a
 * token that may start workflows in that one repository ("Actions: write").
 * Without them this does nothing and the timer alone drives the job.
 */

import { claimDispatch, noteDispatchResult } from './db.js';

export function dispatchConfigured(env) {
  return !!(env?.GITHUB_DISPATCH_TOKEN && env?.GITHUB_REPO);
}

/**
 * @param {object} env
 * @param {object} [options]
 * @param {number} [options.minGapMs]  skip when a run was asked for this recently
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<{ sent: boolean, reason?: string, status?: string }>}
 */
export async function requestSyncRun(env, { minGapMs = 5000, fetchImpl = fetch } = {}) {
  if (!dispatchConfigured(env)) return { sent: false, reason: 'not-configured' };
  if (!(await claimDispatch(env, minGapMs))) return { sent: false, reason: 'asked-moments-ago' };

  const workflow = env.GITHUB_WORKFLOW || 'anilist-sync.yml';
  let status;
  try {
    const res = await fetchImpl(
      `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${workflow}/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'anilist-reading-steiner',
        },
        body: JSON.stringify({ ref: env.GITHUB_REF || 'personal' }),
      }
    );
    status = res.ok ? 'ok' : `GitHub answered ${res.status}`;
  } catch (err) {
    status = 'GitHub could not be reached: ' + err.message;
  }
  await noteDispatchResult(env, status);
  return { sent: status === 'ok', status };
}
