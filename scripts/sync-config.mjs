// Copies the shared files into the web app and the desktop app:
//   config.js (public Supabase settings), shared/richtext.js (formatting) and shared/colors.js (new-note color).
// Run automatically by `npm start` / `npm run build` (desktop), `npm run web`, and the web deploy workflow.
import { copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = {
  'config.js': ['web/config.js', 'desktop/src/config.js'],
  'shared/richtext.js': ['web/richtext.js', 'desktop/src/richtext.js'],
  'shared/colors.js': ['web/colors.js', 'desktop/src/colors.js'],
};
for (const [src, dests] of Object.entries(files)) {
  for (const dest of dests) copyFileSync(join(root, src), join(root, dest));
}
console.log('config.js, richtext.js and colors.js copied to web/ and desktop/src/');
