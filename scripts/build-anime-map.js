#!/usr/bin/env node
/**
 * Build cloudflare-worker/lib/anime-map.json
 *
 * A compact table that links every AniList entry to the ids Stremio and Nuvio
 * use (IMDb show id + TVDB season + episode offset, or a Kitsu id). The worker
 * uses it in both directions:
 *   - list catalogs:  AniList entry  -> the id a Stremio client can open
 *   - tracking:       tt1234:3:2     -> the AniList entry + episode to update
 *
 * Source: Fribb/anime-lists (anime-list-full.json), which is rebuilt from the
 * Anime-Lists AniDB<->TVDB project and is updated every few days. AniList
 * lists every season as its own entry; this file is what says "season 3 of
 * this IMDb show is AniList entry 100166" and "the second cour starts 12
 * episodes into TVDB season 1".
 *
 * Films: the source knows the IMDb id of about two films in three. The
 * rest are filled in from data/film-ids.json, which scripts/find-film-ids.mjs
 * keeps (looked up by AniList id, then by title, year and running time).
 * An IMDb id is what makes Stremio and Nuvio show their full page.
 *
 * Usage: node scripts/build-anime-map.js [path/to/anime-list-full.json]
 *        (downloads the current list when no path is given)
 */

const fs = require('fs');
const path = require('path');

const SOURCE_URL = 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const OUT_PATH = path.join(__dirname, '..', 'cloudflare-worker', 'lib', 'anime-map.json');
const FILM_IDS_PATH = path.join(__dirname, '..', 'data', 'film-ids.json');

// Row layout (keep in sync with cloudflare-worker/lib/idmap.js):
//   [anilist, mal, kitsu, imdbNumber, tvdbSeason, tvdbOffset, typeCode]
// imdbNumber is the digits of the tt id (0 = none). tvdbSeason is -1 when the
// source has no season for the entry.
const TYPE_CODES = { TV: 0, MOVIE: 1, OVA: 2, ONA: 3, SPECIAL: 4 };
const OTHER_TYPE = 5;

function imdbNumber(value) {
  const first = Array.isArray(value) ? value[0] : value;
  const match = typeof first === 'string' ? first.match(/^tt(\d+)$/) : null;
  return match ? parseInt(match[1], 10) : 0;
}

function intOr(value, fallback) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

async function loadSource(localPath) {
  if (localPath) return JSON.parse(fs.readFileSync(localPath, 'utf8'));
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * Give films the IMDb ids that were looked up for them. The source wins where
 * it has an id of its own, and an IMDb id that already belongs to another
 * entry is never handed out twice.
 */
function addFilmIds(rows) {
  if (!fs.existsSync(FILM_IDS_PATH)) return 0;
  const state = JSON.parse(fs.readFileSync(FILM_IDS_PATH, 'utf8'));
  const wanted = new Map();
  for (const [id, entry] of Object.entries(state.found || {})) wanted.set(Number(id), { imdb: entry.imdb, mal: entry.mal });
  for (const [id, imdb] of Object.entries(state.fixed || {})) {
    if (imdb) wanted.set(Number(id), { imdb, mal: wanted.get(Number(id))?.mal });
    else wanted.delete(Number(id));
  }

  const byAnilist = new Map(rows.map(row => [row[0], row]));
  const taken = new Set(rows.filter(row => row[3]).map(row => row[3]));
  let added = 0;
  for (const [anilist, { imdb, mal }] of wanted) {
    const number = imdbNumber(imdb);
    if (!number || taken.has(number)) continue;
    const row = byAnilist.get(anilist);
    if (row && row[3]) continue;
    if (row) {
      // The lookup checked that this IMDb title is a film, whatever the
      // source filed the entry under.
      row[3] = number; row[4] = -1; row[5] = 0; row[6] = TYPE_CODES.MOVIE;
    } else {
      rows.push([anilist, intOr(mal, 0), 0, number, -1, 0, TYPE_CODES.MOVIE]);
    }
    taken.add(number);
    added++;
  }
  return added;
}

async function main() {
  const source = await loadSource(process.argv[2]);
  if (!Array.isArray(source) || source.length < 10000) {
    throw new Error(`Source list looks wrong (${Array.isArray(source) ? source.length : typeof source} entries)`);
  }

  // Later seasons are often listed with the show's TVDB id but no IMDb id.
  // A TVDB show has one IMDb id, so borrow it from a sibling entry. Movies
  // have their own IMDb ids and never inherit.
  const imdbByTvdb = new Map();
  for (const e of source) {
    const imdb = imdbNumber(e.imdb_id);
    const tvdb = intOr(e.tvdb_id, 0);
    if (!imdb || !tvdb || e.type === 'MOVIE') continue;
    if (!imdbByTvdb.has(tvdb)) imdbByTvdb.set(tvdb, new Set());
    imdbByTvdb.get(tvdb).add(imdb);
  }

  const rows = [];
  let inherited = 0;
  for (const e of source) {
    const anilist = intOr(e.anilist_id, 0);
    if (!anilist) continue;

    let imdb = imdbNumber(e.imdb_id);
    const tvdb = intOr(e.tvdb_id, 0);
    if (!imdb && tvdb && e.type !== 'MOVIE') {
      const candidates = imdbByTvdb.get(tvdb);
      if (candidates && candidates.size === 1) {
        imdb = [...candidates][0];
        inherited++;
      }
    }

    rows.push([
      anilist,
      intOr(e.mal_id, 0),
      intOr(e.kitsu_id, 0),
      imdb,
      e.season && e.season.tvdb != null ? intOr(e.season.tvdb, -1) : -1,
      e.episode_offset && e.episode_offset.tvdb != null ? intOr(e.episode_offset.tvdb, 0) : 0,
      TYPE_CODES[e.type] ?? OTHER_TYPE,
    ]);
  }

  const filmsAdded = addFilmIds(rows);

  rows.sort((a, b) => a[0] - b[0]);

  const out = {
    built: new Date().toISOString().slice(0, 10),
    source: 'Fribb/anime-lists',
    rows,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(out));

  const withImdb = rows.filter(r => r[3]).length;
  const withSeason = rows.filter(r => r[3] && r[4] >= 0).length;
  console.log(`anime-map: ${rows.length} AniList entries`);
  console.log(`  with an IMDb id:      ${withImdb} (${inherited} borrowed from a sibling season)`);
  console.log(`  films given an id:    ${filmsAdded} (from data/film-ids.json)`);
  console.log(`  with a TVDB season:   ${withSeason}`);
  console.log(`  with a Kitsu id:      ${rows.filter(r => r[2]).length}`);
  console.log(`  written: ${OUT_PATH} (${(fs.statSync(OUT_PATH).size / 1024).toFixed(0)} KB)`);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
