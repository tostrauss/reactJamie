import { useSyncExternalStore } from 'react';
import { friends as friendsApi } from './api';

// The open INCOMING friend requests, held once for the whole app (UI-Paket
// 30.11.2026). Three places show them and must agree: the dot on tab 2 of
// the footer bar, the „Anfragen“ block of the Friends page and the Anfragen
// deck of the chats. The list is GET /friends/requests/pending, nothing else
// — the server applies every rule (blocked, frozen, expired).
//
// null = not known yet (or the load failed and nothing was known before): no
// dot, no block. A failed refresh keeps what was known.
//
// This is its own small request on purpose. It never rides on the footer
// bar's unread counter (getConversations + getJoined), so that path stays as
// fast as it was.

let pending = null;
let seq = 0;            // bumped by every load and every local change
let inflight = null;
let inflightSeq = -1;
const listeners = new Set();

const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** The server's list, as a page that loaded it itself knows it (chat deck). */
export function setPendingFriends(list) {
  seq += 1;
  pending = Array.isArray(list) ? list : [];
  emit();
}

/** A request was answered here: it is gone at once, before any refetch. */
export function removePendingFriend(id) {
  seq += 1;
  if (!pending || !pending.some((r) => r.id === id)) return;
  pending = pending.filter((r) => r.id !== id);
  emit();
}

/**
 * Fetches the list. Callers asking at the same moment (the footer bar and the
 * Friends page on one socket ping) share ONE request; a result that a newer
 * load or a local change has overtaken is dropped, so an answered request
 * never flickers back in. Rejects when the request fails.
 */
export function loadPendingFriends() {
  if (inflight && inflightSeq === seq) return inflight;
  seq += 1;
  const mine = seq;
  inflightSeq = mine;
  const run = Promise.resolve()
    .then(() => friendsApi.getPending())
    .then((res) => {
      const list = Array.isArray(res?.data) ? res.data : [];
      if (mine === seq) {
        pending = list;
        emit();
      }
      return list;
    })
    .finally(() => {
      if (inflight === run) inflight = null;
    });
  inflight = run;
  return run;
}

/** Fire and forget — for the places that only changed something. */
export function refreshPendingFriends() {
  loadPendingFriends().catch(() => { /* keeps what was known */ });
}

/** Login / logout: another account's requests are nobody else's business. */
export function resetPendingFriends() {
  seq += 1;
  inflight = null;
  if (pending === null) return;
  pending = null;
  emit();
}

const getSnapshot = () => pending;

/** The list, or null while unknown. */
export function usePendingFriends() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** How many are open — 0 while unknown. */
export function usePendingFriendCount() {
  const list = usePendingFriends();
  return list ? list.length : 0;
}
