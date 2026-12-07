// Pure helpers for phone remote, kept apart from useLiveplayServer so the
// client tests can import them without Nuxt (client/tests/phone-remote-tests.mjs).

// Where a browser should look for the server: the page's own location, minus
// the file name. The server serves the UI and the API from one origin, so this
// is right whether the page came straight from it (http://192.168.1.20:4480/)
// or through a reverse proxy that mounts it under a path
// (https://venue.example/liveplay/). Null outside http(s), e.g. file://.
export function pageServerBase(loc: Pick<Location, 'protocol' | 'origin' | 'pathname'> | undefined =
  typeof window !== 'undefined' ? window.location : undefined): string | null {
  if (!loc || !/^https?:$/.test(loc.protocol)) return null;
  const dir = loc.pathname.replace(/[^/]*$/, '').replace(/\/+$/, '');
  return loc.origin + dir;
}

// A name the desktop shows in its list of paired devices. Best effort and
// never identifying beyond what the browser already says about itself.
export function guessDeviceName(ua: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  const os = /iPad/.test(ua) ? 'iPad'
    : /iPhone/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet')
    : /Macintosh/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows'
    : /Linux/.test(ua) ? 'Linux' : 'Browser';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${browser} on ${os}` : os;
}
