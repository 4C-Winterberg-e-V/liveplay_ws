<template>
  <!-- A page on the internet only: what was just pressed didn't happen, and why;
       or that the page and the server don't belong together. -->
  <Teleport to="body">
    <div v-if="kind" class="peer-notice" role="alert" :data-theme="theme">
      <span class="material-symbols-rounded" aria-hidden="true">{{ ICONS[kind] }}</span>
      <p>{{ t(`internet.${kind}`, { page: PAGE_VERSION, server: server.serverVersion }) }}</p>
      <button type="button" :aria-label="t('actions.close')" @click="close">
        <span class="material-symbols-rounded" aria-hidden="true">close</span>
      </button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { version as PAGE_VERSION } from '~~/package.json';
import { OVER_INTERNET, sameRelease } from '~/utils/overInternet';

const { t } = useLocalization();
const theme = useState<string>('theme', () => 'dark');
const server = useLiveplayServer();

const ICONS = { late: 'timer_off', refused: 'lock', version: 'update' };
const SHOWN_MS = 6000;
const passing = ref<'late' | 'refused' | null>(null);
// Stays until it is closed, and then for as long as the tab is open.
const SEEN = 'liveplay.versionSeen';
const seen = ref('');
try { seen.value = window.sessionStorage.getItem(SEEN) ?? ''; } catch { /* storage is off */ }
const otherVersion = computed(() => OVER_INTERNET && !!server.serverVersion &&
  server.serverVersion !== seen.value && !sameRelease(PAGE_VERSION, server.serverVersion));
const kind = computed(() => passing.value ?? (otherVersion.value ? 'version' : null));
function close() {
  if (passing.value) { passing.value = null; return; }
  seen.value = server.serverVersion;
  try { window.sessionStorage.setItem(SEEN, seen.value); } catch { /* storage is off */ }
}
let timer: ReturnType<typeof setTimeout> | undefined;
function show(what: 'late' | 'refused') {
  passing.value = what;
  clearTimeout(timer);
  timer = setTimeout(() => { passing.value = null; }, SHOWN_MS);
}
watch(() => server.lateCommands, () => show('late'));
watch(() => server.refusedChanges, () => show('refused'));
</script>

<style scoped>
.peer-notice {
  position: fixed;
  /* Clear of a phone's tab bar and GO button. */
  inset-block-start: calc(env(safe-area-inset-top) + 16px);
  inset-inline: 16px;
  margin-inline: auto;
  z-index: 10001;
  display: flex;
  align-items: center;
  gap: 8px;
  width: fit-content;
  max-width: 560px;
  padding: 10px 12px 10px 16px;
  background: var(--color-surface);
  border: 1px solid var(--color-warning);
  border-radius: 8px;
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.5);
  color: var(--color-text-primary);
  font-size: 14px;
  line-height: 1.4;
}
.peer-notice > .material-symbols-rounded { flex-shrink: 0; color: var(--color-warning); font-size: 20px; }
.peer-notice p { margin: 0; min-width: 0; }
.peer-notice button {
  display: inline-flex;
  flex-shrink: 0;
  padding: 4px;
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
}
.peer-notice button .material-symbols-rounded { font-size: 18px; }
</style>
