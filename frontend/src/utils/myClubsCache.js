// „Meine Communities“ / „Meine Clubs“ on Home as the last visit knew them —
// per account, for this app session, in memory only (like the Memories feed,
// pages/Explore.jsx, and the Friends page, utils/friendsHub.js). Test video
// 30.11.2026: back from a community, the tab first drew „Finde deine
// Community!“ and the rail then pushed everything down. With the rail known,
// it stands at once and is refreshed underneath.
let cache = null;

/** The remembered list of this account, or null. */
export const cachedMyClubs = (uid) => (uid != null && cache && cache.uid === uid ? cache.list : null);

/** What the server answered last — the whole list, both segments. */
export const rememberMyClubs = (uid, list) => {
  if (uid != null && Array.isArray(list)) cache = { uid, list };
};

/** Tests start from an empty memory. */
export const resetMyClubsCache = () => { cache = null; };
