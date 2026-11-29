#!/usr/bin/env node
/**
 * Find the IMDb id of films the id table does not know.
 *
 * Why: Stremio and Nuvio build their full page (cast, trailers, more like
 * this, comments) from an IMDb id. The table from Fribb/anime-lists knows
 * the IMDb id of about two films in three. The others reach the apps with a
 * Kitsu or AniList id and get the bare page this addon can build itself:
 * most new and upcoming films, and many recap films.
 *
 * For every film in data/rows.json that has no IMDb id in the table:
 *   1. Wikidata, which links AniList and MyAnimeList ids to IMDb ids
 *   2. Cinemeta's title search (Stremio's own catalog of IMDb titles), with
 *      the film's English, romaji and Japanese titles
 * and scripts/film-match.mjs decides whether a result is the same film:
 * title, year and running time have to fit. Every answer is then checked
 * against Cinemeta's page for that id.
 *
 * Output: data/film-ids.json
 *   found   { "<anilist id>": { imdb, mal, title, name, why, at } }
 *   missed  { "<anilist id>": "YYYY-MM-DD" }   looked for, not found; tried again later
 *   fixed   { "<anilist id>": "tt123" | null } set by hand; wins over everything,
 *                                              null means "never give this film an id"
 * scripts/build-anime-map.js adds these to the id table, which is what the
 * rows, the list rows and the tracking all read.
 *
 * Usage: node scripts/find-film-ids.mjs [--dry] [--all] [--why]
 *   --dry   print what would change, write nothing
 *   --all   look again for films that were missed recently
 *   --why   also print the films left without an id, and what the search returned
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickFilm, pageFits, dropShared, parseYear, parseMinutes } from './film-match.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROWS_PATH = path.join(ROOT, 'data', 'rows.json');
const MAP_PATH = path.join(ROOT, 'cloudflare-worker', 'lib', 'anime-map.json');
const OUT_PATH = path.join(ROOT, 'data', 'film-ids.json');

const CINEMETA = 'https://v3-cinemeta.strem.io';
const WIKIDATA = 'https://query.wikidata.org/sparql';
const AGENT = 'anilist-reading-steiner/2 (personal Stremio addon; film id lookup)';
const PAUSE_MS = 120;
const WORKERS = 3;

const DRY = process.argv.includes('--dry');
const ALL = process.argv.includes('--all');
const WHY = process.argv.includes('--why');   // also print the films that were left alone, and what was found for them
const today = new Date().toISOString().slice(0, 10);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getJson(url, options = {}, tries = 3) {
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { ...options, headers: { 'User-Agent': AGENT, ...(options.headers || {}) } });
      if (res.status === 404) return null;
      if (res.ok) return await res.json();
      if (res.status !== 429 && res.status < 500) return null;
    } catch { /* try again */ }
    await sleep(1500 * attempt);
  }
  return undefined; // could not be reached: not the same as "no such title"
}

/** AniList id and MyAnimeList id -> the IMDb ids Wikidata links them to. */
async function loadWikidata() {
  const query = 'SELECT ?anilist ?mal ?imdb WHERE { ?item wdt:P345 ?imdb . { ?item wdt:P8729 ?anilist } UNION { ?item wdt:P4086 ?mal } }';
  const data = await getJson(`${WIKIDATA}?query=${encodeURIComponent(query)}`, { headers: { Accept: 'application/sparql-results+json' } }, 2);
  const byAnilist = new Map();
  const byMal = new Map();
  const add = (map, key, imdb) => {
    if (!Number.isInteger(key)) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(imdb);
  };
  for (const row of data?.results?.bindings || []) {
    const imdb = row.imdb?.value;
    if (!/^tt\d+$/.test(imdb || '')) continue;
    if (row.anilist) add(byAnilist, parseInt(row.anilist.value, 10), imdb);
    if (row.mal) add(byMal, parseInt(row.mal.value, 10), imdb);
  }
  return { byAnilist, byMal, ok: !!data };
}

async function searchCinemeta(title) {
  const data = await getJson(`${CINEMETA}/catalog/movie/top/search=${encodeURIComponent(title)}.json`);
  if (data === undefined) return undefined;
  return (data?.metas || []).slice(0, 8)
    .filter(m => /^tt\d+$/.test(m.id || ''))
    .map(m => ({ imdb: m.id, name: m.name, year: parseYear(m.releaseInfo ?? m.year) }));
}

const pages = new Map();
async function cinemetaPage(imdb) {
  if (pages.has(imdb)) return pages.get(imdb);
  const data = await getJson(`${CINEMETA}/meta/movie/${imdb}.json`);
  const meta = data === undefined ? undefined : (data?.meta?.name ? data.meta : null);
  pages.set(imdb, meta);
  return meta;
}

/** A film may be looked for again a week later while it is new, a month later otherwise. */
function dueAgain(film, missedOn) {
  if (ALL || !missedOn) return true;
  const days = (Date.parse(today) - Date.parse(missedOn)) / 86400000;
  const recent = film.status === 'NOT_YET_RELEASED' || !film.year || film.year >= new Date().getUTCFullYear() - 1;
  return days >= (recent ? 7 : 28);
}

async function findOne(film, wikidata, usedImdb) {
  const candidates = new Map();
  const note = (imdb, extra) => {
    const c = candidates.get(imdb) || { imdb, name: '', year: null, queries: 0, top: false, known: false };
    candidates.set(imdb, Object.assign(c, extra(c)));
  };

  const linked = new Set([...(wikidata.byAnilist.get(film.id) || []), ...(film.mal ? wikidata.byMal.get(film.mal) || [] : [])]);
  if (linked.size === 1) {
    const imdb = [...linked][0];
    const page = await cinemetaPage(imdb);
    await sleep(PAUSE_MS);
    if (page) note(imdb, () => ({ name: page.name, year: parseYear(page.releaseInfo ?? page.year), known: true }));
  }

  let unreachable = false;
  const titles = [...new Set([film.title, ...(film.alt || []).slice(0, 3)].filter(t => t && t.length >= 2))].slice(0, 4);
  for (const title of titles) {
    const results = await searchCinemeta(title);
    await sleep(PAUSE_MS);
    if (results === undefined) { unreachable = true; continue; }
    results.forEach((r, i) => note(r.imdb, c => ({
      name: c.name || r.name, year: c.year || r.year, queries: c.queries + 1, top: c.top || i === 0,
    })));
  }

  const usable = [...candidates.values()].filter(c => !usedImdb.has(c.imdb));
  const pick = pickFilm(film, usable);
  if (WHY && !pick) {
    console.log(`  ? ${film.id} ${film.title} (${film.year || 'no year'}, ${film.min || '?'} min, ${film.status})`);
    for (const c of [...candidates.values()].slice(0, 5)) {
      console.log(`      ${c.imdb} ${c.name} (${c.year || '?'}) searches ${c.queries}${c.top ? ' top' : ''}${usedImdb.has(c.imdb) ? ' TAKEN' : ''}`);
    }
  }
  if (!pick) return { unreachable };

  // The page the apps will open has to exist, be a film, and fit.
  const page = await cinemetaPage(pick.imdb);
  await sleep(PAUSE_MS);
  if (page === undefined) return { unreachable: true };
  // AniList gives the length of one part; a film released in parts has several.
  const minutes = film.min ? film.min * (film.episodes > 1 ? film.episodes : 1) : null;
  const fits = !!page && pageFits({ ...film, min: minutes }, pick, {
    type: page.type,
    year: parseYear(page.releaseInfo ?? page.year),
    minutes: parseMinutes(page.runtime),
    genres: page.genres || page.genre || [],
  });
  if (!fits) {
    if (WHY) console.log(`  x ${film.id} ${film.title}: ${pick.imdb} ${pick.name} (${pick.why}) did not pass the page check`);
    return {};
  }
  return { found: { imdb: pick.imdb, mal: film.mal || null, title: film.title, name: page.name, why: pick.why, at: today } };
}

async function main() {
  const films = JSON.parse(fs.readFileSync(ROWS_PATH, 'utf8')).films || [];
  const map = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8')).rows;
  const state = fs.existsSync(OUT_PATH) ? JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')) : {};
  const found = state.found || {};
  const missed = state.missed || {};
  const fixed = state.fixed || {};
  if (films.length < 300) throw new Error(`rows.json has only ${films.length} films; not looking anything up`);

  const mapImdb = new Map(map.map(row => [row[0], row[3]]));
  // IMDb ids that already belong to something. Ids this script found earlier
  // are in the table too, so they are told apart by their owner.
  const usedImdb = new Set();
  for (const row of map) {
    if (row[3] && found[row[0]]?.imdb !== 'tt' + String(row[3]).padStart(7, '0')) usedImdb.add('tt' + String(row[3]).padStart(7, '0'));
  }
  for (const [id, entry] of Object.entries(found)) usedImdb.add(entry.imdb);
  for (const imdb of Object.values(fixed)) if (imdb) usedImdb.add(imdb);

  const todo = films.filter(film =>
    film.format === 'MOVIE' && !(film.id in fixed) && !found[film.id] && !mapImdb.get(film.id) && dueAgain(film, missed[film.id]));
  const lacking = films.filter(film => !mapImdb.get(film.id) && !found[film.id] && !fixed[film.id]).length;
  console.log(`film ids: ${films.length} films in the rows, ${lacking} without an IMDb id, ${todo.length} to look up now`);
  if (todo.length === 0) return;

  const wikidata = await loadWikidata();
  console.log(`  Wikidata: ${wikidata.ok ? wikidata.byAnilist.size + ' AniList links' : 'not reachable, searching by title only'}`);

  const fresh = [];
  const nowMissed = [];
  let unreachable = 0;
  let next = 0;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < todo.length) {
      const film = todo[next++];
      const result = await findOne(film, wikidata, usedImdb);
      if (result.found) fresh.push({ id: film.id, ...result.found });
      else if (result.unreachable) unreachable++;   // not counted as a miss: try again next time
      else nowMissed.push(film);
    }
  }));

  const kept = dropShared(fresh);
  const keptIds = new Set(kept.map(f => f.id));
  for (const f of fresh) if (!keptIds.has(f.id)) nowMissed.push(todo.find(film => film.id === f.id));

  for (const f of kept.sort((a, b) => a.id - b.id)) {
    const { id, ...entry } = f;
    found[id] = entry;
    delete missed[id];
    console.log(`  + ${String(id).padEnd(7)} ${f.title.slice(0, 44).padEnd(44)} -> ${f.imdb} ${f.name.slice(0, 40)}  (${f.why})`);
  }
  for (const film of nowMissed) missed[film.id] = today;

  console.log(`  found ${kept.length}, not found ${nowMissed.length}${unreachable ? `, ${unreachable} skipped (a source did not answer)` : ''}`);
  if (DRY) { console.log('  --dry: nothing written'); return; }

  const sorted = obj => Object.fromEntries(Object.entries(obj).sort((a, b) => Number(a[0]) - Number(b[0])));
  fs.writeFileSync(OUT_PATH, JSON.stringify({ built: today, found: sorted(found), missed: sorted(missed), fixed: sorted(fixed) }, null, 1) + '\n');
  console.log(`  written: ${OUT_PATH} (${Object.keys(found).length} films with a found id)`);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
