/**
 * The rules of a group's picture (components/ChatAvatar.jsx, UI-Paket
 * 30.11.2026), pure so the tests can walk the whole order through them.
 *
 * What shows, the first that works:
 *   1. its own picture                                    → 'image'
 *   2. an event: the picture of its club                  → 'club'
 *      (parent_club_image — the server sends it only while that club lives)
 *   3. a meetup or event: two to four members' faces      → 'mosaic'
 *   4. a line symbol for its type on the app's purples    → 'symbol'
 * A club (or community) is 1 or 4 only: its card is shown to people who are
 * no members, so it never shows faces — there, and therefore anywhere.
 */

export const usablePicture = (url) => (typeof url === 'string' && url.trim() !== '' ? url : null);
const faceOf = (m) => usablePicture(typeof m === 'string' ? m : m?.avatar_url);
const NONE = new Set();

/** 'group' (a meetup), 'event' (a club's event) or 'club' (club or community). */
export const avatarKind = (type) => (type === 'club' ? 'club' : type === 'event' ? 'event' : 'group');

/**
 * Which step shows, given the pictures known not to load (`broken`, by URL).
 *   { stage: 'image' | 'club', url } · { stage: 'mosaic', faces } · { stage: 'symbol' }
 * `members`: [{ avatar_url }] or plain URLs, creator first (the server's order).
 */
export function avatarStage({ type, image, clubImage, members }, broken = NONE) {
  const kind = avatarKind(type);
  const own = usablePicture(image);
  if (own && !broken.has(own)) return { stage: 'image', url: own };
  if (kind === 'club') return { stage: 'symbol' };
  const club = usablePicture(clubImage);
  if (club && !broken.has(club)) return { stage: 'club', url: club };
  const faces = Array.isArray(members)
    ? [...new Set(members.map(faceOf).filter(Boolean))].filter((u) => !broken.has(u)).slice(0, 4)
    : [];
  // 2 → two halves, 3 → one big and two small, 4 → 2×2. One face alone would
  // read as a person, not a group: the symbol instead.
  if (faces.length >= 2) return { stage: 'mosaic', faces };
  return { stage: 'symbol' };
}
