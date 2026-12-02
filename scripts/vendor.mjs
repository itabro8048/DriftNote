// Copies the pinned supabase-js browser bundle from the desktop app's dependencies into web/vendor/,
// so the web app never loads code from a CDN and can start offline.
import { copyFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = join(root, 'desktop/node_modules/@supabase/supabase-js');
const { version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
copyFileSync(join(pkgDir, 'dist/umd/supabase.js'), join(root, 'web/vendor/supabase.js'));
console.log(`web/vendor/supabase.js <- @supabase/supabase-js ${version}`);
