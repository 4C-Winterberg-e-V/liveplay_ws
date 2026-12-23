// An edited cue as it may be sent over the internet: only what changed, and
// only these fields. The server refuses a change that names any other
// (cue_edit in server/src/core/peer_policy.cpp).
export const SENT = [
  'displayName', 'color', 'tabId', 'busId',
  'inPoint', 'outPoint', 'duration', 'volume',
  'fadeOutDuration', 'playFade', 'stopFade', 'crossFade',
  'manualStopFade', 'loopCrossfade', 'advanceDelay',
  'startNextEnabled', 'startNextTime', 'startNextFadeOut',
  'ltcEnabled', 'ltcStartTimecode', 'ltcFrameRate',
  'startBehavior', 'endBehavior', 'duckingBehavior',
  'volumeAutomation', 'isExpanded',
];
// Edits a person makes that can't be sent: say so. The rest changes by itself.
const REFUSED = ['mediaPath', 'mediaServerPath', 'mediaFileName', 'events'];

export function peerItemPatch(before: any, after: any): { patch: Record<string, any> | null; refused: boolean } {
  const patch: Record<string, any> = {};
  let refused = false;
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (JSON.stringify(before?.[key]) === JSON.stringify(after?.[key])) continue;
    if (REFUSED.includes(key)) refused = true;
    if (!SENT.includes(key)) continue;
    // A field that is gone can't be said: the server only sets. As on the LAN.
    if (after?.[key] !== undefined) patch[key] = after[key];
  }
  return { patch: Object.keys(patch).length ? patch : null, refused };
}
