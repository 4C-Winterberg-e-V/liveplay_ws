// Asking the server to stop has to end the process, not just close its port.
//
// Crow installs SIGINT/SIGTERM handlers of its own unless told not to. They
// replaced the server's, so a signal stopped the HTTP side only: the process
// stayed, the clean shutdown never ran, and only SIGKILL ended it.
//
// What this pins, for SIGINT, SIGTERM and SIGHUP, with no client connected and
// with a WebSocket open and receiving:
//   • the process exits by itself, with code 0, rather than from the signal
//   • it went through the clean shutdown, from the first line to the last
//   • an open socket is closed, and does not hold the exit up
//
// POSIX only: node's kill() on Windows is a hard terminate, which no handler
// sees. stability-e2e.js covers the clean stop there, through Ctrl+Break.
//
// Starts its own servers, one after another, each with a temporary data
// directory. No audio needed.
//
//   node server/tests/e2e/shutdown-e2e.js [path-to-liveplay-server]
//   (LIVEPLAY_E2E_PORT overrides port 4581)
const WebSocket = require(require.resolve('ws', { paths: [process.cwd()] }));
const { spawn } = require('child_process');
const path = require('path');
const fs   = require('fs');
const os   = require('os');

if (process.platform === 'win32') {
  console.log('SKIP  POSIX signals only; see stability-e2e.js for Windows');
  process.exit(0);
}

const EXE  = path.resolve(process.argv[2] || path.join('server', 'build', 'liveplay-server'));
const PORT = Number(process.env.LIVEPLAY_E2E_PORT) || 4581;
const EXIT_TIMEOUT_MS = 10000;

let failures = 0;
const ok = (n, p, d) => {
  console.log(`${p ? 'PASS' : 'FAIL'}  ${n}   ${d}`);
  if (!p) failures++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)]);

async function waitForHealth(tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`); if (r.ok) return true; }
    catch { /* not up yet */ }
    await sleep(125);
  }
  return false;
}

// Resolves once the server has sent something, so the signal arrives while the
// broadcaster is using the socket. `closed` resolves when the socket is gone.
async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const closed = new Promise(r => ws.on('close', () => r(true)));
  ws.on('error', () => { /* 'close' follows */ });
  const receiving = await within(new Promise(r => ws.once('message', () => r(true))), 6000);
  return { ws, closed, receiving: !!receiving };
}

async function run(signal, withClient) {
  const name = `${signal}, ${withClient ? 'WebSocket open' : 'no client'}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveplay-shutdown-'));
  const proc = spawn(EXE, ['--port', String(PORT), '--bind', '127.0.0.1', '--data-dir', dataDir],
                     { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  // 'close' rather than 'exit': by then all of the output has been read.
  const exited = new Promise(r => {
    proc.on('error', e => r({ code: String(e), sig: null }));
    proc.on('close', (code, sig) => r({ code, sig }));
  });

  let client = null;
  try {
    if (!await waitForHealth()) { ok(`${name}: server starts`, false, `:${PORT}`); return; }
    if (withClient) {
      client = await connect();
      ok(`${name}: the client is connected and receiving`, client.receiving, `${client.receiving}`);
    }

    const t0 = Date.now();
    proc.kill(signal);
    const end = await within(exited, EXIT_TIMEOUT_MS);
    ok(`${name}: the process exits`, !!end,
       end ? `${Date.now() - t0} ms` : `still running after ${EXIT_TIMEOUT_MS} ms`);
    if (!end) return;
    ok(`${name}: exit code 0`, end.code === 0, `code ${end.code}, signal ${end.sig}`);
    ok(`${name}: the clean shutdown ran to its end`,
       output.includes('Shutdown signal received') && output.includes('Bye.'),
       output.trim().split('\n').slice(-2).join(' | '));
    if (client) {
      const closed = await within(client.closed, 2000);
      ok(`${name}: the socket is closed`, !!closed, `${!!closed}`);
    }
  } finally {
    if (client) client.ws.terminate();
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
      await within(exited, 5000);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    await run(signal, false);
    await run(signal, true);
  }
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})();
