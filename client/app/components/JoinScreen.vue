<template>
  <!-- A page on the internet, until the show computer has answered: which one? -->
  <div v-if="stage" class="join">
    <div class="join-box">
      <h1><img :src="logo" alt="" >{{ t('internet.joinTitle') }}</h1>

      <template v-if="stage === 'framed'">
        <p>{{ t('internet.framed') }}</p>
        <a class="join-btn primary" :href="here" target="_blank" rel="noopener">{{ t('internet.openTab') }}</a>
      </template>

      <p v-else-if="stage === 'unsupported'" class="join-error" role="alert">{{ t('internet.unsupported') }}</p>

      <form v-else-if="stage === 'code'" @submit.prevent="submit">
        <p>{{ t('internet.joinIntro') }}</p>
        <label>
          <span>{{ t('internet.joinCode') }}</span>
          <input
            ref="field"
            v-model="typed"
            type="text"
            placeholder="XXXX-XXXX-XXXX"
            autocomplete="off"
            autocapitalize="characters"
            autocorrect="off"
            spellcheck="false"
            enterkeyhint="go"
            maxlength="40"
            :aria-invalid="invalid"
            aria-describedby="join-error"
            @input="invalid = false"
            @blur="tidy"
          >
        </label>
        <p v-if="invalid" id="join-error" class="join-error" role="alert">{{ t('internet.joinInvalid') }}</p>
        <button class="join-btn primary" type="submit" :disabled="!typed.trim()">{{ t('internet.joinButton') }}</button>
      </form>

      <template v-else>
        <p class="join-status" role="status">
          <span class="material-symbols-rounded" aria-hidden="true">progress_activity</span>
          {{ t('internet.joining', { code: server.serverUrl }) }}
        </p>
        <p v-if="server.linkProblem" class="join-error" role="alert">
          {{ t(`internet.problem_${server.linkProblem}`) }}
          <template v-if="server.linkProblem !== 'busy'">{{ t('internet.joinRetrying') }}</template>
        </p>
        <button class="join-btn" type="button" @click="forgetJoinCode">{{ t('internet.otherCode') }}</button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { normalizeJoinCode } from '~/utils/joinCode';
import { forgetJoinCode, formatJoinCode, IN_FRAME, joinWith, takeJoinCode } from '~/utils/overInternet';

const { t } = useLocalization();
const server = useLiveplayServer();

// main.scss reads the same attribute for its colours.
const theme = useState<string>('theme', () => 'dark');
const logo = computed(() => `./assets/icons/SVG/liveplay-icon-${theme.value === 'light' ? 'light' : 'dark'}mode@web.svg`);
const here = window.location.href;
const hasCode = !!takeJoinCode();
const stage = computed(() =>
  IN_FRAME ? 'framed'
  : typeof RTCPeerConnection === 'undefined' ? 'unsupported'
  : !hasCode ? 'code'
  : !server.linkReached ? 'connecting' : null);

const typed = ref('');
const invalid = ref(false);
const field = ref<HTMLInputElement | null>(null);
function tidy() { typed.value = formatJoinCode(typed.value); }
function submit() {
  const code = normalizeJoinCode(typed.value);
  if (code) { joinWith(code); return; }
  invalid.value = true;
  field.value?.focus();
}

// Another QR code or link, opened in the tab that is already here.
function onHash() {
  let code: string | null = null;
  try { code = normalizeJoinCode(decodeURIComponent(window.location.hash.slice(1))); } catch { /* not a code */ }
  if (code) joinWith(code);
}
onMounted(() => { window.addEventListener('hashchange', onHash); field.value?.focus(); });
onUnmounted(() => window.removeEventListener('hashchange', onHash));
</script>

<style scoped>
.join {
  position: fixed;
  inset: 0;
  z-index: 9700;
  display: flex;
  overflow-y: auto;
  padding: calc(env(safe-area-inset-top) + 20px) 20px calc(env(safe-area-inset-bottom) + 20px);
  background: var(--color-background);
  color: var(--color-text-primary);
}
/* Margins rather than centring: a small screen with the keyboard open scrolls. */
.join-box { width: 100%; max-width: 380px; margin: auto; }
h1 { display: flex; align-items: center; gap: 12px; margin: 0 0 16px; font-size: 24px; }
h1 img { width: 36px; height: 36px; }
p { margin: 0 0 16px; color: var(--color-text-secondary); font-size: 15px; line-height: 1.5; }
label { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
label span { font-size: 13px; color: var(--color-text-secondary); }
input {
  padding: 14px 12px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  color: var(--color-text-primary);
  font-family: 'IBM Plex Mono', monospace;
  font-size: 22px;
  letter-spacing: 0.04em;
  text-align: center;
  text-transform: uppercase;
}
input:focus { outline: none; border-color: var(--color-accent); }
input::placeholder { opacity: 0.35; }
.join-status { display: flex; align-items: center; gap: 10px; color: var(--color-text-primary); }
.join-status .material-symbols-rounded { font-size: 22px; animation: join-spin 1.1s linear infinite; }
@keyframes join-spin { to { transform: rotate(360deg); } }
.join-error {
  padding: 10px 12px;
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--color-danger) 40%, transparent);
  border-radius: 8px;
  color: var(--color-text-primary);
}
.join-btn {
  display: block;
  width: 100%;
  min-height: 48px;
  padding: 12px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  color: var(--color-text-primary);
  font-size: 16px;
  text-align: center;
  text-decoration: none;
  -webkit-tap-highlight-color: transparent;
  cursor: pointer;
}
.join-btn.primary { background: var(--color-accent); border-color: transparent; color: var(--color-on-accent, #fff); }
.join-btn:disabled { opacity: 0.5; cursor: default; }
</style>
