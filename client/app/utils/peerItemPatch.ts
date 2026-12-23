// An edited cue as it may be sent over the internet: only what changed, and
// never its file, what it sends to other devices or a group's contents. The
// server refuses a change that names one of those (server/src/core/peer_policy.cpp).
const KEPT_OFF = ['mediaPath', 'mediaServerPath', 'mediaFileName', 'events', 'children'];
// Its position is sent as an order; pictures of the sound are the server's.
const NOT_SENT = ['uuid', 'index', 'waveform'];

export function peerItemPatch(before: any, after: any): { patch: Record<string, any> | null; refused: boolean } {
  const patch: Record<string, any> = {};
  let refused = false;
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (NOT_SENT.includes(key)) continue;
    if (JSON.stringify(before?.[key]) === JSON.stringify(after?.[key])) continue;
    if (KEPT_OFF.includes(key)) { if (key !== 'children') refused = true; continue; }
    // A field that is gone can't be said: the server only sets. As on the LAN.
    if (after?.[key] !== undefined) patch[key] = after[key];
  }
  return { patch: Object.keys(patch).length ? patch : null, refused };
}
