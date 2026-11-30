// Image processing pipeline: resize + convert to WebP for efficient delivery.
// Most user uploads are 3-10 MB phone photos. We re-encode to ~80% quality WebP
// at sane max dimensions, which typically reduces size 10-50x with no visible loss.
import sharp from 'sharp';

// Animated GIFs are passed through unchanged — sharp would lose the animation
// in single-frame mode, and they're rare enough that the size hit is acceptable.
const PASSTHROUGH_MIMES = new Set(['image/gif']);

/**
 * Re-encode an uploaded image to WebP at the given max dimension.
 * Maintains aspect ratio, never upscales.
 *
 * @param {Buffer} buffer
 * @param {string} mimetype
 * @param {object} opts
 * @param {number} [opts.maxDimension=1600]  Longest edge in px
 * @param {number} [opts.quality=80]         WebP quality 1-100
 * @returns {Promise<{buffer: Buffer, mimetype: string, extension: string}>}
 */
export async function processImage(buffer, mimetype, opts = {}) {
  const { maxDimension = 1600, quality = 80 } = opts;

  if (PASSTHROUGH_MIMES.has(mimetype)) {
    return { buffer, mimetype, extension: '.gif' };
  }

  const processed = await sharp(buffer, { failOn: 'truncated' })
    .rotate() // honor EXIF orientation, strip the tag
    .resize({
      width: maxDimension,
      height: maxDimension,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality, effort: 4 })
    .toBuffer();

  return { buffer: processed, mimetype: 'image/webp', extension: '.webp' };
}

/**
 * Generate a small thumbnail variant for list/grid views.
 * Used alongside the full-size image so lists can load fast without
 * pulling down 200KB per card.
 *
 * Cut from the CENTRE (2026-12-01). It was `position: 'attention'`, which
 * picks the most eye-catching region — on Linus' 9:16 story screenshot that
 * was a striped awning, and every card showed the awning while the profile's
 * full-size view showed him (Tina 30.11.: "wieso ist bei Linus immer dieses
 * komische Profilbild?"). Predictable beats clever: people frame themselves
 * for the middle, and every CSS `object-fit: cover` in the app cuts there too,
 * so a card and the profile header now show the same part of a photo.
 *
 * Changing this cut needs a new storage prefix, or nothing changes for stored
 * thumbs — see config/imageVariants.js.
 */
export async function generateThumbnail(buffer, mimetype) {
  if (PASSTHROUGH_MIMES.has(mimetype)) return null;
  const buf = await sharp(buffer, { failOn: 'truncated' })
    .rotate()
    .resize({ width: 320, height: 320, fit: 'cover', position: 'centre' })
    .webp({ quality: 72, effort: 4 })
    .toBuffer();
  return { buffer: buf, mimetype: 'image/webp', extension: '.webp' };
}

/**
 * Chat-photo variant: bounded bytes WITHOUT cropping.
 *
 * generateThumbnail above is `fit: 'cover'` into a 320x320 SQUARE — correct for
 * card and list tiles, destructive for a chat photo. A portrait phone photo
 * lost ~25% of its height to that crop and a 9:16 screenshot lost ~58%, before
 * the bubble's own CSS cropped it a second time; text at the top and bottom of
 * a shared screenshot simply was not there. A chat photo is content, not a
 * tile, so nothing may be cut off.
 *
 * 900px/q78 keeps a thread of photos cheap (~40-90 KB each vs ~80-200 KB for
 * the stored original) while staying sharp on a 3x phone screen at bubble
 * width.
 */
export async function generateChatVariant(buffer, mimetype) {
  if (PASSTHROUGH_MIMES.has(mimetype)) return null;
  const buf = await sharp(buffer, { failOn: 'truncated' })
    .rotate()
    .resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78, effort: 4 })
    .toBuffer();
  return { buffer: buf, mimetype: 'image/webp', extension: '.webp' };
}

// Minimum Shannon entropy (bits) an avatar must have. Measured on this sharp
// build: a solid colour block = 0.0, a two/three-tone fill ≈ 1.0, and even a
// dark/minimalist real photo ≈ 4.2 — so an entropy floor of 1.8 kills the
// "einfarbige Fläche" case (Tina 2026-08-27: someone used a plain purple block
// as their profile picture) with a wide margin above real photos. We gate on
// entropy ALONE on purpose: per-channel stdev is not a safe secondary — that
// same dark photo measured stdev 5.88, so an "OR stdev < 6" rule would wrongly
// reject it. stdev is returned for logging/tuning only, never to block.
const MIN_AVATAR_ENTROPY = 1.8;

/**
 * Quality gate for profile photos: reject visually-empty images (a solid
 * colour or near-blank block) so a flat fill can't satisfy the "has avatar"
 * requirement. Intended for avatar/profile-photo uploads only — group/club/
 * event banners may legitimately be a flat colour and must NOT run this.
 *
 * Fails OPEN (returns ok) if the image can't be analysed, mirroring the
 * moderation pipeline: a decode hiccup should not block a legitimate upload.
 * GIFs pass through (animated; stats() would read only the first frame).
 *
 * @param {Buffer} buffer
 * @param {string} mimetype
 * @returns {Promise<{ok: boolean, reason?: string, entropy?: number, maxStdev?: number}>}
 */
export async function checkImageQuality(buffer, mimetype) {
  if (PASSTHROUGH_MIMES.has(mimetype)) return { ok: true };
  try {
    const stats = await sharp(buffer, { failOn: 'truncated' }).stats();
    const entropy = stats.entropy ?? 0;
    const maxStdev = Math.max(0, ...stats.channels.map((c) => c.stdev ?? 0));
    if (entropy < MIN_AVATAR_ENTROPY) {
      return {
        ok: false,
        reason: 'Dieses Bild wirkt wie eine einfarbige Fläche. Bitte lade ein echtes Foto von dir hoch.',
        entropy,
        maxStdev,
      };
    }
    return { ok: true, entropy, maxStdev };
  } catch (err) {
    // Fail-open: don't block an upload just because analysis threw.
    console.error('checkImageQuality failed (allowing upload):', err?.message || err);
    return { ok: true };
  }
}
