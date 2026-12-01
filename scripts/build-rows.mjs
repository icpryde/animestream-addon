#!/usr/bin/env node
/**
 * Build data/rows.json: everything the addon's own rows show, from AniList
 * (cloudflare-worker/lib/rows.js explains why and how the rows use it).
 *
 *   node scripts/build-rows.mjs
 *
 * Series passes:  trending, most watched, best rated, airing now, and the
 *                 seasons from three back to two ahead
 * Film passes:    the last two years by release date, announced films,
 *                 most watched, best rated
 *
 * AniList allows 30 requests a minute. This makes about 80, paced to stay
 * under that, so a run takes four minutes or so. Run weekly by
 * .github/workflows/weekly-update.yml. It cannot run in the worker: AniList
 * turns Cloudflare away.
 */

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { slimMedia, seasonOf, shiftSeason, SERIES_FORMATS } from '../cloudflare-worker/lib/rows.js';
import { stremioIdForAnilist } from '../cloudflare-worker/lib/idmap.js';
import { findTitledPosters, findLogos, findBackdrops } from '../cloudflare-worker/lib/posters.js';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'rows.json');
const PAUSE_MS = 2300;

// Fewer people than this have it on a list: too obscure for a row.
const MIN_POPULARITY = { series: 500, films: 300 };
// A film shorter than this is a short. Unknown length is kept.
const FEATURE_MINUTES = 40;

const FIELDS = `
  id idMal format status isAdult duration episodes popularity trending averageScore
  countryOfOrigin season seasonYear synonyms genres
  title { english romaji native }
  startDate { year month day }
  nextAiringEpisode { episode airingAt }
  coverImage { extraLarge large }
  bannerImage
  trailer { id site }
  description(asHtml: false)
`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function anilist(query, variables) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      if (attempt > 4) throw err;
      await sleep(5000 * attempt);
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt <= 5) {
      const wait = res.status === 429 ? (parseInt(res.headers.get('Retry-After') || '60', 10) + 1) * 1000 : 8000 * attempt;
      console.log(`  AniList answered ${res.status}, waiting ${Math.round(wait / 1000)} s`);
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new Error(`AniList answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = await res.json();
    if (body.errors) throw new Error('AniList: ' + JSON.stringify(body.errors).slice(0, 200));
    return body.data;
  }
}

/** Every page of one listing, up to `maxPages`. */
async function listing(label, kind, filters, maxPages) {
  const format = kind === 'films' ? 'format: MOVIE' : `format_in: [${SERIES_FORMATS.join(', ')}]`;
  const args = Object.entries(filters).map(([key, value]) => `${key}: ${value}`).join(', ');
  const query = `query ($page: Int) { Page(page: $page, perPage: 50) {
    pageInfo { hasNextPage }
    media(type: ANIME, isAdult: false, ${format}, ${args}) { ${FIELDS} }
  } }`;
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await anilist(query, { page });
    out.push(...data.Page.media);
    await sleep(PAUSE_MS);
    if (!data.Page.pageInfo.hasNextPage) break;
  }
  console.log(`${kind} · ${label}: ${out.length}`);
  return out;
}

function merge(kind, passes) {
  const byId = new Map();
  for (const media of passes.flat()) {
    if (media.isAdult || media.status === 'CANCELLED') continue;
    if ((media.popularity || 0) < MIN_POPULARITY[kind]) continue;
    if (kind === 'films' && media.duration && media.duration < FEATURE_MINUTES) continue;
    byId.set(media.id, slimMedia(media));
  }
  return [...byId.values()].sort((a, b) => b.pop - a.pop);
}

const now = new Date();
const current = seasonOf(now);

const seriesPasses = [
  await listing('trending', 'series', { sort: 'TRENDING_DESC' }, 3),
  await listing('most watched', 'series', { sort: 'POPULARITY_DESC' }, 10),
  await listing('best rated', 'series', { popularity_greater: 10000, sort: 'SCORE_DESC' }, 8),
  await listing('airing now', 'series', { status: 'RELEASING', sort: 'POPULARITY_DESC' }, 8),
  await listing('announced', 'series', { status: 'NOT_YET_RELEASED', sort: 'POPULARITY_DESC' }, 5),
];
for (let shift = 2; shift >= -3; shift--) {
  const { season, year } = shiftSeason(current, shift);
  seriesPasses.push(await listing(`${year} ${season.toLowerCase()}`, 'series', { season, seasonYear: year, sort: 'POPULARITY_DESC' }, 5));
}

const twoYearsAgo = (now.getUTCFullYear() - 2) * 10000 + 1231;   // AniList's date-as-a-number, e.g. 20241231
const filmPasses = [
  await listing('last two years', 'films', { startDate_greater: twoYearsAgo, sort: 'START_DATE_DESC' }, 20),
  await listing('announced', 'films', { status: 'NOT_YET_RELEASED', sort: 'POPULARITY_DESC' }, 4),
  await listing('most watched', 'films', { sort: 'POPULARITY_DESC' }, 10),
  await listing('best rated', 'films', { popularity_greater: 3000, sort: 'SCORE_DESC' }, 6),
];

const series = merge('series', seriesPasses);
const films = merge('films', filmPasses);
if (series.length < 500 || films.length < 300) {
  throw new Error(`Only ${series.length} series and ${films.length} films: refusing to replace the file with so little`);
}

// Which of these have a poster with the title on it (lib/posters.js), for
// installs that prefer those to AniList's cover art.
let previousTitled = new Set();
let previousLogos = new Set();
let previousBackdrops = new Set();
try {
  if (existsSync(OUT)) {
    const before = JSON.parse(readFileSync(OUT, 'utf8'));
    previousTitled = new Set(before.titled || []);
    previousLogos = new Set(before.logos || []);
    previousBackdrops = new Set(before.backdrops || []);
  }
} catch { /* an unreadable old file just means nothing is known yet */ }
const imdbIds = [...series, ...films]
  .map(entry => stremioIdForAnilist(entry.id, entry.format).id)
  .filter(id => id.startsWith('tt'));
const titled = await findTitledPosters(imdbIds, { previous: previousTitled });
console.log(`posters with a title: ${titled.length} of ${new Set(imdbIds).size} IMDb ids`);
// And which have their title as artwork, for the highlighted card.
const logos = await findLogos(imdbIds, { previous: previousLogos });
console.log(`title logos: ${logos.length} of ${new Set(imdbIds).size} IMDb ids`);
// And a proper wide backdrop, instead of AniList's thin banner.
const backdrops = await findBackdrops(imdbIds, { previous: previousBackdrops });
console.log(`backdrops: ${backdrops.length} of ${new Set(imdbIds).size} IMDb ids`);

// The logos that are too dark to read have a lighter copy (scripts/build-logos.mjs).
// That script runs weekly; this one runs daily and carries its list along.
let light = [];
let lightV = 1;
try {
  const fixes = JSON.parse(readFileSync(path.join(path.dirname(OUT), 'logo-fixes.json'), 'utf8'));
  light = Array.isArray(fixes.light) ? fixes.light : [];
  lightV = fixes.version || 1;
} catch { /* no list yet: every card keeps the original logo */ }

writeFileSync(OUT, JSON.stringify({ built: now.toISOString().slice(0, 10), titled, logos, backdrops, light, lightV, series, films }));
console.log(`\n${series.length} series and ${films.length} films written to ${path.relative(process.cwd(), OUT)}`);
