// =====================================================================
// useRemote.ts
// ---------------------------------------------------------------------
// Client side of the Remote pane: a raster of buttons and live faders for
// a mixer (or anything else the show has a connection to). The server owns
// all of it — the layout, firing the buttons, moving the faders and reading
// the desk back — and this keeps what the pane draws:
//
//   * layout       — the show's `remote` part, mirrored in the project like
//                    the connections (useProject adopts remote_layout_changed);
//   * connections  — the ones switched on for Remote control in Settings ›
//                    Connections; the pane exists only while there is one;
//   * levels       — every fader's dB and mute, fed by the `remote_levels`
//                    doc_patch. The server only sends those while some window
//                    watches, so each mounted pane holds a watch (see
//                    acquireWatch) and the socket asks again after a reconnect;
//   * results      — the last press of each button, so its tile can flash.
//
// A fader move goes over the socket at most once per animation frame: a drag
// is a stream, and the server keeps only the latest value of each fader too.
// =====================================================================
import type { Project } from '~/types/project';
import type { EventConnection, LevelSchema, PluginSchema } from '~/types/events';
import {
  DEFAULT_REMOTE_LIMITS,
  emptyRemoteLayout,
  type RemoteControl,
  type RemoteLayout,
  type RemoteLevelsPatch,
  type RemoteLevelValue,
  type RemoteLimits,
} from '~/types/remote';

export interface RemotePress {
  ok: boolean;
  error?: string;
  /** Date.now() of the answer. */
  at: number;
}

// Long enough to read "failed" from arm's length, short enough that two
// presses a second apart flash twice.
const PRESS_FLASH_MS = 900;

let _wired = false;
let _watchCount = 0;
let _frame: number | null = null;
const _pendingLevels = new Map<string, RemoteLevelValue>();

export const useRemote = () => {
  const server = useLiveplayServer();
  const currentProject = useState<Project | null>('currentProject', () => null);
  const { plugins, connections } = useEvents();

  const levels = useState<Record<string, RemoteLevelValue>>('remote.levels', () => ({}));
  const offline = useState<Record<string, string>>('remote.offline', () => ({}));
  const failed = useState<Record<string, { error: string; at: number }>>('remote.failed', () => ({}));
  const presses = useState<Record<string, RemotePress>>('remote.presses', () => ({}));
  const pressing = useState<Set<string>>('remote.pressing', () => new Set());

  const layout = computed<RemoteLayout>(() => {
    const r = currentProject.value?.remote;
    return r && Array.isArray(r.controls) ? r : emptyRemoteLayout();
  });
  const limits = computed<RemoteLimits>(() =>
    ({ ...DEFAULT_REMOTE_LIMITS, ...(currentProject.value?.remoteLimits ?? {}) }));

  /** Connections the pane may use: switched on for Remote, and enabled. */
  const remoteConnections = computed<EventConnection[]>(() =>
    connections.value.filter(c => c.remote === true && c.enabled !== false));

  /** Whether the Remote pane exists at all in this show. */
  const available = computed(() => remoteConnections.value.length > 0);

  const pluginOf = (id: string | undefined): PluginSchema | null =>
    plugins.value.find(p => p.id === id) ?? null;
  const connectionOf = (id: string | undefined): EventConnection | null =>
    connections.value.find(c => c.id === id) ?? null;

  /** Remote connections whose plugin has live levels: the ones a fader can use. */
  const levelConnections = computed(() =>
    remoteConnections.value.filter(c => (pluginOf(c.plugin)?.levels?.length ?? 0) > 0));

  /** The level a fader holds (its range, mute, fields), or null if gone. */
  function levelSchemaOf(control: RemoteControl): LevelSchema | null {
    const conn = connectionOf(control.connectionId);
    return pluginOf(conn?.plugin)?.levels?.find(l => l.id === control.level) ?? null;
  }

  /**
   * Why a control can't be used right now, in the operator's words, or ''.
   * The server refuses the same cases; saying so on the tile saves a press.
   */
  function blockedReason(control: RemoteControl, t: (k: string, p?: any) => string): string {
    const ids = control.kind === 'action'
      ? (control.steps ?? []).map(s => s.connectionId)
      : control.kind === 'level' ? [control.connectionId ?? ''] : [];
    for (const id of ids) {
      const c = connectionOf(id);
      if (!c) return t('remote.blocked.missing');
      if (c.enabled === false) return t('remote.blocked.disabled', { name: c.name });
      if (c.remote !== true) return t('remote.blocked.notRemote', { name: c.name });
      if (offline.value[id]) return t('remote.blocked.offline', { name: c.name });
    }
    if (control.kind === 'action' && !(control.steps ?? []).length) return t('remote.blocked.empty');
    if (control.kind === 'level' && !levelSchemaOf(control)) return t('remote.blocked.noLevel');
    return '';
  }

  // ---- Layout ----------------------------------------------------------
  /**
   * Replace the layout. Shown at once, then adopted from the server's
   * cleaned reply (and its broadcast); put back if the server refuses.
   * Throws on failure; callers say why.
   */
  async function saveLayout(next: RemoteLayout): Promise<RemoteLayout> {
    const p = currentProject.value;
    if (!p) throw new Error('no show is open');
    const before = p.remote;
    const body: RemoteLayout = JSON.parse(JSON.stringify(next));
    p.remote = body;
    try {
      const stored = await server.saveRemoteLayout(body);
      if (currentProject.value === p && stored && Array.isArray(stored.controls)) p.remote = stored;
      // The server's document has it; this is the disk write, under the same
      // autosave rules as any other edit.
      void useProject().saveProject();
      return p.remote!;
    } catch (e) {
      if (currentProject.value === p) p.remote = before;
      throw e;
    }
  }

  // ---- Buttons ---------------------------------------------------------
  /** Press a button. Never throws: the answer is in `presses`. */
  async function fire(id: string): Promise<RemotePress> {
    pressing.value = new Set(pressing.value).add(id);
    let result: RemotePress;
    try {
      const r = await server.fireRemoteControl(id);
      result = { ok: !!r?.ok, error: r?.error, at: Date.now() };
    } catch (e: any) {
      result = { ok: false, error: e?.message ?? String(e), at: Date.now() };
    } finally {
      const next = new Set(pressing.value);
      next.delete(id);
      pressing.value = next;
    }
    presses.value = { ...presses.value, [id]: result };
    return result;
  }

  /** The last press, while it should still show on the tile. */
  const recentPress = (id: string, now: number): RemotePress | null => {
    const p = presses.value[id];
    return p && (!p.ok || now - p.at < PRESS_FLASH_MS) ? p : null;
  };

  // ---- Faders ----------------------------------------------------------
  /** Move a fader or its mute. Shown here at once; sent once per frame. */
  function setLevel(controlId: string, value: RemoteLevelValue) {
    levels.value = { ...levels.value, [controlId]: { ...levels.value[controlId], ...value } };
    _pendingLevels.set(controlId, { ..._pendingLevels.get(controlId), ...value });
    if (_frame !== null) return;
    const flush = () => {
      _frame = null;
      for (const [id, v] of _pendingLevels) server.setRemoteLevel(id, v);
      _pendingLevels.clear();
    };
    _frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(flush)
      : (setTimeout(flush, 16) as unknown as number);
  }

  /**
   * A pane is showing: the server reads the desk back while any window
   * holds a watch. Pair every acquire with a release (onBeforeUnmount).
   */
  function acquireWatch() {
    if (_watchCount++ === 0 && server.connected) server.watchRemoteLevels(true);
  }
  function releaseWatch() {
    if (_watchCount === 0) return;
    if (--_watchCount === 0 && server.connected) server.watchRemoteLevels(false);
  }

  if (!_wired && import.meta.client) {
    _wired = true;

    server.onDocPatch((p: any) => {
      if (!p || p.op !== 'remote_levels') return;
      const patch = p as RemoteLevelsPatch;
      if (patch.levels && typeof patch.levels === 'object') {
        const next = patch.full ? {} : { ...levels.value };
        for (const [id, v] of Object.entries(patch.levels)) {
          if (v && typeof v === 'object') next[id] = { ...next[id], ...v };
        }
        levels.value = next;
      }
      if (patch.offline && typeof patch.offline === 'object') offline.value = { ...patch.offline };
      if (patch.failed && typeof patch.failed === 'object') {
        const at = Date.now();
        const next = { ...failed.value };
        for (const [id, error] of Object.entries(patch.failed)) next[id] = { error: String(error), at };
        failed.value = next;
      }
    });

    // The server forgets a window's watch when its socket drops; ask again.
    watch(() => server.connected, (c) => {
      if (c && _watchCount > 0) server.watchRemoteLevels(true);
      if (!c) offline.value = {};
    });

    // Nothing of one show's faders means anything in the next.
    watch(() => currentProject.value?.folderPath, () => {
      levels.value = {};
      offline.value = {};
      failed.value = {};
      presses.value = {};
      if (_watchCount > 0 && server.connected) server.watchRemoteLevels(true);
    });
  }

  return {
    layout,
    limits,
    available,
    remoteConnections,
    levelConnections,
    levels,
    offline,
    failed,
    presses,
    pressing,
    pluginOf,
    connectionOf,
    levelSchemaOf,
    blockedReason,
    saveLayout,
    fire,
    recentPress,
    setLevel,
    acquireWatch,
    releaseWatch,
  };
};
