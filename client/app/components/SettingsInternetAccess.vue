<template>
  <!-- Nothing at all while the server has no matchmaker: there is nothing here
       anybody could turn on. -->
  <div v-if="status?.available" class="internet-access">
    <h4 class="settings-group-title">{{ t('internet.title') }}</h4>
    <section class="settings-field">
      <label class="settings-label settings-label--checkbox">
        <input type="checkbox" :checked="status.enabled"
               :disabled="busy || !mayChange || (!status.enabled && !status.authRequired)" @change="toggle" />
        {{ t('internet.enable') }}
      </label>
      <p class="settings-help">{{ t('internet.enableHelp') }}</p>
      <p v-if="!status.authRequired" class="settings-help settings-help--warn">
        {{ status.enabled ? t('internet.accountsOff') : t('remote.needsAccounts') }}
        <button class="settings-link" type="button" @click="openSettings('users')">{{ t('remote.openAccounts') }}</button>
      </p>
      <p v-else-if="!mayChange" class="settings-help">{{ t('internet.adminOnly') }}</p>
    </section>

    <section v-if="status.enabled && status.code" class="settings-field internet-join">
      <div v-if="qr" class="internet-qr">
        <svg :viewBox="`0 0 ${qr.size} ${qr.size}`" shape-rendering="crispEdges" role="img"
             :aria-label="t('internet.qrLabel')">
          <rect :width="qr.size" :height="qr.size" fill="#fff" />
          <path :d="qr.path" fill="#000" />
        </svg>
      </div>
      <div class="internet-join-text">
        <p class="internet-state" :class="`internet-state--${status.state}`" role="status">
          <span class="internet-dot" aria-hidden="true"></span>{{ t(`internet.state_${status.state}`) }}
        </p>
        <span class="settings-label">{{ t('internet.code') }}</span>
        <code class="internet-code">{{ status.code }}</code>
        <p v-if="status.joinPage" class="settings-help">
          {{ t('internet.joinHelp') }} <span class="internet-page">{{ status.joinPage }}</span>
        </p>
        <p class="settings-help">{{ t('internet.codeHelp') }}</p>
        <div v-if="mayChange" class="internet-actions">
          <template v-if="replacing">
            <span class="settings-help settings-help--warn">{{ t('internet.replaceConfirm') }}</span>
            <button class="internet-btn internet-btn--danger" type="button" :disabled="busy" @click="replace">
              {{ t('internet.replace') }}
            </button>
            <button class="internet-btn" type="button" @click="replacing = false">{{ t('common.cancel') }}</button>
          </template>
          <button v-else class="internet-btn" type="button" :disabled="busy" @click="replacing = true">
            <span class="material-symbols-rounded" aria-hidden="true">autorenew</span>{{ t('internet.replace') }}
          </button>
        </div>
      </div>
    </section>

    <section v-if="status.enabled && status.code" class="settings-field">
      <span class="settings-label">{{ t('internet.devices', { count: status.connections }) }}</span>
      <!-- Who it is, only for administrators: /api/clients is theirs. -->
      <ul v-if="devices.length" class="internet-devices">
        <li v-for="d in devices" :key="d.id">
          <span class="material-symbols-rounded" aria-hidden="true">smartphone</span>
          {{ d.user }}
          <span class="internet-since">{{ since(d.connectedSeconds) }}</span>
        </li>
      </ul>
    </section>
    <p v-if="error" class="settings-help settings-help--warn">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import type { InternetStatus } from '~/composables/useLiveplayServer';
import { qrPath } from '~/utils/qrPath';

const { t } = useLocalization();
const server = useLiveplayServer();
const { open: openSettings } = useSettingsPage();

const status    = ref<InternetStatus | null>(null);
const devices   = ref<{ id: string; user: string; connectedSeconds: number }[]>([]);
const busy      = ref(false);
const replacing = ref(false);
const error     = ref<string | null>(null);

const mayChange = computed(() => !server.authRequired || server.authUser?.role === 'admin');

// The code goes behind the #, which a browser never sends to the page's server.
const qr = computed(() => status.value?.joinPage && status.value.code
  ? qrPath(`${status.value.joinPage}#${status.value.code}`) : null);

async function load() {
  // An older server doesn't have it.
  try { status.value = await server.fetchInternet(); } catch { status.value = null; return; }
  if (!status.value.connections || !mayChange.value) { devices.value = []; return; }
  try {
    devices.value = (await server.fetchClients()).filter(c => String(c.remoteIp).startsWith('webrtc:'));
  } catch { /* the number is enough */ }
}

async function change(patch: { enabled?: boolean; newCode?: boolean }) {
  busy.value = true;
  error.value = null;
  try {
    status.value = await server.patchInternet(patch);
    replacing.value = false;
  } catch (e: any) {
    error.value = String(e?.message ?? e);
  } finally {
    busy.value = false;
    void load();
  }
}
function toggle(e: Event) {
  const box = e.target as HTMLInputElement;
  // The box shows what the server says, also when that is a refusal.
  void change({ enabled: box.checked }).then(() => { box.checked = !!status.value?.enabled; });
}
const replace = () => change({ newCode: true });

function since(seconds: number): string {
  const m = Math.floor((Number(seconds) || 0) / 60);
  const time = m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  return t('clients.connected', { when: time });
}

// Devices come and go, and the matchmaker with them; nothing announces that.
let poll: ReturnType<typeof setInterval> | undefined;
onMounted(() => { void load(); poll = setInterval(() => { if (!busy.value) void load(); }, 3000); });
onBeforeUnmount(() => clearInterval(poll));
watch([() => server.internetRevision, () => server.authRequired, () => server.authUser?.id], () => { if (!busy.value) void load(); });
</script>

<style scoped>
.internet-access { display: contents; }
/* As specific as it is to win over the page's own .settings-field column. */
section.settings-field.internet-join { display: flex; flex-direction: row; gap: 20px; align-items: flex-start; flex-wrap: wrap; }
.internet-join-text { flex: 1 1 260px; min-width: 0; }
.internet-qr {
  flex: 0 0 auto;
  width: 176px;
  height: 176px;
  border-radius: 6px;
  overflow: hidden;
  background: #fff;
}
.internet-qr svg { display: block; width: 100%; height: 100%; }
.internet-code {
  display: block;
  padding: 6px 0;
  font-size: 24px;
  letter-spacing: 0.04em;
  user-select: all;
}
.internet-page { word-break: break-all; user-select: all; }
.internet-state { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 13px; }
.internet-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-warning); }
.internet-state--ready .internet-dot { background: var(--color-success); }
.internet-state--unreachable .internet-dot { background: var(--color-danger); }
.internet-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.internet-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 14px;
  border-radius: 4px;
  border: 1px solid var(--color-border);
  background: transparent;
  color: inherit;
  font-size: 13px;
  cursor: pointer;
}
.internet-btn:disabled { opacity: 0.45; cursor: default; }
.internet-btn--danger { background: var(--color-danger); border-color: transparent; color: #fff; }
.internet-btn .material-symbols-rounded { font-size: 16px; }
.internet-devices { list-style: none; margin: 8px 0 0; padding: 0; font-size: 13px; }
.internet-devices li { display: flex; align-items: center; gap: 8px; padding: 4px 0; }
.internet-devices .material-symbols-rounded { font-size: 18px; }
.internet-since { color: var(--color-text-secondary); }
.settings-help--warn { color: #ffc400; }
.settings-link {
  background: none; border: none; padding: 0; color: inherit; font: inherit;
  text-decoration: underline; cursor: pointer;
}
</style>
