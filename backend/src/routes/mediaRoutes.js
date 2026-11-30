import express from 'express';
import { getObjectFromCloud, putObjectToCloud, isCloudStorageEnabled } from '../config/storage.js';
import { generateThumbnail, generateChatVariant } from '../config/imageProcessor.js';
import { THUMB_PREFIX, CHAT_PREFIX } from '../config/imageVariants.js';
import { createSemaphore, QUEUE_FULL } from '../utils/semaphore.js';

// ─────────────────────────────────────────────────────────────────────────────
// /media — same-origin image proxy in front of the R2 bucket.
//
// WHY THIS EXISTS (2026-07-29): uploads were served straight from the
// pub-*.r2.dev public dev URL. That domain family is (a) rate-limited and
// documented by Cloudflare as not for production, and (b) on common
// content-blocker filter lists — the Android app is a TWA that runs in the
// device's default browser, on Samsung Galaxys that's Samsung Internet with
// its blocker ecosystem, so Samsung users saw NO images at all (real-user
// report, S24). An R2 custom domain needs the DNS zone in the same Cloudflare
// account; jamie-app.com lives at IONOS (mail + Resend DKIM attached), so a
// nameserver move the night before a store release was ruled out. Serving
// images from the app's own origin sidesteps every blocklist for good.
//
// Set STORAGE_PUBLIC_URL=https://app.jamie-app.com/media so uploadToCloud
// mints URLs pointing here; the startup rewrite migration (server.js) moves
// the stored URLs over.
//
// ?size=thumb (audit 2026-08-10): list/card views were pulling the full
// 1600px/100-300KB WebP where ~15KB does — the single biggest egress
// multiplier on a cold-cache signup wave. A thumb request serves the derived
// key THUMB_PREFIX<file> (config/imageVariants.js); on a miss the variant is
// generated ONCE from the original (sharp, on the threadpool), served, and
// written back to R2 so every image — including all pre-existing ones —
// self-migrates on first request. GIFs and oversized originals fall back to
// the full object.
//
// Thumb cut versions (2026-12-01): the crop moved from sharp's 'attention' to
// the centre, under a NEW prefix, so every thumb is cut once more on its first
// request after the deploy. Current web code asks for `?size=thumb&v=2` (a
// new address, past the year-long browser cache of the old cut); the app
// binaries still in the field ask for plain `?size=thumb`. Both get the
// current cut — `v` is only for the browser cache and is ignored here. The
// first wave of misses runs through the same guards as any other: one
// generation per file shared by every viewer (thumbInFlight, keyed per
// variant, so the old and the new address share one), four at a time across
// files (thumbSlots), originals over 5 MB never buffered.
//
// Load profile: objects are UUID-named and never overwritten, so responses are
// immutable — the browser caches each image for a year and re-requests are
// rare. The instance streams each object through without buffering it fully
// (thumbnail generation buffers the one original, bounded below).
// If image traffic ever becomes a real cost, the escape hatch is the proper
// R2 custom domain after the planned IONOS→Cloudflare DNS move.
// ─────────────────────────────────────────────────────────────────────────────

const router = express.Router();

// UUID-ish basename + known image extension. Rejects path traversal, nested
// paths, dotfiles, query tricks — the only thing this route will ever fetch
// is a flat key directly under uploads/.
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(webp|jpe?g|png|gif|webm|m4a|ogg)$/i;

// Voice messages (2026-09-15) live in the same uploads/ keyspace and are served
// through the same proxy — for the same reason images are: the r2.dev domain is
// on content-blocker lists, and a Samsung Internet user hearing nothing would be
// the audio version of the 2026-07-29 incident. They are never thumbnailed.
const AUDIO_FILE = /\.(webm|m4a|ogg)$/i;

// Don't buffer originals beyond this for thumbnailing (animated GIFs pass
// through anyway; processed uploads are ≤ ~400 KB).
const THUMB_SOURCE_MAX_BYTES = 5 * 1024 * 1024;

// One concurrent generation per file: N simultaneous cold requests for the
// same image (a fresh feed full of viewers) share a single resize.
const thumbInFlight = new Map(); // file → Promise<{buffer, mimetype} | null>

// Cross-file cap: without it, a cold-cache feed wave of N DISTINCT images runs
// N concurrent sharp pipelines (each buffering up to 5 MB) on the same libuv
// threadpool bcrypt logins hash on. Mirrors MAX_CONCURRENT_UPLOADS on the
// upload path; joiners of an in-flight generation don't consume a slot.
// The slot deliberately spans the R2 fetch + buffering too — it bounds
// transient RSS (4 × 5 MB max), not just CPU. maxQueue: past 30 waiting
// generations the request falls back to serving the FULL object (existing
// null path) instead of hanging unboundedly behind a degraded R2.
const thumbSlots = createSemaphore(4, { maxQueue: 30 });

const IMMUTABLE = 'public, max-age=31536000, immutable';
// For the full object served in place of a variant that FAILED transiently:
// the URL still says ?size=…, and an immutable answer would pin the full-size
// original to it in that browser for a year — so it could never pick up the
// real variant once R2/sharp recovered.
const SHORT_LIVED = 'public, max-age=300';

const streamObject = (res, obj, cacheControl = IMMUTABLE) => {
  // The viewer left while we awaited R2 (scrolled past, closed the chat):
  // the 'close' below has already fired and would never release the R2
  // stream — one leaked socket of the client's pool per abandoned photo.
  if (res.destroyed || res.writableEnded || !res.socket || res.socket.destroyed) {
    obj.Body?.destroy?.();
    return;
  }
  res.setHeader('Content-Type', obj.ContentType || 'application/octet-stream');
  if (obj.ContentLength != null) res.setHeader('Content-Length', obj.ContentLength);
  if (obj.ETag) res.setHeader('ETag', obj.ETag);
  // Objects are content-addressed by UUID and never overwritten → immutable.
  res.setHeader('Cache-Control', cacheControl);

  obj.Body.on('error', (err) => {
    console.error('[media] stream error:', err.message);
    res.destroy();
  });
  // If the client disconnects mid-stream, stop pulling from R2.
  res.on('close', () => obj.Body.destroy?.());
  obj.Body.pipe(res);
};

const isMissing = (err) =>
  err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404;

// `signal` (the generation deadline) destroys a body that stalls mid-transfer
// — the SDK's request timeout ends once the headers are in.
const bufferBody = async (body, signal) => {
  const onAbort = () => body.destroy?.(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const chunks = [];
    for await (const c of body) chunks.push(c);
    return Buffer.concat(chunks);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
};

// Reading a variant's SOURCE (R2 GET + buffering the body) is abandoned after
// this long. A stalled read used to hold one of the four sharp slots and the
// shared in-flight entry, so every later viewer of that photo waited on the
// same dead promise until R2 closed the socket or the process restarted. The
// caller then serves the original with a short cache, like any failed
// variant. The env override exists for tests.
const SOURCE_DEADLINE_MS = Number(process.env.MEDIA_SOURCE_DEADLINE_MS) || 10_000;

// Derived variants of an uploaded image, addressed by ?size=<name> off the
// main URL — no second id to persist anywhere.
//
//   thumb — 320x320 square cut from the CENTRE, for card/list tiles (audit
//           2026-08-10; centre instead of 'attention' since 2026-12-01).
//   chat  — 900px longest edge, NOT cropped, for chat bubbles. A chat photo is
//           content rather than a tile: the square crop cut ~25% off a portrait
//           and ~58% off a 9:16 screenshot, which is most of what people paste
//           into a group chat.
const VARIANTS = {
  thumb: { prefix: THUMB_PREFIX, generate: generateThumbnail },
  chat:  { prefix: CHAT_PREFIX,  generate: generateChatVariant },
};

// Generate (or join the in-flight generation of) one variant of `file`.
// Resolves null when the original shouldn't be re-encoded (GIF, too big) —
// the caller then serves the full object. Writes the variant back to R2
// fire-and-forget so the next request hits the derived key directly.
const getOrCreateVariant = (file, name) => {
  // Keyed by VARIANT AND file: two different variants of the same image are
  // two different generations, and sharing one in-flight promise between them
  // would hand a ?size=chat request the 320px square crop.
  const inflightKey = `${name}:${file}`;
  let p = thumbInFlight.get(inflightKey);
  if (p) return p;
  p = thumbSlots.run(async () => {
    return generateOne(file, name);
  }).catch((err) => {
    // Queue saturated → null → the route serves the full object this once;
    // the variant self-heals on a later, calmer request. Real generation
    // errors keep propagating to the route's 404/502 handling.
    if (err?.code === QUEUE_FULL) return null;
    throw err;
  });
  thumbInFlight.set(inflightKey, p);
  // The .catch only silences the DERIVED promise finally() returns: it rejects
  // with the same error as `p`, and nobody awaits it, so every failed
  // generation used to land in the process-wide unhandledRejection logger and
  // in Sentry a second time. Callers still see the rejection through `p`.
  p.finally(() => thumbInFlight.delete(inflightKey)).catch(() => {});
  return p;
};

const generateOne = async (file, name) => {
  const variant = VARIANTS[name];
  if (!variant) return null;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('media source read deadline')), SOURCE_DEADLINE_MS);
  let orig;
  let buf;
  try {
    orig = await getObjectFromCloud(`uploads/${file}`, { abortSignal: deadline.signal });
    if (
      (orig.ContentLength ?? 0) > THUMB_SOURCE_MAX_BYTES ||
      orig.ContentType === 'image/gif'
    ) {
      orig.Body.destroy?.();
      return null;
    }
    buf = await bufferBody(orig.Body, deadline.signal);
  } finally {
    clearTimeout(timer);
  }
  const made = await variant.generate(buf, orig.ContentType || 'image/webp');
  if (!made) return null;
  putObjectToCloud(`${variant.prefix}${file}`, made.buffer, made.mimetype).catch((err) => {
    console.error(`[media] ${name} write-back failed:`, err?.message);
  });
  return { buffer: made.buffer, mimetype: made.mimetype };
};

// Outcomes of serveVariant.
const SERVED = 'served';          // response is on its way
const SERVE_FULL = 'full';        // not re-encodable (GIF/oversized/queue full): serve the original, cacheable
const SERVE_FULL_BRIEFLY = 'full-briefly'; // variant FAILED: serve the original, short cache

// Serve one derived variant, or tell the caller to serve the full object.
//
// A variant is an optimisation, never a precondition for seeing the photo.
// This used to throw every non-404 failure — an R2 hiccup on the derived key,
// a sharp error, a failed shared generation — straight into the route's 502,
// and the chat bubble turned that one 502 into a permanent "Foto nicht
// verfügbar" for whoever happened to open the chat at that moment (tester
// report 06.10.2026: "einige konnten die Fotos nicht sehen"). Only a missing
// ORIGINAL still propagates, so a deleted object keeps answering 404.
const serveVariant = async (res, file, name) => {
  const { prefix } = VARIANTS[name];
  try {
    streamObject(res, await getObjectFromCloud(`${prefix}${file}`));
    return SERVED;
  } catch (err) {
    if (!isMissing(err)) {
      console.error(`[media] ${name} variant read failed, serving original:`, err?.name || '', err?.message);
      return SERVE_FULL_BRIEFLY;
    }
  }
  try {
    const made = await getOrCreateVariant(file, name);
    if (!made) return SERVE_FULL;
    res.setHeader('Content-Type', made.mimetype);
    res.setHeader('Content-Length', made.buffer.length);
    res.setHeader('Cache-Control', IMMUTABLE);
    res.end(made.buffer);
    return SERVED;
  } catch (err) {
    if (isMissing(err)) throw err; // the original itself is gone → 404
    console.error(`[media] ${name} variant generation failed, serving original:`, err?.name || '', err?.message);
    return SERVE_FULL_BRIEFLY;
  }
};

router.get('/uploads/:file', async (req, res) => {
  const { file } = req.params;
  if (!SAFE_FILE.test(file) || file.includes('..')) {
    return res.status(400).end();
  }
  if (!isCloudStorageEnabled()) {
    // Dev without STORAGE_* runs on local /uploads static serving instead.
    return res.status(404).end();
  }

  // Audio is never re-encoded — handing an Opus stream to sharp would throw,
  // and ?size= on a voice URL is nonsense a client should not be able to turn
  // into a 502. An unknown ?size= value serves the original rather than 400:
  // a stale client asking for a variant we removed must still see the image.
  const wantVariant = AUDIO_FILE.test(file) ? null
    : (Object.prototype.hasOwnProperty.call(VARIANTS, req.query.size) ? req.query.size : null);

  try {
    let cacheControl = IMMUTABLE;
    if (wantVariant) {
      const outcome = await serveVariant(res, file, wantVariant);
      if (outcome === SERVED) return;
      if (outcome === SERVE_FULL_BRIEFLY) cacheControl = SHORT_LIVED;
    }

    const obj = await getObjectFromCloud(`uploads/${file}`);
    // Range support matters for audio: a seek in the player issues a ranged
    // request, and a server that ignores Range makes the scrubber jump back.
    // We do not implement ranges here, so say so rather than implying support.
    if (AUDIO_FILE.test(file)) res.setHeader('Accept-Ranges', 'none');
    streamObject(res, obj, cacheControl);
  } catch (err) {
    if (isMissing(err)) return res.status(404).end();
    console.error('[media] proxy error:', err?.name || '', err?.message);
    res.status(502).end();
  }
});

export default router;
