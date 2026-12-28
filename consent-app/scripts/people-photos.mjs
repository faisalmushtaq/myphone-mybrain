// Small copies of the team's photos for the team page: a photo straight from a
// camera made the page 4.8 MB (28 December 2026). The originals stay as they are.
// Run after adding or changing a photo in assets/images/people/:
//   node consent-app/scripts/people-photos.mjs
// Needs the functions' packages (npm --prefix consent-app/firebase/functions ci).
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const sharp = createRequire(path.join(here, '../firebase/functions/x.js'))('sharp');
const folder = path.join(here, '../../assets/images/people');
fs.mkdirSync(path.join(folder, 'small'), { recursive: true });
for (const file of fs.readdirSync(folder).filter((f) => /\.(jpe?g|png)$/i.test(f))) {
  const small = path.join(folder, 'small', `${file.split('.')[0]}.webp`);
  const { width, height, size } = await sharp(path.join(folder, file)).rotate().resize({ width: 640, height: 800, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toFile(small);
  console.log(`${path.basename(small)}: ${width} x ${height}, ${Math.round(size / 1024)} KB`);
}
