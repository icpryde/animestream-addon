#!/usr/bin/env node
/**
 * Live check of the season/episode -> AniList mapping.
 *
 * For each show it downloads the season list Stremio actually shows
 * (Cinemeta), runs every episode through the same two steps the tracker uses
 * (resolveVideo, then settleEpisode against AniList), and checks the result:
 * the episode must exist in the entry it landed on, and the date Cinemeta
 * gives for the episode must fall inside the dates AniList gives for the
 * entry.
 *
 * Usage: node cloudflare-worker/tests/check-mapping.mjs [tt1234567 ...]
 */

import { resolveVideo, findByImdb } from '../lib/idmap.js';
import { anilistRequest, settleEpisode } from '../lib/anilist.js';

const DEFAULT_SHOWS = [
  'tt5626028',  // My Hero Academia          (8 plain seasons)
  'tt13706018', // Spy x Family              (season 1 in two cours)
  'tt2560140',  // Attack on Titan           (split seasons 3 and 4 + specials)
  'tt0388629',  // One Piece                 (one AniList entry, 20+ seasons)
  'tt0434665',  // Bleach                    (absolute + season 17 in cours)
  'tt9335498',  // Demon Slayer
  'tt12343534', // Jujutsu Kaisen
  'tt22248376', // Frieren
  'tt5607616',  // Re:ZERO                   (season 2 in two cours)
  'tt9679542',  // Dr. STONE                 (seasons 3 and 4 in cours)
  'tt2098220',  // Hunter x Hunter (2011)    (absolute)
  'tt2250192',  // Sword Art Online
  'tt13293588', // Mushoku Tensei            (cours)
  'tt26743760', // The Apothecary Diaries    (table and TVDB disagree on season 3)
  'tt30217403', // Dandadan
  'tt0988818',  // Gintama                   (absolute, then numbered, with gaps)
];

const FIELDS = `id idMal format episodes status title { english romaji }
  startDate { year month day } endDate { year month day }
  nextAiringEpisode { episode }
  relations { edges { relationType node { id type format } } }`;

const SLOW = { attempts: 6, maxWaitMs: 65000 };
const mediaCache = new Map();

async function prefetch(ids) {
  const missing = ids.filter(id => !mediaCache.has(id));
  for (let i = 0; i < missing.length; i += 50) {
    const data = await anilistRequest(
      `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) { ${FIELDS} } } }`,
      { ids: missing.slice(i, i + 50) }, SLOW);
    for (const m of data.Page.media) mediaCache.set(m.id, m);
  }
}

async function getMedia(ref) {
  if (ref.anilist && mediaCache.has(ref.anilist)) return mediaCache.get(ref.anilist);
  const byMal = !ref.anilist;
  const data = await anilistRequest(
    `query ($id: Int) { Media(${byMal ? 'idMal' : 'id'}: $id, type: ANIME) { ${FIELDS} } }`,
    { id: byMal ? ref.mal : ref.anilist }, SLOW);
  if (data.Media) mediaCache.set(data.Media.id, data.Media);
  return data.Media;
}

const cinemetaCache = new Map();
async function cinemeta(imdbId) {
  if (!cinemetaCache.has(imdbId)) {
    const res = await fetch(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`);
    cinemetaCache.set(imdbId, res.ok ? (await res.json()).meta : null);
  }
  return cinemetaCache.get(imdbId);
}

async function seasonCounts(imdbId) {
  const meta = await cinemeta(imdbId);
  if (!meta?.videos) return null;
  const counts = {};
  for (const v of meta.videos) {
    if (v.season > 0) counts[v.season] = Math.max(counts[v.season] || 0, v.episode ?? v.number ?? 0);
  }
  return counts;
}

function fuzzyToTime(d, endOfRange) {
  if (!d?.year) return null;
  return Date.UTC(d.year, (d.month || (endOfRange ? 12 : 1)) - 1, d.day || (endOfRange ? 28 : 1));
}

const DAY = 86400000;
const shows = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_SHOWS;
let problems = 0;
let runsChecked = 0;
let episodesChecked = 0;
const now = Date.now();

for (const imdbId of shows) {
  const meta = await cinemeta(imdbId);
  if (!meta?.videos?.length) {
    console.log(`\n${imdbId}: no Cinemeta episode list`);
    continue;
  }
  const counts = await seasonCounts(imdbId);
  const seasons = Object.keys(counts).map(Number).sort((a, b) => a - b);
  const released = new Map(meta.videos.map(v => [`${v.season}:${v.episode ?? v.number}`, Date.parse(v.released)]));

  const sameShow = new Set(findByImdb(imdbId).map(e => e.anilist));
  await prefetch([...sameShow]);

  const runs = [];
  for (const s of seasons) {
    for (let e = 1; e <= counts[s]; e++) {
      const airedAt = released.get(`${s}:${e}`);
      // Cinemeta lists placeholder episodes for seasons that have not aired.
      if (!airedAt || airedAt > now) continue;
      episodesChecked++;

      const candidate = await resolveVideo(`${imdbId}:${s}:${e}`, 'series', { seasonCounts });
      let key, title = '', alEp = null, via = '', dateOk = true;
      if (!candidate.ok) {
        key = `!${candidate.reason}`;
      } else {
        const settled = await settleEpisode(candidate, getMedia, { preferIds: sameShow });
        if (!settled.ok) {
          key = `!${settled.reason}`;
        } else {
          const m = settled.media;
          key = String(m.id);
          title = m.title.english || m.title.romaji;
          alEp = settled.episode;
          via = candidate.via + (settled.hops ? `+${settled.hops} sequel hop${settled.hops > 1 ? 's' : ''}` : '');
          const start = fuzzyToTime(m.startDate, false);
          const end = fuzzyToTime(m.endDate, true) ?? now;
          if (start && (airedAt < start - 10 * DAY || airedAt > end + 10 * DAY)) dateOk = false;
        }
      }

      const last = runs[runs.length - 1];
      if (last && last.season === s && last.key === key && last.via === via) {
        last.toEp = e;
        last.toAl = alEp;
        last.dateOk = last.dateOk && dateOk;
      } else {
        runs.push({ season: s, key, title, via, fromEp: e, toEp: e, fromAl: alEp, toAl: alEp, dateOk });
      }
    }
  }

  console.log(`\n${meta.name} (${imdbId})`);
  for (const run of runs) {
    runsChecked++;
    const span = `S${run.season} E${run.fromEp}-${run.toEp}`.padEnd(15);
    if (run.key.startsWith('!')) {
      problems++;
      console.log(`  ${span} NOT RESOLVED (${run.key.slice(1)})`);
    } else {
      if (!run.dateOk) problems++;
      console.log(`  ${span} -> ${run.title} ep ${run.fromAl}-${run.toAl} [${run.via}]${run.dateOk ? '' : '  DATES DO NOT MATCH'}`);
    }
  }
}

console.log(`\n${episodesChecked} aired episodes in ${runsChecked} runs checked, ${problems} problem run(s).`);
