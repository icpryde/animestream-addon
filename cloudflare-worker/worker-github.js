/**
 * AniList Reading Steiner - Stremio / Nuvio addon on a Cloudflare Worker
 *
 * What this file does: answers the apps (manifest, rows, search, pages, the
 * "episode started" signal) and serves the settings page. What it leaves to
 * the modules in lib/:
 *
 *   rows.js      the addon's own rows, built daily from AniList
 *   lists.js     the user's AniList lists as rows
 *   tracker.js   the queue of episodes waiting to be written to AniList
 *   adjust.js    episode counts set by hand on the settings page
 *   sync.js      the two endpoints the sync job talks to
 *   dispatch.js  starting the sync job on GitHub the moment there is work
 *   idmap.js     which AniList entry a season and episode belong to
 *   meta.js      pages for shows that have no IMDb id
 *   notice.js    the reminder that the AniList login is running out
 *
 * The worker never calls AniList: AniList turns Cloudflare away. The sync
 * job (agent/sync.mjs, run by GitHub Actions) does that side.
 *
 * It started as a fork of AnimeStream by Zen0-99
 * (github.com/Zen0-99/animestream-addon). The stock catalog it still reads
 * (a KV index of about 7,800 titles) is that project's; here it only serves
 * search and pages for the titles found through it.
 */

import { mapInfo, resolveVideo, stremioIdForAnilist } from './lib/idmap.js';
import { readLists, deleteLists, metasForCatalog, describeLists, watchingEntries } from './lib/lists.js';
import { withTitledPosters, titledForCards, withLogos, logosForCards, lightLogoUrl, withBackdrops, backdropsForCards, prefsOf, cleanPrefs, imdbNumber } from './lib/posters.js';
import { queueAdjustment, readAdjustments } from './lib/adjust.js';
import { recordPlay, readQueue } from './lib/tracker.js';
import { buildFallbackMeta, parseMetaId, trailerOf, withCardTrailers, cinemetaLookup } from './lib/meta.js';
import { addAccount, removeAccount, getAccount, wantRefresh, noteListsRequested, readHistory, agentLastSeen, readDispatch } from './lib/db.js';
import { requestSyncRun, dispatchConfigured } from './lib/dispatch.js';
import { checkSyncAuth, buildWork, applyReport } from './lib/sync.js';
import { LOGO_PNG_BASE64 } from './lib/logo.js';
import { NOTICE_PNG_BASE64 } from './lib/notice-image.js';
import { NOTICE_ID, loginNotice, loginState, noticeDetail } from './lib/notice.js';
import {
  trendingSeries, popularSeries, topRatedSeries, seasonSeries, airingSeries, AIRING_SOONEST,
  newFilms, popularFilms, topRatedFilms, upcomingFilms,
  genreOptions as genreOptionsFor, seasonOptions as seasonOptionsFor, rowMetas,
} from './lib/rows.js';

// ===== CONFIGURATION =====
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com/icpryde/animestream-addon/personal/data';
const CACHE_TTL = 21600; // 6 hours cache for GitHub data (catalog is static, rarely updates)
const CACHE_BUSTER = 'v17'; // Change this to bust cache after catalog updates (also names the KV catalog keys)
// Folded into edge-cached responses only. Bump when a deploy changes what a
// cached response says (manifest name, ids, page layout) without new data.
const RESPONSE_CACHE_VERSION = 'r19';
// Part of the icon's address, so apps and browsers fetch a redrawn icon at once.
const LOGO_VERSION = '2';
const MANIFEST_CACHE_TTL = 3600; // 1 hour: a renamed or re-versioned addon shows up the same day
const CATALOG_HTTP_CACHE = 21600; // 6 hours HTTP cache for catalog responses (static content)
const META_HTTP_CACHE = 3600; // 1 hour HTTP cache for meta responses

// Rate limiting configuration
const RATE_LIMIT_WINDOW = 60000; // 1 minute window
const RATE_LIMIT_MAX_REQUESTS = 120; // Max 120 requests per minute per IP (2/sec average)
const rateLimitMap = new Map();
const MAX_RATE_LIMIT_ENTRIES = 1000; // Prevent memory issues

// ===== KV API CACHE INFRASTRUCTURE =====
// Global env reference - set at the start of each fetch handler invocation.
// This allows module-level helper functions to access KV bindings without
// threading env through every function signature.
let __ENV = null;
let __CTX = null;

// KV cache TTLs (in seconds) for different data types
const KV_TTL = {
  CATALOG: 0,          // No TTL - catalog is versioned via key (catalog:v15), updated manually
  FILTERS: 0,          // Same as catalog - versioned key
  AA_SEARCH: 21600,    // 6 hours - search results are stable
  AA_DETAILS: 21600,   // 6 hours - show details (episode counts) change occasionally
  CINEMETA: 86400,     // 24 hours - metadata/episode lists rarely change
  HAGLUND: 604800,     // 7 days - ID mappings are effectively static
  NEGATIVE: 300,       // 5 minutes - sentinel TTL for empty results (avoids masking outages long-term)
};

// In-memory cache for KV reads to avoid repeated KV lookups within the same worker instance.
// This is a second layer of caching on top of KV.
const kvMemoryCache = new Map();
const MAX_KV_MEMORY_CACHE = 500;

/**
 * Get a value from KV API_CACHE, with in-memory fallback.
 * @param {string} key - KV key
 * @returns {Promise<any|null>} Parsed JSON value or null if not found
 */
function memCacheSet(key, value) {
  if (kvMemoryCache.size >= MAX_KV_MEMORY_CACHE) {
    const oldestKey = kvMemoryCache.keys().next().value;
    kvMemoryCache.delete(oldestKey);
  }
  kvMemoryCache.set(key, value);
}

async function kvCacheGet(key) {
  // Check in-memory cache first (avoids KV read billing)
  const memCached = kvMemoryCache.get(key);
  if (memCached !== undefined) {
    return memCached;
  }

  if (!__ENV?.API_CACHE) return null;

  try {
    const raw = await __ENV.API_CACHE.get(key, 'json');
    if (raw === null) {
      // Cache null result too (negative caching) to avoid repeated KV lookups
      // but use a short-lived entry
      memCacheSet(key, null);
    }
    return raw;
  } catch (e) {
    console.error(`[KV] Error reading key "${key}":`, e.message);
    return null;
  }
}

/**
 * Store a value in KV API_CACHE and update in-memory cache.
 * Uses ctx.waitUntil to avoid blocking the response on KV writes.
 * @param {string} key - KV key
 * @param {any} value - Value to store (will be JSON-serialized)
 * @param {number} ttl - TTL in seconds (0 = no expiration)
 * @param {Object} ctx - Worker context (for waitUntil)
 */
function kvCachePut(key, value, ttl = 0, ctx = null) {
  // Update in-memory cache immediately
  memCacheSet(key, value);

  if (!__ENV?.API_CACHE) return;

  const putPromise = ttl > 0
    ? __ENV.API_CACHE.put(key, JSON.stringify(value), { expirationTtl: ttl })
    : __ENV.API_CACHE.put(key, JSON.stringify(value));

  const waitCtx = ctx || __CTX;
  if (waitCtx?.waitUntil) {
    waitCtx.waitUntil(putPromise);
  } else {
    // Fallback: fire-and-forget (best-effort, may not complete)
    putPromise.catch(e => console.error(`[KV] Error writing key "${key}":`, e.message));
  }
}

// ===== EDGE CACHE (Cloudflare Cache API) =====
// caches.default is free per-colo storage. Used for:
//   1. Ephemeral API caches (aa:*, cm:*, hl:* keys) — replaces billed KV ops.
//   2. Whole HTTP responses for public routes (meta/catalog/manifest/stats) —
//      repeat requests across all users skip Worker execution entirely.
// TTL is carried by the stored Response's Cache-Control max-age.
const EDGE_CACHE_BASE = 'https://edge.animestream.internal';

// Deterministic string hash — must match the copy in upload-to-kv.js
// (used for title-bucket shard keys).
function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0);
}

/**
 * Read a JSON value from the edge cache (with in-memory front layer).
 * @returns {Promise<any|null>}
 */
async function edgeCacheGet(key) {
  const memCached = kvMemoryCache.get(key);
  if (memCached !== undefined) {
    return memCached;
  }

  try {
    const res = await caches.default.match(`${EDGE_CACHE_BASE}/api/${encodeURIComponent(key)}`);
    if (res) {
      const val = await res.json();
      memCacheSet(key, val);
      return val;
    }
  } catch (e) {
    console.error(`[EdgeCache] Error reading key "${key}":`, e.message);
  }

  // Negative-cache misses in memory so hot misses don't re-hit cache.match
  memCacheSet(key, null);
  return null;
}

/**
 * Store a JSON value in the edge cache (fire-and-forget via ctx.waitUntil).
 * @param {number} ttl TTL in seconds (0 → 24h default)
 */
function edgeCachePut(key, value, ttl = 0) {
  memCacheSet(key, value);

  try {
    const maxAge = ttl > 0 ? ttl : 86400;
    const res = new Response(JSON.stringify(value), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${maxAge}` }
    });
    const putPromise = caches.default.put(`${EDGE_CACHE_BASE}/api/${encodeURIComponent(key)}`, res);
    const guarded = putPromise.catch(e => console.error(`[EdgeCache] Error writing key "${key}":`, e.message));
    if (__CTX?.waitUntil) __CTX.waitUntil(guarded);
  } catch (e) {
    console.error(`[EdgeCache] Error writing key "${key}":`, e.message);
  }
}

// ===== EDGE RESPONSE CACHE =====
// Whole-response caching for public GET routes. Cache keys are versioned
// (CACHE_BUSTER) so a catalog update invalidates everything at once.

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Canonicalize the catalog "extra" param string (order-independent key)
function canonExtra(extraStr) {
  if (!extraStr) return '-';
  const pairs = [];
  for (const part of extraStr.split('&')) {
    const idx = part.indexOf('=');
    if (idx > 0) pairs.push(`${part.slice(0, idx)}=${safeDecode(part.slice(idx + 1))}`);
  }
  pairs.sort();
  return encodeURIComponent(pairs.join('&'));
}

const BUILTIN_CATALOG_IDS = new Set([
  'anime-top-rated', 'anime-season-releases', 'anime-airing', 'anime-movies',
  'anime-trending', 'anime-popular',
  'anime-movies-new', 'anime-movies-popular', 'anime-movies-upcoming',
]);
const SEARCH_CATALOG_IDS = new Set(['anime-search', 'anime-series-search', 'anime-movies-search']);

/**
 * Map an incoming request URL to a normalized edge-cache key, or null when
 * the route must never be shared-cached (user lists, /api/*, OAuth, POSTs).
 * Config-dependent routes fold only the config fields that actually affect
 * output into the key, so users with different tokens still share hits.
 */
function edgeResponseCacheKey(path) {
  const base = `${EDGE_CACHE_BASE}/r/${CACHE_BUSTER}-${RESPONSE_CACHE_VERSION}`;

  // Meta: response ignores config entirely → strip it for cross-user hits
  const metaMatch = path.match(/^(?:\/([^\/]+))?\/meta\/([^\/]+)\/(.+)\.json$/);
  if (metaMatch) {
    return `${base}/meta/${metaMatch[2]}/${encodeURIComponent(safeDecode(metaMatch[3]))}`;
  }

  // Catalog: only builtin + search catalogs are public; user lists carry
  // private per-user data and are never cached.
  const catMatch = path.match(/^(?:\/([^\/]+))?\/catalog\/([^\/]+)\/([^\/]+)(?:\/(.+))?\.json$/);
  if (catMatch) {
    const [, cfgStr, type, id, extraStr] = catMatch;
    const isSearch = SEARCH_CATALOG_IDS.has(id);
    // Search rows are typed 'series' and 'movie'. They must be told apart by
    // id here, or one row's cached answer is served for the other.
    if (type !== 'anime' && !isSearch) return `${base}/cat-empty/${canonExtra(extraStr)}`;
    if (!isSearch && !BUILTIN_CATALOG_IDS.has(id)) return null;
    const config = parseConfig(cfgStr);
    // Only config fields that change output go in the key
    const cfgDigest = hashStr(JSON.stringify(isSearch
      ? { r: config.rpdbApiKey }
      : { r: config.rpdbApiKey, e: config.excludeLongRunning, o: config.contentOrigins, m: config.minRuntime }));
    return `${base}/cat/${id}/${canonExtra(extraStr)}/cfg${cfgDigest}`;
  }

  // Manifest: fully config-dependent — hash the raw config string
  const manifestMatch = path.match(/^(?:\/([^\/]+))?\/manifest\.json$/);
  if (manifestMatch) {
    return `${base}/manifest/${hashStr(manifestMatch[1] || '')}`;
  }

  if (path === '/api/stats') return `${base}/api/stats`;
  if (path === '/health' || path === '/') return `${base}/health`;

  return null;
}

/**
 * Try to serve a cached response. Returns a Response or null.
 */
async function edgeResponseMatch(cacheKey) {
  try {
    const hit = await caches.default.match(cacheKey);
    if (!hit) return null;
    const headers = new Headers(hit.headers);
    headers.set('x-as-cache', 'hit');
    return new Response(hit.body, { status: hit.status, headers });
  } catch (e) {
    console.error('[EdgeCache] Response match error:', e.message);
    return null;
  }
}

/**
 * Store a response in the edge cache (fire-and-forget). The response's own
 * Cache-Control max-age governs TTL inside the cache.
 */
function edgeResponsePut(cacheKey, response) {
  try {
    const putPromise = caches.default.put(cacheKey, response.clone());
    const guarded = putPromise.catch(e => console.error('[EdgeCache] Response put error:', e.message));
    if (__CTX?.waitUntil) __CTX.waitUntil(guarded);
  } catch (e) {
    console.error('[EdgeCache] Response put error:', e.message);
  }
}

// ===== USER TOKEN CACHE =====
// In-memory cache to reduce KV reads (tokens are read frequently during playback)
// Cache TTL: 5 minutes - balance between freshness and KV usage
const userTokenCache = new Map();
const USER_TOKEN_CACHE_TTL = 60000; // 1 minute
const MAX_USER_TOKEN_CACHE_ENTRIES = 200;

// Helper to get user tokens (with in-memory cache to reduce KV reads)
async function getUserTokens(userId, env) {
  if (!userId || !env?.USER_TOKENS) return null;
  
  // Check in-memory cache first
  const cached = userTokenCache.get(userId);
  if (cached && Date.now() - cached.timestamp < USER_TOKEN_CACHE_TTL) {
    return cached.data;
  }
  
  // Cleanup cache if too large
  if (userTokenCache.size > MAX_USER_TOKEN_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [key, value] of userTokenCache) {
      if (now - value.timestamp > USER_TOKEN_CACHE_TTL) {
        userTokenCache.delete(key);
      }
    }
  }
  
  try {
    const data = await env.USER_TOKENS.get(userId, 'json');
    if (data) {
      userTokenCache.set(userId, { data, timestamp: Date.now() });
    }
    return data;
  } catch (error) {
    console.error('[KV] Error reading user tokens:', error.message);
    return null;
  }
}

// Helper to save user tokens (writes to KV, updates cache)
async function saveUserTokens(userId, tokens, env) {
  if (!userId || !env?.USER_TOKENS) return false;
  
  try {
    await env.USER_TOKENS.put(userId, JSON.stringify(tokens));
    userTokenCache.set(userId, { data: tokens, timestamp: Date.now() });
    return true;
  } catch (error) {
    console.error('[KV] Error saving user tokens:', error.message);
    return false;
  }
}


// ===== ANILIST SYNC (lists + episode tracking) =====
// An install is identified by a random key, not by the AniList user id. The
// id is public (it is in every profile URL), so a key built from it would let
// anyone who knows your username read your lists and write to your account
// through this addon.
function newInstallKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return 'k_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Episodes per season as Stremio shows them, for shows AniList numbers
// absolutely (One Piece: season 21 episode 5 is episode 895).
async function cinemetaSeasonCounts(imdbId) {
  const meta = await fetchCinemetaMeta(imdbId, 'series');
  if (!meta?.videos?.length) return null;
  const counts = {};
  for (const v of meta.videos) {
    const ep = v.episode ?? v.number;
    if (v.season > 0 && ep > 0) counts[v.season] = Math.max(counts[v.season] || 0, ep);
  }
  return counts;
}

function trackerDeps() {
  return { seasonCounts: cinemetaSeasonCounts };
}

async function deleteUserTokens(userId, env) {
  userTokenCache.delete(userId);
  if (env?.USER_TOKENS) await env.USER_TOKENS.delete(userId);
}

// Optional lock for a personal instance: ALLOWED_ANILIST_USERS="595782,123".
function anilistUserAllowed(env, viewerId) {
  const allowed = String(env.ALLOWED_ANILIST_USERS || '').split(',').map(v => v.trim()).filter(Boolean);
  return allowed.length === 0 || allowed.includes(String(viewerId));
}

// ===== CONSTANTS =====
// How many cards one page of a row or a search holds.
const PAGE_SIZE = 100;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  ...CORS_HEADERS,
};

// ===== RATE LIMITING =====
// Simple in-memory rate limiter per IP address
function checkRateLimit(ip) {
  const now = Date.now();
  
  // Cleanup old entries periodically
  if (rateLimitMap.size > MAX_RATE_LIMIT_ENTRIES) {
    const cutoff = now - RATE_LIMIT_WINDOW;
    for (const [key, data] of rateLimitMap) {
      if (data.windowStart < cutoff) {
        rateLimitMap.delete(key);
      }
    }
  }
  
  let entry = rateLimitMap.get(ip);
  
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW) {
    // New window
    entry = { windowStart: now, count: 1 };
    rateLimitMap.set(ip, entry);
    return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - 1 };
  }
  
  entry.count++;
  
  if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
    return { allowed: false, remaining: 0, retryAfter: Math.ceil((entry.windowStart + RATE_LIMIT_WINDOW - now) / 1000) };
  }
  
  return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - entry.count };
}

// Helper to create JSON response with cache headers
function jsonResponse(data, options = {}) {
  const { maxAge = 0, staleWhileRevalidate = 0, status = 200, extraHeaders = {} } = options;
  const headers = { ...JSON_HEADERS, ...extraHeaders };
  
  if (maxAge > 0) {
    // Cache-Control: public allows CDN caching, s-maxage for edge cache, stale-while-revalidate for background refresh
    headers['Cache-Control'] = `public, max-age=${maxAge}, s-maxage=${maxAge}${staleWhileRevalidate ? `, stale-while-revalidate=${staleWhileRevalidate}` : ''}`;
  } else {
    headers['Cache-Control'] = 'no-cache';
  }
  
  return new Response(JSON.stringify(data), { status, headers });
}

// ===== THE SETTINGS PAGE =====
const CONFIGURE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>AniList Reading Steiner</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" href="/logo.png?v=__LOGO_VERSION__">
<style>
  *,*::before,*::after{box-sizing:border-box}
  :root{
    --bg:#0A0F1C;
    --card:#161737;
    --fg:#EEF1F7;
    --muted:#5F67AD;
    --preview:#5A5F8F;
    --box:#0E0B1F;
    --primary:#3926A6;
    --primary-hover:#5a42d6;
    --border:rgba(255,255,255,.08);
    --shadow:0 28px 96px rgba(0,0,0,.46);
    --radius:26px;
    --ctl-h:50px;
  }
  html,body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Ubuntu,"Helvetica Neue",Arial,"Noto Sans",sans-serif;}
  .wrap{max-width:1100px;margin:56px auto;padding:0 32px;}
  .card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:48px;}
  h1{font-weight:800;font-size:38px;letter-spacing:.2px;margin:0 0 8px;text-align:center;}
  .subtle{color:var(--muted);text-align:center;margin:-2px 0 34px;}
  .stack{display:grid;grid-template-columns:1fr;row-gap:22px}
  .section-title{font-weight:600;font-size:18px;margin:0 0 16px;color:var(--fg)}
  .toggles-row{display:grid;grid-template-columns:1fr 1fr;gap:24px}
  @media (max-width: 900px){ .toggles-row{grid-template-columns:1fr} }
  label{display:block;font-weight:600;font-size:15px;margin:0 0 8px;}
  .control{width:100%;background:var(--box);color:var(--fg);border:1px solid transparent;border-radius:16px;padding:0 16px;height:var(--ctl-h);line-height:calc(var(--ctl-h) - 2px);outline:none;}
  .control:focus{box-shadow:0 0 0 2px rgba(57,38,166,.35);border-color:var(--primary)}
  .control.valid{border-color:rgba(34,197,94,.5);box-shadow:0 0 0 2px rgba(34,197,94,.2)}
  .control.invalid{border-color:rgba(239,68,68,.5);box-shadow:0 0 0 2px rgba(239,68,68,.2)}
  select.control{appearance:none;background-image:linear-gradient(45deg,transparent 50%, var(--preview) 50%),linear-gradient(135deg, var(--preview) 50%, transparent 50%);background-position:calc(100% - 16px) 50%, calc(100% - 11px) 50%;background-size:6px 6px,6px 6px;background-repeat:no-repeat;padding-right:44px}
  .help{color:var(--muted);font-size:13px;margin-top:8px;line-height:1.45}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border-radius:18px;border:2px solid transparent;padding:14px 18px;min-width:220px;cursor:pointer;text-decoration:none;color:var(--fg);transition:transform .05s ease, box-shadow .2s ease, background .2s ease, border .2s ease;}
  .btn:active{transform:translateY(1px)}
  .btn-primary{background:var(--primary);border-color:var(--primary)}
  .btn-primary:hover{box-shadow:0 12px 38px rgba(57,38,166,.35);background:var(--primary-hover)}
  .btn-outline{background:transparent;border-color:var(--primary);color:var(--fg)}
  .btn-outline:hover{background:rgba(57,38,166,.08)}
  .btn-sm{min-width:auto;padding:8px 14px;border-radius:12px;border-width:1px;height:40px}
  .toggle-box{display:flex;align-items:center;gap:12px;background:var(--box);border:1px solid transparent;border-radius:16px;padding:12px 16px;height:var(--ctl-h);cursor:pointer;user-select:none;transition:all 0.2s ease}
  .toggle-box:hover{border-color:rgba(57,38,166,.3)}
  .toggle-box input{transform:scale(1.1);accent-color:var(--primary)}
  .toggle-box .label{font-weight:600}
  .buttons{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:32px}
  @media (max-width: 720px){ .buttons{grid-template-columns:1fr} }
  code.inline{background:var(--box);border:1px solid transparent;padding:12px;border-radius:8px;font-size:12px;color:var(--preview);display:flex;align-items:center;word-break:break-all;line-height:1.4;min-height:calc(2 * 1.4em);white-space:pre-wrap;overflow-wrap:anywhere}
  .footline{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-top:16px}
  .manifest-container{flex: 1;min-width:0}
  .manifest-label{color:var(--muted);font-size:14px;margin-bottom:8px;font-weight:500}
  .divider{height:1px;background:var(--border);margin:24px 0}
  .stat{display:inline-block;background:var(--box);padding:4px 12px;border-radius:8px;font-size:13px;color:var(--muted);margin-right:8px}
  .toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#22c55e;color:#fff;padding:12px 24px;border-radius:12px;font-weight:600;opacity:0;transition:opacity .3s;z-index:1000}
  .toast.show{opacity:1}
  .toast.error{background:#ef4444}
  .copy-btn{background:var(--primary);border:none;color:#fff;padding:6px 12px;border-radius:6px;cursor:pointer;font-size:12px;margin-left:8px}
  .copy-btn:hover{background:var(--primary-hover)}
  .manifest-row{display:flex;align-items:center;gap:8px}
  .alt-install{margin-top:12px;font-size:13px;color:var(--muted);text-align:center}
  .alt-install a{color:var(--primary);text-decoration:underline}
  .pill-gap{--pill-gap:10px}
  .pill-h{--pill-h:var(--ctl-h)}
  .lang-controls{display:grid;grid-template-columns:1fr auto auto;gap:10px;align-items:center}
  .pill-grid{display:grid;gap:10px;margin-top:10px;grid-template-columns:repeat(4, 1fr)}
  @media (max-width: 720px){ .pill-grid{grid-template-columns:repeat(2, 1fr)} }
  .pill{display:flex;align-items:center;background:var(--box);border:1px solid transparent;border-radius:16px;height:var(--ctl-h);padding:0 12px;width:100%;overflow:hidden}
  .pill .txt{font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pill .handle{opacity:.8;cursor:pointer;font-size:16px;color:#f44336 !important;margin-left:auto;padding-left:12px;border-radius:50%;width:20px;height:20px;display:flex;align-items:center;justify-content:center;transition:all 0.2s ease}
  .pill .handle:hover{background:rgba(244,67,54,0.1);transform:scale(1.1)}
  .scrobble-row{display:grid;grid-template-columns:1fr 1fr;gap:24px}
  @media (max-width: 900px){ .scrobble-row{grid-template-columns:1fr} }
  .input-btn-row{display:flex;gap:10px;align-items:center}
  .input-btn-row .control{flex:1}
  .input-btn-row .btn{height:var(--ctl-h);white-space:nowrap}
  .btn-disabled{opacity:0.6;cursor:not-allowed;pointer-events:none;background:var(--box) !important;border-color:var(--muted) !important;color:var(--muted) !important}
  .scrobble-status{display:flex;align-items:center;gap:10px;background:rgba(34,197,94,.1);border:1px solid rgba(34,197,94,.3);border-radius:12px;padding:8px 12px;margin-top:8px;font-size:13px}
  .scrobble-status .icon{color:#22c55e}
  .scrobble-status .user{font-weight:600;color:#22c55e}
  .scrobble-status .disconnect{background:#ef4444;border:none;color:#fff;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:12px;margin-left:auto}
  .scrobble-status .disconnect:hover{background:#dc2626}
  input::placeholder{color:var(--muted) !important;opacity:1}
  .stream-mode-btns{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}
  @media (max-width: 720px){ .stream-mode-btns{grid-template-columns:1fr} }
  .mode-btn{background:var(--box);border:2px solid transparent;border-radius:16px;padding:14px 18px;cursor:pointer;color:var(--fg);font-weight:600;transition:all .2s ease}
  .mode-btn:hover{border-color:rgba(57,38,166,.3)}
  .mode-btn.active{background:var(--primary);border-color:var(--primary)}
  .mode-btn.active:hover{background:var(--primary-hover);border-color:var(--primary-hover)}
  @keyframes greenPulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.5)}70%{box-shadow:0 0 0 8px rgba(34,197,94,0)}100%{box-shadow:0 0 0 0 rgba(34,197,94,0)}}
  .control.highlight-new{animation:greenPulse 1.5s ease 3;border-color:rgba(34,197,94,.5)}
  /* Tab Navigation */
  .tab-nav{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:24px}
  .tab-btn{background:var(--box);border:2px solid transparent;border-radius:16px;padding:14px 18px;cursor:pointer;color:var(--fg);font-weight:600;transition:all .2s ease;text-align:center}
  .tab-btn:hover{border-color:rgba(57,38,166,.3)}
  .tab-btn.active{background:var(--primary);border-color:var(--primary)}
  .tab-btn.active:hover{background:var(--primary-hover);border-color:var(--primary-hover)}
  .tab-content{display:none}
  .tab-content.active{display:block}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <img src="/logo.png?v=__LOGO_VERSION__" alt="" width="84" height="84" style="display:block;margin:0 auto 14px;border-radius:19px">
      <h1>AniList Reading Steiner</h1>
      <p class="subtle">Your AniList lists and episode tracking, for Stremio and Nuvio</p>

      <!-- CATALOG CONFIG -->
      <div id="catalogConfigTab" class="tab-content active">
      <div class="stack">
        <div>
          <div class="section-title">Display Settings</div>
          <div class="toggles-row">
            <div>
              <div id="toggleShowCounts" class="toggle-box" role="button" tabindex="0" aria-pressed="true">
                <input id="showCounts" type="checkbox" checked />
                <div class="label">Show counts on filter options</div>
              </div>
              <div class="help">When enabled, genres and seasons will show item counts like "Action (1467)". Disable for cleaner display.</div>
            </div>

            <div>
              <div id="toggleExcludeLongRunning" class="toggle-box" role="button" tabindex="0" aria-pressed="false">
                <input id="excludeLongRunning" type="checkbox" />
                <div class="label">Exclude long-running anime</div>
              </div>
              <div class="help">Hide long-running anime like One Piece, Detective Conan, etc. from the "Currently Airing" catalog.</div>
            </div>

            <div>
              <div class="section-title" style="font-size:14px;margin-bottom:8px">Content Origin</div>
              <div class="lang-controls" style="grid-template-columns:1fr auto">
                <select id="contentOriginPicker" class="control" size="1">
                  <option value="">Select origins to include...</option>
                  <option value="JP">Japan (JP)</option>
                  <option value="CN">China (CN)</option>
                  <option value="KR">Korea (KR)</option>
                  <option value="TW">Taiwan (TW)</option>
                </select>
                <button class="btn btn-sm btn-outline" id="originReset" type="button">Reset</button>
              </div>
              <div class="help">Filter catalog by country of origin. Leave empty to show all. Selecting only JP will hide Chinese donghua and Korean anime.</div>
              <div id="originPills" class="pill-grid"></div>
            </div>

            <div>
              <div class="section-title" style="font-size:14px;margin-bottom:8px">Minimum Episode Runtime</div>
              <div class="lang-controls" style="grid-template-columns:1fr auto">
                <select id="minRuntimePicker" class="control" size="1">
                  <option value="0">No minimum (show all)</option>
                  <option value="10">10+ minutes</option>
                  <option value="15">15+ minutes</option>
                  <option value="20">20+ minutes</option>
                  <option value="22">22+ minutes (standard anime)</option>
                </select>
              </div>
              <div class="help">Hide short-form content (e.g., 3-minute episodes, music videos) from catalogs. Does not affect movies or search.</div>
            </div>
          </div>
        </div>

        <div>
          <div class="section-title">AniList Account</div>
          <button id="anilistAuthBtn" class="btn btn-sm btn-outline" style="width:100%" type="button">Login with AniList</button>
          <div id="anilistStatus"></div>
          <div id="anilistSetupNote" class="help" style="display:none"></div>
          <div class="help">Connecting adds your AniList lists as catalogs and keeps your episode progress up to date as you watch.
            <a href="#" id="anilistTokenToggle" style="color:#c9a0ff">Paste a token instead</a></div>
          <div id="anilistTokenRow" class="lang-controls" style="grid-template-columns:1fr auto;display:none;margin-top:8px">
            <input id="anilistTokenInput" type="password" class="control" placeholder="AniList access token" autocomplete="off" />
            <button class="btn btn-sm btn-outline" id="anilistTokenBtn" type="button">Connect</button>
          </div>
        </div>

        <div id="trackingBox" style="display:none">
          <div class="section-title">Episode Tracking</div>
          <div class="scrobble-row">
            <div>
              <label for="watchDelay">Update AniList</label>
              <select id="watchDelay" class="control" size="1" style="width:100%">
                <option value="0">As soon as an episode starts</option>
                <option value="2">2 minutes after it starts</option>
                <option value="5">5 minutes after it starts</option>
                <option value="10">10 minutes after it starts</option>
                <option value="15">15 minutes after it starts</option>
                <option value="20">20 minutes after it starts</option>
              </select>
              <div class="help">Waiting a few minutes means an episode opened by mistake is not counted: opening a different episode of the same show in that time replaces it. A film always waits at least 20 minutes, because starting one marks the whole film as completed.</div>
            </div>
            <div>
              <label><input id="onlyListed" type="checkbox" style="margin-right:8px" />Only update shows already on my list</label>
              <div class="help">Off: a show you start watching is added to Watching. On: shows that are not on any of your AniList lists are left alone.</div>
            </div>
          </div>
          <div class="section-title" style="font-size:14px;margin:16px 0 8px">Posters</div>
          <label><input id="titledPosters" type="checkbox" style="margin-right:8px" />Use posters with the title on them</label>
          <div class="help">On: cards use the kind of poster your other rows have, with the title on it, wherever one exists. Off: AniList's cover art. This is saved with your login, so it changes on every device without installing the addon again. Rows already loaded in an app can take up to an hour to change.</div>
          <div class="section-title" style="font-size:14px;margin:16px 0 8px">Set episodes by hand</div>
          <div class="help" style="margin-bottom:8px">For what the apps cannot tell AniList: an episode watched somewhere else, "mark as watched" in the app, or one you started and did not finish. Changes reach AniList in about a minute. Taking a show back to 0 moves it to Planning.</div>
          <div id="watchingList" style="font-size:14px"></div>
          <div class="section-title" style="font-size:14px;margin:16px 0 8px">Recent activity <a href="#" id="activityRefresh" style="color:#c9a0ff;font-weight:400;margin-left:8px">Refresh</a></div>
          <div id="activity" class="help" style="font-size:13px;line-height:1.7"></div>
        </div>

        <div>
          <div class="section-title">Choose Catalogs</div>
          <div class="lang-controls" style="grid-template-columns:1fr auto">
            <select id="catalogPicker" class="control" size="1">
              <option value="">Select catalogs to add...</option>
              <optgroup label="Default Catalogs">
                <option value="trending">Trending Now</option>
                <option value="popular">Most Popular</option>
                <option value="top">Top Rated</option>
                <option value="season">Season Releases</option>
                <option value="airing">Currently Airing</option>
                <option value="movies">Top Rated Movies</option>
                <option value="movies_new">New Movies</option>
                <option value="movies_popular">Popular Movies</option>
                <option value="movies_upcoming">Upcoming Movies</option>
              </optgroup>
              <optgroup id="anilistListsGroup" label="AniList Lists" style="display:none"></optgroup>
            </select>
            <button class="btn btn-sm btn-outline" id="catalogClear" type="button">Reset</button>
          </div>
          <div class="help">Choose which catalogs to show in Stremio. At least one must be selected.</div>
          <div id="catalogPills" class="pill-grid"></div>
        </div>

        <div>
          <div class="section-title">Database Stats</div>
          <div id="stats"><span class="stat" id="statTotal">Loading...</span></div>
        </div>

        <div>
          <div class="section-title">Rating Posters (RPDB)</div>
          <div class="help" style="margin-bottom:12px">Display ratings on posters. Get your API key from <a href="https://ratingposterdb.com/" target="_blank" rel="noopener" style="color:#c9a0ff">ratingposterdb.com</a> ($2/month). Leave empty for standard posters.</div>
          <input id="rpdbApiKey" type="password" class="control" placeholder="Your RPDB API key (optional)" style="width:100%" />
        </div>
      </div>
      </div>


      <div class="buttons">
        <a id="installApp" href="#" class="btn btn-primary" style="width:100%">Install to Stremio</a>
        <a id="installWeb" href="#" class="btn btn-outline" style="width:100%">Install to Web</a>
      </div>

      <div class="footline">
        <div class="manifest-container">
          <div class="manifest-label">Manifest URL:</div>
          <div class="manifest-row">
            <code id="manifestUrl" class="inline" style="flex:1"></code>
            <button id="copyBtn" class="copy-btn">Copy</button>
          </div>
        </div>
      </div>

      <div class="alt-install">
        Install not working? <a id="altInstallLink" href="#" target="_blank">Click here to install via Stremio website</a>
      </div>
    </div>

    <div style="text-align:center;margin-top:24px;color:var(--muted);font-size:13px">
      AniList Reading Steiner v2.1 • catalogs, AniList lists and episode tracking • based on AnimeStream by Zen0-99
    </div>
  </div>

  <div id="toast" class="toast"></div>

  <script>
  (function(){
    'use strict';
    const originHost = window.location.origin;
    const state = { 
      showCounts: true, 
      excludeLongRunning: false, 
      selectedCatalogs: ['top', 'season', 'airing', 'movies'], // Default: all 4 standard catalogs
      userId: '',
      // RPDB rating posters
      rpdbApiKey: '',
      // Content origin filter (e.g., ['JP'] to only show Japanese anime)
      contentOrigins: [],
      // Minimum episode runtime in minutes (0 = no filter)
      minRuntime: 0,
      // User lists from connected accounts
      anilistLists: [],
      // Episode tracking
      watchDelay: 5,
      onlyListed: false
    };
    
    function persist() { localStorage.setItem('animestream_config', JSON.stringify(state)); }
    
    try { Object.assign(state, JSON.parse(localStorage.getItem('animestream_config') || '{}')); } catch {}
    
    // Load from URL path config
    const pathMatch = window.location.pathname.match(/^\\/([^\\/]+)\\/configure/);
    if (pathMatch) {
      const configStr = decodeURIComponent(pathMatch[1]);
      // The install URL joins settings with "|"; older ones used "&".
      configStr.split(/[|&]/).forEach(part => {
        const [key, value] = part.split('=');
        if (key === 'showCounts') state.showCounts = value !== '0';
        if (key === 'excludeLongRunning') state.excludeLongRunning = value === '1';
        if (key === 'sc' && value) state.selectedCatalogs = value.split(',');
        if (key === 'uid' && value) state.userId = value;
        if (key === 'rp' && value) state.rpdbApiKey = decodeURIComponent(value);
        if (key === 'co' && value) state.contentOrigins = value.split(',').map(o => o.trim().toUpperCase()).filter(Boolean);
        if (key === 'minrt' && value) { const rt = parseInt(value, 10); if (!isNaN(rt) && rt >= 0) state.minRuntime = rt; }
        if (key === 'wd' && value) { const wd = parseInt(value, 10); if (!isNaN(wd) && wd >= 0) state.watchDelay = wd; }
        if (key === 'ol') state.onlyListed = value === '1';
      });
      persist();
    }
    
    const $ = sel => document.querySelector(sel);
    const showCountsEl = $('#showCounts');
    const excludeLongRunningEl = $('#excludeLongRunning');
    const catalogPicker = $('#catalogPicker');
    const catalogAddBtn = $('#catalogAdd');
    const catalogClearBtn = $('#catalogClear');
    const catalogPillsEl = $('#catalogPills');
    const manifestEl = $('#manifestUrl');
    const appBtn = $('#installApp');
    const webBtn = $('#installWeb');
    const statsEl = $('#stats');
    const copyBtn = $('#copyBtn');
    const altInstallLink = $('#altInstallLink');
    const toast = $('#toast');
    const anilistStatusEl = $('#anilistStatus');
    
    // RPDB element
    const rpdbApiKeyEl = $('#rpdbApiKey');

    const CATALOG_NAMES = { trending: 'Trending Now', popular: 'Most Popular', top: 'Top Rated', season: 'Season Releases', airing: 'Currently Airing', movies: 'Top Rated Movies',
      movies_new: 'New Movies', movies_popular: 'Popular Movies', movies_upcoming: 'Upcoming Movies' };
    const anilistListsGroup = $('#anilistListsGroup');
    
    showCountsEl.checked = state.showCounts !== false;
    excludeLongRunningEl.checked = state.excludeLongRunning === true;
    
    // Initialize RPDB settings
    if (rpdbApiKeyEl) rpdbApiKeyEl.value = state.rpdbApiKey || '';

    function showToast(msg, isError) {
      toast.textContent = msg;
      toast.className = 'toast show' + (isError ? ' error' : '');
      setTimeout(() => { toast.className = 'toast'; }, 3000);
    }
    
    async function fetchStats() {
      try {
        const response = await fetch('/api/stats');
        const data = await response.json();
        statsEl.innerHTML = '<span class="stat">Total: ' + (data.totalAnime?.toLocaleString() || '?') + ' anime</span>' +
          '<span class="stat">Series: ' + (data.totalSeries?.toLocaleString() || '?') + '</span>' +
          '<span class="stat">Movies: ' + (data.totalMovies?.toLocaleString() || '?') + '</span>';
      } catch { statsEl.innerHTML = '<span class="stat">7,000+ anime</span>'; }
    }
    
    // ===== CATALOG SELECTION (Choose Catalogs) =====
    function getCatalogName(key) {
      if (CATALOG_NAMES[key]) return CATALOG_NAMES[key];
      // AniList list catalogs: al_listname
      if (key.startsWith('al_')) return 'AniList: ' + key.slice(3).replace(/_/g, ' ');
      return key;
    }
    
    function renderCatalogPills() {
      catalogPillsEl.innerHTML = state.selectedCatalogs.map(key => 
        '<div class="pill" data-key="' + key + '"><span class="txt">' + getCatalogName(key) + '</span><span class="handle" title="Remove">✕</span></div>'
      ).join('');
      
      // Update dropdown - hide already selected items
      Array.from(catalogPicker.options).forEach(opt => {
        if (opt.value) opt.disabled = state.selectedCatalogs.includes(opt.value);
      });
      catalogPicker.value = '';
      
      // Attach remove handlers
      catalogPillsEl.querySelectorAll('.handle').forEach(handle => {
        handle.onclick = () => {
          const key = handle.parentElement.dataset.key;
          // Ensure at least 1 catalog remains
          if (state.selectedCatalogs.length <= 1) {
            showToast('At least one catalog must be selected', true);
            return;
          }
          state.selectedCatalogs = state.selectedCatalogs.filter(c => c !== key);
          persist();
          renderCatalogPills();
          rerender();
        };
      });
    }
    
    // Auto-add catalog on select (no Add button needed)
    catalogPicker.onchange = () => {
      const val = catalogPicker.value;
      if (!val) return;
      
      if (!state.selectedCatalogs.includes(val)) {
        state.selectedCatalogs.push(val);
        persist();
        renderCatalogPills();
        rerender();
        // Keep dropdown open by refocusing (user can continue selecting)
        setTimeout(() => catalogPicker.focus(), 10);
      }
      catalogPicker.value = ''; // Reset to placeholder
    };
    
    catalogClearBtn.onclick = () => {
      // Reset to default 4 catalogs
      state.selectedCatalogs = ['top', 'season', 'airing', 'movies'];
      persist();
      renderCatalogPills();
      rerender();
    };
    
    // Populate user lists in dropdown
    function updateCatalogDropdownWithUserLists() {
      // Clear existing user list options
      anilistListsGroup.innerHTML = '';
      
      // Add AniList lists
      if (state.anilistLists && state.anilistLists.length > 0) {
        anilistListsGroup.style.display = '';
        state.anilistLists.forEach(list => {
          const opt = document.createElement('option');
          // Two backslashes: this script sits inside a template string, and a
          // single one is dropped on the way to the browser, which turned the
          // pattern into "runs of the letter s" (Paused became Pau_ed).
          opt.value = 'al_' + list.name.replace(/\\s+/g, '_');
          opt.textContent = list.name + (list.count ? ' (' + list.count + ')' : '');
          opt.disabled = state.selectedCatalogs.includes(opt.value);
          anilistListsGroup.appendChild(opt);
        });
      } else {
        anilistListsGroup.style.display = 'none';
      }
    }
    
    // Highlight dropdown when new lists available
    function highlightCatalogPicker() {
      catalogPicker.classList.add('highlight-new');
      setTimeout(() => catalogPicker.classList.remove('highlight-new'), 4500);
    }
    
    renderCatalogPills();
    updateCatalogDropdownWithUserLists();

    // ===== CONTENT ORIGIN PILLS =====
    const ORIGIN_NAMES = { JP: 'Japan (JP)', CN: 'China (CN)', KR: 'Korea (KR)', TW: 'Taiwan (TW)' };
    const originPicker = $('#contentOriginPicker');
    const originResetBtn = $('#originReset');
    const originPillsEl = $('#originPills');

    function renderOriginPills() {
      if (!originPillsEl) return;
      originPillsEl.innerHTML = (state.contentOrigins || []).map(code =>
        '<div class="pill" data-key="' + code + '"><span class="txt">' + (ORIGIN_NAMES[code] || code) + '</span><span class="handle" title="Remove">✕</span></div>'
      ).join('');

      if (originPicker) {
        Array.from(originPicker.options).forEach(opt => {
          if (opt.value) opt.disabled = (state.contentOrigins || []).includes(opt.value);
        });
        originPicker.value = '';
      }

      originPillsEl.querySelectorAll('.handle').forEach(handle => {
        handle.onclick = () => {
          const key = handle.parentElement.dataset.key;
          state.contentOrigins = (state.contentOrigins || []).filter(c => c !== key);
          persist();
          renderOriginPills();
          rerender();
        };
      });
    }

    if (originPicker) {
      originPicker.onchange = () => {
        const val = originPicker.value;
        if (!val) return;
        if (!state.contentOrigins) state.contentOrigins = [];
        if (!state.contentOrigins.includes(val)) {
          state.contentOrigins.push(val);
          persist();
          renderOriginPills();
          rerender();
          setTimeout(() => originPicker.focus(), 10);
        }
        originPicker.value = '';
      };
    }

    if (originResetBtn) {
      originResetBtn.onclick = () => {
        state.contentOrigins = [];
        persist();
        renderOriginPills();
        rerender();
      };
    }

    renderOriginPills();

    // ===== MINIMUM RUNTIME SELECTOR =====
    const minRuntimePicker = $('#minRuntimePicker');
    if (minRuntimePicker) {
      minRuntimePicker.value = String(state.minRuntime || 0);
      minRuntimePicker.onchange = () => {
        const val = parseInt(minRuntimePicker.value, 10) || 0;
        state.minRuntime = val;
        persist();
        rerender();
      };
    }

    showCountsEl.onchange = () => { state.showCounts = showCountsEl.checked; persist(); rerender(); };
    excludeLongRunningEl.onchange = () => { state.excludeLongRunning = excludeLongRunningEl.checked; persist(); rerender(); };
    
    function wireToggle(boxId, inputEl) {
      const box = document.getElementById(boxId);
      if (!box) return;
      box.addEventListener('click', (e) => { if (e.target !== inputEl) { inputEl.checked = !inputEl.checked; inputEl.dispatchEvent(new Event('change')); } });
      box.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputEl.checked = !inputEl.checked; inputEl.dispatchEvent(new Event('change')); } });
    }
    wireToggle('toggleShowCounts', showCountsEl);
    wireToggle('toggleExcludeLongRunning', excludeLongRunningEl);
    
    // ===== ANILIST ACCOUNT =====
    // Filled in by the server from its ANILIST_CLIENT_ID setting.
    const ANILIST_CLIENT_ID = '__ANILIST_CLIENT_ID__';
    const anilistAuthBtn = $('#anilistAuthBtn');
    const anilistSetupNote = $('#anilistSetupNote');
    const anilistTokenToggle = $('#anilistTokenToggle');
    const anilistTokenRow = $('#anilistTokenRow');
    const anilistTokenInput = $('#anilistTokenInput');
    const anilistTokenBtn = $('#anilistTokenBtn');
    const trackingBox = $('#trackingBox');
    const watchDelayEl = $('#watchDelay');
    const onlyListedEl = $('#onlyListed');
    const titledPostersEl = $('#titledPosters');
    let savingPrefs = false;
    const activityEl = $('#activity');
    const activityRefresh = $('#activityRefresh');
    const watchingEl = $('#watchingList');
    // Counts asked for with + and - that the server has not confirmed yet:
    // AniList id -> { target, at }
    const wanted = {};
    // Account state from the server: { user, lists, history, pending }
    let account = null;

    function escapeHtml(text) {
      const d = document.createElement('div');
      d.textContent = text == null ? '' : String(text);
      return d.innerHTML;
    }

    function timeAgo(ms) {
      const mins = Math.round((Date.now() - ms) / 60000);
      if (mins < 1) return 'just now';
      if (mins < 60) return mins + ' min ago';
      const hours = Math.round(mins / 60);
      if (hours < 48) return hours + ' h ago';
      return Math.round(hours / 24) + ' days ago';
    }

    const REASONS = {
      'already-completed': 'already completed on AniList',
      'not-on-list': 'not on your list',
      'season-not-mapped': 'this season is not in the id map yet',
      'no-season-counts': 'could not read the season list',
      'episode-out-of-range': 'episode number is past the end of the show',
      'episode-not-aired': 'AniList says this episode has not aired',
      'entry-not-found': 'no AniList entry found',
      'no-anilist-login': 'no AniList login stored',
      'anilist-login-expired': 'AniList login expired, log in again'
    };

    function renderWatching() {
      if (!account) { watchingEl.innerHTML = ''; return; }
      const shows = account.watching || [];
      if (shows.length === 0) { watchingEl.innerHTML = '<div class="help">Nothing in Watching yet.</div>'; return; }
      watchingEl.innerHTML = shows.map(w => {
        const pending = wanted[w.id];
        const shown = pending ? pending.target : w.progress;
        const total = w.episodes ? ' / ' + w.episodes : '';
        const note = pending && pending.leaving ? 'moving to Planning' : (pending && !pending.written ? 'saving' : '');
        const saving = note ? ' <span style="opacity:.6">' + note + '</span>' : '';
        const button = (step, label, sign) =>
          '<button type="button" class="btn btn-outline" data-adjust="' + w.id + '" data-step="' + step + '" aria-label="' + label + ': ' + escapeHtml(w.title) + '" style="padding:2px 12px;min-width:38px">' + sign + '</button>';
        return '<div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.06)">' +
          '<div style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml(w.title) + '</div>' +
          '<div style="white-space:nowrap">' + shown + total + saving + '</div>' +
          button(-1, 'One episode fewer', '&minus;') + button(1, 'One episode more', '+') +
          '</div>';
      }).join('');
    }

    // A count the user set stays on screen until the list the server sends
    // shows it too. The write reaches AniList first and the stored copy of
    // the list a little later; dropping the number in between made it jump
    // back to the old value for a minute.
    function settleWanted() {
      if (!account) return;
      const waiting = {};
      (account.adjusting || []).forEach(a => { waiting[a.mediaId] = true; });
      Object.keys(wanted).forEach(id => {
        const mine = wanted[id];
        const show = (account.watching || []).find(w => String(w.id) === String(id));
        const age = Date.now() - mine.at;
        mine.written = !waiting[id] && age > 4000;
        // A show sent back to Planning is settled once it has left this list.
        const agreed = mine.leaving ? !show : (show && show.progress === mine.target);
        if ((mine.written && agreed) || age > 5 * 60000) delete wanted[id];
      });
    }

    let savePoll = null;
    let savePolls = 0;
    function pollUntilSaved() {
      if (savePoll) return;
      savePolls = 0;
      savePoll = setInterval(async () => {
        savePolls++;
        await loadAccount(false);
        if (Object.keys(wanted).length === 0 || savePolls > 50) { clearInterval(savePoll); savePoll = null; }
      }, 6000);
    }

    watchingEl.addEventListener('click', async e => {
      const btn = e.target.closest('[data-adjust]');
      if (!btn || !account) return;
      const id = Number(btn.getAttribute('data-adjust'));
      const show = (account.watching || []).find(w => w.id === id);
      if (!show) return;
      const current = wanted[id] ? wanted[id].target : show.progress;
      const step = Number(btn.getAttribute('data-step'));
      let target = current + step;
      if (target < 0) target = 0;
      if (show.episodes && target > show.episodes) target = show.episodes;
      // Back to 0 (or minus on a show already at 0) returns the show to
      // Planning. It leaves this list, so ask first. A rewatch stays put.
      const leaving = step < 0 && target === 0 && !show.rewatching;
      if (leaving && wanted[id] && wanted[id].leaving) return;
      if (target === current && !leaving) return;
      if (leaving && !confirm('Move "' + show.title + '" back to Planning? It leaves Watching and its start date is cleared.')) return;
      wanted[id] = { target: target, at: Date.now(), leaving: leaving };
      renderWatching();
      try {
        const res = await fetch('/api/adjust', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: state.userId, mediaId: id, target: target })
        });
        if (!res.ok) throw new Error('refused');
        pollUntilSaved();
      } catch {
        delete wanted[id];
        renderWatching();
        showToast('Could not save that. Try again.');
      }
    });

    function renderActivity() {
      if (!account) { activityEl.innerHTML = ''; return; }
      const rows = [];
      // The sync job is the part that talks to AniList. If it has not checked
      // in for a while, updates and list refreshes are waiting for it.
      if (!account.syncLastSeen) {
        rows.push('<div><span style="color:#ef4444">&#9679;</span> The sync job has never run. Lists and updates start once it does.</div>');
      } else if (Date.now() - account.syncLastSeen > 45 * 60000) {
        rows.push('<div><span style="color:#eab308">&#9679;</span> The sync job last ran ' + timeAgo(account.syncLastSeen) + '. Updates are queued and will be written when it runs again.</div>');
      } else {
        rows.push('<div style="opacity:.7">Sync job ran ' + timeAgo(account.syncLastSeen) + (account.listsFetchedAt ? ' &middot; lists from AniList ' + timeAgo(account.listsFetchedAt) : '') + '</div>');
      }
      // The worker normally starts the sync job itself when there is work.
      // If that stops working (an expired GitHub token), the timer still
      // runs it, only later.
      if (account.trigger && account.trigger.on && account.trigger.status && account.trigger.status !== 'ok' && account.trigger.status !== 'sending') {
        rows.push('<div><span style="color:#eab308">&#9679;</span> Could not start the sync job on demand (' + escapeHtml(account.trigger.status) + '). Updates still arrive, a little later.</div>');
      }
      (account.pending || []).forEach(q => {
        const mins = Math.max(0, Math.ceil((q.dueAt - Date.now()) / 60000));
        const when = q.tries ? 'retry ' + q.tries + ' in ' + mins + ' min (' + escapeHtml(q.lastError) + ')' : (mins ? 'updates in about ' + mins + ' min' : 'updating');
        rows.push('<div>&#9203; ' + escapeHtml(q.videoId) + ' &middot; ' + when + '</div>');
      });
      (account.history || []).forEach(h => {
        if (h.result === 'set' && h.status === 'PLANNING') {
          rows.push('<div><span style="color:#22c55e">&#10003;</span> ' + escapeHtml(h.title) + ' &middot; moved back to Planning &middot; set by hand <span style="opacity:.6">' + timeAgo(h.at) + '</span></div>');
        } else if (h.result === 'updated' || h.result === 'set') {
          const total = h.total ? '/' + h.total : '';
          const done = (h.status === 'COMPLETED' ? ' &middot; completed' : '') + (h.result === 'set' ? ' &middot; set by hand' : '');
          rows.push('<div><span style="color:#22c55e">&#10003;</span> ' + escapeHtml(h.title) + ' &middot; episode ' + h.episode + total + done + ' <span style="opacity:.6">' + timeAgo(h.at) + '</span></div>');
        } else {
          const why = REASONS[h.reason] || h.reason || h.result;
          const name = h.title ? h.title + (h.episode ? ' episode ' + h.episode : '') : h.videoId;
          const color = h.result === 'failed' ? '#ef4444' : '#eab308';
          rows.push('<div><span style="color:' + color + '">&#9679;</span> ' + escapeHtml(name) + ' &middot; not updated: ' + escapeHtml(why) + ' <span style="opacity:.6">' + timeAgo(h.at) + '</span></div>');
        }
      });
      if (rows.length === 1) rows.push('<div>Nothing tracked yet. Play an episode and it will show up here.</div>');
      activityEl.innerHTML = rows.join('');
    }

    function renderAnilistStatus() {
      if (account) {
        let note = '';
        const daysLeft = account.loginExpiresAt ? Math.ceil((account.loginExpiresAt - Date.now()) / 86400000) : null;
        if (account.loginExpired || (daysLeft !== null && daysLeft <= 0)) note = ' &middot; <span style="color:#ef4444">AniList login expired, log in again</span>';
        else if (daysLeft !== null && daysLeft <= 14) note = ' &middot; <span style="color:#eab308">login expires in ' + daysLeft + (daysLeft === 1 ? ' day' : ' days') + ', log in again to renew</span>';
        else if (!account.lists || account.lists.length === 0) note = ' &middot; waiting for the first sync to bring your lists';
        else if (account.loginExpiresAt) note = ' &middot; login good until ' + new Date(account.loginExpiresAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
        anilistStatusEl.innerHTML = '<div class="scrobble-status">' +
          '<span class="icon">&#10003;</span>' +
          '<span>Connected as <span class="user">' + escapeHtml(account.user.name) + '</span>' + note + '</span>' +
          '<button class="disconnect" id="anilistDisconnect">Disconnect</button></div>';
        $('#anilistDisconnect').onclick = async () => {
          try {
            await fetch('/api/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: state.userId }) });
          } catch {}
          account = null;
          state.userId = '';
          state.anilistLists = [];
          state.selectedCatalogs = state.selectedCatalogs.filter(c => !c.startsWith('al_'));
          if (state.selectedCatalogs.length === 0) state.selectedCatalogs = ['top', 'season', 'airing', 'movies'];
          persist();
          renderAnilistStatus();
          updateCatalogDropdownWithUserLists();
          renderCatalogPills();
          rerender();
          showToast('AniList disconnected');
        };
        // The login button comes back once the login has run out or is about to.
        anilistAuthBtn.style.display = (account.loginExpired || (daysLeft !== null && daysLeft <= 14)) ? '' : 'none';
        trackingBox.style.display = '';
      } else {
        anilistStatusEl.innerHTML = '';
        anilistAuthBtn.style.display = '';
        trackingBox.style.display = 'none';
      }
      // The "no app id" note only matters while there is a login button to explain.
      anilistSetupNote.style.display = (!account && !ANILIST_CLIENT_ID) ? '' : 'none';
      renderActivity();
      settleWanted();
      renderWatching();
    }

    // Ask the server what it knows about this install key.
    async function loadAccount(refresh) {
      if (!state.userId) { account = null; renderAnilistStatus(); return; }
      try {
        const res = await fetch('/api/account?uid=' + encodeURIComponent(state.userId) + (refresh ? '&refresh=1' : ''));
        const data = await res.json();
        if (data.connected) {
          account = data;
          // Choices saved with the login. Left alone while one is being saved.
          if (!savingPrefs) titledPostersEl.checked = !!(data.prefs && data.prefs.titledPosters);
          const hadLists = state.anilistLists && state.anilistLists.length > 0;
          // An empty answer while AniList is unreachable must not wipe the
          // list names this page already knows.
          if (data.lists && data.lists.length > 0) {
            state.anilistLists = data.lists;
            persist();
            updateCatalogDropdownWithUserLists();
            if (!hadLists) highlightCatalogPicker();
          }
        } else if (res.ok) {
          // The key is unknown to this server (new deployment, or disconnected elsewhere).
          account = null;
          state.userId = '';
          persist();
        }
      } catch {}
      renderAnilistStatus();
      renderCatalogPills();
      rerender();
    }

    async function connectWithToken(token) {
      showToast('Connecting to AniList...');
      // Ask AniList from this browser who the token belongs to. The server
      // cannot: AniList blocks requests coming from Cloudflare.
      let viewer = null;
      let anilistSaid = '';
      try {
        const r = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ query: 'query { Viewer { id name } }' })
        });
        const j = await r.json();
        viewer = (j && j.data && j.data.Viewer) || null;
        if (!viewer && j && j.errors && j.errors[0]) anilistSaid = j.errors[0].message;
      } catch (err) {
        anilistSaid = 'could not reach AniList';
      }
      if (!viewer) {
        showToast('AniList did not accept this login' + (anilistSaid ? ' (' + anilistSaid + ')' : ''), true);
        return;
      }

      let res, data;
      try {
        res = await fetch('/api/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token, key: state.userId || '', viewer: viewer })
        });
        data = await res.json();
      } catch (err) {
        showToast('Could not reach the addon server', true);
        return;
      }
      if (!res.ok) { showToast(data.error || 'Could not connect', true); return; }

      const firstConnection = !state.selectedCatalogs.some(c => c.startsWith('al_'));
      state.userId = data.key;
      if (firstConnection) {
        // The two lists nearly everyone wants, in front of the stock catalogs.
        state.selectedCatalogs = ['al_Watching', 'al_Planning'].concat(state.selectedCatalogs);
      }
      persist();
      anilistTokenInput.value = '';
      anilistTokenRow.style.display = 'none';
      await loadAccount();
      showToast('Connected as ' + data.user.name);
    }

    if (!ANILIST_CLIENT_ID) {
      anilistSetupNote.innerHTML = 'This server has no AniList app id yet (ANILIST_CLIENT_ID), so the login button is off. You can still paste a token.';
      anilistAuthBtn.disabled = true;
      anilistAuthBtn.style.opacity = '.5';
    }

    anilistAuthBtn.onclick = () => {
      if (!ANILIST_CLIENT_ID) return;
      // AniList sends the browser back to the redirect URL set on the app,
      // with the token after the # where only this page can read it.
      window.location.href = 'https://anilist.co/api/v2/oauth/authorize?client_id=' + ANILIST_CLIENT_ID + '&response_type=token';
    };

    anilistTokenToggle.onclick = (e) => {
      e.preventDefault();
      anilistTokenRow.style.display = anilistTokenRow.style.display === 'none' ? '' : 'none';
      if (anilistTokenRow.style.display !== 'none') anilistTokenInput.focus();
    };
    anilistTokenBtn.onclick = () => {
      const token = anilistTokenInput.value.trim();
      if (token) connectWithToken(token);
    };

    // Token in the URL after the AniList redirect
    function checkUrlForAnilistToken() {
      const hash = window.location.hash;
      if (!hash || hash.indexOf('access_token=') === -1) return false;
      const token = new URLSearchParams(hash.slice(1)).get('access_token');
      // Take it out of the address bar straight away.
      history.replaceState(null, '', window.location.pathname + window.location.search);
      if (!token) return false;
      connectWithToken(token);
      return true;
    }

    // ===== EPISODE TRACKING SETTINGS =====
    watchDelayEl.value = String(state.watchDelay);
    if (watchDelayEl.value === '') watchDelayEl.value = '5';
    onlyListedEl.checked = state.onlyListed === true;
    watchDelayEl.onchange = () => { state.watchDelay = parseInt(watchDelayEl.value, 10) || 0; persist(); rerender(); };
    onlyListedEl.onchange = () => { state.onlyListed = onlyListedEl.checked; persist(); rerender(); };
    titledPostersEl.onchange = async () => {
      if (!state.userId) return;
      const wanted = titledPostersEl.checked;
      savingPrefs = true;
      try {
        const res = await fetch('/api/prefs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: state.userId, titledPosters: wanted })
        });
        if (!res.ok) throw new Error('refused');
        showToast(wanted ? 'Posters with titles: on' : 'Posters with titles: off');
      } catch {
        titledPostersEl.checked = !wanted;
        showToast('Could not save that. Try again.');
      }
      savingPrefs = false;
    };
    activityRefresh.onclick = (e) => { e.preventDefault(); loadAccount(true); };

    // Old builds kept the AniList token in this browser; the server holds it now.
    localStorage.removeItem('animestream_anilist_token');
    localStorage.removeItem('animestream_anilist_expires');

    if (!checkUrlForAnilistToken()) loadAccount();
    
    // ===== DEBRID SETTINGS HANDLERS =====
    if (rpdbApiKeyEl) {
      rpdbApiKeyEl.onchange = () => {
        state.rpdbApiKey = rpdbApiKeyEl.value.trim();
        persist();
        rerender();
      };
      rpdbApiKeyEl.onblur = rpdbApiKeyEl.onchange;
    }
    
    function buildConfigPath() {
      const parts = [];
      if (!state.showCounts) parts.push('showCounts=0');
      if (state.excludeLongRunning) parts.push('excludeLongRunning=1');
      // Only include if different from default (all 4 standard catalogs)
      const defaultCatalogs = ['top', 'season', 'airing', 'movies'];
      const isDefault = state.selectedCatalogs.length === 4 && defaultCatalogs.every(c => state.selectedCatalogs.includes(c));
      if (!isDefault) parts.push('sc=' + state.selectedCatalogs.join(','));
      // Include user ID for user-list catalogs (tokens stored server-side in KV)
      if (state.userId) parts.push('uid=' + state.userId);
      // RPDB API key
      if (state.rpdbApiKey) parts.push('rp=' + encodeURIComponent(state.rpdbApiKey));
      // Content origins (only if any are selected)
      if (state.contentOrigins && state.contentOrigins.length > 0) parts.push('co=' + state.contentOrigins.join(','));
      // Minimum runtime (only if non-zero)
      if (state.minRuntime && state.minRuntime > 0) parts.push('minrt=' + state.minRuntime);
      // Tracking options only matter with an account; 5 minutes is the default
      if (state.userId && state.watchDelay !== 5) parts.push('wd=' + state.watchDelay);
      if (state.userId && state.onlyListed) parts.push('ol=1');
      // Use | as separator (Stremio standard) instead of & (URL query string style)
      return parts.join('|');
    }
    
    // Copy manifest URL to clipboard
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(manifestEl.textContent);
        showToast('Copied! Paste in Stremio > Addons > Add Addon URL');
      } catch {
        // Fallback for older browsers
        const ta = document.createElement('textarea');
        ta.value = manifestEl.textContent;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('Copied! Paste in Stremio > Addons > Add Addon URL');
      }
    };
    
    // Handle install button click - no error detection since stremio:// handler
    // varies by platform and causes false positives. Users can use Copy or Web install.
    appBtn.onclick = (e) => {
      // Just let the default link behavior proceed
      // The stremio:// protocol handler will open Stremio if installed
    };
    
    function rerender() {
      const configPath = buildConfigPath();
      const manifestUrl = configPath ? originHost + '/' + configPath + '/manifest.json' : originHost + '/manifest.json';
      manifestEl.textContent = manifestUrl;
      appBtn.href = configPath ? 'stremio://' + window.location.host + '/' + configPath + '/manifest.json' : 'stremio://' + window.location.host + '/manifest.json';
      webBtn.href = 'https://web.stremio.com/#/addons?addon=' + encodeURIComponent(manifestUrl);
      altInstallLink.href = 'https://web.stremio.com/#/addons?addon=' + encodeURIComponent(manifestUrl);
    }
    
    fetchStats();
    rerender();
  })();
  </script>
</body>
</html>`;

// ===== DATA CACHE (in-memory per worker instance) =====
// Simple in-memory cache - each worker instance maintains its own cache
// Combined with HTTP Cache-Control headers, this provides multi-layer caching:
// 1. In-memory cache (instant, per worker instance)
// 2. Cloudflare edge cache (via Cache-Control headers, shared across requests)
// 3. Browser cache (via Cache-Control headers, per user)
let catalogCache = null;
let filterOptionsCache = null;
let cacheTimestamp = 0;

// Strip HTML tags from text
function stripHtml(html) {
  if (!html) return '';
  return html.replace(/<[^>]*>/g, '').trim();
}

// ===== CINEMETA FALLBACK =====

/**
 * Fetch anime metadata from Cinemeta when not in our catalog
 * This allows us to provide streams for anime that users find via other addons
 * Returns full metadata including poster, description, etc.
 */
async function fetchCinemetaMeta(imdbId, type = 'series') {
  // Check KV cache first - Cinemeta metadata/episode lists rarely change
  const cinemetaType = type === 'movie' ? 'movie' : 'series';
  const kvKey = `cm:meta:${imdbId}:${cinemetaType}`;
  const cached = await edgeCacheGet(kvKey);
  if (cached) {
    return cached;
  }

  try {
    const response = await fetch(`https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbId}.json`, {
      headers: { Accept: 'application/json' }
    });
    
    if (!response.ok) return null;
    
    const data = await response.json();
    if (!data?.meta?.name) return null;
    
    const meta = data.meta;
    
    // Return full metadata that might be useful
    const result = {
      id: imdbId,
      name: meta.name,
      type: cinemetaType,
      poster: meta.poster || null,
      background: meta.background || null,
      description: meta.description || null,
      genres: meta.genres || [],
      releaseInfo: meta.releaseInfo || null,
      runtime: meta.runtime || null,
      videos: meta.videos || [],
      // Flag to indicate if metadata is incomplete
      _hasPoster: !!meta.poster,
      _hasDescription: !!meta.description && meta.description.length > 10,
      _isComplete: !!meta.poster && !!meta.description && meta.description.length > 10
    };
    
    // Cache in KV (24 hour TTL - metadata is very stable)
    edgeCachePut(kvKey, result, KV_TTL.CINEMETA);
    return result;
  } catch (e) {
    console.error('Cinemeta fetch error:', e.message);
    return null;
  }
}

// ===== DATA FETCHING =====

// ID Mappings cache (for AniDB/MAL/synonyms lookup)
async function fetchCatalogData() {
  const now = Date.now();
  
  // Return in-memory cached data if still fresh
  if (catalogCache && filterOptionsCache && (now - cacheTimestamp) < CACHE_TTL * 1000) {
    return { catalog: catalogCache, filterOptions: filterOptionsCache };
  }
  
  // Try KV first (avoids GitHub raw subrequests on cold starts)
  // idx: slim index (~7MB, fields used by handlers) — much cheaper to parse
  // than the 16MB full catalog blob, which remains as fallback.
  const indexKvKey = `idx:${CACHE_BUSTER}`;
  const catalogKvKey = `catalog:${CACHE_BUSTER}`;
  const filtersKvKey = `filters:${CACHE_BUSTER}`;

  const [kvIndex, kvFilters] = await Promise.all([
    kvCacheGet(indexKvKey),
    kvCacheGet(filtersKvKey),
  ]);

  if (kvIndex && kvFilters) {
    catalogCache = kvIndex.catalog || kvIndex;
    filterOptionsCache = kvFilters;
    cacheTimestamp = now;
    console.log(`[loadCatalogData] Loaded ${catalogCache.length} entries from slim index (version: ${kvIndex.version || 'unknown'})`);
    return { catalog: catalogCache, filterOptions: filterOptionsCache };
  }

  const kvCatalog = await kvCacheGet(catalogKvKey);

  if (kvCatalog && kvFilters) {
    // KV catalog value is the catalog array directly
    catalogCache = kvCatalog.catalog || kvCatalog;
    filterOptionsCache = kvFilters;
    cacheTimestamp = now;
    console.log(`[loadCatalogData] Loaded ${catalogCache.length} entries from KV (version: ${kvCatalog.version || 'unknown'})`);
    return { catalog: catalogCache, filterOptions: filterOptionsCache };
  }
  
  // Fallback: fetch from GitHub raw and populate KV
  try {
    // Fetch both files in parallel (use cache buster to force refresh after updates)
    const [catalogRes, filterRes] = await Promise.all([
      fetch(`${GITHUB_RAW_BASE}/catalog.json?v=${CACHE_BUSTER}`, {
        cf: { cacheTtl: CACHE_TTL, cacheEverything: true }
      }),
      fetch(`${GITHUB_RAW_BASE}/filter-options.json?v=${CACHE_BUSTER}`, {
        cf: { cacheTtl: CACHE_TTL, cacheEverything: true }
      })
    ]);
    
    if (!catalogRes.ok || !filterRes.ok) {
      throw new Error(`Failed to fetch data: catalog=${catalogRes.status}, filter=${filterRes.status}`);
    }
    
    const catalogData = await catalogRes.json();
    // The catalog.json has a nested structure: { catalog: [...], stats: {...}, ... }
    catalogCache = catalogData.catalog || catalogData;
    filterOptionsCache = await filterRes.json();
    cacheTimestamp = now;
    
    // Store in KV for future cold starts (no TTL - versioned by key)
    // Store the full catalogData object (includes version + catalog array)
    kvCachePut(catalogKvKey, catalogData, KV_TTL.CATALOG);
    kvCachePut(filtersKvKey, filterOptionsCache, KV_TTL.FILTERS);
    
    console.log(`[loadCatalogData] Loaded ${catalogCache.length} entries from GitHub (KV populated, version: ${catalogData.version || 'unknown'})`);
    
    return { catalog: catalogCache, filterOptions: filterOptionsCache };
  } catch (error) {
    console.error('Error fetching data from GitHub:', error);
    
    // Return cached data even if expired, if available
    if (catalogCache && filterOptionsCache) {
      return { catalog: catalogCache, filterOptions: filterOptionsCache };
    }
    
    throw error;
  }
}

// ===== HELPER FUNCTIONS =====


function parseGenreFilter(genre) {
  if (!genre) return null;
  return genre.replace(/\s*\(\d+\)$/, '').trim();
}


// ===== STOCK CATALOG TABLES (hidden duplicates, non-anime, overrides) =====


function isSeriesType(anime) {
  if (anime.subtype === 'movie') return false;
  let runtime = anime.runtime;
  if (typeof runtime === 'string') {
    const match = runtime.match(/(\d+)/);
    runtime = match ? parseInt(match[1]) : 0;
  }
  if (anime.subtype === 'special' && runtime >= 100) return false;
  return true;
}

// Filter out entries that are separate seasons of shows already covered by a main entry
// These have IMDB IDs that cover all seasons, so we don't need separate catalog entries
// NOTE: Only hide entries whose main series is ONGOING. If main is FINISHED but this season is ONGOING,
// keep this entry visible so it appears in "Currently Airing"
const HIDDEN_DUPLICATE_ENTRIES = new Set([
  // Standalone season entries that should be hidden in favor of parent series
  // These are separate catalog entries for seasons that are already covered by the main entry
  'tt36956670',   // JJK: Hidden Inventory/Premature Death (S2 - covered by tt12343534)
  'tt14331144',   // JJK 0 movie (covered by tt12343534 as a prequel movie)
  'mal-57658',    // JJK: The Culling Game Part 1 (S3 - covered by tt12343534)
  'mal-59978',    // Frieren 2nd Season (covered by tt22248376)
  // Add more as needed
]);


// Non-anime entries to filter from catalogs
// These are Western animation, anime-inspired content, donghua (Chinese), or fan animations
const NON_ANIME_BLACKLIST = new Set([
  // Western Animation
  'tt15248880', // Adventure Time: Fionna & Cake
  'tt1305826',  // Adventure Time
  'tt4501334',  // Adventure Time (duplicate)
  'tt11165358', // Adventure Time: Distant Lands
  'tt5161450',  // Adventure Time: The Wand
  'tt0373732',  // The Boondocks
  'tt0278238',  // Samurai Jack
  'tt11126994', // Arcane
  'tt8050756',  // The Owl House
  'tt12895414', // The SpongeBob SquarePants Anime
  'tt29661543', // #holoEN3DRepeat
  'tt9362722',  // Spider-Man: Across the Spider-Verse
  'tt4633694',  // Spider-Man: Into The Spider-Verse
  'tt16360004', // Spider-Man: Beyond the Spider-Verse
  'tt14205554', // K-POP DEMON HUNTERS (Netflix)
  'tt0417299',  // Avatar: The Legend So Far
  'tt3975938',  // The Legend of Korra Book 2
  'tt13660822', // Avatar: Super Deformed Shorts
  'tt16026746', // X-Men '97
  'tt14069590', // DOTA: Dragon's Blood (Studio Mir)
  'tt12605636', // Onyx Equinox (Crunchyroll Studios)
  'tt8170404',  // Ballmastrz (Adult Swim)
  'tt0127379',  // Johnny Cypher in Dimension Zero
  'tt12588448', // Larva Island (Korean CGI)
  'tt0934701',  // Ni Hao, Kai-Lan (Nickelodeon)
  'tt10428604', // Magic: The Gathering (Netflix)
  'tt0423746',  // Super Robot Monkey Team (Disney)
  'tt2080922',  // Oscar's Oasis (French CGI)
  'tt0077687',  // The Hobbit 1977 (Rankin/Bass)
  'tt4499280',  // Solo: A Star Wars Story
  'tt32915621', // Valoran Town (LoL, Chinese)
  'tt28786861', // Justice League x RWBY Part 2 (DC/Rooster Teeth)
  'tt4717402',  // MFKZ (French production)
  'tt0343314',  // Teen Titans (US, Warner Bros. Animation)
  'tt2218106',  // Teen Titans Go! (US, Warner Bros. Animation)
  'tt2098999',  // Amphibia (Disney)
  'mal-45749',  // Amphibia Season Three (Disney)
  'tt6517102',  // Castlevania (Netflix, US production)
  'tt14833612', // Castlevania: Nocturne (Netflix, US)
  'tt11680642', // Pantheon (AMC, US production)
  'tt21056886', // Scavengers Reign (Max, US production)
  'tt9288848',  // Pacific Rim: The Black (Netflix, Polygon Pictures but US IP)
  
  // Avatar: The Last Airbender (US production, Nickelodeon)
  'mal-7926',   // Avatar: The Last Airbender Book 3: Fire
  'mal-7937',   // Avatar: The Last Airbender Book 2: Earth
  'mal-7936',   // Avatar: The Last Airbender Book 1: Water
  'mal-11839',  // Avatar: The Legend So Far
  'mal-11842',  // Avatar Pilot
  
  // Legend of Korra (US production, Nickelodeon)
  'mal-7927',   // The Legend of Korra Book 1: Air
  'mal-7938',   // The Legend of Korra Book 2: Spirits
  'mal-8077',   // The Legend of Korra Book 3: Change
  'mal-8706',   // The Legend of Korra Book 4: Balance
  'mal-11565',  // The Re-telling of Korra's Journey
  
  // DOTA: Dragon's Blood (Studio Mir, Korean/US)
  'mal-44413',  // DOTA: Dragon's Blood Book II
  'mal-46257',  // DOTA: Dragon's Blood: Book III
  
  // RWBY (Rooster Teeth, US production)
  'tt3066242',  // RWBY
  'tt21198914', // RWBY (duplicate IMDB)
  'tt35253928', // RWBY II World of Remnant
  'tt5660680',  // RWBY: Chibi
  'tt19389868', // RWBY: Ice Queendom
  'tt28695882', // RWBY Volume 9: Beyond
  'mal-11013',  // RWBY Prologue Trailers
  'mal-12629',  // RWBY IV Character Short
  'mal-8707',   // RWBY II World of Remnant
  'mal-13649',  // RWBY V: Character Shorts
  'mal-11439',  // RWBY III World of Remnant
  'mal-13248',  // RWBY Chibi 2
  'mal-12669',  // RWBY IV World of Remnant
  'mal-14240',  // RWBY Chibi 3
  'mal-41936',  // RWBY VI: Character Short
  'mal-12674',  // RWBY: The Story So Far
  'mal-47335',  // RWBY Vol. X
  'tt24548912', // Justice League x RWBY Part 1
  'mal-48814',  // RWBY Volume 9: Bonus Ending Animatic
  'mal-48799',  // RWBY Volume 9: Beyond
  
  // Adventure Time (Cartoon Network, US)
  'mal-13768',  // Adventure Time Season 8
  'mal-41118',  // Adventure Time Season 10
  'mal-13766',  // Adventure Time Season 6
  'mal-13767',  // Adventure Time Season 7
  'mal-13770',  // Adventure Time: Graybles Allsorts
  'mal-13771',  // Adventure Time Short: Frog Seasons
  
  // Steven Universe (Cartoon Network, US)
  'mal-11215',  // Steven Universe Season 2 Specials
  'mal-11100',  // Steven Universe Pilot
  'mal-13424',  // Steven Universe Season 4 Specials
  
  // Star vs. the Forces of Evil (Disney, US)
  'tt2758770',  // Star vs. the Forces of Evil
  'mal-13533',  // Star vs. The Forces of Evil: The Battle for Mewni
  
  // Teen Titans (US, Warner Bros.)
  'mal-11483',  // Teen Titans: The Lost Episode
  'tt10548944', // Teen Titans Go! vs. Teen Titans
  
  // Voltron (US production)
  'tt1669774',  // Voltron Force
  'tt0164303',  // Voltron: The Third Dimension
  
  // The Dragon Prince (US, Wonderstorm)
  'tt8688814',  // The Dragon Prince
  
  // Gen:Lock (Rooster Teeth, US)
  'mal-42560',  // Gen:Lock Character Reveal Teasers
  
  // Gravity Falls (Disney, US)
  'mal-47514',  // Gravity Falls Pilot
  
  // Amphibia (Disney, US)
  'mal-45754',  // Disney Theme Song Takeover-Amphibia
  'tt20190086', // Amphibia Chibi Tiny Tales
  
  // Donghua (Chinese Animation) - not Japanese anime
  'tt11755260', // The Daily Life of the Immortal King
  'tt14986786', // Perfect World
  'tt15788086', // Stellar Transformation
  'tt19902148', // Throne of Seal
  'tt27517921', // Against the Gods
  'tt27432264', // Renegade Immortal
  'tt30629237', // Wan Jie Qi Yuan
  'tt37578217', // Ling Cage
  'tt32801071', // Perfect World Movie
  'tt20603126', // Thousands of worlds
  'tt33968201', // Spring and Autumn
  'tt15832382', // Hong Ling Jin Xia
  'tt28863606', // God of Ten Thousand Realms
  'tt6859260',  // The King's Avatar
]);

// Manual poster overrides for anime with broken/missing metahub posters
// These are typically new/upcoming anime that Metahub doesn't have yet
// V5 cleanup: Removed items NOT IN CATALOG or with good Fribb/IMDB matches
const POSTER_OVERRIDES = {
  // === NEW/UPCOMING ANIME (Metahub doesn't have posters yet) ===
  'tt38268282': 'https://media.kitsu.app/anime/49847/poster_image/large-f9a0fe19d2d2647e295046f779bc2e97.jpeg', // Steel Ball Run: JoJo's Bizarre Adventure
  'tt36294552': 'https://media.kitsu.app/anime/47243/poster_image/large-5f135e0ade6ef5b784e4ddf0342c3330.jpeg', // Trigun Stargaze
  'tt37532731': 'https://media.kitsu.app/anime/49372/poster_image/large-13c34534bcbb483eff2e4bd8c6124430.jpeg', // You and I are Polar Opposites
  'tt36592708': 'https://media.kitsu.app/anime/48198/poster_image/large-b8e67c6a35c2a5e94b5c0b82e0f5a3c7.jpeg', // There's No Freaking Way I'll be Your Lover! (S1)
  'tt39254742': 'https://media.kitsu.app/anime/50180/poster_image/large-7b7ec122dbdf5f2fd845648a1a207a2a.jpeg', // There's No Freaking Way ~Next Shine~ (S2)
  
  // === LEGACY POSTER OVERRIDES ===
  'tt38691315': 'https://media.kitsu.app/anime/50202/poster_image/large-b0a51e52146b1d81d8d0924b5a8bbe82.jpeg', // Style of Hiroshi Nohara Lunch - imdb_v5_medium
  'tt12787182': 'https://media.kitsu.app/anime/poster_images/43256/large.jpg', // Fushigi Dagashiya: Zenitendou
  'tt1978960': 'https://media.kitsu.app/anime/poster_images/5007/large.jpg', // Knyacki!
  'tt37776400': 'https://media.kitsu.app/anime/50096/poster_image/large-9ca5e6ff11832a8bf554697c1f183dbf.jpeg', // Dungeons & Television
  'tt37509404': 'https://media.kitsu.app/anime/49961/poster_image/large-3f376bc5492dd5de03c4d13295604f95.jpeg', // Gekkan! Nanmono Anime
  'tt39281420': 'https://media.kitsu.app/anime/50253/poster_image/large-5c560f04c35705e046a945dfc5c5227f.jpeg', // Koala's Diary
  'tt36270770': 'https://media.kitsu.app/anime/46581/poster_image/large-eb771819d7a6a152d1925f297bcf1928.jpeg', // ROAD OF NARUTO
  'tt27551813': 'https://cdn.myanimelist.net/images/anime/1921/135489l.jpg', // Idol (fribb_kitsu but MAL poster better)
  'tt39287518': 'https://media.kitsu.app/anime/49998/poster_image/large-16edb06a60a6644010b55d4df6a2012a.jpeg', // Kaguya-sama Stairway
  'tt37196939': 'https://media.kitsu.app/anime/49966/poster_image/large-420c08752313cc1ad419f79aa4621a8d.jpeg', // Wash it All Away
  'tt39050141': 'https://media.kitsu.app/anime/50371/poster_image/large-e9aaad3342085603c1e3d2667a5954ab.jpeg', // Love Through A Prism
  'tt32482998': 'https://media.kitsu.app/anime/50431/poster_image/large-22e1364623ae07665ab286bdbad6d02c.jpeg', // Duel Masters LOST
};

/**
 * AniList's trailer for a card or page id, from the rows file: an IMDb id
 * (every season behind it is considered) or one of the addon's own ids.
 */
function anilistTrailerFor(rows, id) {
  if (!rows) return null;
  const number = imdbNumber(id);
  if (number != null) return trailerOf(rows.byImdb.get(number));
  const parsed = parseMetaId(id);
  return parsed?.anilist ? (rows.byId.get(parsed.anilist)?.yt || null) : null;
}

/**
 * Does the install behind this catalog request want posters with titles?
 * One read of the install's record (kept in memory for a minute).
 */
async function wantsTitledPosters(path, env) {
  const uid = installKeyOfPath(path);
  if (!uid) return false;
  return prefsOf(await getUserTokens(uid, env)).titledPosters;
}

/** The install key in a catalog request's address, or '' when it has none. */
function installKeyOfPath(path) {
  const match = path.match(/^\/([^\/]+)\/catalog\//);
  return match ? parseConfig(match[1]).userId : '';
}

// How long an app may keep a row that depends on an install's saved choices.
const PERSONAL_ROW_MAX_AGE = 60;

/** The same answer, with the app told to ask again after a minute. */
function shortLivedForApp(response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `private, max-age=${PERSONAL_ROW_MAX_AGE}`);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * Apply RPDB rating posters when user has an API key
 * RPDB overlays ratings on posters - looks great in Stremio
 * @param {Object} meta - Formatted anime meta with poster
 * @param {string} rpdbApiKey - User's RPDB API key
 * @returns {Object} Meta with poster potentially replaced by RPDB version
 */
function applyRpdbPoster(meta, rpdbApiKey) {
  if (!rpdbApiKey || !meta || !meta.id) return meta;
  
  // RPDB only works with IMDB IDs
  if (!meta.id.startsWith('tt')) return meta;
  
  // Replace poster with RPDB URL
  // Format: https://api.ratingposterdb.com/{api_key}/imdb/poster-default/{imdb_id}.jpg
  meta.poster = `https://api.ratingposterdb.com/${rpdbApiKey}/imdb/poster-default/${meta.id}.jpg`;
  
  return meta;
}


// Manual metadata overrides for anime with incomplete catalog data
// V5 cleanup: Removed items NOT IN CATALOG, kept items that still need enhancements
// Items with fribb_kitsu/imdb_v5_high matches may still need background/cast overrides
const METADATA_OVERRIDES = {
  'tt12343534': { // Jujutsu Kaisen - catalog has ONA metadata (Kitsu 43748) instead of TV series (Kitsu 42765)
    runtime: '24 min',
    episodes: 24,
    episodeCount: 24,
    subtype: 'TV'
  },
  'tt38691315': { // Style of Hiroshi Nohara Lunch - imdb_v5_medium
    runtime: '24 min',
    rating: 6.4,
    genres: ['Animation', 'Comedy']
  },
  'tt38037498': { // There was a Cute Girl in the Hero's Party - imdb_v5_medium
    rating: 7.6,
    genres: ['Animation', 'Action', 'Adventure', 'Fantasy']
  },
  'tt38798044': { // The Case Book of Arne - fribb_kitsu
    rating: 6.5,
    genres: ['Animation', 'Mystery']
  },
  'tt12787182': { // Fushigi Dagashiya - imdb_v5_high
    runtime: '10 min',
    rating: 6.15,
    genres: ["Mystery"],
    background: 'https://cdn.myanimelist.net/images/anime/1602/150098l.jpg',
    cast: ["Iketani, Nobue","Katayama, Fukujuurou","Hasegawa, Ikumi"],
  },
  'tt38652044': { // Isekai no Sata - fribb_kitsu
    runtime: '23 min',
    rating: 5.48,
    genres: ["Action","Adventure","Fantasy","Isekai"],
    background: 'https://cdn.myanimelist.net/images/anime/1282/102248l.jpg',
    cast: ["Takahashi, Rie","Amasaki, Kouhei","Kubo, Yurika","Mizumori, Chiko","Mano, Ayumi"],
  },
  'tt38646949': { // Majutsushi Kunon - fribb_kitsu
    rating: 6.7,
    genres: ["Fantasy"],
    background: 'https://cdn.myanimelist.net/images/anime/1704/154459l.jpg',
    cast: ["Hayami, Saori","Uchida, Maaya","Inomata, Satoshi","Shimazaki, Nobunaga","Okamura, Haruka"],
  },
  'tt37776400': { // Dungeons & Television - imdb_v5_medium
    rating: 6.64,
    genres: ["Adventure","Fantasy"],
    background: 'https://cdn.myanimelist.net/images/anime/1874/151419l.jpg',
    cast: ["Haneta, Chika","Matsuzaki, Nana","Ishiguro, Chihiro","Okada, Yuuki"],
  },
  'tt37509404': { // Gekkan! Nanmono Anime - imdb_v5_medium
    genres: ["Slice of Life","Anthropomorphic"],
    background: 'https://cdn.myanimelist.net/images/anime/1581/150017l.jpg',
    cast: ["Hikasa, Youko","Izawa, Shiori","Kitou, Akari","Shiraishi, Haruka","Ootani, Ikue"],
  },
  'tt39281420': { // Koala Enikki - imdb_v5_medium
    rating: 6.31,
    genres: ["Slice of Life","Anthropomorphic"],
    background: 'https://cdn.myanimelist.net/images/anime/1987/152302l.jpg',
    cast: ["Uchida, Aya"],
  },
  'tt1978960': { // Knyacki! - imdb_v5_high
    background: 'https://cdn.myanimelist.net/images/anime/2/55107l.jpg',
  },
  'tt34852231': { // Gnosia - fribb_kitsu
    runtime: '25 min',
    cast: ["Hasegawa, Ikumi","Anzai, Chika","Nakamura, Yuuichi","Sakura, Ayane","Seto, Asami"],
  },
  'tt32832424': { // Haigakura - fribb_kitsu
    runtime: '23 min',
    rating: 5.91,
  },
  'tt38980285': { // Darwin Jihen - fribb_kitsu
    runtime: '24 min',
    rating: 6.75,
  },
  'tt32336365': { // Ikoku Nikki - fribb_kitsu
    runtime: '23 min',
    rating: 7.97,
  },
  'tt38646611': { // Hanazakari no Kimitachi e - fribb_kitsu
    runtime: '4 min',
  },
  'tt38978132': { // Kizoku Tensei - fribb_kitsu
    rating: 6.43,
    cast: ["Nanami, Karin","Tachibana, Azusa","Sumi, Tomomi Jiena","Yusa, Kouji","Kawanishi, Kengo"],
  },
  'tt27517921': { // Nitian Xie Shen - imdb_v5_medium
    rating: 7.81,
  },
  'tt38980445': { // Mayonaka Heart Tune - fribb_kitsu
    runtime: '23 min',
    rating: 7.26,
  },
  'tt27432264': { // Xian Ni - imdb_v5_high
    rating: 8.44,
  },
  'tt34710525': { // Cat's Eye (2025) - fribb_kitsu
    runtime: '25 min',
    rating: 7.22,
  },
  'tt27865962': { // Beyblade X - fribb_kitsu
    runtime: '23 min',
    rating: 6.8,
  },
  'tt37196939': { // Kirei ni Shitemoraemasu ka - fribb_kitsu
    runtime: '23 min',
    rating: 6.96,
  },
  'tt38969275': { // Maou no Musume - fribb_kitsu
    runtime: '23 min',
    rating: 7.24,
  },
  'tt38037470': { // SI-VIS - fribb_kitsu
    runtime: '23 min',
    rating: 5.98,
  },
  'tt31608637': { // Xianwu Dizun - imdb_v5_medium
    rating: 7.24,
  },
  'tt33309549': { // Shibou Yuugi - fribb_kitsu
    runtime: '26 min',
    rating: 7.88,
  },
  'tt38253018': { // Osananajimi to wa - fribb_kitsu
    runtime: '25 min',
    rating: 7.35,
  },
  'tt37137805': { // Champignon no Majo - fribb_kitsu
    runtime: '24 min',
    rating: 7.31,
  },
  'tt38128737': { // Ganglion - fribb_kitsu
    runtime: '3 min',
    rating: 6.06,
  },
  'tt34623148': { // Kagaku×Bouken Survival! - imdb_v5_medium
    description: 'The series follows children in various adventurous situations while weaving information about science into the story.',
  },
  'tt33349897': { // Kono Kaisha ni Suki - fribb_kitsu
    runtime: '23 min',
  },
  'tt28197251': { // Chao Neng Lifang - imdb_v5_high
    cast: ["Hioka, Natsumi","Yomichi, Yuki","Nanase, Ayaka","Takahashi, Shinya","Yamamoto, Kanehira"],
  },
  'tt0306365': { // Nintama Rantarou - fribb_kitsu
    runtime: '10 min',
  },
  'tt0367414': { // Sore Ike! Anpanman - fribb_kitsu
    runtime: '24 min',
  },
  'tt32832433': { // Touhai - fribb_kitsu
    runtime: '23 min',
  },
  'tt38572776': { // Potion, Wagami wo Tasukeru - imdb_v5_high
    runtime: '13 min',
  },
  'tt32535912': { // Watari-kun - fribb_kitsu
    runtime: '23 min',
  },
  'tt35769369': { // Chitose-kun - fribb_kitsu
    rating: 7.22,
  },
  'tt38648925': { // Jack-of-All-Trades - imdb_v5_high
    rating: 6.1,
  },
  'tt37499375': { // Digimon Beatbreak - fribb_kitsu
    rating: 7.05,
  },
  'tt28022382': { // Douluo Dalu 2 - imdb_v5_high
    rating: 7.94,
  },
  'tt17163876': { // Ninjala - fribb_kitsu
    rating: 5.75,
  },
  'tt15816496': { // Ni Tian Zhizun - imdb_v5_high
    rating: 7.28,
  },
  'tt35346388': { // #Compass 2.0 - fribb_kitsu
    rating: 5.86,
  },
  'tt38976904': { // Goumon Baito-kun - fribb_kitsu
    rating: 6.35,
  },
  'tt34715295': { // Tono to Inu - fribb_kitsu
    rating: 6.68,
  },
  'tt36632066': { // Odayaka Kizoku - fribb_kitsu
    rating: 6.75,
  },
  'tt33501934': { // Mushen Ji - imdb_v5_high
    rating: 8.24,
  },
  'tt36270770': { // ROAD OF NARUTO - imdb_v5_high
    genres: ['Action', 'Fantasy', 'Martial Arts'],
    cast: ['Sugiyama, Noriaki', 'Takeuchi, Junko'],
  },
  'tt27551813': { // Idol - fribb_kitsu
    genres: ['School', 'Music', 'Slice of Life', 'Comedy', 'Sci-Fi', 'Mecha'],
  },
  'tt21030032': { // Oshi no Ko
    runtime: '30 min',
  },
  // Removed (NOT IN CATALOG after v5):
  // tt37578217 (Ling Cage), tt35348212 (Kaijuu Sekai Seifuku), tt37836273 (Shuukan Ranobe),
  // tt26443616, tt37364267, tt37894464, tt32158870, tt13352178, tt37532599, tt12826684,
  // tt0283783, tt26997679, tt37815384, tt34852961, tt27617390, tt36270200, tt37536527,
  // tt34382834, tt32649136, tt36534643, tt13544716, tt38647635
};

function isHiddenDuplicate(anime) {
  return HIDDEN_DUPLICATE_ENTRIES.has(anime.id);
}

function isNonAnime(anime) {
  const id = anime.id || anime.imdb_id;
  return NON_ANIME_BLACKLIST.has(id);
}


// Fix HTML entities in descriptions
function decodeHtmlEntities(str) {
  if (!str) return str;
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x2014;/g, '—')
    .replace(/&#x2013;/g, '–')
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (match, dec) => String.fromCharCode(dec))
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => String.fromCharCode(parseInt(hex, 16)));
}


function isMovieType(anime) {
  if (anime.subtype === 'movie') return true;
  let runtime = anime.runtime;
  if (typeof runtime === 'string') {
    const match = runtime.match(/(\d+)/);
    runtime = match ? parseInt(match[1]) : 0;
  }
  if (anime.subtype === 'special' && runtime >= 100) return true;
  return false;
}

// ===== FORMAT FUNCTIONS =====

function formatAnimeMeta(anime) {
  const formatted = { ...anime };
  
  // Apply metadata overrides first
  if (METADATA_OVERRIDES[anime.id]) {
    const overrides = METADATA_OVERRIDES[anime.id];
    Object.assign(formatted, overrides);
  }
  
  formatted.type = anime.subtype === 'movie' ? 'movie' : 'series';
  
  if (formatted.rating !== null && formatted.rating !== undefined && !isNaN(formatted.rating)) {
    formatted.imdbRating = formatted.rating.toFixed(1);
  }
  
  if (formatted.year) {
    formatted.releaseInfo = formatted.year.toString();
  }
  
  // Decode HTML entities in description (fixes &apos;, &#x2014;, etc.)
  if (formatted.description) {
    formatted.description = decodeHtmlEntities(formatted.description);
    if (formatted.description.length > 200) {
      formatted.description = formatted.description.substring(0, 200) + '...';
    }
  }
  
  // Poster priority:
  // 1) Manual override (for specific broken posters via POSTER_OVERRIDES)
  // 2) Metahub for any anime with IMDB ID (has nice title overlay like Cinemeta)
  // 3) Fallback to catalog poster (Kitsu) for non-IMDB content
  if (POSTER_OVERRIDES[anime.id]) {
    formatted.poster = POSTER_OVERRIDES[anime.id];
  } else if (anime.id && anime.id.startsWith('tt')) {
    // Use Metahub for all IMDB content - has title overlays like Cinemeta
    formatted.poster = `https://images.metahub.space/poster/medium/${anime.id}/img`;
  }
  // If no IMDB ID, keep the catalog poster (Kitsu)
  
  return formatted;
}

// ===== SEARCH FUNCTION =====

// Lowercase, accents and punctuation dropped: "Dr. STONE" and "dr stone",
// "Steins;Gate" and "steins gate", "Re:ZERO" and "re zero" all compare equal.
function normalizeTitle(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * How well one title matches a query, 0 for not at all. From best to worst:
 * the title is the query; starts with it; contains it at a word start; every
 * query word starts a word of the title; the query sits inside a word.
 */
function scoreTitle(title, q, words) {
  if (title === q) return 1000;
  if (title.startsWith(q + ' ')) return 600;
  if (title.startsWith(q)) return 500;
  if ((' ' + title).includes(' ' + q)) return 300;
  const tokens = title.split(' ');
  // Every query word starts a word of the title. A word of one or two
  // letters has to be a whole word, or "dr stone" also finds "dragon stone".
  if (words.every(w => tokens.some(t => (w.length < 3 ? t === w : t.startsWith(w))))) return 200;
  if (q.length >= 4 && title.includes(q)) return 120;
  return 0;
}

/**
 * Title search. A result has to match the whole query, not one stray word of
 * it: "dr stone" finds Dr. STONE, not every title containing "dr" (Dream,
 * Drop).
 *
 * A show is found by its main title or by any other title it is known by
 * (`alt`, built by upload-to-kv.js: romaji, Japanese, short names), so
 * "shingeki no kyojin", "進撃の巨人" and "aot" all find Attack on Titan. A
 * match on another title ranks just under the same match on the main one.
 * After titles come a query that is a genre or a studio, and last a
 * description that mentions it.
 */
function searchDatabase(catalogData, query, targetType = null) {
  const q = normalizeTitle(query);
  if (q.length < 2) return [];
  const words = q.split(' ');

  const scored = [];

  for (const anime of catalogData) {
    // In search, allow recaps and music videos (just exclude blacklisted non-anime)
    if (isHiddenDuplicate(anime)) continue;
    if (isNonAnime(anime)) continue;
    if (targetType === 'series' && !isSeriesType(anime)) continue;
    if (targetType === 'movie' && !isMovieType(anime)) continue;

    let score = scoreTitle(normalizeTitle(anime.name), q, words);

    if (score < 960 && anime.alt) {
      for (const title of anime.alt) {
        // Cheap test first: most other titles share nothing with the query.
        if (!title.includes(words[0])) continue;
        const s = scoreTitle(title, q, words) - 40;
        if (s > score) score = s;
      }
    }

    if (score <= 0) {
      if ((anime.genres || []).some(g => normalizeTitle(g) === q) ||
          (anime.studios || []).some(st => { const n = normalizeTitle(st); return n === q || n.startsWith(q + ' '); })) {
        score = 60;
      } else if (q.length >= 5 && normalizeTitle(anime.description).includes(q)) {
        score = 20;
      }
    }

    if (score > 0) {
      score += (anime.rating || 0) / 10;
      scored.push({ anime, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.anime.rating || 0) - (a.anime.rating || 0);
  });

  return scored.map(s => s.anime);
}

// ===== THE ADDON'S OWN ROWS (from AniList, lib/rows.js) =====

/**
 * The rows file the weekly job built from AniList, or null when it has not
 * been uploaded (the stock catalog then answers the rows it can).
 */
let rowsMemo = null;                 // { data, at }
const ROWS_MEMORY_MS = 30 * 60000;   // re-read from KV this often: the file changes once a day

async function loadRows() {
  if (rowsMemo && Date.now() - rowsMemo.at < ROWS_MEMORY_MS) return rowsMemo.data;

  let data = null;
  try {
    data = __ENV?.API_CACHE ? await __ENV.API_CACHE.get(`rows:${CACHE_BUSTER}`, 'json') : null;
  } catch (e) {
    console.error('[Rows] Could not read the rows file:', e.message);
  }
  if (!Array.isArray(data?.series) || !Array.isArray(data?.films)) data = null;

  if (!data) {
    // A failed read keeps the copy already in memory, and a missing file is
    // looked for again in a minute rather than in half an hour.
    const previous = rowsMemo?.data || null;
    rowsMemo = { data: previous, at: Date.now() - ROWS_MEMORY_MS + 60000 };
    return previous;
  }

  Object.defineProperty(data, 'byId', {
    value: new Map([...data.series, ...data.films].map(e => [e.id, e])),
    enumerable: false,
  });
  // The AniList entries behind each IMDb id (the seasons of a show share
  // one), for the trailer that goes with a card or a page.
  const byImdb = new Map();
  for (const entry of [...data.series, ...data.films]) {
    const number = imdbNumber(stremioIdForAnilist(entry.id, entry.format).id);
    if (number == null) continue;
    if (!byImdb.has(number)) byImdb.set(number, []);
    byImdb.get(number).push(entry);
  }
  Object.defineProperty(data, 'byImdb', { value: byImdb, enumerable: false });
  // IMDb numbers that have a proper wide backdrop (lib/posters.js).
  Object.defineProperty(data, 'backdropSet', {
    value: new Set(Array.isArray(data.backdrops) ? data.backdrops : []),
    enumerable: false,
  });
  // IMDb numbers whose title exists as artwork (lib/posters.js).
  Object.defineProperty(data, 'logoSet', {
    value: new Set(Array.isArray(data.logos) ? data.logos : []),
    enumerable: false,
  });
  // IMDb numbers whose logo is too dark to read and has a lighter copy
  // (scripts/build-logos.mjs, lib/posters.js).
  Object.defineProperty(data, 'lightSet', {
    value: new Set(Array.isArray(data.light) ? data.light : []),
    enumerable: false,
  });
  // IMDb numbers that have a poster with the title on it (lib/posters.js).
  Object.defineProperty(data, 'titledSet', {
    value: new Set(Array.isArray(data.titled) ? data.titled : []),
    enumerable: false,
  });
  rowsMemo = { data, at: Date.now() };
  return data;
}

/**
 * The entries of one of the addon's own rows, in order, or null when `id`
 * is not one of them. `showTitle`: the row ranks whole shows, so a card is
 * named after the show rather than the season that ranked.
 */
function pickOwnRow(id, option, rows, config) {
  const origins = config.contentOrigins && config.contentOrigins.length ? config.contentOrigins.map(o => o.toUpperCase()) : null;
  const fromWantedCountry = e => !origins || origins.includes((e.country || 'JP').toUpperCase());
  const longEnough = e => !(config.minRuntime > 0) || !e.min || e.min >= config.minRuntime;
  const series = rows.series.filter(e => fromWantedCountry(e) && longEnough(e));
  const films = rows.films.filter(fromWantedCountry);
  const choice = parseGenreFilter(option) || '';

  switch (id) {
    case 'anime-trending': return { entries: trendingSeries(series), showTitle: true };
    case 'anime-popular': return { entries: popularSeries(series, choice), showTitle: true };
    case 'anime-top-rated': return { entries: topRatedSeries(series, choice), showTitle: true };
    case 'anime-season-releases': return { entries: seasonSeries(series, choice) };
    case 'anime-airing': {
      let airing = airingSeries(series, choice);
      // "Exclude long-running": shows hundreds of episodes in, or years old.
      if (config.excludeLongRunning) {
        const oldest = new Date().getUTCFullYear() - 3;
        airing = airing.filter(e => !((e.next || 0) > 150 || (e.year && e.year < oldest)));
      }
      return { entries: airing };
    }
    case 'anime-movies':
      // An app that still has the old filter list may send these two.
      if (/^upcoming$/i.test(choice)) return { entries: upcomingFilms(films) };
      if (/^new releases$/i.test(choice)) return { entries: newFilms(films) };
      return { entries: topRatedFilms(films, choice) };
    case 'anime-movies-new': return { entries: newFilms(films) };
    case 'anime-movies-popular': return { entries: popularFilms(films) };
    case 'anime-movies-upcoming': return { entries: upcomingFilms(films) };
    default: return null;
  }
}

/** Titles in the rows file that match a search, as cards, best first. */
function searchOwnRows(rows, query, targetType) {
  const q = normalizeTitle(query);
  if (q.length < 2) return [];
  const words = q.split(' ');
  const pool = targetType === 'movie' ? rows.films : targetType === 'series' ? rows.series : [...rows.series, ...rows.films];
  const scored = [];
  for (const entry of pool) {
    let score = scoreTitle(normalizeTitle(entry.title), q, words);
    for (const other of entry.alt || []) {
      const s = scoreTitle(normalizeTitle(other), q, words) - 40;
      if (s > score) score = s;
    }
    if (score > 0) scored.push({ entry, score: score + entry.pop / 1e6 });
  }
  scored.sort((a, b) => b.score - a.score);
  return rowMetas(scored.map(x => x.entry), { byId: rows.byId });
}


// ===== MANIFEST =====

const pictureBytes = new Map();
function pictureResponse(name, base64) {
  if (!pictureBytes.has(name)) pictureBytes.set(name, Uint8Array.from(atob(base64), c => c.charCodeAt(0)));
  return new Response(pictureBytes.get(name), {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

function getManifest(config = {}, origin = '', rows = null) {
  const showCounts = config.showCounts !== false;
  const selectedCatalogs = config.selectedCatalogs && config.selectedCatalogs.length
    ? config.selectedCatalogs
    : ['top', 'season', 'airing', 'movies'];

  // The filters a row offers are the ones the rows file can answer: its own
  // genres and the seasons it holds. Without the file there are none.
  const series = rows ? rows.series : [];
  const films = rows ? rows.films : [];
  const genreOptions = genreOptionsFor(series, showCounts);
  const popularOptions = genreOptions;
  const seasonOptions = seasonOptionsFor(series, new Date(), showCounts);
  const weekdayOptions = [AIRING_SOONEST, ...genreOptionsFor(series.filter(e => e.status === 'RELEASING'), showCounts)];
  const movieOptions = genreOptionsFor(films, showCounts);

  // Build catalog list, filtering out hidden catalogs
  const allCatalogs = [
    {
      id: 'anime-trending',
      type: 'anime',
      name: 'Trending Now',
      key: 'trending',
      extra: [{ name: 'skip', isRequired: false }]
    },
    {
      id: 'anime-popular',
      type: 'anime',
      name: 'Most Popular',
      key: 'popular',
      extra: [
        { name: 'genre', options: popularOptions, isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      id: 'anime-top-rated',
      type: 'anime',
      name: 'Top Rated',
      key: 'top',
      extra: [
        { name: 'genre', options: genreOptions, isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      id: 'anime-season-releases',
      type: 'anime',
      name: 'Season Releases',
      key: 'season',
      extra: [
        { name: 'genre', options: seasonOptions, isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      id: 'anime-airing',
      type: 'anime',
      name: 'Currently Airing',
      key: 'airing',
      extra: [
        { name: 'genre', options: weekdayOptions, isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      id: 'anime-movies',
      type: 'anime',
      name: 'Top Rated Movies',
      key: 'movies',
      extra: [
        { name: 'genre', options: movieOptions, isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      id: 'anime-movies-new',
      type: 'anime',
      name: 'New Movies',
      key: 'movies_new',
      extra: [{ name: 'skip', isRequired: false }]
    },
    {
      id: 'anime-movies-popular',
      type: 'anime',
      name: 'Popular Movies',
      key: 'movies_popular',
      extra: [{ name: 'skip', isRequired: false }]
    },
    {
      id: 'anime-movies-upcoming',
      type: 'anime',
      name: 'Upcoming Movies',
      key: 'movies_upcoming',
      extra: [{ name: 'skip', isRequired: false }]
    }
  ];
  
  // Catalogs in the order they were picked on the configure page, so an
  // AniList list can be the first row on the home screen.
  let visibleCatalogs = [];
  for (const catalogKey of selectedCatalogs) {
    const builtin = allCatalogs.find(c => c.key === catalogKey);
    if (builtin) {
      if (!visibleCatalogs.includes(builtin)) visibleCatalogs.push(builtin);
    } else if (catalogKey.startsWith('al_')) {
      visibleCatalogs.push({
        id: 'anime-anilist-' + catalogKey.slice(3),
        type: 'anime',
        name: 'AniList: ' + catalogKey.slice(3).replace(/_/g, ' '),
        key: catalogKey,
        extra: [{ name: 'skip', isRequired: false }]
      });
    }
  }
  if (visibleCatalogs.length === 0) {
    visibleCatalogs = [allCatalogs[0]]; // Fallback to Top Rated
  }
  
  // Remove the 'key' property before returning (it's internal)
  const catalogs = visibleCatalogs.map(({ key, ...rest }) => rest);
  
  // Always include search catalogs (can't be hidden)
  catalogs.push(
    {
      id: 'anime-series-search',
      type: 'series',
      name: 'Anime Series',
      extra: [
        { name: 'search', isRequired: true },
        { name: 'skip' }
      ]
    },
    {
      id: 'anime-movies-search',
      type: 'movie',
      name: 'Anime Movies',
      extra: [
        { name: 'search', isRequired: true },
        { name: 'skip' }
      ]
    }
  );

  return {
    // Own id: this addon can sit next to the public AnimeStream addon.
    id: 'community.readingsteiner.anilist',
    version: '2.1.1',
    name: 'AniList Reading Steiner',
    description: 'Anime catalogs plus your AniList lists, with episode progress written back to AniList as you watch.',
    // CRITICAL: Use explicit resource objects with types and idPrefixes
    // for Stremio to properly route requests
    resources: [
      'catalog',
      {
        name: 'meta',
        types: ['series', 'movie', 'anime'],
        idPrefixes: ['tt', 'kitsu', 'mal', 'anilist']
      },
      // Tracking hook: only offered to installs with an AniList account, so
      // an install without one is never asked for subtitles at all.
      ...(config.userId ? [{
        name: 'subtitles',
        types: ['series', 'movie', 'anime'],
        idPrefixes: ['tt', 'kitsu', 'mal', 'anilist']
      }] : [])
    ],
    types: ['anime', 'series', 'movie'],
    idPrefixes: ['tt', 'kitsu', 'mal', 'anilist'],
    catalogs,
    behaviorHints: {
      configurable: true,
      configurationRequired: false
    },
    logo: `${origin}/logo.png?v=${LOGO_VERSION}`
  };
}

// ===== CONFIG PARSING =====

/**
 * Parse configuration string from URL path.
 * Format: key=value|key=value|... (Torrentio-style, pipe-separated)
 * This function is designed to be bulletproof - any malformed input returns defaults.
 */
function parseConfig(configStr) {
  const config = {
    excludeLongRunning: false,
    showCounts: true,
    selectedCatalogs: ['top', 'season', 'airing', 'movies'],
    userId: '',
    rpdbApiKey: '',
    contentOrigins: [],        // e.g. ['JP', 'KR']; empty = every origin
    minRuntime: 0,             // minimum episode length in minutes (0 = no filter)
    watchDelayMinutes: 5,      // wait this long after playback starts before updating AniList
    onlyListed: false          // only update shows that are already on the AniList list
  };
  if (!configStr || typeof configStr !== 'string' || configStr.trim() === '') return config;

  let decoded;
  try {
    decoded = decodeURIComponent(configStr);
  } catch {
    console.error(`[Config] Could not decode the config string: ${configStr}`);
    return config;
  }
  const lower = decoded.toLowerCase();

  // Flags, with or without "=1"
  if (lower.includes('nolongrunning') || lower.includes('excludelongrunning')) config.excludeLongRunning = true;
  // 'hidecounts' as well as 'nocounts': Cloudflare blocks 'nocounts' in URL paths
  if (lower.includes('nocounts') || lower.includes('hidecounts')) config.showCounts = false;

  // Values that may hold characters the general split below would mangle
  const pick = name => {
    const match = decoded.match(new RegExp('\\b' + name + '=([^&|]+)', 'i'));
    return match ? match[1] : null;
  };
  const sc = pick('sc');
  if (sc) config.selectedCatalogs = sc.split(',').map(c => c.trim()).filter(c => c.length > 0);
  const uid = pick('uid');
  if (uid) config.userId = safeDecode(uid);
  const rp = pick('rp');
  if (rp) config.rpdbApiKey = safeDecode(rp);

  // The rest: key=value pairs joined by | (or & in older links). Keys this
  // addon no longer has (streaming, MyAnimeList) are simply ignored.
  for (const param of decoded.split(/[|&]/)) {
    const eq = param.indexOf('=');
    if (eq === -1) continue;
    const key = param.slice(0, eq).toLowerCase();
    const value = param.slice(eq + 1);

    if (key === 'showcounts') {
      const v = value.toLowerCase();
      config.showCounts = v !== '0' && v !== 'false';
    }
    // Content origins, e.g. co=JP,KR
    if (key === 'co' && value) {
      config.contentOrigins = value.split(',').map(o => o.trim().toUpperCase()).filter(Boolean);
    }
    // Minimum episode length in minutes, e.g. minrt=15
    if (key === 'minrt' && value) {
      const minutes = parseInt(value, 10);
      if (!isNaN(minutes) && minutes >= 0) config.minRuntime = minutes;
    }
    // Tracking: minutes to wait after playback starts (wd=0 updates at once)
    if (key === 'wd' && value !== '') {
      const wait = parseInt(value, 10);
      if (!isNaN(wait) && wait >= 0 && wait <= 120) config.watchDelayMinutes = wait;
    }
    // Tracking: ol=1 leaves shows that are not on the list untouched
    if (key === 'ol' && (value === '1' || value.toLowerCase() === 'true')) config.onlyListed = true;
  }

  return config;
}

// ===== STOCK CATALOG LOOKUP =====


// Find anime by any ID in catalog (supports IMDB tt*, MAL mal-*, Kitsu kitsu:*)
function findAnimeById(catalog, id) {
  // Try exact match on id field first
  let anime = catalog.find(a => a.id === id);
  if (anime) return anime;
  
  // For IMDB IDs, also check imdb_id field
  if (id.startsWith('tt')) {
    anime = catalog.find(a => a.imdb_id === id);
    if (anime) return anime;
  }
  
  // For MAL IDs (mal-12345), check mal_id field
  if (id.startsWith('mal-')) {
    const malId = id.replace('mal-', '');
    anime = catalog.find(a => a.mal_id === malId || a.id === id);
    if (anime) return anime;
  }
  
  // For Kitsu IDs (kitsu:12345), check kitsu_id field  
  if (id.startsWith('kitsu:')) {
    const kitsuId = id.replace('kitsu:', '');
    anime = catalog.find(a => a.kitsu_id === kitsuId || a.id === id);
    if (anime) return anime;
  }
  
  return null;
}


// ===== SHARDED TITLE LOOKUP =====
// Per-namespace KV buckets generated by upload-to-kv.js:
//   tb:{version}:{ns}:{0-15} — ns is derived from the requested id prefix.
// A bucket is a small JSON array of full catalog entries (~500KB), so a meta
// lookup costs one small KV read instead of parsing the 16MB catalog.
const TITLE_BUCKET_COUNT = 16;

function metaLookupSpec(id) {
  if (id.startsWith('tt')) return { ns: 'tt', raw: id };
  if (id.startsWith('mal-')) return { ns: 'mal', raw: id.slice(4) };
  if (id.startsWith('kitsu:')) return { ns: 'kitsu', raw: id.slice(6) };
  return { ns: 'id', raw: id };
}

/**
 * Look up a catalog entry by incoming meta id via sharded KV buckets.
 * @returns {Promise<object|null|undefined>} the entry, null when the bucket
 *          exists but holds no match (definitive miss), or undefined when
 *          buckets aren't populated at all (caller should fall back to the
 *          catalog index).
 */
async function findAnimeByIdFast(id) {
  const { ns, raw } = metaLookupSpec(id);
  const bucket = await kvCacheGet(`tb:${CACHE_BUSTER}:${ns}:${hashStr(raw) % TITLE_BUCKET_COUNT}`);
  if (!bucket || !Array.isArray(bucket)) return undefined;

  switch (ns) {
    case 'tt':
      return bucket.find(a => a.id === id || a.imdb_id === id) || null;
    case 'mal':
      return bucket.find(a => a.id === id || String(a.mal_id) === raw) || null;
    case 'kitsu':
      return bucket.find(a => a.id === id || String(a.kitsu_id) === raw) || null;
    default:
      return bucket.find(a => a.id === id) || null;
  }
}


// Handle meta requests - provide episode data from AllAnime
// Also enriches metadata from AllAnime when Cinemeta data is poor
async function handleMeta(type, id, getCatalog, getListRecord = null) {
  // Decode URL-encoded ID
  const decodedId = decodeURIComponent(id);
  // Strip a trailing :{n} suffix (season hint) without mangling namespaced
  // ids — 'kitsu:7442' is itself the id, not 'kitsu' + suffix.
  const baseId = /^(kitsu|anilist|mal):/.test(decodedId)
    ? decodedId.split(':').slice(0, 2).join(':')
    : decodedId.split(':')[0];

  console.log(`Meta request for ${baseId}`);

  // Block known non-anime entries (Western animation, etc.)
  if (NON_ANIME_BLACKLIST.has(baseId)) {
    console.log(`Blocked non-anime meta request: ${baseId}`);
    return { meta: null };
  }

  // A Kitsu, MyAnimeList or AniList id is anime by definition. These are the
  // rows with no IMDb page (OVAs, specials, films, new shows). Build the page
  // from Kitsu (right type for films, real episode titles, ids in the
  // kitsu:ID:EP form stream addons expect) or from the user's stored lists;
  // only when neither knows the id does the stock catalog get a try.
  const isFallbackId = !!parseMetaId(baseId);
  if (isFallbackId) {
    const cacheKey = `fbm3:${baseId}`;
    const cachedMeta = await edgeCacheGet(cacheKey);
    if (cachedMeta) return { meta: cachedMeta };
    const record = getListRecord ? await getListRecord() : null;
    const built = await buildFallbackMeta(baseId, { record });
    if (built) {
      edgeCachePut(cacheKey, built, 21600);
      return { meta: built };
    }
  }

  // Fast path: sharded per-namespace KV bucket (~500KB read, no catalog parse).
  // null = definitive miss (buckets populated, id absent). undefined = buckets
  // not deployed yet — fall back to the catalog index.
  let anime = await findAnimeByIdFast(baseId);
  if (anime === undefined) {
    const { catalog } = await getCatalog();
    anime = findAnimeById(catalog, baseId);
  }
  let cinemeta = null;

  // Not in our catalog = not an anime we serve. Return null without touching
  // KV or external APIs — Stremio sends meta requests for every title a user
  // browses (mostly non-anime), and enriching those generated ~100 KV
  // writes/min on the long tail.
  // An IMDb id this addon knows (from its rows or its search index):
  // Cinemeta's page is the page. The addon answers only to add the trailer
  // Cinemeta lacks; where nothing is missing it answers "no page" and the
  // app uses Cinemeta itself. Ids it does not know never get this far, so
  // the long tail of non-anime requests still costs nothing.
  const imdb = imdbNumber(baseId);
  if (imdb != null && !METADATA_OVERRIDES[baseId]) {
    const knownRows = await loadRows();
    const behind = knownRows?.byImdb.get(imdb) || null;
    if (anime || behind) {
      const isFilm = type === 'movie' || (behind ? behind.every(e => e.format === 'MOVIE') : false);
      // A logo too dark to read is swapped for its lighter copy on the page too.
      const logo = knownRows?.lightSet.has(imdb) ? lightLogoUrl(imdb, knownRows.lightV) : null;
      const found = await cinemetaLookup(baseId, isFilm ? 'movie' : 'series', behind, { logo });
      if (found.page) return { meta: found.page };
      if (found.exists) return { meta: null };
      // Cinemeta has no page for it: build one below from what is known.
    }
  }

  if (!anime) {
    // "Nothing known yet" for one of our own ids must not be cached: the
    // lists that describe it may arrive with the next sync.
    if (isFallbackId) return { meta: null, transient: true };
    console.log(`No anime found for meta: ${baseId}`);
    return { meta: null };
  }

  // Apply metadata overrides FIRST before any enrichment checks
  const hasOverride = !!METADATA_OVERRIDES[baseId];
  const overrides = hasOverride ? METADATA_OVERRIDES[baseId] : {};
  if (hasOverride) {
    console.log(`Applying metadata overrides for ${baseId}`);
    anime = { ...anime, ...overrides };
  }

  // For IMDb ids Cinemeta has the season and episode structure.
  if (baseId.startsWith('tt')) {
    cinemeta = await fetchCinemetaMeta(baseId, type);
  }

  // Episodes, from the best source that has them: Cinemeta, then the
  // catalog's own list, then plain numbered episodes from its count.
  const episodes = [];
  if (cinemeta?.videos?.length) {
    episodes.push(...cinemeta.videos);
  } else if (Array.isArray(anime.videos) && anime.videos.length > 0) {
    episodes.push(...anime.videos);
  } else {
    const count = Number(anime.episodeCount) || (Number.isFinite(anime.episodes) ? anime.episodes : 0);
    const start = Date.UTC(anime.year || 2000, 0, 1);
    for (let n = 1; n <= Math.min(count, 2000); n++) {
      episodes.push({
        id: `${baseId}:1:${n}`,
        title: `Episode ${n}`,
        season: 1,
        episode: n,
        thumbnail: anime.background || anime.poster,
        released: new Date(start + (n - 1) * 7 * 86400000).toISOString()
      });
    }
  }

  // Each field from the best source: a manual override, then Cinemeta, then the catalog.
  const bestDescription = (cinemeta && cinemeta.description) || anime.description || '';
  const cleanDescription = decodeHtmlEntities(stripHtml(bestDescription).replace(/\s*\(Source:.*?\)\s*$/i, '').trim());

  const meta = {
    id: baseId,
    type: 'series',
    name: anime.name,
    poster: (cinemeta && cinemeta.poster) || anime.poster,
    background: overrides.background || (cinemeta && cinemeta.background) || anime.background,
    description: cleanDescription,
    genres: overrides.genres || (cinemeta && cinemeta.genres) || anime.genres || [],
    runtime: anime.runtime,
    videos: episodes,
    releaseInfo: anime.releaseInfo
  };
  const trailer = anilistTrailerFor(await loadRows(), baseId);
  if (trailer) {
    meta.trailers = [{ source: trailer, type: 'Trailer' }];
    meta.trailerStreams = [{ title: meta.name, ytId: trailer }];
  }

  return { meta };
}

// ===== MAIN HANDLER =====

export default {
  async fetch(request, env, ctx) {
    // Set global env/ctx references for KV cache helpers
    __ENV = env;
    __CTX = ctx;

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // Edge response cache — public GET routes serve straight from the colo
    // cache without invoking any data loading or rate-limit budget.
    let cacheKey = request.method === 'GET' ? edgeResponseCacheKey(url.pathname) : null;
    // Rows are cached for everybody at once, but which posters an install
    // wants is saved with the install (lib/posters.js). It is read once here
    // and handed on, so the answer that gets cached is always the kind its
    // cache key says it is.
    const titledPosters = await wantsTitledPosters(url.pathname, env);
    if (cacheKey && cacheKey.includes('/cat/') && titledPosters) cacheKey += '/titled';
    // A row asked for by a logged-in install depends on choices saved with
    // that login, which can change at any moment. The copy kept here is
    // still shared and long-lived; only the app is told not to hold on to
    // its own copy for an hour, or a changed choice would not show.
    const personal = !!(cacheKey && cacheKey.includes('/cat/') && installKeyOfPath(url.pathname));
    if (cacheKey) {
      const hit = await edgeResponseMatch(cacheKey);
      if (hit) return personal ? shortLivedForApp(hit) : hit;
    }

    const response = await this._dispatch(request, env, ctx, url, { titledPosters });

    if (cacheKey && response.status === 200) {
      edgeResponsePut(cacheKey, response);
    }
    return personal && response.status === 200 ? shortLivedForApp(response) : response;
  },

  async _dispatch(request, env, ctx, url, { titledPosters = false } = {}) {
    const path = url.pathname;

    // Lazy catalog loader — meta requests served from title buckets and all
    // non-data routes (OAuth, /api/*) never pay the catalog parse.
    let catalogDataPromise = null;
    const getCatalog = () => (catalogDataPromise ??= fetchCatalogData());

    // The addon's own icon (manifest logo, settings page).
    if (path === '/logo.png') return pictureResponse('logo', LOGO_PNG_BASE64);
    // The poster of the "log in again" card (lib/notice.js).
    if (path === '/notice.png') return pictureResponse('notice', NOTICE_PNG_BASE64);

    // Get client IP for rate limiting
    const clientIP = request.headers.get('CF-Connecting-IP') || 
                     request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || 
                     'unknown';
    
    // Apply rate limiting (skip for static assets and health checks)
    if (path !== '/health' && path !== '/') {
      const rateCheck = checkRateLimit(clientIP);
      if (!rateCheck.allowed) {
        return new Response(JSON.stringify({ 
          error: 'Too many requests', 
          message: 'Please slow down. Try again in a few seconds.',
          retryAfter: rateCheck.retryAfter 
        }), {
          status: 429,
          headers: {
            ...JSON_HEADERS,
            'Retry-After': String(rateCheck.retryAfter),
            'X-RateLimit-Remaining': '0'
          }
        });
      }
    }
    
    
    
    // Configure page
    const configureMatch = path.match(/^(?:\/([^\/]+))?\/configure\/?$/);
    if (configureMatch) {
      const clientId = String(env.ANILIST_CLIENT_ID || '').replace(/[^0-9]/g, '');
      return new Response(CONFIGURE_HTML.replace('__ANILIST_CLIENT_ID__', clientId).replaceAll('__LOGO_VERSION__', LOGO_VERSION), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS }
      });
    }
    
    // API stats endpoint for configure page
    if (path === '/api/stats') {
      try {
        const { catalog } = await getCatalog();
        const totalSeries = catalog.filter(a => isSeriesType(a)).length;
        const totalMovies = catalog.filter(a => isMovieType(a)).length;
        // Stats cached for 1 hour
        return jsonResponse({
          totalAnime: catalog.length,
          totalSeries,
          totalMovies
        }, { maxAge: 3600 });
      } catch (error) {
        return jsonResponse({ totalAnime: 7000, totalSeries: 6500, totalMovies: 500 }, { maxAge: 3600 });
      }
    }
    
    // Health check (doesn't need data)
    if (path === '/health' || path === '/') {
      try {
        const { catalog } = await getCatalog();
        // Health check cached for 5 minutes
        return jsonResponse({
          status: 'healthy',
          database: 'loaded',
          source: 'github',
          totalAnime: catalog.length,
          cacheAge: Math.floor((Date.now() - cacheTimestamp) / 1000) + 's'
        }, { maxAge: 300 });
      } catch (error) {
        return jsonResponse({
          status: 'error',
          message: error.message
        }, { status: 500 });
      }
    }
    
    // Parse routes
    const manifestMatch = path.match(/^(?:\/([^\/]+))?\/manifest\.json$/);
    if (manifestMatch) {
      const config = parseConfig(manifestMatch[1]);
      // Built from the rows file alone: the stock catalog is not needed here.
      return jsonResponse(getManifest(config, url.origin, await loadRows()), {
        maxAge: MANIFEST_CACHE_TTL,
        staleWhileRevalidate: 3600
      });
    }
    
    const catalogMatch = path.match(/^(?:\/([^\/]+))?\/catalog\/([^\/]+)\/([^\/]+)(?:\/(.+))?\.json$/);
    if (catalogMatch) {
      const [, configStr, type, id, extraStr] = catalogMatch;
      const config = parseConfig(configStr);
      
      // Parse extra parameters
      const extra = {};
      if (extraStr) {
        const parts = extraStr.split('&');
        for (const part of parts) {
          const [key, value] = part.split('=');
          if (key && value) {
            extra[key] = decodeURIComponent(value);
          }
        }
      }

      if (id.startsWith('anime-anilist-')) {
        // AniList lists are answered from the stored copy of the user's
        // collection (lib/lists.js). They are personal and change when an
        // episode is tracked, so the response must never be cached by the
        // client: upstream sent these with a 6 hour max-age, which froze
        // a list for 6 hours every time AniList failed to answer once.
        const listName = safeDecode(id.slice(14));
        const record = await readLists(env, config.userId);
        const state = record ? 'ready' : 'waiting-for-sync';
        // Tell the sync job these lists are in use, so it keeps them fresh.
        // Lists that have gone stale also ask for a run now (at most one
        // every two minutes), so the next look at the row is current.
        if (config.userId) {
          const stale = !record || Date.now() - record.at > 10 * 60000;
          ctx.waitUntil(
            noteListsRequested(env, config.userId)
              .then(() => (stale ? requestSyncRun(env, { minGapMs: 120000 }) : null))
              .catch(() => {})
          );
        }
        const allMetas = metasForCatalog(record, listName);
        const listSkip = parseInt(extra.skip) || 0;
        let listMetas = allMetas.slice(listSkip, listSkip + PAGE_SIZE);
        {
          const trailerRows = await loadRows();
          listMetas = withCardTrailers(listMetas, cardId => anilistTrailerFor(trailerRows, cardId));
          listMetas = withLogos(listMetas, await logosForCards(env.API_CACHE, listMetas, trailerRows?.logoSet), trailerRows?.lightSet, trailerRows?.lightV);
          listMetas = withBackdrops(listMetas, await backdropsForCards(env.API_CACHE, listMetas, trailerRows?.backdropSet));
        }
        if (titledPosters) {
          // A list holds shows the rows build never checked; those are
          // looked up here the first time and remembered.
          const titled = await titledForCards(env.API_CACHE, listMetas, (await loadRows())?.titledSet);
          listMetas = withTitledPosters(listMetas, titled);
        }
        if (config.rpdbApiKey) {
          listMetas = listMetas.map(meta => applyRpdbPoster(meta, config.rpdbApiKey));
        }
        // A login that is about to run out, or has: say so with a card at
        // the front of the user's first AniList row (one row, not all of them).
        if (config.userId && listSkip === 0) {
          const firstRow = (config.selectedCatalogs || []).find(c => c.startsWith('al_'));
          if (!firstRow || 'anime-anilist-' + firstRow.slice(3) === id) {
            const notice = loginNotice(await getUserTokens(config.userId, env), { origin: url.origin });
            if (notice) listMetas.unshift(notice);
          }
        }
        return new Response(JSON.stringify({ metas: listMetas }), {
          headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store', 'X-List-State': state }
        });
      }

      // The addon's own rows, from AniList (lib/rows.js). Answered here,
      // before the stock catalog is loaded: that file is several megabytes
      // and these rows do not need it. The stock catalog further down only
      // answers a row when the rows file has not been uploaded.
      const ownRows = await loadRows();
      const ownRow = ownRows && type === 'anime' ? pickOwnRow(id, extra.genre, ownRows, config) : null;
      if (ownRow) {
        const skipOwn = parseInt(extra.skip) || 0;
        let ownMetas = rowMetas(ownRow.entries, { byId: ownRows.byId, showTitle: !!ownRow.showTitle })
          .slice(skipOwn, skipOwn + PAGE_SIZE);
        ownMetas = withCardTrailers(ownMetas, cardId => anilistTrailerFor(ownRows, cardId));
        ownMetas = withLogos(ownMetas, ownRows.logoSet, ownRows.lightSet, ownRows.lightV);
        ownMetas = withBackdrops(ownMetas, ownRows.backdropSet);
        if (titledPosters) ownMetas = withTitledPosters(ownMetas, ownRows.titledSet);
        if (config.rpdbApiKey) ownMetas = ownMetas.map(meta => applyRpdbPoster(meta, config.rpdbApiKey));
        // An hour: these rows say things like "episode 9 in 2 days".
        return jsonResponse({ metas: ownMetas }, { maxAge: 3600, staleWhileRevalidate: 600 });
      }


      // What is left is search: the one thing the stock catalog still answers.
      if (!SEARCH_CATALOG_IDS.has(id)) return jsonResponse({ metas: [] }, { maxAge: 60 });

      let catalog;
      try {
        ({ catalog } = await getCatalog());
      } catch (error) {
        return jsonResponse({
          error: 'Failed to load catalog data',
          message: error.message
        }, { status: 503 });
      }

      // Handle search catalogs
      if (id === 'anime-search' || id === 'anime-series-search' || id === 'anime-movies-search') {
        if (!extra.search) {
          return jsonResponse({ metas: [] }, { maxAge: 60 });
        }
        
        // Determine target type based on catalog id
        let targetType = null;
        if (id === 'anime-movies-search') targetType = 'movie';
        else if (id === 'anime-series-search') targetType = 'series';
        // anime-search searches all types
        
        const results = searchDatabase(catalog, extra.search, targetType);
        
        const skip = parseInt(extra.skip) || 0;
        const paginated = results.slice(skip, skip + PAGE_SIZE);
        let metas = paginated.map(formatAnimeMeta);

        // The rows file knows this season's shows and this year's films
        // before the stock catalog does: add what it has that is missing.
        if (skip === 0) {
          const searchRows = await loadRows();
          if (searchRows) {
            // The same show can sit in the stock catalog under another id
            // (mal-…), so compare titles as well as ids.
            const have = new Set(metas.map(m => m.id));
            const haveTitles = new Set(metas.map(m => normalizeTitle(m.name)));
            const extraMetas = searchOwnRows(searchRows, extra.search, targetType)
              .filter(m => !have.has(m.id) && !haveTitles.has(normalizeTitle(m.name)))
              .slice(0, 20);
            metas = metas.concat(extraMetas);
          }
        }
        
        if (titledPosters) metas = withTitledPosters(metas, (await loadRows())?.titledSet);
        // Apply RPDB rating posters if user has API key
        if (config.rpdbApiKey) {
          metas = metas.map(meta => applyRpdbPoster(meta, config.rpdbApiKey));
        }
        
        // Search results cached for 10 minutes
        return jsonResponse({ metas }, { maxAge: CATALOG_HTTP_CACHE, staleWhileRevalidate: 300 });
      }
      
      return jsonResponse({ metas: [] }, { maxAge: 60 });
    }
    
    
    // ===== EPISODE TRACKING =====
    // Stremio and Nuvio ask every addon that lists the "subtitles" resource
    // for subtitles when a video starts playing. This addon has no subtitles
    // to offer; the request itself is the "started watching" signal.
    // /{config}/subtitles/:type/:id.json or .../:id/videoHash=...&videoSize=....json
    const subtitlesMatch = path.match(/^(?:\/([^\/]+))?\/subtitles\/([^\/]+)\/([^\/]+)(?:\/.*)?\.json$/);
    if (subtitlesMatch) {
      const [, configStr, type, rawId] = subtitlesMatch;
      const config = parseConfig(configStr);
      if (config.userId && env.USER_TOKENS) {
        const settings = { delayMinutes: config.watchDelayMinutes, onlyListed: config.onlyListed };
        const work = recordPlay(env, config.userId, safeDecode(rawId), type, settings, trackerDeps())
          // Something to write: have the sync job start now, not at its next timer.
          .then(result => (result?.queued ? requestSyncRun(env) : null))
          .catch(err => console.error('[Track] recordPlay failed:', err.message));
        // waitUntil keeps the write alive after the response has gone out.
        ctx.waitUntil(work);
      }
      return new Response(JSON.stringify({ subtitles: [] }), {
        headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store' }
      });
    }

    // Meta route: /meta/:type/:id.json or /{config}/meta/:type/:id.json
    const metaMatch = path.match(/^(?:\/([^\/]+))?\/meta\/([^\/]+)\/(.+)\.json$/);
    if (metaMatch) {
      const [, configStr, type, id] = metaMatch;
      if (safeDecode(id) === NOTICE_ID) {
        return jsonResponse({ meta: noticeDetail(url.origin) }, { maxAge: 300 });
      }
      try {
        const metaConfig = parseConfig(configStr);
        // A page can be built from the user's own lists or, for a card from
        // one of the addon's rows, from the rows file.
        const pageSources = async () => {
          const [mine, own] = await Promise.all([readLists(env, metaConfig.userId), loadRows()]);
          if (!own) return mine;
          return { lists: [...(mine?.lists || []), { entries: own.series }, { entries: own.films }] };
        };
        const result = await handleMeta(type, id, getCatalog, pageSources);
        if (result.transient) return jsonResponse({ meta: null }, { status: 404 });
        // Meta cached for 1 hour - episode lists don't change often
        return jsonResponse(result, { maxAge: META_HTTP_CACHE, staleWhileRevalidate: 600 });
      } catch (error) {
        console.error('Meta handler error:', error.message);
        return jsonResponse({ meta: null }, { status: 503 });
      }
    }
    
    
    // ===== ACCOUNT CONNECTION API ROUTES =====
    
    // Connect an AniList account - POST /api/connect  { token, key?, viewer }
    // Stores the token under a random install key and returns the key; the
    // key is what goes into the addon URL. The worker cannot ask AniList who
    // the token belongs to (AniList blocks Cloudflare), so the browser asks
    // and sends the answer along; the sync job checks it for real on its
    // next pass and removes the account if the token or the user is wrong.
    if (path === '/api/connect' && request.method === 'POST') {
      if (!env.USER_TOKENS || !env.DB) {
        return jsonResponse({ error: 'Storage is not set up on this server.' }, { status: 500 });
      }
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: 'Bad request' }, { status: 400 }); }
      const token = String(body?.token || '').trim();
      if (token.length < 20) {
        return jsonResponse({ error: 'That does not look like an AniList token.' }, { status: 400 });
      }
      const viewer = body?.viewer;
      if (!viewer || !Number.isInteger(viewer.id) || typeof viewer.name !== 'string') {
        return jsonResponse({ error: 'AniList did not confirm this login. Try logging in again.' }, { status: 400 });
      }
      if (!anilistUserAllowed(env, viewer.id)) {
        return jsonResponse({ error: 'This addon instance is private.' }, { status: 403 });
      }

      // Logging in again with the same account keeps the key, so the addon
      // does not have to be reinstalled.
      let key = typeof body?.key === 'string' && /^k_[0-9a-f]{32}$/.test(body.key) ? body.key : '';
      let keptPrefs = null;
      if (key) {
        const existing = await getUserTokens(key, env);
        if (!existing || existing.anilistUserId !== viewer.id) key = '';
        else keptPrefs = prefsOf(existing);       // the install's own choices survive a new login
      }
      if (!key) key = newInstallKey();

      const saved = await saveUserTokens(key, {
        anilistToken: token,
        anilistUserId: viewer.id,
        anilistUser: viewer.name.slice(0, 60),
        verified: false,
        loginExpired: false,
        connectedAt: Date.now(),
        ...(keptPrefs ? { prefs: keptPrefs } : {})
      }, env);
      if (!saved) return jsonResponse({ error: 'Could not store the login.' }, { status: 500 });
      await addAccount(env, key);
      // Check the login and fetch the lists now rather than at the next timer.
      ctx.waitUntil(requestSyncRun(env).catch(() => {}));
      return jsonResponse({ key, user: { id: viewer.id, name: viewer.name } });
    }

    // Account state for the configure page - GET /api/account?uid=k_...
    if (path === '/api/account') {
      const key = url.searchParams.get('uid') || '';
      const user = key ? await getUserTokens(key, env) : null;
      if (!user?.anilistUserId) return jsonResponse({ connected: false });

      if (url.searchParams.get('refresh') === '1') {
        await wantRefresh(env, key);
        ctx.waitUntil(requestSyncRun(env, { minGapMs: 30000 }).catch(() => {}));
      }
      const [record, account, history, queue, lastSeen, trigger, adjusting] = await Promise.all([
        readLists(env, key),
        getAccount(env, key),
        readHistory(env, key),
        readQueue(env, key),
        agentLastSeen(env),
        readDispatch(env),
        readAdjustments(env, key)
      ]);
      return jsonResponse({
        connected: true,
        user: { id: user.anilistUserId, name: user.anilistUser },
        verified: !!user.verified,
        loginExpired: !!user.loginExpired,
        loginExpiresAt: loginState(user).expiresAt,
        prefs: prefsOf(user),
        lists: describeLists(record),
        listsFetchedAt: account?.lists_at || null,
        history,
        pending: queue.map(q => ({ videoId: q.videoId, at: q.at, dueAt: q.dueAt, tries: q.tries, lastError: q.lastError })),
        syncLastSeen: lastSeen,
        // For the + and - buttons: what is being watched, and the counts
        // asked for that the sync job has not written yet.
        watching: watchingEntries(record),
        adjusting: adjusting.map(a => ({ mediaId: a.mediaId, target: a.target, tries: a.tries, lastError: a.lastError })),
        // Whether the worker can start the sync job itself, and how the last try went.
        trigger: { on: dispatchConfigured(env), at: trigger?.at || null, status: trigger?.status || null },
        map: mapInfo()
      });
    }

    // Choices saved with the install - POST /api/prefs  { key, titledPosters }
    // They apply on every device at once: nothing in the addon's address changes.
    if (path === '/api/prefs' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: 'Bad request' }, { status: 400 }); }
      const key = String(body?.key || '');
      if (!/^k_[0-9a-f]{32}$/.test(key)) return jsonResponse({ error: 'Bad request' }, { status: 400 });
      const user = await getUserTokens(key, env);
      if (!user?.anilistUserId) return jsonResponse({ error: 'Not connected' }, { status: 404 });
      const prefs = cleanPrefs({ ...prefsOf(user), ...body });
      const saved = await saveUserTokens(key, { ...user, prefs }, env);
      if (!saved) return jsonResponse({ error: 'Could not save' }, { status: 503 });
      return jsonResponse({ ok: true, prefs });
    }

    // Set an episode count by hand - POST /api/adjust  { key, mediaId, target }
    // The settings page's + and - buttons. The sync job writes it (lib/adjust.js).
    if (path === '/api/adjust' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: 'Bad request' }, { status: 400 }); }
      const key = String(body?.key || '');
      const mediaId = Number(body?.mediaId);
      const target = Number(body?.target);
      if (!/^k_[0-9a-f]{32}$/.test(key) || !Number.isInteger(mediaId) || mediaId <= 0 ||
          !Number.isInteger(target) || target < 0 || target > 5000) {
        return jsonResponse({ error: 'Bad request' }, { status: 400 });
      }
      const user = await getUserTokens(key, env);
      if (!user?.anilistToken) return jsonResponse({ error: 'Not connected' }, { status: 404 });
      await queueAdjustment(env, key, mediaId, target);
      ctx.waitUntil(requestSyncRun(env).catch(() => {}));
      return jsonResponse({ ok: true });
    }

    // Disconnect - POST /api/disconnect  { key }
    if (path === '/api/disconnect' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: 'Bad request' }, { status: 400 }); }
      const key = String(body?.key || '');
      if (/^k_[0-9a-f]{32}$/.test(key)) {
        await deleteUserTokens(key, env);
        await deleteLists(env, key);
        await removeAccount(env, key);
      }
      return jsonResponse({ success: true });
    }

    // Explain how a video id maps to AniList - GET /api/resolve?id=tt13706018:1:14&type=series
    // The first place to look when something was not tracked.
    if (path === '/api/resolve') {
      const videoId = url.searchParams.get('id') || '';
      const type = url.searchParams.get('type') || 'series';
      const candidate = await resolveVideo(videoId, type, trackerDeps());
      return jsonResponse({ videoId, candidate });
    }

    // ===== SYNC JOB ENDPOINTS (shared secret) =====
    if (path === '/api/sync/work' || path === '/api/sync/report' || path === '/api/sync/trigger') {
      const auth = checkSyncAuth(request, env);
      if (auth === 'unconfigured') return jsonResponse({ error: 'SYNC_SECRET is not set on this server.' }, { status: 503 });
      if (auth !== 'ok') return jsonResponse({ error: 'Not allowed' }, { status: 401 });

      if (path === '/api/sync/work' && request.method === 'GET') {
        return jsonResponse(await buildWork(env, key => getUserTokens(key, env)));
      }
      // Ask for a sync run by hand, to check the GitHub token works.
      if (path === '/api/sync/trigger' && request.method === 'POST') {
        return jsonResponse(await requestSyncRun(env, { minGapMs: 0 }));
      }
      if (path === '/api/sync/report' && request.method === 'POST') {
        let report;
        try { report = await request.json(); } catch { return jsonResponse({ error: 'Bad request' }, { status: 400 }); }
        const applied = await applyReport(env, report, {
          getUser: key => getUserTokens(key, env),
          saveUser: (key, user) => saveUserTokens(key, user, env),
          deleteUser: key => deleteUserTokens(key, env),
          allowed: viewerId => anilistUserAllowed(env, viewerId)
        });
        return jsonResponse({ ok: true, ...applied });
      }
      return jsonResponse({ error: 'Not found' }, { status: 404 });
    }
    
    // 404 for unknown routes
    return jsonResponse({ error: 'Not found' }, { status: 404 });
  }
};
