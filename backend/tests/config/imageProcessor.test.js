import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { checkImageQuality, generateThumbnail } from '../../src/config/imageProcessor.js';

// Real sharp images (no mocks) — the entropy floor is the whole point, so we
// verify it against actual pixels. Guards against a threshold change that would
// either let a solid-colour block through (Tina 2026-08-27) or start rejecting
// real photos.

const flatBlock = (rgb) =>
  sharp({ create: { width: 128, height: 128, channels: 3, background: rgb } })
    .webp()
    .toBuffer();

// Deterministic pseudo-random RGB noise (no Math.random → stable across runs)
// as a stand-in for a detail-rich real photo.
const noise = () => {
  const w = 128, h = 128, px = new Uint8Array(w * h * 3);
  let seed = 1234567;
  for (let i = 0; i < px.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    px[i] = seed & 0xff;
  }
  return sharp(Buffer.from(px), { raw: { width: w, height: h, channels: 3 } })
    .webp()
    .toBuffer();
};

describe('checkImageQuality (avatar entropy gate)', () => {
  it('rejects a solid-colour block (the "lila Bild")', async () => {
    const res = await checkImageQuality(await flatBlock({ r: 120, g: 8, b: 200 }), 'image/webp');
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/einfarbige Fläche/);
    expect(res.entropy).toBeLessThan(1.8);
  });

  it('rejects a solid white block too', async () => {
    const res = await checkImageQuality(await flatBlock({ r: 255, g: 255, b: 255 }), 'image/webp');
    expect(res.ok).toBe(false);
  });

  it('accepts a detail-rich (high-entropy) image', async () => {
    const res = await checkImageQuality(await noise(), 'image/webp');
    expect(res.ok).toBe(true);
    expect(res.entropy).toBeGreaterThan(1.8);
  });

  it('passes GIFs through without analysis (animation preserved)', async () => {
    // A tiny buffer that is never a valid image — proves the gif branch returns
    // early instead of trying to decode.
    const res = await checkImageQuality(Buffer.from([0x47, 0x49, 0x46]), 'image/gif');
    expect(res.ok).toBe(true);
  });

  it('fails open on an undecodable buffer (never blocks on a decode error)', async () => {
    const res = await checkImageQuality(Buffer.from([0x00, 0x01, 0x02, 0x03]), 'image/webp');
    expect(res.ok).toBe(true);
  });
});

// Tina 30.11.2026: Linus' profile picture is a 9:16 story screenshot with him
// just below the middle; every card showed the striped awning at the top
// instead, because the thumb was cut with sharp's 'attention' strategy (the
// most eye-catching region). The fixture is built like that photo: a calm
// background, a busy, saturated band at the top (the awning) and a quiet patch
// in the middle (the person).
describe('generateThumbnail (card/list tile)', () => {
  const W = 360, H = 640;                 // 9:16, like a story screenshot
  const BG = [128, 128, 128];
  // Muted and NOT a skin tone: 'attention' also hunts for skin, so a skin-
  // coloured patch would win either way and prove nothing.
  const FACE = [100, 130, 100];
  const FACE_ROWS = [280, 360];           // straddles the middle (320)
  const AWNING_ROWS = [0, 110];

  const portrait = () => {
    const px = Buffer.alloc(W * H * 3);
    let seed = 42;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 3;
        let c = BG;
        if (y >= AWNING_ROWS[0] && y < AWNING_ROWS[1]) {
          // Saturated stripes plus noise: high frequency, high saturation.
          seed = (seed * 1103515245 + 12345) & 0x7fffffff;
          c = ((x >> 3) % 2) ? [255, 20, 20] : [20, 255, (seed & 0xff)];
        } else if (y >= FACE_ROWS[0] && y < FACE_ROWS[1] && x >= 100 && x < 260) {
          c = FACE;
        }
        px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
      }
    }
    return sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  };

  const centrePixel = async (buf) => {
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
    const i = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const near = (a, b, tol = 14) => a.every((v, k) => Math.abs(v - b[k]) <= tol);

  it('cuts the 320px square from the middle: the person is in it, the awning is not', async () => {
    const src = await portrait();
    const thumb = await generateThumbnail(src, 'image/png');
    expect(thumb.mimetype).toBe('image/webp');
    const meta = await sharp(thumb.buffer).metadata();
    expect([meta.width, meta.height]).toEqual([320, 320]);

    expect(near(await centrePixel(thumb.buffer), FACE)).toBe(true);
    // The top row of the square comes from well below the awning band.
    const { data } = await sharp(thumb.buffer).raw().toBuffer({ resolveWithObject: true });
    expect(near([data[0], data[1], data[2]], BG)).toBe(true);
  });

  it('the fixture really separates the two strategies (the old cut misses the person)', async () => {
    // Guards the test above against a fixture that any strategy would pass.
    const src = await portrait();
    const attention = await sharp(src)
      .resize({ width: 320, height: 320, fit: 'cover', position: 'attention' })
      .webp({ quality: 72 }).toBuffer();
    expect(near(await centrePixel(attention), FACE)).toBe(false);
  });

  it('passes GIFs through (no thumb, the caller serves the original)', async () => {
    expect(await generateThumbnail(Buffer.from([0x47, 0x49, 0x46]), 'image/gif')).toBeNull();
  });
});
