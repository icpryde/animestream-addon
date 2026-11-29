/**
 * In-memory stand-ins for the worker's storage, for offline tests.
 * FakeD1 runs real SQL through Node's built-in SQLite, so the queries in
 * lib/db.js and lib/tracker.js are exercised as written.
 */

import { DatabaseSync } from 'node:sqlite';

export class FakeKV {
  constructor() { this.map = new Map(); this.writes = 0; }
  async get(key, type) {
    const value = this.map.get(key);
    if (value == null) return null;
    return type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) { this.writes++; this.map.set(key, value); }
  async delete(key) { this.map.delete(key); }
}

class Statement {
  constructor(sql, query, args = []) { this.sql = sql; this.query = query; this.args = args; }
  bind(...args) { return new Statement(this.sql, this.query, args); }
  // D1 lets one numbered parameter (?1) be used twice; node:sqlite wants named ones for that.
  prepared() {
    if (!/\?\d/.test(this.query)) return { stmt: this.sql.prepare(this.query), args: this.args };
    const named = {};
    this.args.forEach((value, i) => { named['p' + (i + 1)] = value; });
    return { stmt: this.sql.prepare(this.query.replace(/\?(\d+)/g, ':p$1')), args: [named] };
  }
  async run() {
    const { stmt, args } = this.prepared();
    const info = stmt.run(...args);
    return { success: true, meta: { changes: Number(info.changes) } };
  }
  async all() {
    const { stmt, args } = this.prepared();
    return { results: stmt.all(...args).map(row => ({ ...row })) };
  }
  async first() {
    const { stmt, args } = this.prepared();
    const row = stmt.get(...args);
    return row ? { ...row } : null;
  }
}

export class FakeD1 {
  constructor() { this.sql = new DatabaseSync(':memory:'); this.writes = 0; }
  prepare(query) { return new Statement(this.sql, query); }
  async batch(statements) {
    const out = [];
    for (const s of statements) out.push(await s.run());
    return out;
  }
}
