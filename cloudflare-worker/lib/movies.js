/**
 * The film rows.
 *
 * One row sorted by rating is a poor way to browse films: the top of it is
 * one franchise many times over (eight Demon Slayer compilations), it mixes
 * shorts with features, and it never moves. These build several rows from
 * the same list of films, each answering a different question:
 *
 *   New        what came out lately, newest first
 *   Popular    the films most people have seen, one per franchise
 *   Top rated  the best-rated films that enough people have seen, one per franchise
 *   Upcoming   announced, not out yet
 *
 * Every function takes the films the caller has already filtered (anime,
 * film type, the user's own exclusions) and returns them in row order.
 */

const SEASON_ORDER = { winter: 1, spring: 2, summer: 3, fall: 4 };

// Shorter than this is a short film or a special, not a feature. A film
// with no known length is given the benefit of the doubt.
const FEATURE_MINUTES = 40;

// A rating means little when few people gave it. Top rated only ranks films
// at least this many people have on their lists.
const TOP_RATED_MIN_POPULARITY = 3000;

function minutes(film) {
  const match = String(film.runtime ?? '').match(/(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

const isFeature = film => { const m = minutes(film); return m === 0 || m >= FEATURE_MINUTES; };
const isReleased = film => film.status === 'FINISHED';

/**
 * What a film belongs to: its title up to where a subtitle starts.
 * "Demon Slayer: Kimetsu no Yaiba - Infinity Castle", "Demon Slayer
 * -Kimetsu no Yaiba- The Movie: Mugen Train" -> "demon slayer"
 * "One Piece Film: Red", "One Piece: Stampede" -> "one piece"
 */
export function franchiseKey(name) {
  const title = String(name || '').toLowerCase().replace(/[’']/g, '');
  const cut = title.search(/:\s|\s[-–—]|[-–—]\s|\s+(?:the\s+)?(?:movie|film)s?\b|\s+part\s+\w+|\s+\d+\s*$/);
  const head = (cut > 0 ? title.slice(0, cut) : title).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return head || title.trim();
}

/** The first film of each franchise, in the order given. */
function onePerFranchise(films) {
  const seen = new Set();
  return films.filter(film => {
    const key = franchiseKey(film.name);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Out this year or last, newest first. */
export function newMovies(films, now = new Date()) {
  const since = now.getFullYear() - 1;
  return films
    .filter(f => isReleased(f) && isFeature(f) && (f.year || 0) >= since)
    .sort((a, b) =>
      (b.year - a.year) ||
      ((SEASON_ORDER[b.season] || 0) - (SEASON_ORDER[a.season] || 0)) ||
      ((b.popularity || 0) - (a.popularity || 0)) ||
      ((b.rating || 0) - (a.rating || 0)));
}

/** The films most people have seen, the best known of each franchise. */
export function popularMovies(films) {
  return onePerFranchise(films
    .filter(f => isReleased(f) && isFeature(f))
    .sort((a, b) => ((b.popularity || 0) - (a.popularity || 0)) || ((b.rating || 0) - (a.rating || 0))));
}

/** The best-rated films enough people have seen, the best of each franchise. */
export function topRatedMovies(films) {
  // Before the index carries popularity (an older upload), rank everything.
  const known = films.some(f => f.popularity);
  return onePerFranchise(films
    .filter(f => isReleased(f) && isFeature(f) && f.rating && (!known || (f.popularity || 0) >= TOP_RATED_MIN_POPULARITY))
    .sort((a, b) => ((b.rating || 0) - (a.rating || 0)) || ((b.popularity || 0) - (a.popularity || 0))));
}

/** Announced and not out yet: the nearest first, the most awaited first within a year. */
export function upcomingMovies(films, now = new Date()) {
  const thisYear = now.getFullYear();
  return films
    // An old entry that never got a "finished" status is not upcoming.
    .filter(f => !isReleased(f) && (!f.year || f.year >= thisYear))
    .sort((a, b) => ((a.year || 9999) - (b.year || 9999)) || ((b.popularity || 0) - (a.popularity || 0)));
}
