// The HTML of the page on the internet, made stricter than Nuxt writes it.
//
// A Content Security Policy goes in first: what the page runs comes from the page
// itself, and the only other place it talks to is the matchmaker. (The WebRTC
// connection to the show computer isn't something a policy can name.) It is in
// the HTML because a plain file host, such as GitHub Pages, sends no headers of
// ours; so `frame-ancestors` is out, and overInternet.ts looks after frames.
import { createHash } from 'node:crypto';

const isCode = attributes => !/\bsrc=/.test(attributes) && !/\btype="?application\/json/.test(attributes);

export function joinPageHtml(html, matchmaker) {
  const { origin, protocol } = new URL(matchmaker);
  if (protocol !== 'wss:' && protocol !== 'ws:') throw new Error(`not a matchmaker: ${matchmaker}`);
  // Nuxt's settings are in the page as a script. Exactly that text may run.
  const inline = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attributes, text]) => text && isCode(attributes))
    .map(([, , text]) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`);
  const policy = [
    "default-src 'none'",
    `script-src 'self' 'wasm-unsafe-eval' ${inline.join(' ')}`.trim(),   // WebAssembly: libsodium
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",   // colours and sizes of single elements
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${origin}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const out = html
    // Every language, a few megabytes, before anybody asked for one: not over mobile data.
    .replace(/<link rel="prefetch"[^>]*>/g, '')
    .replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${policy}">` +
      '<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">');
  if (!out.includes('Content-Security-Policy')) throw new Error('the page has no <head>');
  return out;
}
