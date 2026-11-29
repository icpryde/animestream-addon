#!/usr/bin/env node
/**
 * Run the AniList sync job from a Mac or any server with Node 20+.
 *
 * AniList blocks Cloudflare, where the addon itself runs, so this small job
 * does the AniList side: it fetches your lists for the addon to show, and
 * writes the episodes you watched to your AniList account.
 *
 *   node agent/sync.mjs            one pass, then exit (for launchd / cron)
 *   node agent/sync.mjs --loop 60  keep running, one pass every 60 seconds
 *   node agent/sync.mjs --quiet    one pass that prints no titles, episodes or
 *                                  counts: for logs anyone can read (GitHub)
 *   node agent/sync.mjs --wait 25  stay until nothing is queued any more
 *                                  (25 minutes at most): for a run started
 *                                  because an episode began, which arrives
 *                                  before that episode is due to be written
 *   node agent/sync.mjs --probe    only check that AniList answers from here
 *
 * Settings come from the environment or from agent/.env:
 *   ADDON_URL=https://<your addon>.workers.dev
 *   SYNC_SECRET=<the same value as the worker's SYNC_SECRET>
 */

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runSync, runUntilIdle } from '../cloudflare-worker/lib/agent.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function loadSettings() {
  const settings = { ...process.env };
  const file = path.join(here, '.env');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (match && settings[match[1]] === undefined) settings[match[1]] = match[2];
    }
  }
  return settings;
}

// AniList turns away some hosting providers outright. This asks it one public
// question, so a new home for the job can be checked before relying on it.
if (process.argv.includes('--probe')) {
  let verdict;
  try {
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: '{ Media(id: 1) { id } }' }),
    });
    const text = await res.text();
    verdict = res.ok && text.includes('"id":1')
      ? null
      : `AniList refused a request from here: HTTP ${res.status} ${text.slice(0, 160)}`;
  } catch (err) {
    verdict = 'AniList could not be reached from here: ' + err.message;
  }
  console.log(verdict || 'AniList answers from here.');
  process.exit(verdict ? 3 : 0);
}

const settings = loadSettings();
if (!settings.ADDON_URL || !settings.SYNC_SECRET) {
  console.error('Set ADDON_URL and SYNC_SECRET (in the environment or in agent/.env).');
  process.exit(2);
}

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = line => console.log(`${stamp()}  ${line}`);
const quiet = process.argv.includes('--quiet');
const waitAt = process.argv.indexOf('--wait');
const waitMinutes = waitAt === -1 ? 0 : Math.min(60, Math.max(1, parseInt(process.argv[waitAt + 1], 10) || 25));

async function pass() {
  try {
    const options = { addonUrl: settings.ADDON_URL, secret: settings.SYNC_SECRET, log: quiet ? () => {} : log };
    const s = waitMinutes ? await runUntilIdle({ ...options, maxMs: waitMinutes * 60000 }) : await runSync(options);
    if (quiet) {
      // What was watched, and when, stays out of the log. The addon's own
      // settings page has the full activity list.
      for (const problem of s.problems) log('problem: ' + problem);
      log(s.problems.length ? 'finished with problems' : 'finished');
      return s.problems.length === 0;
    }
    const parts = [];
    if (s.plays) parts.push(`${s.updated} of ${s.plays} play(s) written` + (s.retrying ? `, ${s.retrying} waiting to retry` : ''));
    if (s.listsFetched) parts.push(`lists fetched${s.listsChanged ? ' (changed)' : ' (no change)'}`);
    for (const problem of s.problems) parts.push('problem: ' + problem);
    // A pass with nothing to do stays silent, so the log is only real events.
    if (parts.length) log(parts.join('; '));
    return true;
  } catch (err) {
    log('sync failed: ' + err.message);
    return false;
  }
}

const loopAt = process.argv.indexOf('--loop');
if (loopAt === -1) {
  process.exit((await pass()) ? 0 : 1);
} else {
  const seconds = Math.max(15, parseInt(process.argv[loopAt + 1], 10) || 60);
  log(`sync job started, one pass every ${seconds} s`);
  for (;;) {
    await pass();
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  }
}
