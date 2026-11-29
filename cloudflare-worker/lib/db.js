/**
 * The addon's small database (Cloudflare D1): which installs exist, the queue
 * of plays waiting to be written to AniList, and the activity log.
 *
 * These live in a database rather than in KV because the worker and the sync
 * job both change them, from different places, at the same time. KV would
 * let one side overwrite the other's change for up to a minute; here every
 * change is a single statement that either happened or did not.
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounts (
     install_key TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL,
     verified INTEGER NOT NULL DEFAULT 0,
     lists_at INTEGER NOT NULL DEFAULT 0,
     lists_hash TEXT NOT NULL DEFAULT '',
     lists_requested_at INTEGER NOT NULL DEFAULT 0,
     refresh_wanted INTEGER NOT NULL DEFAULT 1
   )`,
  `CREATE TABLE IF NOT EXISTS plays (
     install_key TEXT NOT NULL,
     slot TEXT NOT NULL,
     video_id TEXT NOT NULL,
     type TEXT NOT NULL,
     candidate TEXT NOT NULL,
     only_listed INTEGER NOT NULL DEFAULT 0,
     at INTEGER NOT NULL,
     due_at INTEGER NOT NULL,
     tries INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     PRIMARY KEY (install_key, slot)
   )`,
  `CREATE TABLE IF NOT EXISTS history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     install_key TEXT NOT NULL,
     at INTEGER NOT NULL,
     event TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS history_by_key ON history (install_key, at)`,
  `CREATE TABLE IF NOT EXISTS agent (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     last_seen INTEGER NOT NULL
   )`,
  // Progress set by hand on the settings page, waiting to be written (lib/adjust.js).
  `CREATE TABLE IF NOT EXISTS adjustments (
     install_key TEXT NOT NULL,
     media_id INTEGER NOT NULL,
     target INTEGER NOT NULL,
     at INTEGER NOT NULL,
     due_at INTEGER NOT NULL,
     tries INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     PRIMARY KEY (install_key, media_id)
   )`,
  // The last time the worker asked the sync job's host to run it (lib/dispatch.js).
  `CREATE TABLE IF NOT EXISTS dispatch (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     at INTEGER NOT NULL,
     status TEXT NOT NULL
   )`,
];

const prepared = new WeakSet();

/** The database with its tables in place, or null when none is bound. */
export async function database(env) {
  const db = env?.DB;
  if (!db) return null;
  if (!prepared.has(db)) {
    await db.batch(SCHEMA.map(sql => db.prepare(sql)));
    prepared.add(db);
  }
  return db;
}

export async function addAccount(env, installKey) {
  const db = await database(env);
  if (!db) return;
  await db.prepare(
    `INSERT INTO accounts (install_key, created_at, verified, refresh_wanted) VALUES (?, ?, 0, 1)
     ON CONFLICT(install_key) DO UPDATE SET verified = 0, refresh_wanted = 1`
  ).bind(installKey, Date.now()).run();
}

export async function removeAccount(env, installKey) {
  const db = await database(env);
  if (!db) return;
  await db.batch([
    db.prepare('DELETE FROM accounts WHERE install_key = ?').bind(installKey),
    db.prepare('DELETE FROM plays WHERE install_key = ?').bind(installKey),
    db.prepare('DELETE FROM adjustments WHERE install_key = ?').bind(installKey),
    db.prepare('DELETE FROM history WHERE install_key = ?').bind(installKey),
  ]);
}

export async function getAccount(env, installKey) {
  const db = await database(env);
  if (!db) return null;
  return db.prepare('SELECT * FROM accounts WHERE install_key = ?').bind(installKey).first();
}

/** Ask the sync job to fetch this install's lists on its next pass. */
export async function wantRefresh(env, installKey) {
  const db = await database(env);
  if (!db) return;
  await db.prepare('UPDATE accounts SET refresh_wanted = 1 WHERE install_key = ?').bind(installKey).run();
}

const lastNoted = new Map();

/**
 * Remember that a client just asked for a list row, so the sync job keeps
 * this install's lists fresh. Written at most once every five minutes.
 */
export async function noteListsRequested(env, installKey) {
  const now = Date.now();
  if (now - (lastNoted.get(installKey) || 0) < 300000) return;
  lastNoted.set(installKey, now);
  const db = await database(env);
  if (!db) return;
  await db.prepare('UPDATE accounts SET lists_requested_at = ? WHERE install_key = ?').bind(now, installKey).run();
}

export async function touchAgent(env) {
  const db = await database(env);
  if (!db) return;
  await db.prepare(
    'INSERT INTO agent (id, last_seen) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen'
  ).bind(Date.now()).run();
}

export async function agentLastSeen(env) {
  const db = await database(env);
  if (!db) return null;
  const row = await db.prepare('SELECT last_seen FROM agent WHERE id = 1').first();
  return row?.last_seen || null;
}

/**
 * Take the turn to ask for a sync run. False when another request did so
 * less than `minGapMs` ago: one statement, so two requests arriving together
 * cannot both win.
 */
export async function claimDispatch(env, minGapMs, now = Date.now()) {
  const db = await database(env);
  if (!db) return false;
  const result = await db.prepare(
    `INSERT INTO dispatch (id, at, status) VALUES (1, ?1, 'sending')
     ON CONFLICT(id) DO UPDATE SET at = excluded.at, status = 'sending' WHERE dispatch.at <= ?1 - ?2`
  ).bind(now, minGapMs).run();
  return (result?.meta?.changes || 0) > 0;
}

export async function noteDispatchResult(env, status) {
  const db = await database(env);
  if (!db) return;
  await db.prepare('UPDATE dispatch SET status = ? WHERE id = 1').bind(String(status).slice(0, 120)).run();
}

/** { at, status } of the last request for a sync run, or null. */
export async function readDispatch(env) {
  const db = await database(env);
  if (!db) return null;
  return db.prepare('SELECT at, status FROM dispatch WHERE id = 1').first();
}

export async function addHistory(env, installKey, event, keep = 40) {
  const db = await database(env);
  if (!db) return;
  await db.batch([
    db.prepare('INSERT INTO history (install_key, at, event) VALUES (?, ?, ?)')
      .bind(installKey, Date.now(), JSON.stringify(event)),
    db.prepare(
      `DELETE FROM history WHERE install_key = ?1 AND id NOT IN
         (SELECT id FROM history WHERE install_key = ?1 ORDER BY id DESC LIMIT ?2)`
    ).bind(installKey, keep),
  ]);
}

export async function readHistory(env, installKey, limit = 15) {
  const db = await database(env);
  if (!db) return [];
  const { results } = await db.prepare(
    'SELECT at, event FROM history WHERE install_key = ? ORDER BY id DESC LIMIT ?'
  ).bind(installKey, limit).all();
  return (results || []).map(row => ({ at: row.at, ...JSON.parse(row.event) }));
}
