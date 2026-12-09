// Erzeugt frontend/public/og-image.png (1200×630) für die Link-Vorschau (B05, Tobi 09.12.2026).
// Marke: Coral #FD7666 auf #231B43, Wortmarke aus public/jamie-wordmark.png.
// Aufruf: cd backend && node scripts/make-og-image.js
import sharp from 'sharp';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.resolve(here, '../../frontend/public');
const W = 1200;
const H = 630;

const wordmark = await sharp(path.join(pub, 'jamie-wordmark.png'))
  .resize({ width: 640 })
  .toBuffer();
const wm = await sharp(wordmark).metadata();

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="#231B43"/>
  <circle cx="1080" cy="80" r="260" fill="#FD7666" opacity="0.18"/>
  <circle cx="90" cy="600" r="200" fill="#FD7666" opacity="0.12"/>
  <rect x="280" y="440" width="640" height="6" rx="3" fill="#FD7666"/>
  <text x="600" y="520" text-anchor="middle" font-family="sans-serif" font-size="40" fill="#FFFFFF">Finde Leute für Aktivitäten in deiner Nähe</text>
</svg>`;

await sharp(Buffer.from(svg))
  .composite([{ input: wordmark, left: Math.round((W - 640) / 2), top: Math.round(300 - wm.height / 2) }])
  .png({ compressionLevel: 9 })
  .toFile(path.join(pub, 'og-image.png'));
console.log('og-image.png geschrieben');
