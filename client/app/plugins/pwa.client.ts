// =====================================================================
// plugins/pwa.client.ts — installable phone remote
// ---------------------------------------------------------------------
// Registers the pass-through service worker (public/sw.js) so a phone can add
// LivePlay to its home screen and open it full screen. Only in a browser (the
// desktop app is already an app) and only in a secure context, which is where
// browsers allow service workers at all: HTTPS through a reverse proxy, or
// localhost. On a plain http:// LAN address this does nothing, and the page
// still works — iOS can add it to the home screen regardless.
// =====================================================================
import { defineNuxtPlugin } from 'nuxt/app';
import { IN_BROWSER } from '~/composables/useLiveplayServer';

export default defineNuxtPlugin(() => {
  if (!IN_BROWSER || !window.isSecureContext || !('serviceWorker' in navigator)) return;
  // Relative to the page, so it works under a proxy's path prefix too.
  navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => {
    console.warn('[pwa] service worker registration failed:', e);
  });
});
