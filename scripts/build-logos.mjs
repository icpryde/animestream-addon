#!/usr/bin/env node
/**
 * Lighter copies of the title logos that are too dark to read on a TV.
 *
 *   node scripts/build-logos.mjs            check the logos not looked at yet
 *   node scripts/build-logos.mjs --all      look at every logo again
 *   node scripts/build-logos.mjs --from DIR use DIR/tt….img where it exists, not the network
 *
 * A title's logo is drawn over the dark side of the highlighted card. Some
 * logos are black or near-black lettering made for a white poster and all but
 * vanish there. For each logo the rows know about (data/rows.json, "logos")
 * this downloads the image once, and where scripts/logo-light.mjs says it is
 * too dark, saves a lighter copy as data/logos/tt….png. The list of titles
 * that have a copy goes into the rows file ("light"), and the worker points
 * those cards and pages at the copy instead (lib/posters.js).
 *
 * What was looked at is remembered in data/logo-fixes.json, so a normal run
 * downloads only logos that are new, plus each old one again about every two
 * months in case its artwork was replaced.
 *
 * Needs the "sharp" image library, which is not a dependency of the worker:
 *   npm install --no-save sharp
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { lightenLogo } from './logo-light.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROWS = path.join(ROOT, 'data', 'rows.json');
const STATE = path.join(ROOT, 'data', 'logo-fixes.json');
const OUT_DIR = path.join(ROOT, 'data', 'logos');

// Raise when the rules in logo-light.mjs change: every logo is looked at
// again, and the apps fetch the copies afresh (the number is in their address).
const VERSION = 1;
const WIDTH = 640;                 // the apps show a logo far smaller than this
const RECHECK_DAYS = 56;
const WORKERS = 4;
const LOGO_HOST = 'https://images.metahub.space/logo/medium';

const args = process.argv.slice(2);
const all = args.includes('--all');
const fromDir = args.includes('--from') ? args[args.indexOf('--from') + 1] : null;

let sharp;
try {
  sharp = (await import('sharp')).default;
} catch {
  console.error('The "sharp" image library is missing. Install it with:\n  npm install --no-save sharp');
  process.exit(1);
}

const ttOf = number => 'tt' + String(number).padStart(7, '0');
const today = Math.floor(Date.now() / 86400000);

const rows = JSON.parse(readFileSync(ROWS, 'utf8'));
const logos = rows.logos || [];
if (logos.length === 0) {
  console.log('The rows file lists no logos: nothing to do.');
  process.exit(0);
}

let state = { version: VERSION, light: [], checked: {} };
try {
  if (existsSync(STATE)) {
    const saved = JSON.parse(readFileSync(STATE, 'utf8'));
    if (saved.version === VERSION) state = { version: VERSION, light: saved.light || [], checked: saved.checked || {} };
  }
} catch { /* an unreadable file means nothing is known yet */ }

const light = new Set(state.light);
const todo = logos.filter(number => all || state.checked[number] == null || today - state.checked[number] >= RECHECK_DAYS);
console.log(`${logos.length} logos, ${todo.length} to look at`);
mkdirSync(OUT_DIR, { recursive: true });

async function bytesOf(tt) {
  if (fromDir) {
    const file = path.join(fromDir, `${tt}.img`);
    if (existsSync(file)) return readFileSync(file);
  }
  const res = await fetch(`${LOGO_HOST}/${tt}/img`);
  if (!res.ok) throw new Error(`the image host answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

let next = 0, made = 0, failed = 0;
await Promise.all(Array.from({ length: WORKERS }, async () => {
  while (next < todo.length) {
    const number = todo[next++];
    const tt = ttOf(number);
    const file = path.join(OUT_DIR, `${tt}.png`);
    try {
      const source = await bytesOf(tt);
      // density: a vector logo is drawn large enough to be scaled down, not up
      const { data, info } = await sharp(source, { density: 300 })
        .resize({ width: WIDTH, withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const { pixels } = lightenLogo(data, info.width, info.height);
      if (pixels) {
        await sharp(Buffer.from(pixels), { raw: { width: info.width, height: info.height, channels: 4 } })
          .png({ compressionLevel: 9 })
          .toFile(file);
        light.add(number);
        made++;
      } else {
        light.delete(number);
        if (existsSync(file)) unlinkSync(file);
      }
      state.checked[number] = today;
    } catch (err) {
      // Not marked as looked at, so the next run tries again. What was known stays.
      failed++;
      if (failed <= 5) console.log(`  ${tt}: ${err.message}`);
    }
  }
}));

// A copy whose file is gone is no copy.
for (const number of [...light]) {
  if (!existsSync(path.join(OUT_DIR, `${ttOf(number)}.png`))) light.delete(number);
}

state.light = [...light].sort((a, b) => a - b);
writeFileSync(STATE, JSON.stringify(state));

rows.light = state.light;
rows.lightV = VERSION;
writeFileSync(ROWS, JSON.stringify(rows));

console.log(`${made} lighter copies written this run, ${state.light.length} in all${failed ? `, ${failed} could not be looked at` : ''}`);
