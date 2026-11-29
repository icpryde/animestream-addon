/**
 * AniList client: every call the addon makes to graphql.anilist.co.
 *
 * AniList allows 30 requests a minute and counts them per IP address. A
 * Cloudflare Worker shares its outgoing addresses with other Workers, so a
 * "429 Too Many Requests" can arrive at any time through no fault of this
 * addon. Nothing here treats a failed call as "the list is empty" or "the
 * token is bad": calls are retried, and callers get a typed error they can
 * tell apart from a real answer.
 */

const ANILIST_URL = 'https://graphql.anilist.co';

export class AniListError extends Error {
  /**
   * @param {'rate-limit'|'auth'|'http'|'graphql'|'network'} kind
   */
  constructor(kind, message, { status = 0, retryAfter = 0 } = {}) {
    super(message);
    this.name = 'AniListError';
    this.kind = kind;
    this.status = status;
    this.retryAfter = retryAfter;
  }

  /** True when trying again later can succeed. */
  get temporary() {
    return this.kind === 'rate-limit' || this.kind === 'network' || (this.kind === 'http' && this.status >= 500);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run one GraphQL request, retrying rate limits and server errors.
 *
 * @param {string} query
 * @param {object} variables
 * @param {object} [options]
 * @param {string} [options.token]      OAuth token; omitted for public data
 * @param {number} [options.attempts]   total tries (default 3)
 * @param {number} [options.maxWaitMs]  longest single wait between tries
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function anilistRequest(query, variables = {}, options = {}) {
  const { token = null, attempts = 3, maxWaitMs = 8000, fetchImpl = fetch } = options;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      response = await fetchImpl(ANILIST_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      lastError = new AniListError('network', 'AniList could not be reached: ' + err.message);
      if (attempt < attempts) await sleep(Math.min(maxWaitMs, 500 * attempt));
      continue;
    }

    if (response.status === 429) {
      const retryAfter = parseInt(response.headers.get('Retry-After') || '0', 10) || 0;
      lastError = new AniListError('rate-limit', 'AniList is rate limiting requests', { status: 429, retryAfter });
      // A full-minute lockout is not worth holding a request open for.
      const waitMs = (retryAfter || 2 * attempt) * 1000;
      if (attempt < attempts && waitMs <= maxWaitMs) {
        await sleep(waitMs);
        continue;
      }
      throw lastError;
    }

    let body = null;
    try { body = await response.json(); } catch { /* not JSON */ }

    const messages = (body?.errors || []).map(e => e.message).filter(Boolean);
    const authProblem = response.status === 401 ||
      messages.some(m => /invalid token|unauthorized|token.*expired/i.test(m));
    if (authProblem) {
      throw new AniListError('auth', 'AniList rejected the login token', { status: response.status || 401 });
    }

    if (response.status >= 500) {
      lastError = new AniListError('http', `AniList server error ${response.status}`, { status: response.status });
      if (attempt < attempts) await sleep(Math.min(maxWaitMs, 700 * attempt));
      continue;
    }

    if (messages.length > 0) {
      throw new AniListError('graphql', 'AniList error: ' + messages.join('; '), { status: response.status });
    }
    if (!response.ok || !body?.data) {
      throw new AniListError('http', `AniList answered ${response.status}`, { status: response.status });
    }
    return body.data;
  }

  throw lastError || new AniListError('network', 'AniList request failed');
}

export async function fetchViewer(token, options = {}) {
  const data = await anilistRequest('query { Viewer { id name avatar { large medium } } }', {}, { ...options, token });
  return data.Viewer || null;
}

const LIST_QUERY = `
query ($userId: Int) {
  MediaListCollection(userId: $userId, type: ANIME) {
    lists {
      name
      status
      isCustomList
      entries {
        status
        progress
        updatedAt
        createdAt
        media {
          id
          idMal
          format
          episodes
          status
          averageScore
          genres
          description(asHtml: false)
          title { english romaji }
          coverImage { extraLarge large }
          bannerImage
          startDate { year }
          nextAiringEpisode { episode airingAt }
        }
      }
    }
  }
}`;

/**
 * The user's whole anime list in one request: every status list and every
 * custom list. The token is optional for public profiles.
 */
export async function fetchListCollection(userId, token = null, options = {}) {
  const data = await anilistRequest(LIST_QUERY, { userId }, { ...options, token });
  return data.MediaListCollection?.lists || [];
}

const TRACK_FIELDS = `
  id
  idMal
  format
  episodes
  status
  title { english romaji }
  nextAiringEpisode { episode }
  mediaListEntry { id status progress repeat startedAt { year month day } }
  relations {
    edges {
      relationType
      node { id type format }
    }
  }`;

/** One entry with everything needed to decide and write a progress update. */
export async function fetchTrackingMedia({ anilist = null, mal = null }, token = null, options = {}) {
  const byMal = !anilist && mal;
  const query = byMal
    ? `query ($id: Int) { Media(idMal: $id, type: ANIME) { ${TRACK_FIELDS} } }`
    : `query ($id: Int) { Media(id: $id, type: ANIME) { ${TRACK_FIELDS} } }`;
  const data = await anilistRequest(query, { id: byMal ? mal : anilist }, { ...options, token });
  return data.Media || null;
}

const SAVE_MUTATION = `
mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int, $repeat: Int, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput) {
  SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, repeat: $repeat, startedAt: $startedAt, completedAt: $completedAt) {
    id
    status
    progress
    updatedAt
  }
}`;

export async function saveListEntry(variables, token, options = {}) {
  const data = await anilistRequest(SAVE_MUTATION, variables, { ...options, token });
  return data.SaveMediaListEntry || null;
}

/** Episodes that exist so far: the final count, or what has aired. */
export function knownEpisodeCount(media) {
  if (media?.episodes) return media.episodes;
  if (media?.nextAiringEpisode?.episode) return media.nextAiringEpisode.episode - 1;
  return null;
}

function pickSequel(media, preferIds) {
  const sequels = (media.relations?.edges || [])
    .filter(edge => edge.relationType === 'SEQUEL' && edge.node?.type === 'ANIME')
    .map(edge => edge.node)
    .filter(node => node.format !== 'MOVIE' && node.format !== 'MUSIC');
  if (sequels.length === 0) return null;
  const rank = node => {
    if (preferIds?.has(node.id)) return 0;
    if (node.format === 'TV' || node.format === 'TV_SHORT' || node.format === 'ONA') return 1;
    return 2;
  };
  return sequels.sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * Settle a mapped (entry, episode) pair against AniList's own data.
 *
 * The mapping table says where a season starts, but TVDB and AniList do not
 * always cut seasons in the same place. When the episode number runs past the
 * end of the entry, the episode belongs to what AniList lists as its sequel:
 * walk forward, subtracting each finished entry's length.
 *
 * @param {{ anilist: number|null, mal?: number, episode: number, movie: boolean }} candidate
 * @param {(ref: {anilist?: number, mal?: number}) => Promise<object|null>} getMedia
 * @param {object} [options]
 * @param {Set<number>} [options.preferIds]  entries known to belong to the same show
 * @returns {Promise<{ ok: true, media: object, episode: number, hops: number } | { ok: false, reason: string, detail?: string }>}
 */
export async function settleEpisode(candidate, getMedia, options = {}) {
  let ref = candidate.anilist ? { anilist: candidate.anilist } : { mal: candidate.mal };
  let episode = candidate.movie ? 1 : candidate.episode;

  for (let hops = 0; hops <= 6; hops++) {
    const media = await getMedia(ref);
    if (!media) return { ok: false, reason: 'entry-not-found', detail: JSON.stringify(ref) };
    if (candidate.movie) return { ok: true, media, episode: 1, hops };

    const finalCount = media.episodes || null;
    if (finalCount && episode > finalCount) {
      const sequel = pickSequel(media, options.preferIds);
      if (!sequel) {
        return { ok: false, reason: 'episode-out-of-range', detail: `episode ${episode} of ${finalCount} (${media.id})` };
      }
      episode -= finalCount;
      ref = { anilist: sequel.id };
      continue;
    }

    // Still airing: the count is open-ended. Allow the episode that is about
    // to air (releases can beat the schedule) but not numbers far beyond it.
    if (!finalCount && media.nextAiringEpisode?.episode && episode > media.nextAiringEpisode.episode) {
      return { ok: false, reason: 'episode-not-aired', detail: `episode ${episode}, next to air is ${media.nextAiringEpisode.episode} (${media.id})` };
    }

    return { ok: true, media, episode, hops };
  }

  return { ok: false, reason: 'sequel-chain-too-long', detail: String(candidate.anilist) };
}

function today() {
  const d = new Date();
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * Decide what, if anything, to write to the user's list for a watched episode.
 * Progress only ever moves forward; a finished show is never reopened.
 *
 * @param {object} media    result of fetchTrackingMedia (with mediaListEntry)
 * @param {number} episode  episode of this entry that was watched
 * @param {object} [options]
 * @param {boolean} [options.onlyListed]  skip shows that are not on the list yet
 * @returns {{ action: 'skip', reason: string } | { action: 'save', variables: object, summary: object }}
 */
export function planUpdate(media, episode, options = {}) {
  const entry = media.mediaListEntry || null;
  const total = media.episodes || null;
  const current = entry?.progress || 0;
  const status = entry?.status || null;

  if (!entry && options.onlyListed) return { action: 'skip', reason: 'not-on-list' };
  if (status === 'COMPLETED') return { action: 'skip', reason: 'already-completed' };
  if (episode <= current) return { action: 'skip', reason: 'already-counted' };

  const progress = total ? Math.min(episode, total) : episode;
  const finishes = total != null && progress >= total;
  const rewatching = status === 'REPEATING';

  const variables = { mediaId: media.id, progress };
  if (finishes) {
    variables.status = 'COMPLETED';
    variables.completedAt = today();
    if (rewatching) variables.repeat = (entry.repeat || 0) + 1;
  } else {
    variables.status = rewatching ? 'REPEATING' : 'CURRENT';
  }
  // First episode of a show that was not being watched: stamp the start date.
  if (!rewatching && status !== 'CURRENT' && !entry?.startedAt?.year) {
    variables.startedAt = today();
  }

  return {
    action: 'save',
    variables,
    summary: {
      mediaId: media.id,
      title: media.title?.english || media.title?.romaji || String(media.id),
      from: current,
      to: progress,
      total,
      status: variables.status,
      previousStatus: status,
    },
  };
}
