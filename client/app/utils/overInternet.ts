// The build for a page on the internet: it reaches the server with a join code
// over WebRTC (peerLink.ts) instead of at the page's own address. Built with
// LIVEPLAY_JOIN_MATCHMAKER=wss://…; in every other build the name is empty and
// the bundler leaves all of this out.
import type { JoinSecret } from './joinCode';
import { deriveJoinSecret, normalizeJoinCode } from './joinCode';

declare const __JOIN_MATCHMAKER__: string;
declare const __JOIN_STUN__: string;

export const OVER_INTERNET = !!__JOIN_MATCHMAKER__;
export const JOIN_MATCHMAKER = __JOIN_MATCHMAKER__;
export const JOIN_STUN = __JOIN_STUN__ === 'none' ? [] : [__JOIN_STUN__];

const KEY = 'liveplay.joinCode';

// "XHF4-SD45-45DH"
export function formatJoinCode(code: string): string {
  return (normalizeJoinCode(code) ?? code).replace(/^(.{4})(.{4})(.{4})$/, '$1-$2-$3');
}

// The code this page was opened with: in the part of the address that is never
// sent anywhere (#…). Kept for this tab, for a reload.
export function takeJoinCode(): string | null {
  const fromHash = normalizeJoinCode(safeDecode(window.location.hash.slice(1)));
  if (fromHash) { rememberJoinCode(fromHash); return fromHash; }
  try { return normalizeJoinCode(window.sessionStorage.getItem(KEY) ?? ''); } catch { return null; }
}
function rememberJoinCode(code: string) {
  try { window.sessionStorage.setItem(KEY, code); } catch { /* storage is off */ }
}
// To another show computer, as if the page were opened anew with that code.
export function joinWith(code: string) {
  history.replaceState(null, '', `#${code}`);
  window.location.reload();
}
// Back to where the code is entered. The sign-in goes too.
export function forgetJoinCode() {
  try { window.sessionStorage.clear(); } catch { /* storage is off */ }
  history.replaceState(null, '', window.location.pathname + window.location.search);
  window.location.reload();
}

// In a frame, the page around it could lay something over GO or the password.
// A page can only forbid that with an HTTP header, which a plain file host
// doesn't send; so nothing starts there.
export const IN_FRAME = OVER_INTERNET && typeof window !== 'undefined' && window.top !== window.self;

// 2.6.1 and 2.6.3 work together.
export function sameRelease(a: string, b: string): boolean {
  const release = (v: string) => v.split('.').slice(0, 2).join('.');
  return release(a) === release(b);
}

// Takes it out of the address, so that it isn't in the history or a screenshot.
// Once the app is up: Nuxt writes the address it started with back before that.
export function hideJoinCode() {
  if (normalizeJoinCode(safeDecode(window.location.hash.slice(1))))
    history.replaceState(null, '', window.location.pathname + window.location.search);
}
function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Worked out once: it takes a noticeable moment. libsodium is large, and only
// loaded here.
export async function joinSecret(code: string): Promise<JoinSecret> {
  if (!__JOIN_MATCHMAKER__) throw new Error('not a page for the internet');
  const mod: any = await import('libsodium-wrappers-sumo');
  const sodium = mod.default ?? mod;
  await sodium.ready;
  const secret = deriveJoinSecret(sodium, code);
  if (!secret) throw new Error('not a join code');
  return secret;
}
