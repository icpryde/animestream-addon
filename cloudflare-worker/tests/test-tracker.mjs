#!/usr/bin/env node
/**
 * Offline test of the whole tracking and list pipeline:
 *
 *   play arrives at the worker -> queue -> sync job -> AniList -> report -> stored lists
 *
 * Storage is faked in memory (real SQL through Node's SQLite), AniList and
 * Cinemeta are faked, and the id map is the real one. The worker and the
 * sync job are wired together exactly as in production, through the two
 * /api/sync endpoints. Needs no login and no network.
 *
 * Usage: node cloudflare-worker/tests/test-tracker.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FakeKV, FakeD1 } from './fakes.mjs';
import { recordPlay, readQueue } from '../lib/tracker.js';
import { addAccount, readHistory, getAccount, database } from '../lib/db.js';
import { buildWork, applyReport } from '../lib/sync.js';
import { runSync, runUntilIdle } from '../lib/agent.js';
import { requestSyncRun } from '../lib/dispatch.js';
import { readDispatch } from '../lib/db.js';
import { tokenExpiry, loginNotice, NOTICE_ID } from '../lib/notice.js';
import { queueAdjustment, readAdjustments, planSetProgress } from '../lib/adjust.js';
import { NEW_EPISODES, describeLists, watchingEntries } from '../lib/lists.js';
import * as Rows from '../lib/rows.js';
import { readLists, metasForCatalog } from '../lib/lists.js';
import { stremioIdForAnilist, findByImdb } from '../lib/idmap.js';
import { pickFilm, pageFits, dropShared } from '../../scripts/film-match.mjs';
import { buildFallbackMeta, parseMetaId, trailerOf, withCardTrailers, cinemetaPageWithTrailer, cinemetaLookup } from '../lib/meta.js';
import { withTitledPosters, findTitledPosters, titledForCards, cleanPrefs, prefsOf, imdbNumber, titledPosterUrl, withLogos, findLogos, logosForCards, lightLogoUrl, withBackdrops, findBackdrops, backdropsForCards } from '../lib/posters.js';
import { lightenLogo, liftedColour, luminance } from '../../scripts/logo-light.mjs';

const tv = (id, episodes, title, sequel, extra = {}) => ({
  id, idMal: null, format: 'TV', episodes, status: episodes ? 'FINISHED' : 'RELEASING',
  title: { english: title, romaji: title }, nextAiringEpisode: null,
  relations: { edges: sequel ? [{ relationType: 'SEQUEL', node: { id: sequel, type: 'ANIME', format: 'TV' } }] : [] },
  ...extra,
});

// A slice of AniList, with the real ids the map points at.
const MEDIA = new Map([
  [140960, tv(140960, 12, 'SPY x FAMILY', 142838)],
  [142838, tv(142838, 13, 'SPY x FAMILY Cour 2', 158927)],
  [21, tv(21, null, 'ONE PIECE', null, { nextAiringEpisode: { episode: 1180 } })],
  [110277, tv(110277, 16, 'Attack on Titan Final Season', 131681)],
  [131681, tv(131681, 12, 'Attack on Titan Final Season Part 2', 146984)],
  [146984, tv(146984, 1, 'THE FINAL CHAPTERS Special 1', 162314, { format: 'SPECIAL' })],
  [162314, tv(162314, 1, 'THE FINAL CHAPTERS Special 2', null, { format: 'SPECIAL' })],
  [154587, tv(154587, 28, "Frieren: Beyond Journey's End", 182255)],
  [431, { ...tv(431, 1, "Howl's Moving Castle", null), format: 'MOVIE' }],
]);

// One fake AniList account per token: token "token-<n>" is user n.
const anilist = {
  entries: new Map(),   // `${userId}:${mediaId}` -> list entry
  rateLimited: 0,       // answer this many upcoming requests with 429
  badTokens: new Set(),
  saves: [],
  listFetches: 0,
};
const entryOf = (user, mediaId) => anilist.entries.get(`${user}:${mediaId}`);

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

function fakeAniList(init) {
  if (anilist.rateLimited > 0) {
    anilist.rateLimited--;
    return json(429, { errors: [{ message: 'Too Many Requests.' }] }, { 'Retry-After': '60' });
  }
  const token = (init.headers.Authorization || '').replace('Bearer ', '');
  const user = parseInt(token.replace('token-', ''), 10);
  if (!user || anilist.badTokens.has(token)) return json(401, { errors: [{ message: 'Invalid token' }] });

  const { query, variables } = JSON.parse(init.body);
  if (query.includes('Viewer')) return json(200, { data: { Viewer: { id: user, name: 'user' + user } } });

  if (query.includes('MediaListCollection')) {
    anilist.listFetches++;
    const byStatus = new Map();
    for (const [key, entry] of anilist.entries) {
      const [owner, mediaId] = key.split(':').map(Number);
      if (owner !== user) continue;
      const media = MEDIA.get(mediaId);
      if (!byStatus.has(entry.status)) byStatus.set(entry.status, []);
      byStatus.get(entry.status).push({
        status: entry.status, progress: entry.progress, updatedAt: entry.updatedAt, createdAt: 1,
        media: { id: media.id, idMal: null, format: media.format, episodes: media.episodes, status: media.status,
          averageScore: 80, genres: ['Action'], description: 'A show.', title: media.title,
          coverImage: { extraLarge: 'https://img.example/' + media.id + '.jpg' }, bannerImage: null,
          startDate: { year: 2022 }, nextAiringEpisode: media.nextAiringEpisode },
      });
    }
    const names = { CURRENT: 'Watching', COMPLETED: 'Completed', PLANNING: 'Planning' };
    const lists = [...byStatus].map(([status, entries]) => ({ name: names[status] || status, status, isCustomList: false, entries }));
    return json(200, { data: { MediaListCollection: { lists } } });
  }

  if (query.includes('SaveMediaListEntry')) {
    const key = `${user}:${variables.mediaId}`;
    const previous = anilist.entries.get(key) || { repeat: 0, startedAt: null };
    const entry = { ...previous, status: variables.status, progress: variables.progress, updatedAt: Math.floor(Date.now() / 1000) };
    if (variables.startedAt) entry.startedAt = variables.startedAt;
    if (variables.completedAt) entry.completedAt = variables.completedAt;
    if (variables.repeat != null) entry.repeat = variables.repeat;
    anilist.entries.set(key, entry);
    anilist.saves.push({ user, ...variables });
    return json(200, { data: { SaveMediaListEntry: { id: 1, status: entry.status, progress: entry.progress, updatedAt: entry.updatedAt } } });
  }

  const media = MEDIA.get(variables.id);
  if (!media) return json(404, { errors: [{ message: 'Not Found.' }], data: { Media: null } });
  return json(200, { data: { Media: { ...media, mediaListEntry: entryOf(user, media.id) || null } } });
}

// One Piece season lengths as Cinemeta lists them (first 21 seasons).
const ONE_PIECE = [8, 22, 17, 13, 9, 22, 39, 13, 52, 31, 99, 56, 100, 35, 62, 49, 118, 33, 98, 14, 194];
const seasonCounts = async () => Object.fromEntries(ONE_PIECE.map((n, i) => [i + 1, n]));

globalThis.fetch = async (url, init) => {
  if (String(url).includes('graphql.anilist.co')) return fakeAniList(init);
  throw new Error('unexpected network call in an offline test: ' + url);
};

// ----- the worker, reduced to what the sync job talks to -----
const env = { USER_TOKENS: new FakeKV(), DB: new FakeD1() };
const users = {
  getUser: key => env.USER_TOKENS.get(key, 'json'),
  saveUser: async (key, user) => { await env.USER_TOKENS.put(key, JSON.stringify(user)); return true; },
  deleteUser: key => env.USER_TOKENS.delete(key),
  allowed: () => true,
};

// The sync job's view of the worker: its two endpoints, called in-process.
let beforeReport = null;
async function workerEndpoint(url, init = {}) {
  if (url.endsWith('/api/sync/work')) return json(200, await buildWork(env, users.getUser));
  if (url.endsWith('/api/sync/report')) {
    if (beforeReport) { const hook = beforeReport; beforeReport = null; await hook(); }
    return json(200, await applyReport(env, JSON.parse(init.body), users));
  }
  throw new Error('unexpected addon call: ' + url);
}
const sync = () => runSync({ addonUrl: 'https://addon.test', secret: 's', fetchImpl: workerEndpoint });

let installs = 0;
/** A connected, verified install with its own fake AniList user. */
async function install({ verified = true } = {}) {
  const n = ++installs;
  const key = 'k_' + String(n).padStart(32, '0');
  await users.saveUser(key, { anilistToken: 'token-' + n, anilistUserId: n, anilistUser: 'user' + n, verified });
  await addAccount(env, key);
  if (verified) {
    const db = await database(env);
    await db.prepare('UPDATE accounts SET verified = 1, refresh_wanted = 0, lists_at = ? WHERE install_key = ?').bind(Date.now(), key).run();
  }
  return { key, user: n };
}

const NOW = { delayMinutes: 0, onlyListed: false };
const play = (key, videoId, type = 'series', settings = NOW) => recordPlay(env, key, videoId, type, settings, { seasonCounts });

async function makeDue(key) {
  const db = await database(env);
  await db.prepare('UPDATE plays SET due_at = ? WHERE install_key = ?').bind(Date.now() - 1000, key).run();
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (err) {
    console.log('  FAIL ' + name + '\n       ' + String(err.stack || err.message).split('\n').slice(0, 4).join('\n       '));
    process.exitCode = 1;
  }
}

console.log('tracking');

await test('second cour: tt13706018 S1E14 becomes episode 2 of "Cour 2"', async () => {
  const { key, user } = await install();
  assert.equal((await play(key, 'tt13706018:1:14')).queued, true);
  assert.equal(anilist.saves.length, 0, 'the worker itself never calls AniList');
  await sync();
  assert.deepEqual(
    { status: entryOf(user, 142838).status, progress: entryOf(user, 142838).progress },
    { status: 'CURRENT', progress: 2 });
  assert.ok(entryOf(user, 142838).startedAt, 'start date is stamped on the first episode');
  assert.equal(entryOf(user, 140960), undefined, 'the first cour is not touched');
  assert.equal((await readQueue(env, key)).length, 0, 'queue is empty once AniList confirmed');
  assert.equal((await readHistory(env, key))[0].title, 'SPY x FAMILY Cour 2');
});

await test('the same request arriving twice is queued once', async () => {
  const { key } = await install();
  await play(key, 'tt13706018:1:15');
  assert.equal((await play(key, 'tt13706018:1:15')).reason, 'duplicate-request');
  assert.equal((await readQueue(env, key)).length, 1);
});

await test('an earlier episode never lowers progress and leaves no log noise', async () => {
  const { key, user } = await install();
  await play(key, 'tt13706018:1:16'); await sync();              // Cour 2 episode 4
  const saves = anilist.saves.length;
  await play(key, 'tt13706018:1:14'); await sync();              // Cour 2 episode 2
  assert.equal(anilist.saves.length, saves);
  assert.equal(entryOf(user, 142838).progress, 4);
  assert.equal((await readHistory(env, key)).length, 1, 'only the real update is logged');
  assert.equal((await readQueue(env, key)).length, 0);
});

await test('the last episode completes the entry, and a completed entry is not reopened', async () => {
  const { key, user } = await install();
  await play(key, 'tt13706018:1:25'); await sync();
  const entry = entryOf(user, 142838);
  assert.equal(entry.status, 'COMPLETED');
  assert.equal(entry.progress, 13);
  assert.ok(entry.completedAt);

  const saves = anilist.saves.length;
  await play(key, 'tt13706018:1:20'); await sync();
  assert.equal(anilist.saves.length, saves);
  assert.equal((await readHistory(env, key))[0].reason, 'already-completed');
});

await test('absolute numbering: One Piece S21E5 is episode 895', async () => {
  const { key, user } = await install();
  await play(key, 'tt0388629:21:5'); await sync();
  assert.equal(entryOf(user, 21).progress, 895);
  assert.equal(entryOf(user, 21).status, 'CURRENT');
});

await test('past the end of an entry: Attack on Titan S4E30 follows the sequel links', async () => {
  const { key, user } = await install();
  await play(key, 'tt2560140:4:30'); await sync();
  assert.equal(entryOf(user, 162314)?.status, 'COMPLETED', 'lands on Final Chapters Special 2');
  assert.equal(entryOf(user, 131681), undefined);
});

await test('a film is completed in one step, but only 20 minutes after it starts', async () => {
  const { key, user } = await install();
  await play(key, 'tt0347149', 'movie');   // waiting time for episodes: none
  const queued = (await readQueue(env, key))[0];
  assert.ok(queued.dueAt - queued.at >= 20 * 60000, 'a film waits even when episodes do not');
  await sync();
  assert.equal(entryOf(user, 431), undefined, 'nothing is written before then');

  await makeDue(key); await sync();
  assert.equal(entryOf(user, 431)?.status, 'COMPLETED');
});

await test('a Kitsu id maps straight to its AniList entry', async () => {
  const { key, user } = await install();
  await play(key, 'kitsu:46474:3'); await sync();                // Frieren
  assert.equal(entryOf(user, 154587)?.progress, 3);
});

await test('something that is not anime is ignored without a trace', async () => {
  const { key } = await install();
  const out = await play(key, 'tt0903747:1:1');                  // Breaking Bad
  assert.equal(out.queued, false);
  assert.equal((await readQueue(env, key)).length, 0);
  assert.equal((await readHistory(env, key)).length, 0);
});

await test('"only shows on my list" leaves a new show alone', async () => {
  const { key, user } = await install();
  await play(key, 'tt22248376:1:1', 'series', { delayMinutes: 0, onlyListed: true }); await sync();
  assert.equal(entryOf(user, 154587), undefined);
  assert.equal((await readHistory(env, key))[0].reason, 'not-on-list');
});

await test('AniList unreachable: the play stays queued and a later pass writes it', async () => {
  const { key, user } = await install();
  await play(key, 'tt22248376:1:4');
  anilist.rateLimited = 5;
  await sync();
  anilist.rateLimited = 0;
  assert.equal(entryOf(user, 154587), undefined);
  const [queued] = await readQueue(env, key);
  assert.equal(queued.tries, 1);
  assert.ok(queued.dueAt > Date.now(), 'the retry is scheduled for later');

  await sync();
  assert.equal(entryOf(user, 154587), undefined, 'not retried before its time');
  await makeDue(key);
  await sync();
  assert.equal(entryOf(user, 154587)?.progress, 4);
  assert.equal((await readQueue(env, key)).length, 0);
});

await test('waiting time: a wrong episode followed by the right one counts only the right one', async () => {
  const { key, user } = await install();
  const wait = { delayMinutes: 5, onlyListed: false };
  await play(key, 'tt22248376:1:7', 'series', wait);             // opened by mistake
  await play(key, 'tt22248376:1:6', 'series', wait);             // the one actually watched
  const queue = await readQueue(env, key);
  assert.equal(queue.length, 1, 'one queued play per show');
  assert.equal(queue[0].videoId, 'tt22248376:1:6');

  await sync();
  assert.equal(entryOf(user, 154587), undefined, 'nothing is written during the wait');
  await makeDue(key);
  await sync();
  assert.equal(entryOf(user, 154587)?.progress, 6);
});

await test('a newer play that arrives while the sync job is working is not lost', async () => {
  const { key, user } = await install();
  await play(key, 'tt22248376:1:10');
  // Between the job taking the work and reporting back, the next episode starts.
  beforeReport = async () => { await play(key, 'tt22248376:1:11'); };
  await sync();
  assert.equal(entryOf(user, 154587)?.progress, 10);
  const queue = await readQueue(env, key);
  assert.equal(queue.length, 1, 'the newer play is still queued');
  assert.equal(queue[0].videoId, 'tt22248376:1:11');
  await sync();
  assert.equal(entryOf(user, 154587)?.progress, 11);
});

await test('expired AniList login is reported, not retried forever', async () => {
  const { key, user } = await install();
  anilist.badTokens.add('token-' + user);
  await play(key, 'tt22248376:1:9'); await sync();
  assert.equal((await readQueue(env, key)).length, 0);
  assert.equal((await readHistory(env, key))[0].reason, 'anilist-login-expired');
  assert.equal((await users.getUser(key)).loginExpired, true);
});

console.log('\nlists');

await test('a new login is checked with AniList, then its lists are fetched and stored', async () => {
  const { key, user } = await install({ verified: false });
  anilist.entries.set(`${user}:154587`, { status: 'CURRENT', progress: 5, updatedAt: 100 });
  anilist.entries.set(`${user}:21`, { status: 'PLANNING', progress: 0, updatedAt: 50 });
  assert.equal(await readLists(env, key), null, 'nothing stored before the first sync');

  await sync();
  assert.equal((await users.getUser(key)).verified, true);
  assert.equal((await getAccount(env, key)).verified, 1);
  const record = await readLists(env, key);
  const watching = metasForCatalog(record, 'Watching');
  assert.deepEqual(watching.map(m => m.id), ['tt22248376']);
  assert.match(watching[0].description, /Watched 5\/28 · Next: S1 E6/);
  assert.deepEqual(metasForCatalog(record, 'Planning').map(m => m.id), ['tt0388629']);
});

await test('seasons of one show share a row, and the row is the one to watch next', async () => {
  const item = (id, title, episodes, progress, status, updatedAt) =>
    ({ id, title, format: 'TV', episodes, progress, status, updatedAt, genres: [] });
  const list = (name, status, entries, custom = false) => ({ name, status, custom, entries });

  // Both planned, the later season added last: the row is still the first season.
  const planned = { lists: [list('Planning', 'PLANNING', [
    item(11741, 'Fate/Zero Season 2', 12, 0, 'PLANNING', 200),
    item(10087, 'Fate/Zero', 13, 0, 'PLANNING', 100),
  ])] };
  const rows = metasForCatalog(planned, 'Planning');
  assert.deepEqual(rows.map(m => m.name), ['Fate/Zero']);
  assert.match(rows[0].description, /^13 episodes\nAlso on this list: Fate\/Zero Season 2/);

  // First part finished: the row moves on to the second.
  const mixed = { lists: [list('Spy', null, [
    item(140960, 'SPY x FAMILY', 12, 12, 'COMPLETED', 300),
    item(142838, 'SPY x FAMILY Cour 2', 13, 0, 'PLANNING', 100),
  ], true)] };
  const row = metasForCatalog(mixed, 'Spy')[0];
  assert.equal(row.name, 'SPY x FAMILY Cour 2');
  assert.match(row.description, /Starts at S1 E13\nAlso on this list: SPY x FAMILY/);
});

await test('a login AniList rejects is removed', async () => {
  const { key, user } = await install({ verified: false });
  anilist.badTokens.add('token-' + user);
  await sync();
  assert.equal(await users.getUser(key), null);
  assert.equal(await getAccount(env, key), null);
});

await test('unchanged lists are not stored again; a tracked episode shows up in the list', async () => {
  const { key, user } = await install({ verified: false });
  anilist.entries.set(`${user}:154587`, { status: 'CURRENT', progress: 5, updatedAt: 100 });
  await sync();
  const db = await database(env);

  await db.prepare('UPDATE accounts SET refresh_wanted = 1 WHERE install_key = ?').bind(key).run();
  const writes = env.USER_TOKENS.writes;
  const fetches = anilist.listFetches;
  await sync();
  assert.equal(anilist.listFetches, fetches + 1, 'AniList was asked');
  assert.equal(env.USER_TOKENS.writes, writes, 'but nothing changed, so nothing was stored');
  assert.equal((await getAccount(env, key)).refresh_wanted, 0);

  await play(key, 'tt22248376:1:6'); await sync();
  const row = metasForCatalog(await readLists(env, key), 'Watching')[0];
  assert.match(row.description, /Watched 6\/28/);
});

await test('lists that are in use are refreshed once they are 10 minutes old, idle ones are left alone', async () => {
  const { key, user } = await install({ verified: false });
  anilist.entries.set(`${user}:21`, { status: 'CURRENT', progress: 1, updatedAt: 1 });
  await sync();
  const db = await database(env);
  const fetches = anilist.listFetches;

  await sync();
  assert.equal(anilist.listFetches, fetches, 'fresh lists are not fetched again');

  const elevenMinutesAgo = Date.now() - 11 * 60000;
  await db.prepare('UPDATE accounts SET lists_at = ? WHERE install_key = ?').bind(elevenMinutesAgo, key).run();
  await sync();
  assert.equal(anilist.listFetches, fetches, 'old lists nobody is looking at are left alone');

  await db.prepare('UPDATE accounts SET lists_requested_at = ? WHERE install_key = ?').bind(Date.now(), key).run();
  await sync();
  assert.equal(anilist.listFetches, fetches + 1, 'old lists that are being shown are refreshed');
});

console.log('\nstarting the sync job on demand');

await test('a run that arrives before an episode is due stays until it has been written', async () => {
  const { key, user } = await install();
  await play(key, 'tt22248376:1:3', 'series', { delayMinutes: 5, onlyListed: false });

  // The run was started the moment the episode began: nothing is due yet.
  const early = await sync();
  assert.equal(early.plays, 0);
  assert.ok(early.waitMs > 4 * 60000 && early.waitMs <= 5 * 60000, 'the pass says how long until the play is due');
  assert.equal(entryOf(user, 154587), undefined);

  // Time passing, without the waiting: each sleep moves the queue that much closer.
  const db = await database(env);
  const slept = [];
  const sleep = async ms => {
    slept.push(ms);
    await db.prepare('UPDATE plays SET due_at = due_at - ?').bind(ms).run();
  };
  const total = await runUntilIdle({ addonUrl: 'https://addon.test', secret: 's', fetchImpl: workerEndpoint, sleep });

  assert.equal(entryOf(user, 154587).progress, 3, 'written once it came due');
  assert.equal(total.updated, 1);
  assert.equal((await readQueue(env, key)).length, 0);
  assert.ok(slept.every(ms => ms <= 20000), 'it looks again at least every 20 seconds');
  assert.ok(slept.reduce((a, b) => a + b, 0) >= 4 * 60000, 'and waited the episode out');
});

await test('a run does not wait for a retry that is further off than it may last', async () => {
  const { key } = await install();
  await play(key, 'tt22248376:1:4', 'series', { delayMinutes: 5, onlyListed: false });
  const slept = [];
  const total = await runUntilIdle({
    addonUrl: 'https://addon.test', secret: 's', fetchImpl: workerEndpoint,
    maxMs: 2 * 60000, sleep: async ms => { slept.push(ms); },
  });
  assert.equal(total.passes, 1);
  assert.deepEqual(slept, []);
  await makeDue(key); await sync();   // leave the queue clean for the next test
});

await test('the worker asks GitHub to start the job, once, and remembers how it went', async () => {
  const calls = [];
  const github = status => async (url, init) => { calls.push({ url, init }); return new Response(null, { status }); };
  const gh = { ...env, GITHUB_REPO: 'someone/addon', GITHUB_DISPATCH_TOKEN: 'ghp_test', GITHUB_REF: 'personal' };

  assert.deepEqual(await requestSyncRun(env, { fetchImpl: github(204) }), { sent: false, reason: 'not-configured' });
  assert.equal(calls.length, 0, 'without a token nothing is sent');

  const first = await requestSyncRun(gh, { fetchImpl: github(204) });
  assert.equal(first.sent, true);
  assert.equal(calls[0].url, 'https://api.github.com/repos/someone/addon/actions/workflows/anilist-sync.yml/dispatches');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_test');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ref: 'personal' });
  assert.equal((await readDispatch(env)).status, 'ok');

  const again = await requestSyncRun(gh, { fetchImpl: github(204) });
  assert.deepEqual(again, { sent: false, reason: 'asked-moments-ago' });
  assert.equal(calls.length, 1, 'a second request right behind the first is not sent');

  const refused = await requestSyncRun(gh, { minGapMs: 0, fetchImpl: github(401) });
  assert.equal(refused.sent, false);
  assert.equal((await readDispatch(env)).status, 'GitHub answered 401', 'an expired token is visible, not silent');
});

console.log('\nby hand, and the New Episodes row');

await test('a count set by hand is written, can go down, and completes or reopens a show', async () => {
  const { key, user } = await install();
  anilist.entries.set(`${user}:140960`, { status: 'CURRENT', progress: 5, updatedAt: 1 });
  const set = async target => { await queueAdjustment(env, key, 140960, target); return sync(); };

  await set(6);
  assert.equal(entryOf(user, 140960).progress, 6);
  assert.equal((await readHistory(env, key))[0].result, 'set');

  await set(4);
  assert.equal(entryOf(user, 140960).progress, 4, 'unlike a play, a press can lower the count');
  assert.equal(entryOf(user, 140960).status, 'CURRENT');

  await set(12);
  assert.equal(entryOf(user, 140960).status, 'COMPLETED', 'reaching the last episode completes it');

  await set(11);
  assert.equal(entryOf(user, 140960).status, 'CURRENT', 'coming back down reopens it');
  assert.equal(entryOf(user, 140960).progress, 11);
  assert.equal((await readAdjustments(env, key)).length, 0, 'nothing is left waiting');
});

await test('two presses for one show leave only the newer; a press never goes past the last episode', async () => {
  const { key, user } = await install();
  anilist.entries.set(`${user}:140960`, { status: 'CURRENT', progress: 2, updatedAt: 1 });
  await queueAdjustment(env, key, 140960, 3);
  await queueAdjustment(env, key, 140960, 4);
  assert.equal((await readAdjustments(env, key)).length, 1);
  await sync();
  assert.equal(entryOf(user, 140960).progress, 4);

  const media = { id: 1, episodes: 12, title: { english: 'Show' }, mediaListEntry: { progress: 11, status: 'CURRENT' } };
  assert.equal(planSetProgress(media, 99).variables.progress, 12);
  assert.equal(planSetProgress(media, 11).action, 'skip');
  assert.equal(planSetProgress({ ...media, mediaListEntry: { progress: 3, status: 'PAUSED' } }, 4).variables.status, 'PAUSED', 'a paused show stays paused');
});

await test('back to 0 by hand returns a show to Planning with no start date; a rewatch stays where it is', async () => {
  const { key, user } = await install({ verified: false });
  anilist.entries.set(`${user}:154587`, { status: 'PLANNING', progress: 0, updatedAt: 100 });
  anilist.entries.set(`${user}:21`, { status: 'CURRENT', progress: 5, updatedAt: 50 });
  await sync();

  // Started by mistake: the play moves it to Watching and stamps a start date.
  await play(key, 'tt22248376:1:1'); await sync();
  assert.equal(entryOf(user, 154587).status, 'CURRENT');
  assert.ok(entryOf(user, 154587).startedAt.year);

  await queueAdjustment(env, key, 154587, 0); await sync();
  assert.deepEqual({ status: entryOf(user, 154587).status, progress: entryOf(user, 154587).progress }, { status: 'PLANNING', progress: 0 });
  assert.equal(entryOf(user, 154587).startedAt.year, null, 'the start date goes with it');
  const event = (await readHistory(env, key))[0];
  assert.deepEqual({ result: event.result, status: event.status }, { result: 'set', status: 'PLANNING' });
  const record = await readLists(env, key);
  assert.ok(!watchingEntries(record).some(w => w.id === 154587), 'it is off the by-hand list at once');
  assert.ok(metasForCatalog(record, 'Planning').some(m => m.id === 'tt22248376'), 'and back in the Planning row');
  assert.ok(!metasForCatalog(record, 'Watching').some(m => m.id === 'tt22248376'));

  // Already standing at 0 in Watching: minus still sends it back.
  anilist.entries.set(`${user}:140960`, { status: 'CURRENT', progress: 0, updatedAt: 1, startedAt: { year: 2026, month: 11, day: 29 } });
  await queueAdjustment(env, key, 140960, 0); await sync();
  assert.equal(entryOf(user, 140960).status, 'PLANNING');
  assert.equal(entryOf(user, 140960).startedAt.year, null);

  // Starting it for real later stamps a fresh start date.
  await play(key, 'tt22248376:1:2'); await sync();
  assert.deepEqual({ status: entryOf(user, 154587).status, progress: entryOf(user, 154587).progress }, { status: 'CURRENT', progress: 2 });
  assert.ok(entryOf(user, 154587).startedAt.year);

  const media = entry => ({ id: 1, episodes: 12, title: { english: 'Show' }, mediaListEntry: entry });
  assert.equal(planSetProgress(media({ progress: 1, status: 'REPEATING' }), 0).variables.status, 'REPEATING', 'a rewatch restarts, it does not leave');
  assert.equal(planSetProgress(media({ progress: 0, status: 'REPEATING' }), 0).action, 'skip');
  assert.equal(planSetProgress(media({ progress: 2, status: 'PAUSED' }), 0).variables.status, 'PAUSED');
  assert.equal(planSetProgress(media({ progress: 0, status: 'PLANNING' }), 0).action, 'skip');
  assert.equal(planSetProgress(media({ progress: 1, status: 'CURRENT' }), 0).variables.startedAt, undefined, 'no start date, nothing to clear');
  const reopened = planSetProgress(media({ progress: 12, status: 'COMPLETED' }), 0).variables;
  assert.deepEqual({ status: reopened.status, done: reopened.completedAt.year }, { status: 'PLANNING', done: null });
  assert.equal(planSetProgress(media({ progress: 0, status: 'CURRENT' }), 1).variables.status, 'CURRENT', 'plus on a show at 0 is an ordinary count');

  const flags = watchingEntries({ lists: [{ status: 'CURRENT', entries: [
    { id: 1, title: 'A', status: 'CURRENT', progress: 0, updatedAt: 2 },
    { id: 2, title: 'B', status: 'REPEATING', progress: 0, updatedAt: 1 },
  ] }] }).map(w => w.rewatching);
  assert.deepEqual(flags, [false, true], 'the page is told which shows are rewatches');
});

await test('AniList unreachable: a count set by hand waits and is written by a later pass', async () => {
  const { key, user } = await install();
  anilist.entries.set(`${user}:140960`, { status: 'CURRENT', progress: 1, updatedAt: 1 });
  await queueAdjustment(env, key, 140960, 2);
  anilist.rateLimited = 50;
  await sync();
  anilist.rateLimited = 0;
  assert.equal(entryOf(user, 140960).progress, 1);
  const waiting = await readAdjustments(env, key);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].tries, 1);

  const db = await database(env);
  await db.prepare('UPDATE adjustments SET due_at = ? WHERE install_key = ?').bind(Date.now() - 1000, key).run();
  await sync();
  assert.equal(entryOf(user, 140960).progress, 2);
  assert.equal((await readAdjustments(env, key)).length, 0);
});

await test('the New Episodes row holds only watched shows with an aired episode unseen', async () => {
  const item = (id, title, extra) => ({ id, title, format: 'TV', genres: [], updatedAt: id, status: 'CURRENT', progress: 0, episodes: 12, airing: false, next: null, ...extra });
  const record = { lists: [
    { name: 'Watching', status: 'CURRENT', custom: false, entries: [
      // Four different shows: two parts of one show would share a row.
      item(140960, 'Behind on a finished show', { progress: 5 }),
      item(21, 'Caught up on a running show', { progress: 3, airing: true, next: 4, episodes: null }),
      item(154587, 'Behind on a running show', { progress: 1, airing: true, next: 4, episodes: 28 }),
      item(110277, 'Running, next episode unknown', { progress: 2, airing: true, next: null, episodes: null }),
    ] },
    { name: 'Planning', status: 'PLANNING', custom: false, entries: [item(431, 'Not started', { status: 'PLANNING', format: 'MOVIE' })] },
  ] };
  const names = metasForCatalog(record, 'New_Episodes').map(m => m.name).sort();
  assert.deepEqual(names, ['Behind on a finished show', 'Behind on a running show']);
  const offered = describeLists(record).map(l => l.name);
  assert.deepEqual(offered.slice(0, 2), ['Watching', NEW_EPISODES]);
  assert.equal(describeLists(record).find(l => l.name === NEW_EPISODES).count, 2);
  assert.deepEqual(watchingEntries(record).map(w => w.id).sort((a, b) => a - b), [21, 110277, 140960, 154587]);
});

console.log('\nthe addon\'s own rows');

await test('film rows: newest first, one per franchise, shorts and unreleased left out', async () => {
  const film = (id, title, date, extra = {}) => ({ id, title, format: 'MOVIE', date, year: Number(date.slice(0, 4)), status: 'FINISHED', score: 80, pop: 50000, min: 100, genres: ['Action'], ...extra });
  const films = [
    film(1, 'Demon Slayer: Kimetsu no Yaiba - Mt. Natagumo Arc', '2020-06-01', { score: 87, pop: 90000 }),
    film(2, 'Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train', '2020-10-16', { score: 86, pop: 230000 }),
    film(3, 'Demon Slayer: Kimetsu no Yaiba - Infinity Castle', '2025-09-12', { score: 88, pop: 80000 }),
    film(4, 'Your Name.', '2016-08-26', { score: 83, pop: 410000, genres: ['Romance'] }),
    film(5, 'A fine film few have seen', '2019-01-01', { score: 95, pop: 200 }),
    film(6, 'A short', '2026-05-01', { min: 25, score: 90, pop: 150000 }),
    film(7, 'Out last week', '2026-11-20', { pop: 1000 }),
    film(8, 'Out last month', '2026-10-16', { pop: 9000 }),
    film(9, 'Next month', '2026-12-11', { status: 'NOT_YET_RELEASED' }),
    film(10, 'Some time next year', '2027-01-01', { status: 'NOT_YET_RELEASED', date: null, year: 2027 }),
    film(11, 'Early next year', '2027-02-01', { status: 'NOT_YET_RELEASED' }),
  ];
  const now = new Date(Date.UTC(2026, 10, 29));
  const names = list => list.map(f => f.title);

  assert.equal(Rows.franchiseKey('Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train'), 'demon slayer');
  assert.equal(Rows.franchiseKey('One Piece Film: Red'), Rows.franchiseKey('One Piece: Stampede'));
  assert.equal(Rows.franchiseKey('Re:ZERO -Starting Life in Another World- Memory Snow'), 're zero');

  assert.deepEqual(names(Rows.newFilms(films, now)),
    ['Out last week', 'Out last month', 'Demon Slayer: Kimetsu no Yaiba - Infinity Castle'], 'by release day, no shorts, nothing old');

  const popular = names(Rows.popularFilms(films));
  assert.deepEqual(popular.slice(0, 2), ['Your Name.', 'Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train']);
  assert.equal(popular.filter(n => n.startsWith('Demon Slayer')).length, 1, 'a franchise appears once');
  assert.ok(!popular.includes('A short') && !popular.includes('Next month'));

  const top = names(Rows.topRatedFilms(films));
  assert.equal(top[0], 'Demon Slayer: Kimetsu no Yaiba - Infinity Castle', 'the best-rated film of a franchise stands for it');
  assert.ok(!top.includes('A fine film few have seen'), 'a rating from a handful of people does not rank');
  assert.deepEqual(names(Rows.topRatedFilms(films, 'Romance (1)')), ['Your Name.'], 'a genre filter, as the app sends it back');

  assert.deepEqual(names(Rows.upcomingFilms(films, now)), ['Next month', 'Early next year', 'Some time next year'], 'a film with a day comes before one with only a year');
});

await test('series rows: this season, what is airing, and rated shows people have seen', async () => {
  const show = (id, title, extra = {}) => ({ id, title, format: 'TV', status: 'FINISHED', score: 80, pop: 50000, trending: 0, min: 24, episodes: 12, genres: ['Action'], season: 'FALL', seasonYear: 2026, year: 2026, ...extra });
  const now = new Date(Date.UTC(2026, 10, 29));
  const soon = Math.floor(now.getTime() / 1000);
  const series = [
    show(1, 'Airing, popular', { status: 'RELEASING', pop: 90000, trending: 500, next: 9, nextAt: soon + 5 * 86400 }),
    show(2, 'Airing, next episode today', { status: 'RELEASING', pop: 30000, trending: 900, next: 9, nextAt: soon + 3600 }),
    show(3, 'Last season, loved', { season: 'SUMMER', score: 91, pop: 200000 }),
    show(4, 'Loved by a few', { season: 'SUMMER', score: 97, pop: 800 }),
    show(5, 'Next season', { status: 'NOT_YET_RELEASED', season: 'WINTER', seasonYear: 2027, year: 2027 }),
    show(6, 'A daily short', { status: 'RELEASING', min: 3, pop: 5000, trending: 50, next: 300, nextAt: soon + 60 }),
    show(7, 'Comedy this season', { genres: ['Comedy'], pop: 60000 }),
  ];
  const names = list => list.map(e => e.title);

  assert.deepEqual(Rows.seasonOf(now), { season: 'FALL', year: 2026 });
  assert.equal(Rows.seasonLabel(Rows.shiftSeason(Rows.seasonOf(now), 1)), '2027 - Winter');

  assert.deepEqual(names(Rows.seasonSeries(series, null, now)), ['Airing, popular', 'Comedy this season', 'Airing, next episode today', 'A daily short']);
  assert.deepEqual(names(Rows.seasonSeries(series, 'Upcoming (1)', now)), ['Next season']);
  assert.deepEqual(names(Rows.seasonSeries(series, '2026 - Summer (2)', now)), ['Last season, loved', 'Loved by a few']);

  assert.deepEqual(names(Rows.airingSeries(series, null, now)), ['Airing, popular', 'Airing, next episode today', 'A daily short']);
  assert.deepEqual(names(Rows.airingSeries(series, Rows.AIRING_SOONEST, now)), ['Airing, next episode today', 'Airing, popular'], 'soonest first, without the daily shorts');

  assert.deepEqual(names(Rows.topRatedSeries(series)).slice(0, 1), ['Last season, loved']);
  assert.ok(!names(Rows.topRatedSeries(series)).includes('Loved by a few'));
  assert.deepEqual(names(Rows.topRatedSeries(series, 'Comedy')), ['Comedy this season']);
  assert.deepEqual(names(Rows.trendingSeries(series)), ['Airing, next episode today', 'Airing, popular']);
});

await test('cards: seasons of one show share a card, named after the show in ranked rows', async () => {
  const e = (id, title, extra = {}) => ({ id, title, format: 'TV', status: 'FINISHED', score: 85, pop: 100000, episodes: 12, genres: [], image: 'https://img/' + id, ...extra });
  const first = e(140960, 'SPY x FAMILY');
  const second = e(142838, 'SPY x FAMILY Cour 2', { episodes: 13 });
  const byId = new Map([[first.id, first], [second.id, second]]);

  const ranked = Rows.rowMetas([second, first], { byId, showTitle: true });
  assert.equal(ranked.length, 1, 'both open tt13706018');
  assert.equal(ranked[0].id, 'tt13706018');
  assert.equal(ranked[0].name, 'SPY x FAMILY', 'a ranked row names the show, not the cour that ranked');

  const seasonal = Rows.rowMetas([second], { byId });
  assert.equal(seasonal[0].name, 'SPY x FAMILY Cour 2', 'a season row names the season');
  assert.match(seasonal[0].description, /Starts at S1 E13/);

  const unknown = Rows.rowMetas([e(999999901, 'Too new for the id map')], { byId });
  assert.equal(unknown[0].id, 'anilist:999999901', 'a show the id map does not know yet still gets a card');
});

console.log('\nfilm ids');

await test('a film is matched to its IMDb title only when title, year and position leave no doubt', async () => {
  const hit = (imdb, name, year, queries = 1, top = false, known = false) => ({ imdb, name, year, queries, top, known });

  // Same title, a year that fits.
  const dunk = { title: 'THE FIRST SLAM DUNK', alt: [], year: 2022 };
  assert.equal(pickFilm(dunk, [hit('tt15242330', 'The First Slam Dunk', 2022, 3, true)]).imdb, 'tt15242330');

  // Parts of one series in the same year: the words decide.
  const part1 = { title: 'PSYCHO-PASS: Sinners of the System 1 - Crime and Punishment', alt: [], year: 2019 };
  const parts = [
    hit('tt11078522', 'Psycho-Pass: Sinners of the System Case.3 on the Other Side of Love and Hate', 2019, 2),
    hit('tt10443844', 'Psycho-Pass: Sinners of the System Case.1 Crime and Punishment', 2019, 2, true),
  ];
  assert.equal(pickFilm(part1, parts).imdb, 'tt10443844');

  // A romaji title against an English one: no shared words, so only a result
  // that led the list for more than one of our titles is believed.
  const paradise = { title: 'Rakuen Tsuihou: Kokoro no Resonance', alt: ['楽園追放 心のレゾナンス'], year: 2026 };
  const led = [hit('tt31068334', 'Liberated from Paradise', 2026, 3, true), hit('tt51311212', 'Liberated from Paradise: Resonance of the Heart', 2026, 1)];
  assert.deepEqual(pickFilm(paradise, led).imdb, 'tt31068334');
  assert.equal(pickFilm(paradise, [hit('tt31068334', 'Liberated from Paradise', 2026, 1, true), hit('tt51311212', 'Something Else', 2026, 1)]), null, 'seen once is not enough');

  // The wrong year is never the film, however good the title.
  const next = { title: 'GIRLS BAND CRY THE MOVIE', alt: [], year: 2027 };
  assert.equal(pickFilm(next, [hit('tt39388288', 'Girls Band Cry The Movie: Hey, Our Future', 2025, 2, true)]), null);

  // No year on our side (an unannounced date): only the very same title counts.
  const part2 = { title: 'Made in Abyss: Mezameru Shinpi Part 2', alt: [], year: null };
  assert.equal(pickFilm(part2, [hit('tt38864557', 'Made in Abyss: Awakening Mystery', 2026, 2, true)]), null);
  assert.equal(pickFilm({ title: 'KILLTUBE', alt: [], year: null }, [hit('tt38263809', 'Killtube', null, 1, true)]).imdb, 'tt38263809');

  // Two IMDb titles with our exact name: the one the search prefers, or neither.
  const letter = { title: 'Your Letter', alt: [], year: 2025 };
  assert.equal(pickFilm(letter, [hit('tt38266673', 'Your Letter', 2024, 3, true), hit('tt33384384', 'Your Letter', 2024, 1)]).imdb, 'tt38266673');
  assert.equal(pickFilm(letter, [hit('tt38266673', 'Your Letter', 2024, 2, true), hit('tt33384384', 'Your Letter', 2024, 2)]), null);

  // An id database that links this very entry wins over a better-looking title.
  assert.equal(pickFilm(dunk, [hit('tt1', 'The First Slam Dunk', 2022, 3, true), hit('tt2', 'Slam Dunk the Movie', 2022, 0, false, true)]).imdb, 'tt2');

  // One IMDb title cannot be two films.
  assert.deepEqual(dropShared([{ id: 1, imdb: 'tt9' }, { id: 2, imdb: 'tt9' }, { id: 3, imdb: 'tt8' }]).map(f => f.id), [3]);
});

await test('the page behind a match is checked: a film, the right length, and animation when the title is weak', async () => {
  const page = extra => ({ type: 'movie', year: 2025, minutes: 118, genres: ['Animation', 'Comedy'], ...extra });
  const nobody = { title: 'Nobody', year: 2025, min: 118 };
  const same = { imdb: 'tt36733027', why: 'same title' };
  assert.equal(pageFits(nobody, same, page()), true);
  assert.equal(pageFits(nobody, same, page({ genres: ['Action', 'Thriller'] })), false, 'a one-word title needs the page to be animation');
  assert.equal(pageFits(nobody, same, page({ minutes: 92 })), false, 'the running time has to fit');
  assert.equal(pageFits(nobody, same, page({ type: 'series' })), false);
  assert.equal(pageFits(nobody, same, page({ genres: [], minutes: null })), false, 'nothing to go on');
  assert.equal(pageFits(nobody, same, page({ genres: [] })), true, 'no genres yet, but exactly as long');

  // A puppet show AniList lists: IMDb does not call it animation, the link is enough.
  const puppets = { title: 'Thunderbolt Fantasy Sword Seekers -The Finale-', year: 2025, min: 90 };
  assert.equal(pageFits(puppets, { why: 'linked' }, page({ minutes: 90, genres: ['Action', 'Fantasy'] })), true);
  assert.equal(pageFits(puppets, { why: 'leading result' }, page({ minutes: 90, genres: ['Action', 'Fantasy'] })), false);
});

await test('a film given an id opens by its IMDb id, and a play of that id finds the AniList entry again', async () => {
  const found = JSON.parse(readFileSync(new URL('../../data/film-ids.json', import.meta.url), 'utf8')).found;
  const ids = Object.keys(found).map(Number);
  assert.ok(ids.length > 50, 'the lookup file has films in it');
  let checked = 0;
  for (const id of ids) {
    const card = stremioIdForAnilist(id, 'MOVIE');
    if (card.id !== found[id].imdb) continue;      // the id table's own source has since learned another id
    assert.equal(card.type, 'movie');
    assert.ok(findByImdb(card.id).some(e => e.anilist === id), `tt id of ${id} leads back to it`);
    checked++;
  }
  assert.ok(checked > ids.length * 0.9, 'nearly every looked-up film is in the id table');
});

await test('a film with no IMDb id still gets a trailer, a date and a length on the page the addon builds', async () => {
  // Known only to AniList: the page comes from what the rows file stores.
  const film = { id: 99900001, format: 'MOVIE', title: 'A Film Next Year', year: 2027, date: '2027-03-05', min: 104, score: 77,
    genres: ['Drama'], image: 'https://img.example/p.jpg', banner: null, description: 'Not out yet.', yt: 'abc123XYZ_0' };
  const lists = { lists: [{ entries: [{ id: 99900001, title: 'A Film Next Year', format: 'MOVIE', progress: 0, genres: ['Drama'] }] }, { entries: [film] }] };
  const page = await buildFallbackMeta('anilist:99900001', { record: lists, fetchImpl: async () => { throw new Error('no network needed'); } });
  assert.equal(page.type, 'movie');
  assert.deepEqual(page.trailers, [{ source: 'abc123XYZ_0', type: 'Trailer' }], 'the trailer comes from the rows file even when the user\'s list has the film too');
  assert.equal(page.trailerStreams[0].ytId, 'abc123XYZ_0');
  assert.deepEqual({ year: page.releaseInfo, length: page.runtime, day: page.released.slice(0, 10) }, { year: '2027', length: '104 min', day: '2027-03-05' });

  // Known to Kitsu: its trailer and date are used, AniList fills the gaps.
  const parsed = parseMetaId('kitsu:51146');
  const kitsu = async () => new Response(JSON.stringify({ data: { attributes: {
    subtype: 'movie', canonicalTitle: 'Kitsu Title', startDate: '2026-12-25', youtubeVideoId: 'kitsuTrailer1', totalLength: 0, episodeLength: null,
  } } }));
  const stored = parsed.anilist ? { lists: [{ entries: [{ ...film, id: parsed.anilist, yt: 'ignoredWhenKitsuHasOne' }] }] } : null;
  const fromKitsu = await buildFallbackMeta('kitsu:51146', { record: stored, fetchImpl: kitsu });
  assert.equal(fromKitsu.trailers[0].source, 'kitsuTrailer1');
  assert.equal(fromKitsu.released.slice(0, 10), '2026-12-25');
  if (stored) assert.equal(fromKitsu.runtime, '104 min', 'the length Kitsu does not know comes from AniList');

  // Kitsu's "some time in 2027" is a year, not a day.
  const vague = async () => new Response(JSON.stringify({ data: { attributes: { subtype: 'movie', canonicalTitle: 'Later', startDate: '2027-12-31', status: 'unreleased' } } }));
  const later = await buildFallbackMeta('kitsu:51146', { record: null, fetchImpl: vague });
  assert.deepEqual({ year: later.releaseInfo, day: later.released }, { year: '2027', day: undefined });
});

console.log('\ntrailers');

await test('AniList\'s trailer fills in where the apps\' own source has none: on cards and on IMDb pages', async () => {
  // The seasons behind one IMDb id: the newest season's trailer is the one shown.
  const seasons = [
    { id: 1, yt: 'firstSeason', date: '2022-04-09', year: 2022 },
    { id: 2, yt: 'thirdSeason', date: '2026-10-03', year: 2026 },
    { id: 3, yt: null, date: '2027-01-01', year: 2027 },
  ];
  assert.equal(trailerOf(seasons), 'thirdSeason');
  assert.equal(trailerOf([{ id: 3, yt: null }]), null);
  assert.equal(trailerOf(undefined), null);

  // Cards: only those with no trailer of their own, and only when AniList has one.
  const cards = [
    { id: 'tt1', name: 'New show' },
    { id: 'tt2', name: 'Has its own', trailerStreams: [{ title: 'x', ytId: 'own' }] },
    { id: 'tt3', name: 'AniList has none' },
  ];
  const out = withCardTrailers(cards, id => (id === 'tt3' ? null : 'fromAniList'));
  assert.deepEqual(out[0].trailerStreams, [{ title: 'New show', ytId: 'fromAniList' }]);
  assert.deepEqual(out[0].trailers, [{ source: 'fromAniList', type: 'Trailer' }]);
  assert.equal(out[1].trailerStreams[0].ytId, 'own');
  assert.equal(out[2].trailerStreams, undefined);
  assert.equal(cards[0].trailerStreams, undefined, 'the cards handed in are not changed');

  // Pages: Cinemeta's page, untouched except for the trailer it lacks.
  const cinemeta = page => async url => {
    assert.match(url, /v3-cinemeta\.strem\.io\/meta\/series\/tt43650323\.json$/);
    return new Response(JSON.stringify({ meta: page }));
  };
  const bare = { id: 'tt43650323', type: 'series', name: "I'm Dating a Dark Summoner", videos: [{ id: 'tt43650323:1:1' }], cast: ['A'] };
  const page = await cinemetaPageWithTrailer('tt43650323', 'series', seasons, { fetchImpl: cinemeta(bare) });
  assert.equal(page.trailerStreams[0].ytId, 'thirdSeason');
  assert.deepEqual({ videos: page.videos.length, cast: page.cast }, { videos: 1, cast: ['A'] }, 'everything Cinemeta said is kept');

  // Nothing to add: the app is left to ask Cinemeta itself.
  const withOwn = { ...bare, trailers: [{ source: 'cinemetaHasOne', type: 'Trailer' }] };
  assert.equal(await cinemetaPageWithTrailer('tt43650323', 'series', seasons, { fetchImpl: cinemeta(withOwn) }), null);
  assert.equal(await cinemetaPageWithTrailer('tt43650323', 'series', [{ id: 9, yt: null }], { fetchImpl: async () => { throw new Error('must not be asked'); } }), null);
  assert.equal(await cinemetaPageWithTrailer('tt43650323', 'series', seasons, { fetchImpl: async () => new Response('nope', { status: 404 }) }), null);
  assert.equal(await cinemetaPageWithTrailer('tt43650323', 'series', seasons, { fetchImpl: async () => { throw new Error('down'); } }), null);

  // The three answers the addon chooses between for an IMDb id.
  assert.deepEqual(Object.keys((await cinemetaLookup('tt43650323', 'series', seasons, { fetchImpl: cinemeta(bare) })).page).includes('trailerStreams'), true);
  assert.deepEqual(await cinemetaLookup('tt43650323', 'series', seasons, { fetchImpl: cinemeta(withOwn) }), { exists: true, page: null }, 'Cinemeta has it all: stay out of the way');
  assert.deepEqual(await cinemetaLookup('tt43650323', 'series', null, { fetchImpl: cinemeta(bare) }), { exists: true, page: null }, 'no AniList trailer either: still Cinemeta\'s page');
  assert.deepEqual(await cinemetaLookup('tt43650323', 'series', seasons, { fetchImpl: async () => new Response('nope', { status: 404 }) }), { exists: false, page: null }, 'Cinemeta has no page: the addon may build one');
});

console.log('\nposters');

await test('posters with titles: only cards whose IMDb id has one change, the rest keep their cover', async () => {
  const cards = [
    { id: 'tt11645760', name: 'Digimon Adventure:', poster: 'https://anilist.example/digimon.jpg' },
    { id: 'tt99999999', name: 'No poster there', poster: 'https://anilist.example/none.jpg' },
    { id: 'kitsu:48547', name: 'Not out yet', poster: 'https://anilist.example/later.jpg' },
    { id: 'tt0388629:21', name: 'ONE PIECE', poster: 'https://anilist.example/op.jpg' },
  ];
  const titled = new Set([11645760, 388629]);
  const out = withTitledPosters(cards, titled);
  assert.equal(out[0].poster, 'https://images.metahub.space/poster/medium/tt11645760/img');
  assert.equal(out[1].poster, 'https://anilist.example/none.jpg', 'an id with no titled poster would be a broken image');
  assert.equal(out[2].poster, 'https://anilist.example/later.jpg', 'no IMDb id, no titled poster');
  assert.equal(out[3].poster, 'https://images.metahub.space/poster/medium/tt0388629/img', 'a season hint on the id is not part of the poster address');
  assert.equal(cards[0].poster, 'https://anilist.example/digimon.jpg', 'the cards handed in are not changed');
  assert.deepEqual(withTitledPosters(cards, new Set()), cards, 'nothing known, nothing changes');
  assert.equal(imdbNumber('anilist:5'), null);
  assert.equal(titledPosterUrl('tt0388629:21'), 'https://images.metahub.space/poster/medium/tt0388629/img');

  // What an install can save: one switch, off unless it says true.
  assert.deepEqual(cleanPrefs({ titledPosters: true, somethingElse: 1 }), { titledPosters: true });
  assert.deepEqual(cleanPrefs({ titledPosters: 'yes' }), { titledPosters: false });
  assert.deepEqual(prefsOf(null), { titledPosters: false });
  assert.deepEqual(prefsOf({ anilistUser: 'x', prefs: { titledPosters: true } }), { titledPosters: true });
});

await test('the daily check: a poster that exists is listed, a missing one is not, an unanswered check keeps yesterday\'s answer', async () => {
  const asked = [];
  const host = async (url, init) => {
    asked.push(init.method + ' ' + url.split('/').at(-2));
    if (url.includes('tt0000001')) return new Response(null, { status: 200 });
    if (url.includes('tt0000002')) return new Response(null, { status: 404 });
    if (url.includes('tt0000003')) return new Response(null, { status: 503 });
    throw new Error('network down');
  };
  const found = await findTitledPosters(['tt0000001', 'tt0000002', 'tt0000003', 'tt0000004', 'tt0000005', 'tt0000001', 'kitsu:9'], {
    fetchImpl: host, previous: new Set([3, 5]), workers: 2,
  });
  assert.deepEqual(found, [1, 3, 5], '1 exists; 3 and 5 could not be checked and were listed before; 2 is gone; 4 was never known');
  assert.equal(asked.length, 5, 'each id is asked once, and only IMDb ids');
  assert.ok(asked.every(a => a.startsWith('HEAD ')), 'only the headers are fetched, not the images');
});

await test('a show on the user\'s list that no row has: its poster is looked up once and remembered', async () => {
  const kv = new FakeKV();
  let asked = 0;
  const host = async url => {
    asked++;
    if (url.includes('tt0000011')) return new Response(null, { status: 200 });   // an older show, has a poster
    if (url.includes('tt0000012')) return new Response(null, { status: 404 });   // has none
    throw new Error('network down');                                              // tt0000013: no answer
  };
  const cards = [
    { id: 'tt0000010', poster: 'a' },   // already known from the rows build
    { id: 'tt0000011', poster: 'b' },
    { id: 'tt0000012', poster: 'c' },
    { id: 'tt0000013', poster: 'd' },
    { id: 'kitsu:5', poster: 'e' },
  ];
  const known = new Set([10]);
  const day = 20000 * 86400000;

  const first = await titledForCards(kv, cards, known, { fetchImpl: host, now: day });
  assert.deepEqual([...first].sort((a, b) => a - b), [10, 11]);
  assert.equal(asked, 3, 'only the three ids nothing was known about are asked');
  assert.deepEqual(withTitledPosters(cards, first).map(c => c.poster.startsWith('https://images.metahub.space')), [true, true, false, false, false]);

  // Next time: 11 is remembered as there, 12 as missing; only the unanswered one is asked again.
  const second = await titledForCards(kv, cards, known, { fetchImpl: host, now: day + 3600000 });
  assert.deepEqual([...second].sort((a, b) => a - b), [10, 11]);
  assert.equal(asked, 4);

  // A week on, the missing one gets another look: a poster may have been added since.
  await titledForCards(kv, cards, known, { fetchImpl: host, now: day + 8 * 86400000 });
  assert.equal(asked, 6);

  // Nothing new to learn costs nothing: no storage read, no outside call.
  const reads = kv.map.size;
  assert.equal(await titledForCards(kv, [{ id: 'tt0000010' }], known, { fetchImpl: host }), known);
  assert.equal(kv.map.size, reads);
});

await test('cards carry what the highlighted card shows: the title as artwork, length, status, date, country', async () => {
  // The logo: only for an IMDb id known to have one, and never over a card's own.
  const cards = [{ id: 'tt39394153', name: 'Firefly Wedding' }, { id: 'tt2', name: 'No logo there' }, { id: 'tt3', name: 'Own', logo: 'https://own.example/l.png' }, { id: 'kitsu:1', name: 'No IMDb id' }];
  const out = withLogos(cards, new Set([39394153, 3]));
  assert.equal(out[0].logo, 'https://images.metahub.space/logo/medium/tt39394153/img');
  assert.equal(out[1].logo, undefined);
  assert.equal(out[2].logo, 'https://own.example/l.png');
  assert.equal(out[3].logo, undefined);

  // The daily check and the list lookup ask the logo address, and keep their own memory.
  const asked = [];
  const host = async url => { asked.push(url); return new Response(null, { status: url.includes('tt0000021') ? 200 : 404 }); };
  assert.deepEqual(await findLogos(['tt0000021', 'tt0000022'], { fetchImpl: host }), [21]);
  assert.ok(asked.every(u => u.includes('/logo/medium/')));
  const kv = new FakeKV();
  const learned = await logosForCards(kv, [{ id: 'tt0000021' }], new Set(), { fetchImpl: host });
  assert.deepEqual([...learned], [21]);
  assert.ok(kv.map.has('logos:extra') && !kv.map.has('posters:extra'), 'logos and posters are remembered separately');

  // The backdrop: the wide art for the IMDb id replaces AniList's thin banner where one exists.
  const wide = withBackdrops([{ id: 'tt39394153', background: 'https://anilist.example/banner.jpg' }, { id: 'tt2', background: 'https://anilist.example/b2.jpg' }], new Set([39394153]));
  assert.equal(wide[0].background, 'https://images.metahub.space/background/medium/tt39394153/img');
  assert.equal(wide[1].background, 'https://anilist.example/b2.jpg', 'no backdrop known: the banner stays');
  assert.deepEqual(await findBackdrops(['tt0000021', 'tt0000022'], { fetchImpl: host }), [21]);
  await backdropsForCards(kv, [{ id: 'tt0000021' }], new Set(), { fetchImpl: host });
  assert.ok(kv.map.has('backdrops:extra'));
  assert.ok(asked.some(u => u.includes('/background/medium/')));

  // The details, from AniList, in the words the apps expect.
  const entry = extra => ({ id: 987654321, format: 'TV', title: 'A Show', genres: ['Drama'], year: 2026, date: '2026-10-05', min: 23, country: 'JP', status: 'RELEASING', score: 76, image: 'p', ...extra });
  const [airing] = Rows.rowMetas([entry()]);
  assert.deepEqual({ runtime: airing.runtime, status: airing.status, released: airing.released, country: airing.country },
    { runtime: '23 min', status: 'Continuing', released: '2026-10-05T00:00:00.000Z', country: 'Japan' });
  assert.equal(Rows.rowMetas([entry({ id: 987654322, status: 'FINISHED' })])[0].status, 'Ended');
  assert.equal(Rows.rowMetas([entry({ id: 987654323, status: 'NOT_YET_RELEASED', date: null, min: null })])[0].status, 'Planned');
  const [film] = Rows.rowMetas([entry({ id: 987654324, format: 'MOVIE', status: 'FINISHED', min: 104 })]);
  assert.deepEqual({ type: film.type, status: film.status, runtime: film.runtime }, { type: 'movie', status: 'Released', runtime: '104 min' });
  assert.equal(Rows.rowMetas([entry({ id: 987654325, date: null, min: null, country: null })])[0].runtime, undefined, 'nothing is made up when AniList does not know');
});

await test('a logo too dark to read gets a lighter copy; one drawn to be read is left alone', async () => {
  // A small canvas to draw test logos on: rectangles of one colour.
  const W = 60, H = 20;
  const canvas = () => new Uint8Array(W * H * 4);
  const fill = (px, x0, y0, x1, y1, [r, g, b, a = 255]) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const o = (y * W + x) * 4; px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = a; }
  };
  const at = (px, x, y) => [...px.slice((y * W + x) * 4, (y * W + x) * 4 + 4)];

  // Black lettering made for a white poster: every letter is lifted to near-white.
  const black = canvas();
  fill(black, 2, 2, 12, 18, [20, 20, 22]);
  fill(black, 20, 2, 30, 18, [20, 20, 22]);
  const lifted = lightenLogo(black, W, H).pixels;
  assert.ok(lifted, 'a copy is made');
  assert.ok(luminance(...at(lifted, 5, 5).slice(0, 3)) > 0.7, 'the letter is now light');
  assert.equal(at(lifted, 5, 5)[3], 255, 'its shape is untouched');
  assert.deepEqual(at(lifted, 15, 5), [0, 0, 0, 0], 'the empty space stays empty');

  // Half dark words, half gold (Madoka Magica): only the dark words change.
  const mixed = canvas();
  fill(mixed, 2, 2, 20, 18, [60, 60, 60]);
  fill(mixed, 30, 2, 58, 18, [212, 175, 55]);
  const half = lightenLogo(mixed, W, H).pixels;
  assert.ok(luminance(...at(half, 5, 5).slice(0, 3)) > 0.7);
  assert.deepEqual(at(half, 40, 5), [212, 175, 55, 255], 'the gold is as it was');

  // White letters on a black plate, or with a black outline: the dark is
  // there to set the letters off. Nothing is changed.
  const plate = canvas();
  fill(plate, 2, 2, 58, 18, [0, 0, 0]);
  fill(plate, 10, 6, 50, 14, [255, 255, 255]);
  assert.equal(lightenLogo(plate, W, H).pixels, null);

  // A vivid red is low in luminance but reads fine on black: left alone.
  const red = canvas();
  fill(red, 2, 2, 58, 18, [200, 20, 25]);
  assert.equal(lightenLogo(red, W, H).pixels, null);

  // A light logo with one small dark mark: not worth a copy.
  const mark = canvas();
  fill(mark, 2, 2, 50, 18, [240, 240, 240]);
  fill(mark, 54, 8, 56, 10, [10, 10, 10]);
  assert.equal(lightenLogo(mark, W, H).pixels, null);

  // Half the dim area sits in a part that cannot be lifted (a dark letter with
  // a light flower on it): the logo is left whole rather than half changed.
  const partial = canvas();
  fill(partial, 2, 2, 20, 18, [30, 30, 30]);
  fill(partial, 30, 2, 58, 18, [30, 30, 30]);
  fill(partial, 34, 6, 42, 12, [255, 200, 220]);
  assert.equal(lightenLogo(partial, W, H).pixels, null);

  // The colours: black and grey go near-white, a dark colour keeps its hue,
  // and a near-black with a tint counts as black.
  assert.ok(liftedColour(0, 0, 0).every(v => v >= 225));
  assert.ok(liftedColour(21, 4, 4).every(v => v >= 220), 'a tinted near-black has no usable hue');
  const [r, g, b] = liftedColour(90, 10, 20);
  assert.ok(r > 220 && r > g + 60 && r > b + 60, 'a dark red becomes a bright red');
  assert.ok(luminance(...liftedColour(10, 20, 110)) >= 0.2, 'a dark blue is brought up until it reads');

  // The cards and the page: the copy where there is one, the original otherwise.
  const cards = withLogos([{ id: 'tt14523706' }, { id: 'tt39394153' }, { id: 'tt3', logo: 'https://own.example/l.png' }], new Set([14523706, 39394153, 3]), new Set([14523706, 3]), 2);
  assert.equal(cards[0].logo, lightLogoUrl(14523706, 2));
  assert.match(cards[0].logo, /\/data\/logos\/tt14523706\.png\?v=2$/);
  assert.equal(cards[1].logo, 'https://images.metahub.space/logo/medium/tt39394153/img');
  assert.equal(cards[2].logo, 'https://own.example/l.png', "a card's own logo is never replaced");
  assert.equal(lightLogoUrl(388629), lightLogoUrl(388629, 1));
  assert.match(lightLogoUrl(388629), /tt0388629\.png/, 'short numbers are padded like IMDb ids');

  const cinemeta = async () => new Response(JSON.stringify({ meta: { id: 'tt14523706', name: 'Madoka', logo: 'https://live.metahub.space/logo/medium/tt14523706/img', trailers: [{ source: 'abc', type: 'Trailer' }] } }));
  const plain = await cinemetaLookup('tt14523706', 'movie', [], { fetchImpl: cinemeta });
  assert.deepEqual(plain, { exists: true, page: null }, 'nothing to add: the app uses Cinemeta itself');
  const swapped = await cinemetaLookup('tt14523706', 'movie', [], { fetchImpl: cinemeta, logo: lightLogoUrl(14523706) });
  assert.equal(swapped.page.logo, lightLogoUrl(14523706), 'the page shows the lighter copy too');
  assert.equal(swapped.page.trailers.length, 1, "and keeps Cinemeta's own trailer");
});

console.log('\nsettings page');

await test('the settings page script parses, as the browser receives it', async () => {
  // The page lives in a template string inside the worker. Twice a slip in
  // it went unnoticed because nothing ever ran it: a stray call that left
  // the login buttons dead, and a brace too many. This reads the page the
  // way a browser gets it and compiles its script without running it.
  const source = readFileSync(fileURLToPath(new URL('../worker-github.js', import.meta.url)), 'utf8');
  const start = source.indexOf('const CONFIGURE_HTML = `') + 'const CONFIGURE_HTML = `'.length;
  const end = source.indexOf('`;', start);
  assert.ok(start > 100 && end > start, 'the page template was found');
  const html = new Function('return `' + source.slice(start, end) + '`')();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length >= 1 && scripts.join('').length > 10000, 'the page has its script');
  for (const script of scripts) new Function(script);   // throws on a syntax error
  // A single backslash in the template is dropped before the browser sees
  // it: /\s+/ would arrive as /s+/ and replace the letter s.
  assert.ok(!/replace\(\/s\+\/g/.test(html), 'no whitespace pattern lost its backslash');
});

console.log('\nlogin reminder');

await test('a card appears two weeks before the AniList login runs out, and stays once it has', async () => {
  const DAY = 86400000;
  const now = Date.UTC(2027, 10, 1);
  // A login token carries its end date in its middle part, like AniList's.
  const tokenUntil = at => 'x.' + btoa(JSON.stringify({ sub: '1', exp: Math.floor(at / 1000) })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_') + '.y';
  const card = (user) => loginNotice(user, { origin: 'https://addon.test', now });

  assert.equal(tokenExpiry(tokenUntil(now + 5 * DAY)), now + 5 * DAY);
  assert.equal(tokenExpiry('not-a-token'), null);

  assert.equal(card({ anilistToken: tokenUntil(now + 200 * DAY) }), null, 'a fresh login shows nothing');
  assert.equal(card({ anilistToken: tokenUntil(now + 15 * DAY) }), null);
  assert.equal(card(null), null, 'no login, no card');
  assert.equal(card({ anilistToken: 'not-a-token' }), null, 'a login with no end date is left alone');

  const soon = card({ anilistToken: tokenUntil(now + 9 * DAY) });
  assert.equal(soon.id, NOTICE_ID);
  assert.equal(soon.name, 'AniList login expires in 9 days');
  assert.match(soon.description, /https:\/\/addon\.test\/configure/);
  assert.equal(card({ anilistToken: tokenUntil(now + DAY / 2) }).name, 'AniList login expires tomorrow');

  assert.equal(card({ anilistToken: tokenUntil(now - DAY) }).name, 'AniList login expired');
  // AniList can end a login early (revoked): the sync job flags that.
  assert.equal(card({ anilistToken: tokenUntil(now + 200 * DAY), loginExpired: true }).name, 'AniList login expired');
});

console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`);
