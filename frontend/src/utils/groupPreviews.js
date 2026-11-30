import { useEffect, useState } from 'react';
import { groups } from './api';

/**
 * Members' faces for the chats without a picture (UI-Paket 30.11.2026).
 *
 * GET /groups/user/joined/previews answers { "<group id>": [{ id, avatar_url }] }
 * for every meetup or event the caller is IN that has neither a picture of
 * its own nor one of a live club — also with fewer than two faces, so a group
 * that is not in the answer is one the server was not asked about. Clubs are
 * never in it: they show their symbol (components/ChatAvatar.jsx).
 *
 * One shared in-memory snapshot, so the same group looks the same in the chat
 * list, the chat header, on the Friends cards and among the profile
 * favourites. Only the chat list asks for ALL groups, and only after its own
 * list has arrived — never on the footer bar's counter path; every other view
 * asks for the few ids it shows (?ids=), and only when they are not known yet.
 * A failed request keeps what was known: the avatars then show their symbol.
 * Nothing is persisted.
 */

// A full answer younger than this is reused (back from a chat, tab switch).
const FRESH_MS = 60_000;
// …unless a needed group is missing from it (just joined): then it is asked
// again, but never twice within this.
const MISSING_MS = 5_000;

const EMPTY = Object.freeze({});
let snapshot = null;        // { map, at } — at: time of the last FULL answer
let inflightAll = null;
const askedAt = new Map();  // id → time of the last narrow ask (?ids=)
const listeners = new Set();
// Bumped when the account changes: an answer asked for the previous account
// that arrives afterwards is dropped.
let generation = 0;

const asMap = (data) => (data && typeof data === 'object' && !Array.isArray(data) ? data : {});
const publish = () => { const map = peekGroupFaces(); listeners.forEach((fn) => fn(map)); };

/** The faces known right now. Never asks the server. */
export const peekGroupFaces = () => snapshot?.map || EMPTY;

function loadAll() {
  if (inflightAll) return inflightAll;
  const gen = generation;
  // Every step runs after this function has returned — also when the request
  // throws at once — so `request` is always set when the last step reads it.
  const request = Promise.resolve()
    .then(() => groups.getJoinedPreviews())
    .then((res) => {
      if (gen !== generation) return;
      snapshot = { map: asMap(res?.data), at: Date.now() };
      publish();
    })
    .catch(() => {
      // Keep the last answer — a symbol instead of faces, nothing breaks.
    })
    .then(() => {
      if (inflightAll === request) inflightAll = null;
      return peekGroupFaces();
    });
  inflightAll = request;
  return request;
}

async function loadSome(ids) {
  const gen = generation;
  try {
    const res = await groups.getJoinedPreviews(ids);
    if (gen === generation) {
      snapshot = { map: { ...peekGroupFaces(), ...asMap(res?.data) }, at: snapshot?.at ?? 0 };
      publish();
    }
  } catch {
    // As above.
  }
  return peekGroupFaces();
}

/**
 * Make sure the faces of these groups are known.
 *   all (default) — the chat list: one request for every joined group,
 *                   reused for FRESH_MS, asked again at once when one of
 *                   `ids` is missing (MISSING_MS apart at most).
 *   narrow        — any other view: only the ids not known yet, each at
 *                   most once per FRESH_MS.
 *   force         — pull-to-refresh: the full request now.
 */
export function ensureGroupFaces(ids = [], { narrow = false, force = false } = {}) {
  const now = Date.now();
  const map = peekGroupFaces();
  const keys = ids.map(String);
  if (!narrow) {
    const age = snapshot && snapshot.at ? now - snapshot.at : Infinity;
    const missing = keys.some((k) => !(k in map));
    if (!force && age < (missing ? MISSING_MS : FRESH_MS)) return Promise.resolve(map);
    return loadAll();
  }
  const want = keys.filter((k) => !(k in map) && now - (askedAt.get(k) || 0) >= FRESH_MS);
  if (want.length === 0) return Promise.resolve(map);
  want.forEach((k) => askedAt.set(k, now));
  return loadSome(want);
}

/**
 * React: the shared faces, re-rendered when they change. `ids` are the
 * groups this view needs faces for (an empty list asks for nothing); see
 * ensureGroupFaces for `narrow`.
 */
export function useGroupFaces(ids, { narrow = false } = {}) {
  const [map, setMap] = useState(peekGroupFaces);
  useEffect(() => {
    listeners.add(setMap);
    setMap(peekGroupFaces());
    return () => { listeners.delete(setMap); };
  }, []);
  const key = Array.isArray(ids) ? [...new Set(ids.map(String))].sort().join(',') : '';
  useEffect(() => {
    if (key) ensureGroupFaces(key.split(','), { narrow });
  }, [key, narrow]);
  return map;
}

/** Does this group need faces? No picture of its own or of its club, no club. */
export const needsGroupFaces = ({ type, image, clubImage }) =>
  type !== 'club' && !image && !clubImage;

/**
 * Forget every face — on login and logout (context/AuthContext.jsx, next to
 * clearApiCache): the app does not reload in between, and the faces depend
 * on the account (its memberships, its blocks). Views still mounted get the
 * empty map; an answer still on its way for the previous account is dropped.
 */
export function resetGroupFaces() {
  generation += 1;
  snapshot = null;
  inflightAll = null;
  askedAt.clear();
  publish();
}
