/**
 * The reminder that the AniList login is running out.
 *
 * An AniList login lasts about a year. When it ends, episodes stop being
 * counted and the lists stop updating, and nothing in Stremio or Nuvio says
 * why. An addon cannot send a notification, but it can put a card where the
 * user looks: at the front of their first AniList row. The card shows up two
 * weeks ahead and stays until they have logged in again.
 *
 * The login carries its own end date (it is a signed token with an "exp"
 * field), so no call to AniList is needed to know.
 */

export const NOTICE_ID = 'anilist:login';
export const NOTICE_IMAGE_VERSION = '1';
const WARN_DAYS = 14;
const DAY = 86400000;

/** When a login token stops working, in milliseconds, or null if it does not say. */
export function tokenExpiry(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * @param {object|null} user  the stored login ({ anilistToken, loginExpired })
 * @returns {{ expiresAt: number|null, expired: boolean, daysLeft: number|null, warn: boolean }}
 */
export function loginState(user, now = Date.now()) {
  const expiresAt = tokenExpiry(user?.anilistToken);
  const expired = !!user?.loginExpired || (expiresAt != null && expiresAt <= now);
  const daysLeft = expiresAt == null ? null : Math.max(0, Math.ceil((expiresAt - now) / DAY));
  const warn = !!user && (expired || (daysLeft != null && daysLeft <= WARN_DAYS));
  return { expiresAt, expired, daysLeft, warn };
}

function headline(state) {
  if (state.expired) return 'AniList login expired';
  if (state.daysLeft <= 1) return 'AniList login expires tomorrow';
  return `AniList login expires in ${state.daysLeft} days`;
}

/** The card for the front of a list row, or null when the login is fine. */
export function loginNotice(user, { origin = '', now = Date.now() } = {}) {
  const state = loginState(user, now);
  if (!state.warn) return null;
  return {
    id: NOTICE_ID,
    type: 'series',
    name: headline(state),
    poster: `${origin}/notice.png?v=${NOTICE_IMAGE_VERSION}`,
    posterShape: 'poster',
    description: state.expired
      ? `Episodes are not being counted and your lists are not updating. Open ${origin}/configure and log in with AniList again.`
      : `After that, episodes stop being counted and your lists stop updating. Open ${origin}/configure and log in with AniList again to renew it.`,
  };
}

/** The page behind the card, for when it is opened. */
export function noticeDetail(origin = '') {
  return {
    id: NOTICE_ID,
    type: 'series',
    name: 'AniList login needs renewing',
    poster: `${origin}/notice.png?v=${NOTICE_IMAGE_VERSION}`,
    posterShape: 'poster',
    background: `${origin}/notice.png?v=${NOTICE_IMAGE_VERSION}`,
    description:
      'An AniList login lasts about a year. Once it ends, the episodes you watch are no longer counted on AniList ' +
      'and your lists stop updating.\n\n' +
      `To renew it, open ${origin}/configure in a browser and choose "Login with AniList". ` +
      'Nothing needs reinstalling, and this card disappears once the new login is in.',
    website: `${origin}/configure`,
    videos: [],
  };
}
