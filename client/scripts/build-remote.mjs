// Builds the page people open from the internet, into client/.output-remote/public.
// It is static files with relative addresses, for any path on any https:// host
// (planned: …github.io/liveplay/remote/).
//
//   LIVEPLAY_JOIN_MATCHMAKER=wss://… npm run build:remote -w client
//   LIVEPLAY_JOIN_STUN=stun:…        another STUN server, or none
//
// The matchmaker is fixed here on purpose: a page that took it from a link could be
// pointed at somebody else's.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lightenFonts } from './lighter-fonts.mjs';

const client = fileURLToPath(new URL('..', import.meta.url));
const matchmaker = process.env.LIVEPLAY_JOIN_MATCHMAKER ?? '';
let ok = false;
try {
  const u = new URL(matchmaker);
  const here = u.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(u.hostname);
  ok = (u.protocol === 'wss:' || here || u.hostname.endsWith('.invalid')) && u.pathname === '/' &&
    !u.search && !u.hash && !u.username;
} catch { /* said below */ }
if (!ok) {
  console.error('LIVEPLAY_JOIN_MATCHMAKER must be wss://<host>, or ws://127.0.0.1:<port> for a test.');
  process.exit(2);
}

const out = path.join(client, '.output-remote', 'public');
// `nuxt generate` points client/dist at what it made. That link belongs to the
// desktop app's build, which must never pack this page.
const dist = path.join(client, 'dist');
const link = () => { try { return fs.readlinkSync(dist); } catch { return null; } };
const before = link();
fs.rmSync(path.join(client, '.output-remote'), { recursive: true, force: true });
const nuxt = spawnSync('npx', ['nuxt', 'generate'], { cwd: client, stdio: 'inherit', shell: process.platform === 'win32' });
if (link() !== before) {
  fs.unlinkSync(dist);
  if (before) fs.symlinkSync(before, dist, 'junction');
}
if (nuxt.status !== 0) process.exit(nuxt.status ?? 1);

// Pictures for the README, not for the page.
fs.rmSync(path.join(out, 'screenshots'), { recursive: true, force: true });
// The styles ask Google for the icon font, which is in the build as well. This page
// tells nobody who opens it.
for (const name of fs.readdirSync(path.join(out, '_nuxt')).filter(n => n.endsWith('.css'))) {
  const file = path.join(out, '_nuxt', name);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/@import\s*(url\()?["']https:\/\/fonts\.googleapis\.com[^"']*["']\)?;/g, ''));
}
await lightenFonts(out);
const manifest = path.join(out, 'manifest.webmanifest');
fs.writeFileSync(manifest, JSON.stringify({
  ...JSON.parse(fs.readFileSync(manifest, 'utf8')),
  description: 'Run the show from anywhere, with the code from the show computer.',
}, null, 2));
if (!fs.readFileSync(path.join(out, 'index.html'), 'utf8').includes('Content-Security-Policy')) {
  console.error('the page came out without its Content Security Policy');
  process.exit(1);
}
console.log(`\nThe join page is in ${out}`);
