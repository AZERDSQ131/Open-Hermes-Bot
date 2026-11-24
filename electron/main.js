// This file is the Hermes bridge. The app is an interface, not a harness:
// Hermes runs the agent, keeps the memory and calls the models, and
// everything below only carries a turn to it and hands back what it says.
// docs/architecture.md says where the boundary runs.

const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  clipboard,
  shell,
  ipcMain,
  protocol,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { autoUpdater } = require('electron-updater');
const QRCode = require('qrcode');
const { createUpdater } = require('./updater');
const { createDashboardStore, hrefFor, serveDashboard } = require('./dashboard.js');
const pairingRules = require('./pairing.js');
const {
  apiBaseUrl,
  apiUrl,
  connectionLabel,
  isConfigured,
  normalizeMode,
  resolveMode,
  sshConfigHosts,
} = require('./connection.js');
const { createMarkReader } = require('./logos.js');
const { createConnectorsReader } = require('./connectors.js');
const { authUrlIn, callbackPort, loginOutcome } = require('./mcp.js');
const {
  MIN_KEY_LENGTH,
  adoptHostKey,
  envKey,
  hostName,
  keyOrigin,
  originMatches,
  refusalMessage,
} = require('./keys.js');
const {
  TURN_LIMIT_MS,
  quietNotice,
  settleStreamTurn,
  silenceWindow,
} = require('./stream.js');
const { notificationBody, shouldAnnounce } = require('./notify.js');
const { WATCH_POLL_MS, WATCH_MISS_LIMIT, WATCH_LIMIT_MS, runFinished, runOutcome } = require('./watch.js');
const { modelRef } = require('./models.js');

app.setName('Hermes Bot');

// The scheme is declared before the app is ready: after that, it is too late.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'hermes-ui',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

const dashboardStore = createDashboardStore();

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);

// The app finds its own next version on the releases page, the way every
// other app does. The update waits for the person to close the app: a
// conversation is not something to interrupt. A person who asks for it gets
// it there and then: looked for, downloaded, and the app comes back as the
// version that was found.
const updater = createUpdater({
  app,
  autoUpdater,
  onEvent: (event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('hermes:update:event', event);
    }
  },
});

// The live tunnel forwards a configurable local port; a connection test uses
// a neighbouring port on a throwaway tunnel that is never persisted.
//
// A tunnel is only for a Hermes that runs somewhere else. When it runs on
// this machine the app talks to the port itself, and nothing is forwarded.
const TUNNEL_TIMEOUT_MS = 15000;
const DEFAULT_CONNECTION = {
  // No host is a name: the machine running Hermes is the person's to say.
  // The ports are Hermes' own defaults.
  sshHost: '',
  apiPort: 8642,
  localPort: 18742,
  // A stored key is an intent to be connected: starting disconnected only
  // produced "not connected" on the first message. Settings can opt out.
  autoConnect: true,
};

let connectionStatus = { state: 'disconnected' };
// The tunnel exists only for a Hermes that runs somewhere else.
let tunnel = null;
let tunnelError = '';
// The port Hermes answers on when it runs on this machine.
let directPort = 0;
// The person asked to stay offline. The app reconnects on its own for every
// request that needs Hermes, so a disconnect has to be a promise the app
// keeps until the person asks for the connection again.
let manualDisconnect = false;

function settingsPath() {
  return path.join(app.getPath('userData'), 'hermes-connection.json');
}

function tunnelPidPath() {
  return path.join(app.getPath('userData'), 'hermes-tunnel.pid');
}

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(store, null, 2), {
    mode: 0o600,
  });
}

// The record as it is written down. The mode lives here, and only here: it
// is the answer to "where does Hermes run?", and it is the one thing the
// app keeps about its own connection.
function storedRecord() {
  const store = readStore();
  return store.connection || {};
}

function storedConnection() {
  const record = storedRecord();
  return {
    ...DEFAULT_CONNECTION,
    ...record,
    // A record written before the modes existed still means what it meant:
    // a host is a machine somewhere else.
    mode: resolveMode(record),
  };
}

// The setup is a door the person walks through once. The app remembers that
// they did — that is not a conversation, and it does not belong to Hermes:
// the host may not even be reachable yet when the answer is needed.
function storedOnboarding() {
  const store = readStore();
  const onboarding = store.onboarding || {};
  return {
    completed: Boolean(onboarding.completed),
    completedAt: onboarding.completedAt ?? null,
  };
}

// The Hermes API key lives in the login Keychain, under this app's own
// service. safeStorage would name the item after the app, which turns every
// read into a Keychain prompt. The `security` tool writes an item it can read
// back without a prompt, so the key stays in the Keychain and belongs to
// nobody else.
const KEYCHAIN_SERVICE = 'Hermes Bot';
const KEYCHAIN_ACCOUNT = 'Hermes API key';

function security(args) {
  try {
    return execFileSync('/usr/bin/security', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // The Keychain can ask the person a question, and this call is made on
      // the shell's own thread: a question nobody answers must not hold every
      // call to the host behind it. A key that did not come back reads as no
      // key, which the person can act on.
      timeout: 5000,
    });
  } catch {
    return '';
  }
}

function storeSecret(value) {
  const secret = String(value ?? '').trim();
  if (!secret) return false;
  try {
    execFileSync(
      '/usr/bin/security',
      [
        'add-generic-password',
        '-U',
        '-a',
        KEYCHAIN_ACCOUNT,
        '-s',
        KEYCHAIN_SERVICE,
        '-w',
        secret,
      ],
      { stdio: 'ignore' },
    );
    return true;
  } catch {
    return false;
  }
}

function readSecret() {
  return security([
    'find-generic-password',
    '-a',
    KEYCHAIN_ACCOUNT,
    '-s',
    KEYCHAIN_SERVICE,
    '-w',
  ]).trim();
}

function clearSecret() {
  security([
    'delete-generic-password',
    '-a',
    KEYCHAIN_ACCOUNT,
    '-s',
    KEYCHAIN_SERVICE,
  ]);
}

function storedApiKey() {
  return readSecret();
}

// Which machine the key in the Keychain was read from. A key read on this Mac
// is not the key of a Pi: keeping the origin is what stops the app from
// offering a key that belongs somewhere else. A record written before the
// origins existed holds no origin, and the key is given the benefit of the
// doubt until the host refuses it.
function storedKeyOrigin() {
  return readStore().keyOrigin ?? null;
}

function rememberKeyOrigin(connection) {
  writeStore({ ...readStore(), keyOrigin: keyOrigin(connection) });
}

function forgetKeyOrigin() {
  const store = readStore();
  if (!store.keyOrigin) return;
  const next = { ...store };
  delete next.keyOrigin;
  writeStore(next);
}

/** The key belongs to the machine the app is talking to, if it says so. */
function keyFitsConnection() {
  return Boolean(storedApiKey()) && originMatches(storedKeyOrigin(), storedConnection());
}

/**
 * The machine a key that does not fit here was read from, in words. Empty
 * when there is no key, or when the key belongs to the machine in front of
 * the person.
 */
function keyElsewhere() {
  const origin = storedKeyOrigin();
  if (!origin || !storedApiKey()) return '';
  if (originMatches(origin, storedConnection())) return '';
  return hostName(origin);
}

function publicSettings() {
  const connection = storedConnection();
  return {
    mode: connection.mode,
    configured: isConfigured(storedRecord()),
    sshHost: connection.sshHost,
    apiPort: connection.apiPort,
    localPort: connection.localPort,
    autoConnect: Boolean(connection.autoConnect),
    hasKey: keyFitsConnection(),
    // A key read on this Mac is not the key of a Pi: saying which machine it
    // came from is what turns an empty field into an explanation.
    keyElsewhere: keyElsewhere(),
    onboardingCompleted: storedOnboarding().completed,
  };
}

// The live tunnel owns `localPort`; the probe uses the next free slot so a
// connection test never collides with a tunnel that is already running.
function testPortFor(localPort) {
  return localPort >= 65535 ? localPort - 1 : localPort + 1;
}

// A port can be held by a forward nobody reaped: an ssh that outlived the app
// keeps the local port, and the tunnel cannot bind. The next free port is
// then the one to use — the setting stays the preference, the app just works
// around what is in the way.
const PORT_ATTEMPTS = 5;

function portAfter(localPort, attempt) {
  const port = localPort + attempt;
  return port > 65535 ? localPort - attempt : port;
}

function portIsBusy(message) {
  return /address already in use|cannot listen to port|bind: /i.test(
    String(message ?? ''),
  );
}

function setStatus(next) {
  connectionStatus = next;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('hermes:status', next);
  }
  return next;
}

function sanitizeHost(value) {
  const host = String(value ?? '').trim();
  if (!host || host.length > 128) return null;
  return /^[A-Za-z0-9._@:-]+$/.test(host) ? host : null;
}

function sanitizePort(value) {
  const port = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function killTunnel(state) {
  if (!state?.child) return;
  try {
    state.child.removeAllListeners('exit');
    state.child.kill('SIGTERM');
  } catch {
    // The process is already gone.
  }
}

function stopTunnel() {
  killTunnel(tunnel);
  tunnel = null;
  tunnelError = '';
  try {
    fs.rmSync(tunnelPidPath(), { force: true });
  } catch {
    // The PID file is best-effort cleanup.
  }
}

// A hard kill (SIGKILL, crashed process) skips stopTunnel and would leave the
// ssh child holding the local port. Reap it from the PID file on next start.
function reapOrphanTunnel() {
  const file = tunnelPidPath();
  let pid = 0;
  try {
    pid = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
  } catch {
    return;
  }
  if (Number.isInteger(pid) && pid > 0) {
    try {
      const probe = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8',
      });
      const command = (probe.stdout || '').trim();
      const isOurTunnel =
        command.includes('ssh') && /-L 127\.0\.0\.1:\d+:/.test(command);
      if (isOurTunnel) process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone: nothing to reap.
    }
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Ignore cleanup failures.
  }
}

function spawnTunnel(connection, localPort) {
  const args = [
    '-o',
    'BatchMode=yes',
    // The forward belongs to this process: a shared SSH connection would keep
    // the port listening after the app that opened it is gone, and the next
    // launch would find its own port taken by a link to nothing.
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=30',
    '-N',
    '-L',
    `127.0.0.1:${localPort}:127.0.0.1:${connection.apiPort}`,
    connection.sshHost,
  ];
  const state = { child: null, stderr: '', localPort, dead: false, error: '' };
  const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  state.child = child;
  child.stderr.on('data', (chunk) => {
    state.stderr = `${state.stderr}${chunk.toString()}`.slice(-2000);
    tunnelError = state.stderr.trim();
  });
  child.on('error', (error) => {
    state.dead = true;
    state.error = error.message;
    tunnelError = error.message;
  });
  child.on('exit', () => {
    state.dead = true;
    if (tunnel === state) tunnel = null;
  });
  return state;
}

function startLiveTunnel(connection) {
  stopTunnel();
  const state = spawnTunnel(connection, connection.localPort);
  tunnel = state;
  try {
    fs.writeFileSync(tunnelPidPath(), String(state.child.pid), { mode: 0o600 });
  } catch {
    // The PID file is only used to reap orphans.
  }
  return state;
}

async function probeHealth(apiKey, localPort) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(
      `http://127.0.0.1:${localPort}/health/detailed`,
      {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: controller.signal,
      },
    );
    return {
      ok: response.ok,
      status: response.status,
      body: response.ok ? await response.json() : null,
    };
  } catch (error) {
    // "fetch failed" says nothing a person can act on. A refused connection
    // means one thing: nothing is listening on that port.
    const code = error?.cause?.code ?? '';
    return {
      ok: false,
      status: 0,
      error:
        code === 'ECONNREFUSED'
          ? 'Nothing is listening on that port'
          : error.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForTunnel(state, apiKey) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < TUNNEL_TIMEOUT_MS) {
    if (!state || state.dead) {
      return {
        ok: false,
        status: 0,
        error:
          state?.error ||
          String(state?.stderr ?? '').trim() ||
          tunnelError ||
          'SSH tunnel closed',
      };
    }
    last = await probeHealth(apiKey, state.localPort);
    if (last.ok || last.status === 401) return last;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return last ?? { ok: false, status: 0, error: 'Tunnel timeout' };
}

// A Hermes on this machine has no tunnel to wait for: the port is either
// answering or it is not. It still gets a moment — a server that is just
// starting answers a second later, and the person did not ask to be told it
// was down while it was coming up.
async function waitForLocal(apiPort, apiKey, timeoutMs = TUNNEL_TIMEOUT_MS) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await probeHealth(apiKey, apiPort);
    if (last.ok || last.status === 401) return last;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return last ?? { ok: false, status: 0, error: 'No answer on the local port' };
}

function statusFromProbe(probe, connection) {
  const mode = connection?.mode === 'local' ? 'local' : 'ssh';
  const label = connectionLabel(mode, connection?.sshHost);
  if (probe.ok) {
    const body = probe.body ?? {};
    return {
      state: 'connected',
      version: body.version,
      platform: body.platform,
      gateway: body.gateway_state,
      mode,
      label,
      sshHost: mode === 'ssh' ? connection.sshHost : '',
    };
  }
  // A refusal is not the end of the road: the key that works may be sitting
  // in the Hermes home of the machine. What to do about it is decided by the
  // caller, which is the only one that can read that home.
  if (probe.status === 401) return refusedStatus(connection, {});
  // Nothing on the port is the API server being off, not Hermes being
  // absent: the page says which of the two it is, and how to start it.
  const nothingListens =
    probe.status === 0 &&
    /^(Nothing is listening on that port|No answer on the local port)$/.test(
      String(probe.error ?? ''),
    );
  return {
    state: 'error',
    message: probe.error || tunnelError || `HTTP ${probe.status || '?'}`,
    reason: nothingListens ? 'api-server-off' : undefined,
    mode,
    label,
  };
}

/** A status that names the machine whose key was refused, and the way out. */
function refusedStatus(connection, options) {
  const mode = connection?.mode === 'local' ? 'local' : 'ssh';
  return {
    state: 'error',
    message: refusalMessage(connection, options),
    mode,
    label: connectionLabel(mode, connection?.sshHost),
  };
}

// The read says which nothing it found, because the three have three
// different answers: no home to read, a home with no key in it, a key too
// short to be one. The command never fails for a missing line: it says so
// and exits clean, so a failure that reaches the app is the way in, not the
// contents. `NOREAD` is a file that is there and cannot be opened.
const KEY_READ_SCRIPT = [
  'F="$HOME/.hermes/.env"',
  '[ -e "$F" ] || { echo NOFILE; exit 0; }',
  '[ -r "$F" ] || { echo NOREAD; exit 0; }',
  'V=$(grep -m1 -E \'^API_SERVER_KEY=\' "$F" | cut -d= -f2-)',
  '[ -n "$V" ] || { echo NOKEY; exit 0; }',
  'printf \'KEY=%s\\n\' "$V"',
].join('\n');

/**
 * The key in the Hermes home of the machine that runs Hermes, and what the
 * read found when it found none: `no-file`, `no-key`, `short-key`, or
 * `unreadable` when the command itself did not run.
 */
async function readHostKey(connection) {
  const result = await runHostCommand(connection, KEY_READ_SCRIPT);
  if (!result.ok) return { key: '', reason: 'unreadable', result };
  const said = String(result.stdout ?? '').trim();
  if (said === 'NOFILE') return { key: '', reason: 'no-file', result };
  if (said === 'NOKEY') return { key: '', reason: 'no-key', result };
  // Anything that is not one of the three answers is a read that did not go
  // the way it was written: nothing to trust, and the raw words to show.
  if (!said.startsWith('KEY=')) {
    return { key: '', reason: 'unreadable', result };
  }
  const key = envKey(said.slice('KEY='.length));
  if (!key) return { key: '', reason: 'no-key', result };
  // A key that is too short is not a key Hermes will start on.
  if (key.length < MIN_KEY_LENGTH) return { key: '', reason: 'short-key', result };
  return { key, result };
}

/**
 * The key in the Keychain was refused. Hermes' own home is the truth about
 * the key, so the app reads it there and tries it: the host's key is adopted
 * only when the host accepts it, and a key that fails too leaves the old one
 * where it was and says so. Nothing is ever overwritten on a guess.
 */
async function settleRefusedKey(connection, apiKey, port) {
  const host = await readHostKey(connection);
  if (!host.key) return refusedStatus(connection, { hostKeyFound: false });
  const second = await probeHealth(host.key, port);
  const adopted = adoptHostKey({
    stored: apiKey,
    hostKey: host.key,
    accepted: second.ok,
  });
  if (!adopted) {
    return refusedStatus(connection, {
      hostKeyFound: true,
      hostKeyDiffers: host.key !== apiKey,
    });
  }
  storeSecret(adopted);
  rememberKeyOrigin(connection);
  return statusFromProbe(second, connection);
}

/** The status of a probe, healing a key the machine has since replaced. */
async function statusOfProbe(probe, connection, apiKey, port) {
  if (probe?.status !== 401) return statusFromProbe(probe, connection);
  return settleRefusedKey(connection, apiKey, port);
}

/**
 * A test never adopts anything: the person is reading the answer to what they
 * are about to save, not asking the app to change the key behind them.
 */
async function testStatusOfProbe(probe, connection, apiKey) {
  if (probe?.status !== 401) return statusFromProbe(probe, connection);
  const host = await readHostKey(connection);
  return refusedStatus(connection, {
    hostKeyFound: Boolean(host.key),
    hostKeyDiffers: Boolean(host.key) && host.key !== apiKey,
  });
}

// A GUI app inherits almost nothing of the shell: the PATH it is launched
// with is short, and the tools Hermes' own scripts need — python3, openssl —
// live in the places a person installs them. The usual ones are added back,
// so a command run here finds what it expects.
const LOCAL_PATH = [
  process.env.PATH || '',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
].join(':');

// A command, wherever it runs. The bytes of a file the person attached go
// down the pipe the command reads, never through a command line.
function runProcess(command, args, timeoutMs, input, timeoutMessage, options) {
  const maxStdout = options?.maxStdout ?? 8000;
  const maxStderr = options?.maxStderr ?? 2000;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: LOCAL_PATH },
    });
    if (options?.onSpawn) options.onSpawn(child);
    let stdout = '';
    let stderr = '';
    if (input && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, error: timeoutMessage });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (options?.onStdout) options.onStdout(stdout);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (options?.onStderr) options.onStderr(stderr);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        stdout: stdout.slice(0, maxStdout),
        stderr: stderr.slice(0, maxStderr),
      });
    });
  });
}

function runSsh(host, command, timeoutMs = 20000, input, options) {
  // No host is a name: there is nothing to reach.
  if (!String(host ?? '').trim()) {
    return Promise.resolve({
      ok: false,
      error:
        'No host configured — open Settings to say where Hermes runs.',
    });
  }
  return runProcess(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, command],
    timeoutMs,
    input,
    options?.timeoutMessage || 'SSH command timed out',
    options,
  );
}

// The same command, on this machine. The scripts are the same, the paths are
// the same: a Hermes that runs here keeps its home in the same place.
function runLocalCommand(command, timeoutMs = 20000, input, options) {
  return runProcess(
    '/bin/bash',
    ['-c', command],
    timeoutMs,
    input,
    options?.timeoutMessage || 'Command timed out',
    options,
  );
}

// A command on the machine that runs Hermes. On another machine it rides the
// SSH connection; on this one it is run here. Everything above this line
// asks for a command, not for a way to reach one.
function runHostCommand(connection, command, timeoutMs = 20000, input, options) {
  if (connection?.mode === 'local') {
    return runLocalCommand(command, timeoutMs, input, options);
  }
  return runSsh(connection?.sshHost, command, timeoutMs, input, options);
}

/**
 * The stderr of a command that never ran is nothing: the host may not even be
 * known yet, and the tunnel may have died before writing a word. Reading it
 * must not throw — an error the person can read is worth more than an
 * exception nobody sees.
 */
function stderrOf(result) {
  return String(result?.stderr ?? '').trim();
}

ipcMain.handle('hermes:settings:get', () => publicSettings());

ipcMain.handle('hermes:dashboard:create', (_event, payload) => {
  const html = payload && payload.html;
  if (typeof html !== 'string' || html.length > 512 * 1024) return null;
  const id = dashboardStore.create(html);
  return id ? { id, url: hrefFor(id) } : null;
});

ipcMain.handle('hermes:dashboard:release', (_event, payload) => {
  if (payload && typeof payload.id === 'string')
    dashboardStore.release(payload.id);
  return true;
});

// A dashboard may ask for a link to be opened. Only the web is opened, and the
// app opens it, not the frame.
ipcMain.handle('hermes:open-external', (_event, payload) => {
  let url;
  try {
    url = new URL(payload && payload.url);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  shell.openExternal(url.toString());
  return true;
});

ipcMain.handle('hermes:settings:save', (_event, payload) => {
  const current = storedConnection();
  // Where Hermes runs. A record that does not say keeps the mode it had.
  const mode = payload?.mode ? normalizeMode(payload.mode) : current.mode;
  const port = sanitizePort(payload?.apiPort);
  if (!port) return { ok: false, error: 'Invalid API port' };

  // A host is a name, and a name is only needed for a machine elsewhere.
  const host =
    mode === 'local'
      ? sanitizeHost(payload?.sshHost) ?? current.sshHost
      : sanitizeHost(payload?.sshHost);
  if (mode === 'ssh' && !host) {
    return { ok: false, error: 'Invalid SSH host' };
  }

  const localPort =
    payload?.localPort === undefined
      ? current.localPort
      : sanitizePort(payload.localPort);
  if (!localPort) return { ok: false, error: 'Invalid local tunnel port' };
  // The tunnel forwards a port to a port: they cannot be the same one. A
  // Hermes on this machine has no tunnel, and no such rule.
  if (mode === 'ssh' && localPort === port) {
    return { ok: false, error: 'Local and remote ports must differ' };
  }
  const autoConnect =
    payload?.autoConnect === undefined
      ? Boolean(current.autoConnect)
      : Boolean(payload.autoConnect);

  if (payload?.clearKey) {
    clearSecret();
    forgetKeyOrigin();
  }
  if (typeof payload?.apiKey === 'string' && payload.apiKey.trim()) {
    storeSecret(payload.apiKey.trim());
    // A key typed for this connection belongs to it: the machine it opens is
    // the one the person just named.
    rememberKeyOrigin({ mode, sshHost: host ?? '' });
  }

  // The store holds more than the connection: what the person already went
  // through stays where it is.
  writeStore({
    ...readStore(),
    connection: {
      mode,
      sshHost: host ?? '',
      apiPort: port,
      localPort,
      autoConnect,
    },
  });
  return { ok: true, settings: publicSettings() };
});

// The setup is remembered so the app stops asking. It can be opened again by
// hand, from the settings, and then this flag is the only thing that changes.
ipcMain.handle('hermes:onboarding:set', (_event, payload) => {
  const completed = Boolean(payload?.completed);
  const store = readStore();
  writeStore({
    ...store,
    onboarding: {
      ...(store.onboarding || {}),
      completed,
      completedAt: completed ? new Date().toISOString() : null,
    },
  });
  return { ok: true, settings: publicSettings() };
});

ipcMain.handle('hermes:key:import', async (_event, payload) => {
  const current = storedConnection();
  const mode = payload?.mode ? normalizeMode(payload.mode) : current.mode;
  const host = sanitizeHost(payload?.sshHost) || current.sshHost;
  const connection = { mode, sshHost: host };
  // The key sits in the same place either way: the Hermes home of the
  // machine that runs it.
  const read = await readHostKey(connection);
  if (!read.key) {
    return {
      ok: false,
      // Why the read found nothing, so the page can say what to do about it
      // instead of echoing the shell.
      reason: read.reason || 'no-key',
      error:
        read.result?.error ||
        stderrOf(read.result) ||
        'API_SERVER_KEY not found in ~/.hermes/.env',
      details: stderrOf(read.result),
    };
  }
  storeSecret(read.key);
  // The key now in the pocket is the key of the machine it was read from: a
  // move to another machine is no longer mistaken for a key that fits.
  rememberKeyOrigin(connection);
  return { ok: true, keyLength: read.key.length };
});

/**
 * The first run dead-ends on one fact the app can neither explain away nor try
 * again: Hermes' API server stays off until a key exists for it, and nothing
 * on a fresh install makes one. The person is left with two commands to type
 * in a terminal before the app can carry a single turn.
 *
 * These are those two commands, run where they belong. The key is made on the
 * host and handed to Hermes' own configuration command, which writes it into
 * the `.env` of its home with the permissions it already uses; the app never
 * holds the value on the way, and never replaces a key that is there. The
 * gateway is then asked to pick it up, and the door is tried again by the
 * caller, in the open, once the key reads back.
 */
const OPEN_API_TIMEOUT_MS = 60000;

/** Where the installer left `hermes`, since the shell's PATH is not this one. */
const HERMES_ON_PATH = `H="$(command -v hermes 2>/dev/null || true)"
if [ -z "$H" ]; then
  for c in "$HOME/.hermes/hermes-agent/.hermes/bin/hermes" "$HOME/.local/bin/hermes" /opt/homebrew/bin/hermes /usr/local/bin/hermes; do
    if [ -x "$c" ]; then H="$c"; break; fi
  done
fi
if [ -z "$H" ]; then echo "hermes was not found on this machine" >&2; exit 127; fi`;

// Made on the host: an openssl key, the same tool the app uses when it makes
// a key for a bot it creates, and od when openssl is not there. The value is
// handed to Hermes' own configuration command and never travels further.
// The reload is asked for with the signal launchd answers in seconds, not with
// the CLI, which stops the gateway and starts another: that path took fifty
// seconds on a Mac where the bots are the thing people are talking to. The
// pid file is a record, so the number is read out of it rather than sent as is.
const OPEN_API_SCRIPT = `${HERMES_ON_PATH}
K="$(openssl rand -hex 32 2>/dev/null || od -An -tx1 -N32 /dev/urandom | tr -d ' \\n')"
[ -n "$K" ] || { echo "no key could be made here" >&2; exit 1; }
"$H" config set API_SERVER_KEY "$K" >/dev/null || exit 1
unset K
PID="$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$HOME/.hermes/gateway.pid" 2>/dev/null)"
if [ -n "$PID" ] && kill -USR1 "$PID" 2>/dev/null; then
  echo opened
  exit 0
fi
# No launchd, or a pid file that names nothing: the CLI is the long way round,
# and it is left to run on its own.
( "$H" gateway restart ) >/dev/null 2>&1 &
echo opened`;

async function openApiServer(connection) {
  const existing = await readHostKey(connection);
  if (existing.key) {
    return {
      ok: false,
      error: 'API_SERVER_KEY is already set on this host, and is not replaced.',
    };
  }
  const opened = await runHostCommand(connection, OPEN_API_SCRIPT, OPEN_API_TIMEOUT_MS);
  if (!opened.ok || !/opened/.test(opened.stdout)) {
    return {
      ok: false,
      error:
        stderrOf(opened) || 'The key could not be written on the host.',
    };
  }
  const read = await readHostKey(connection);
  if (!read.key) {
    return { ok: false, error: 'The key was written but did not read back.' };
  }
  // Hermes takes the key when it restarts, and a restart waits for the work it
  // is on to finish: a turn on another channel can hold it for minutes, and
  // until then the gateway answers with the key it booted with. Storing this
  // one before the server accepts it would leave the app holding a key the
  // host refuses, so it is held back until the door opens.
  const port =
    connection.mode === 'local'
      ? storedConnection().apiPort
      : storedConnection().localPort;
  const accepted = await waitForKey(read.key, port, 300000);
  if (!accepted?.ok) {
    return {
      ok: false,
      error:
        'The key is written, but Hermes has not picked it up yet: it finishes the work it is on before it reloads, and a turn can hold that for a few minutes. Try again once it is idle.',
    };
  }
  storeSecret(read.key);
  return { ok: true, keyLength: read.key.length };
}

/**
 * The door, tried until it opens or the wait runs out. A refusal is not an
 * answer here: the gateway refuses every key but its own while it waits to
 * restart, so a 401 says "not yet" and a 200 says "now".
 */
async function waitForKey(apiKey, port, timeoutMs) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await probeHealth(apiKey, port);
    if (last.ok) return last;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return last;
}

ipcMain.handle('hermes:api:open', async (_event, payload) => {
  const current = storedConnection();
  const mode = payload?.mode ? normalizeMode(payload.mode) : current.mode;
  const host = sanitizeHost(payload?.sshHost) || current.sshHost;
  const connection = { mode, sshHost: host };
  const opened = await openApiServer(connection);
  if (!opened.ok) return opened;
  // The key now in the pocket is the key of the machine that made it.
  rememberKeyOrigin(connection);
  return opened;
});

// The persons' machines have names they have already written once. Reading
// them is a courtesy the setup lives on: a missing file says an empty list,
// and nothing is asked of the SSH itself — it is a text file.
ipcMain.handle('hermes:ssh:hosts', () => {
  try {
    const config = fs.readFileSync(
      path.join(os.homedir(), '.ssh', 'config'),
      'utf8',
    );
    return { ok: true, hosts: sshConfigHosts(config) };
  } catch {
    return { ok: true, hosts: [] };
  }
});

// The phone's door. The desktop is the only side that holds a way to the
// host, so it is the one that mints the bridge's code there — and the phone
// gets both halves of a pairing (the tailnet address and the code) in one
// link its camera reads.
ipcMain.handle('hermes:pairing', async () => {
  const connection = storedConnection();
  const mode = connection?.mode === 'local' ? 'local' : 'ssh';
  const label = connectionLabel(mode, connection?.sshHost);
  if (mode === 'ssh' && !connection?.sshHost) {
    return {
      ok: false,
      error: 'No host configured — open Settings to say where Hermes runs.',
    };
  }
  const result = await runHostCommand(
    connection,
    pairingRules.pairingScript(),
    30000,
  );
  const stdout = String(result?.stdout ?? '');
  if (!stdout.trim()) {
    return {
      ok: false,
      error: stderrOf(result) || `${label} did not answer.`,
    };
  }
  const described = pairingRules.describePairing(stdout, label);
  if (!described.ok) return described;
  // The link is drawn once, where the host's answer already is: the window
  // shows a picture, and the phone reads it.
  const qr = await QRCode.toDataURL(described.link, {
    margin: 1,
    width: 320,
    errorCorrectionLevel: 'M',
    color: { dark: '#121214', light: '#f2efe5' },
  }).catch(() => '');
  return { ...described, label, qr };
});

async function connectNow() {
  const connection = storedConnection();
  const apiKey = storedApiKey();
  if (connection.mode === 'ssh' && !connection.sshHost) {
    return setStatus({
      state: 'error',
      message: 'No host configured — open Settings to say where Hermes runs.',
    });
  }
  if (!apiKey) {
    return setStatus({ state: 'error', message: 'No API key configured' });
  }
  // Asking to connect is asking for the connection back.
  manualDisconnect = false;

  setStatus({ state: 'connecting' });

  // One link at a time: the mode says which one it is, and the other is
  // closed rather than left to rot.
  directPort = 0;

  // A Hermes on this machine: the port is the connection. There is no
  // forward to open, and no orphan to reap.
  if (connection.mode === 'local') {
    stopTunnel();
    const probe = await waitForLocal(connection.apiPort, apiKey);
    const status = await statusOfProbe(
      probe,
      connection,
      apiKey,
      connection.apiPort,
    );
    if (status.state === 'connected') directPort = connection.apiPort;
    return setStatus(status);
  }

  // The orphan comes first: the PID file is what says which ssh to reap, and
  // closing the live tunnel would take that file with it.
  reapOrphanTunnel();
  let probe = null;
  let usedPort = connection.localPort;
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt += 1) {
    const localPort =
      attempt === 0 ? connection.localPort : portAfter(connection.localPort, attempt);
    const state = startLiveTunnel({ ...connection, localPort });
    usedPort = state?.localPort ?? localPort;
    probe = await waitForTunnel(state, apiKey);
    if (probe.ok || probe.status === 401) break;
    // Something else answers on that port, or the tunnel could not bind: the
    // next free port is the one to use.
    const taken =
      portIsBusy(probe.error) ||
      (probe.status >= 400 && probe.status < 500) ||
      Boolean(state?.dead);
    if (!taken) break;
  }
  return setStatus(await statusOfProbe(probe, connection, apiKey, usedPort));
}

ipcMain.handle('hermes:connect', () => connectNow());

// Probe unsaved values: nothing is persisted and an already-connected app
// keeps its own tunnel untouched.
ipcMain.handle('hermes:test', async (_event, payload) => {
  const current = storedConnection();
  const mode = payload?.mode ? normalizeMode(payload.mode) : current.mode;
  const port = sanitizePort(payload?.apiPort);
  if (!port) return { state: 'error', message: 'Invalid API port' };
  const typedKey = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : '';
  const apiKey = typedKey || storedApiKey();
  if (!apiKey) {
    return { state: 'error', message: 'Enter the API key or import it first' };
  }
  const connection = { ...current, mode, apiPort: port };

  // A Hermes on this machine is tested on the port itself: there is no
  // throwaway tunnel to open, and nothing to close afterwards.
  if (mode === 'local') {
    const probe = await waitForLocal(port, apiKey, 5000);
    return testStatusOfProbe(probe, connection, apiKey);
  }

  const host = sanitizeHost(payload?.sshHost);
  if (!host) return { state: 'error', message: 'Invalid SSH host' };
  const ephemeral = spawnTunnel(
    { sshHost: host, apiPort: port },
    testPortFor(current.localPort),
  );
  try {
    const probe = await waitForTunnel(ephemeral, apiKey);
    return await testStatusOfProbe(probe, { ...connection, sshHost: host }, apiKey);
  } finally {
    killTunnel(ephemeral);
  }
});

ipcMain.handle('hermes:disconnect', () => {
  manualDisconnect = true;
  stopTunnel();
  directPort = 0;
  return setStatus({ state: 'disconnected' });
});

ipcMain.handle('hermes:status', () => connectionStatus);

// ----------------------------------------------------------------- update

// The version the app is running, and whether it has a way of finding the
// next one: a copy running from the sources has no releases page.
ipcMain.handle('hermes:update:info', () => updater.info());

// A person asks for an update: it is looked for, downloaded, and the app
// comes back as the version that was found.
ipcMain.handle('hermes:update:check', () => updater.check());

// Where the look stands: the mark in the sidebar reads it when it opens, so
// the scan the app started on its own is seen from the first word.
ipcMain.handle('hermes:update:state', () => updater.status());

// The new version takes over: the app closes and comes back as itself.
ipcMain.handle('hermes:update:install', () => ({ ok: updater.install() }));

// Where the releases live, the way the record of the app says it: the same
// record the updater reads for its feed (app-update.yml, beside the
// bundle's own resources). A copy that runs from the sources has no such
// record, and then the person reads why instead of a list.
const GITHUB = (() => {
  try {
    const note = fs.readFileSync(
      path.join(process.resourcesPath, 'app-update.yml'),
      'utf8',
    );
    const owner = /^owner:\s*(\S+)/m.exec(note)?.[1];
    const repo = /^repo:\s*(\S+)/m.exec(note)?.[1];
    if (!owner || !repo) return null;
    return { owner, repo };
  } catch {
    return null;
  }
})();
const RELEASES_URL = GITHUB
  ? `https://api.github.com/repos/${GITHUB.owner}/${GITHUB.repo}/releases?per_page=12`
  : '';

// What GitHub has put on the page of the project: the history the look for
// an update reads its latest line from. The shell asks, because the screen
// touches no network of its own. A page that says nothing, or says no, is
// not an error the person carries: the app still works.
ipcMain.handle('hermes:update:history', async () => {
  if (!RELEASES_URL) {
    return {
      ok: false,
      rows: [],
      message: 'Where the releases live is not something the package says.',
    };
  }
  try {
    const answer = await fetch(RELEASES_URL, {
      headers: { 'User-Agent': 'Hermes-Bot', Accept: 'application/vnd.github+json' },
    });
    if (!answer.ok) {
      throw new Error(`GitHub answered ${answer.status} to the ask for the history.`);
    }
    return {
      ok: true,
      rows: await answer.json(),
      page: GITHUB
        ? `https://github.com/${GITHUB.owner}/${GITHUB.repo}/releases`
        : '',
    };
  } catch (error) {
    return { ok: false, rows: [], message: error?.message ?? String(error) };
  }
});

// A row of the history opens where its release lives. The shell is the one
// allowed to hand an address to the Mac, and only to a page of this
// project's own releases.
ipcMain.handle('hermes:update:open-release', (_event, url) => {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) {
    return Promise.resolve({ ok: false });
  }
  return shell
    .openExternal(url)
    .then(() => ({ ok: true }), () => ({ ok: false }));
});

// ------------------------------------------------------------ capabilities

// What the host can reach: the skills, the tools, and the services of the
// account.
//
// None of it is on the API the app talks to: that API answers the agent's own
// questions, and these are the host's own. So the shell runs a script on the
// machine that runs Hermes, with the Python that runs Hermes — the system one
// is too old for its modules and has none of their dependencies.
//
// The script is run through Hermes' own bootstrap, which is what leases those
// dependencies. A script that skipped it would answer "there is nothing here"
// for everything.
const CAPABILITIES_PYTHON = `import json
import os
import pathlib
import sys

root = pathlib.Path(os.path.expanduser("~/.hermes"))
sys.path.insert(0, str(root / "hermes-agent"))

WHAT = os.environ.get("HERMES_BOT_WHAT", "skills")
PROFILE = (os.environ.get("HERMES_BOT_PROFILE") or "").strip()
VALUE = (os.environ.get("HERMES_BOT_VALUE") or "").strip()
ENABLED = (os.environ.get("HERMES_BOT_ENABLED") or "").strip() == "1"


def answer(payload):
    print(json.dumps(payload, separators=(",", ":"), default=str))
    raise SystemExit(0)


def rows(items):
    return list(items) if isinstance(items, (list, tuple)) else []


try:
    from hermes_cli.web_server_profiles import _profile_scope
except Exception as exc:
    answer({"ok": False, "error": "Hermes' own modules are not here: %r" % (exc,)})


def scoped(fn):
    """Run inside the scope of the profile that was asked for."""
    with _profile_scope(PROFILE or None):
        return fn()


# ------------------------------------------------------------------- skills

def skills_of():
    from hermes_cli.config import load_config
    from hermes_cli.skills_config import get_disabled_skills
    from tools.skill_usage import _read_bundled_names, _read_hub_installed_names
    from tools.skills_tool import _find_all_skills

    config = load_config()
    disabled = get_disabled_skills(config)
    bundled = _read_bundled_names()
    hub = _read_hub_installed_names()
    out = []
    for skill in _find_all_skills(skip_disabled=True):
        name = str(skill.get("name") or "")
        if not name:
            continue
        out.append({
            "name": name,
            "description": str(skill.get("description") or ""),
            "enabled": name not in disabled,
            "provenance": "hub" if name in hub else ("bundled" if name in bundled else "agent"),
        })
    return out


def skill_toggle():
    from hermes_cli.config import load_config
    from hermes_cli.skills_config import get_disabled_skills, save_disabled_skills

    config = load_config()
    disabled = get_disabled_skills(config)
    if ENABLED:
        disabled.discard(VALUE)
    else:
        disabled.add(VALUE)
    save_disabled_skills(config, disabled)
    return {"ok": True, "name": VALUE, "enabled": ENABLED}


# --------------------------------------------------------------------- tools

def toolsets_of():
    from hermes_cli.config import load_config
    from hermes_cli.tools_config import (
        _get_effective_configurable_toolsets,
        _get_platform_tools,
        _toolset_configuration_platform,
        _toolset_has_keys,
        gui_toolset_label,
    )
    from toolsets import resolve_toolset

    config = load_config()
    listed = _get_effective_configurable_toolsets()
    platforms = {_toolset_configuration_platform(name) for name, _, _ in listed}
    on = {
        platform: set(_get_platform_tools(config, platform, include_default_mcp_servers=False))
        for platform in platforms
    }
    out = []
    for name, label, description in listed:
        try:
            tools = sorted(set(resolve_toolset(name)))
        except Exception:
            tools = []
        platform = _toolset_configuration_platform(name)
        out.append({
            "name": name,
            "label": gui_toolset_label(label),
            "description": description,
            "platform": platform,
            "enabled": name in on.get(platform, set()),
            "configured": bool(_toolset_has_keys(name, config)),
            "tools": tools,
        })
    return out


def toolset_toggle():
    from hermes_cli.config import load_config, save_config
    from hermes_cli.tools_config import (
        _CONFIG_ONLY_TOOLSETS,
        _get_platform_tools,
        _save_platform_tools,
        _toolset_configuration_platform,
    )

    config = load_config()
    if VALUE in _CONFIG_ONLY_TOOLSETS:
        section = config.get(VALUE)
        if not isinstance(section, dict):
            section = {}
        section["enabled"] = ENABLED
        config[VALUE] = section
        save_config(config)
        return {"ok": True, "name": VALUE, "enabled": ENABLED}
    platform = _toolset_configuration_platform(VALUE)
    enabled = set(_get_platform_tools(config, platform, include_default_mcp_servers=False))
    if ENABLED:
        enabled.add(VALUE)
    else:
        enabled.discard(VALUE)
    _save_platform_tools(config, platform, enabled)
    return {"ok": True, "name": VALUE, "enabled": ENABLED}


# --------------------------------------------------------------- connectors

def mcp_service_state():
    """Where the local services stand, without the portal: installed, on, authorized.

    A service the host knows by itself is connected on the host — through its
    own browser flow — so its state is read there, from the catalogue, the
    configuration and the tokens. Nothing here asks Nous anything.
    """
    from hermes_cli.config import get_env_value
    from hermes_cli.mcp_catalog import get_entry, installed_servers, is_enabled
    from hermes_cli.mcp_config import _oauth_tokens_present

    out = {}
    for name in installed_servers():
        enabled = bool(is_enabled(name))
        authorized = True
        entry = get_entry(name)
        auth = getattr(entry, "auth", None) if entry is not None else None
        if auth is not None:
            kind = str(getattr(auth, "type", "none") or "none")
            if kind == "oauth":
                authorized = bool(_oauth_tokens_present(name))
            else:
                for spec in list(getattr(auth, "env", []) or []):
                    if not get_env_value(spec.name):
                        authorized = False
                        break
        out[name] = {
            "installed": True,
            "enabled": enabled,
            "authorized": bool(authorized),
        }
    return out


def env_specs_of(name):
    """The values a service needs written before it can run, and which are set.

    Read from the service's own manifest: the values sit beside its auth
    spec, and the entries that need none answer with an empty list. The set
    flag is the host's answer about its own env file, so the page asks only
    for what is missing and never for a value it already holds.
    """
    from hermes_cli.config import get_env_value
    from hermes_cli.mcp_catalog import get_entry

    entry = get_entry(name)
    auth = getattr(entry, "auth", None) if entry is not None else None
    if auth is None:
        return []
    specs = []
    for spec in list(getattr(auth, "env", []) or []):
        specs.append({
            "name": str(spec.name),
            "prompt": str(getattr(spec, "prompt", "") or spec.name),
            "required": bool(getattr(spec, "required", True)),
            "secret": bool(getattr(spec, "secret", True)),
            "set": bool(get_env_value(spec.name)),
        })
    return specs


def connectors_of():
    """The services of the account: the catalogue, the toolkit, the accounts.

    Each list is read on its own: one that needs a permission the host does
    not have must not take the others down with it.
    """
    out = {"catalog": [], "toolkit": [], "accounts": [], "messages": []}

    try:
        from tools.connectors.portal.client import PortalConnectorClient

        client = PortalConnectorClient()
        client.require_authentication()
        for entry in rows(client.catalog().connectors):
            out["catalog"].append({
                "slug": str(entry.slug),
                "name": str(entry.name or entry.slug),
                "description": str(entry.description or ""),
                "category": str(entry.category or ""),
                "logo": str(entry.logo_url or ""),
            })
    except Exception as exc:
        out["messages"].append("The catalogue of the services is closed: %s" % exc)

    try:
        from tools.connectors.portal.client import PortalConnectorClient

        for account in rows(PortalConnectorClient().list_accounts()):
            out["accounts"].append({
                "connector": str(account.get("connector") or ""),
                "status": str(account.get("status") or ""),
                "label": str(account.get("label") or ""),
                "active": bool(account.get("active")),
            })
    except Exception as exc:
        out["messages"].append("The accounts of the services are closed: %s" % exc)

    try:
        from tools.connectors.managed import managed_client

        for entry in rows(managed_client().list_connectors()):
            out["toolkit"].append({
                "connector": str(entry.get("connector") or ""),
                "enabled": bool(entry.get("enabled", True)),
                "connected": bool(entry.get("connected", False)),
                "status": str(entry.get("connectionStatus") or ""),
            })
    except Exception as exc:
        out["messages"].append("The toolkit of the services is closed: %s" % exc)

    # Without Nous the three lists above stay empty, yet the host still knows
    # every service it can reach: the local catalogue names them with no
    # account at all. Those names are connected on the host, by the service
    # itself — the page neither needs nor asks for a Nous account for them.
    portal_rows = len(out["catalog"])
    try:
        from tools.connectors.targets import catalog_names

        states = {}
        try:
            states = mcp_service_state()
        except Exception:
            states = {}
        seen = {str(entry.get("slug") or "") for entry in out["catalog"]}
        known = [str(name) for name in list(catalog_names() or [])]
        known += [name for name in states if name not in seen and name not in known]
        for slug in known:
            name = str(slug or "")
            if not name or name in seen:
                continue
            seen.add(name)
            state = states.get(name) or {}
            installed = bool(state.get("installed"))
            enabled = bool(state.get("enabled")) if installed else True
            connected = bool(installed and enabled and state.get("authorized"))
            out["catalog"].append({
                "slug": name, "name": "", "description": "",
                "category": "", "logo": "", "mcp": True,
                "env": env_specs_of(name),
            })
            if not any(str(entry.get("connector") or "") == name for entry in out["toolkit"]):
                out["toolkit"].append({
                    "connector": name,
                    "enabled": enabled,
                    "connected": connected,
                    "installed": installed,
                    "status": "",
                    "mcp": True,
                })
        # The portal being closed is not a fault once the local catalogue can
        # answer: the page has services, so it shows none of the portal's
        # reasons and draws no card asking for an account.
        if not portal_rows and out["catalog"]:
            out["messages"] = []
    except Exception:
        pass

    return out


def connector_connect():
    """The host mints the link the service wants the person to open."""
    from tools.connectors.account import find_or_start_operation, wait_for_prepare

    start = find_or_start_operation([VALUE], action="connect", profile_home=None)
    if not wait_for_prepare(start):
        answer({"ok": False, "url": "", "error": "The host could not start the connection."})
    snapshot = start.operation.snapshot()
    answer({"ok": True, "url": str(snapshot.get("connect_url") or "")})


def mcp_install_with_values():
    """Install a service with the values the person typed, and no prompt.

    The secrets go to the env file here, before the install looks for them:
    the installer keeps a secret as a reference in the server block and only
    resolves it from the env file, so the write has to come first. Values
    that are not secret ride in with the install and are written into the
    block itself, which is why the env file stays for secrets only.
    """
    from hermes_cli.config import save_env_value
    from hermes_cli.mcp_catalog import get_entry, install_entry

    entry = get_entry(VALUE)
    if entry is None:
        answer({"ok": False, "error": "The host does not know that service."})

    raw = ""
    try:
        raw = "" if sys.stdin.isatty() else sys.stdin.read()
    except Exception:
        raw = ""
    values = {}
    try:
        parsed = json.loads(raw) if str(raw or "").strip() else {}
    except Exception:
        parsed = {}
    for key, value in (parsed or {}).items():
        text = str(value or "").strip()
        if text:
            values[str(key)] = text

    for spec in list(getattr(getattr(entry, "auth", None), "env", []) or []):
        given = values.get(spec.name)
        if spec.secret and given:
            save_env_value(spec.name, given)

    install_entry(entry, enable=True, preloaded_env=values or None)
    answer({"ok": True, "name": VALUE})


def nous_login_start():
    """Mint a Nous device code: one click in the app, no terminal.

    Returns the verification URL and the user code. The browser opens on
    the URL; the poll below waits for the approval.
    """
    from hermes_cli.auth import PROVIDER_REGISTRY
    from hermes_cli.auth_device_flow import _request_device_code
    from hermes_cli.auth_nous import _nous_http_client

    pconfig = PROVIDER_REGISTRY["nous"]
    portal = str(pconfig.portal_base_url or "").rstrip("/")
    with _nous_http_client(15.0, True) as client:
        data = _request_device_code(
            client=client, portal_base_url=portal,
            client_id=pconfig.client_id, scope=pconfig.scope)
    return {
        "ok": True,
        "url": str(data.get("verification_uri_complete") or ""),
        "user_code": str(data.get("user_code") or ""),
        "device_code": str(data.get("device_code") or ""),
        "expires_in": int(data.get("expires_in") or 600),
        "interval": int(data.get("interval") or 5),
    }


def nous_login_poll():
    """One poll for the device code minted above.

    Pending approval answers {pending:true} so the page keeps waiting.
    Approval persists the credential like hermes auth add nous and answers
    {ok:true}. Anything else is a terminal error.
    """
    from datetime import datetime, timezone

    from hermes_cli.auth import PROVIDER_REGISTRY
    from hermes_cli.auth_constants import DEVICE_CODE_GRANT_TYPE
    from hermes_cli.auth_nous import (
        _nous_http_client, persist_nous_credentials, refresh_nous_oauth_from_state)

    device_code = VALUE.strip()
    if not device_code:
        answer({"ok": False, "pending": False, "error": "The sign-in ran out of paper: start again."})
    pconfig = PROVIDER_REGISTRY["nous"]
    portal = str(pconfig.portal_base_url or "").rstrip("/")
    with _nous_http_client(15.0, True) as client:
        response = client.post(
            f"{portal}/api/oauth/token",
            data={
                "grant_type": DEVICE_CODE_GRANT_TYPE,
                "client_id": pconfig.client_id,
                "device_code": device_code,
            })
        if response.status_code != 200:
            try:
                payload = response.json()
            except Exception:
                payload = {}
            code = str((payload or {}).get("error") or "")
            if code in ("authorization_pending", "slow_down"):
                answer({"ok": False, "pending": True})
            description = str((payload or {}).get("error_description") or code or "Sign-in failed.")
            if code in ("expired_token", "access_denied"):
                answer({"ok": False, "pending": False, "error": description})
            answer({"ok": False, "pending": code == "", "error": description})
        token_data = response.json()
    if not isinstance(token_data, dict) or not token_data.get("access_token"):
        answer({"ok": False, "pending": False, "error": "The host answered without a credential."})
    now = datetime.now(timezone.utc)
    try:
        ttl = int(token_data.get("expires_in") or 3600)
    except Exception:
        ttl = 3600
    auth_state = {
        "portal_base_url": portal,
        "inference_base_url": str(
            token_data.get("inference_base_url") or pconfig.inference_base_url or "").rstrip("/"),
        "client_id": pconfig.client_id,
        "scope": str(token_data.get("scope") or pconfig.scope or ""),
        "token_type": str(token_data.get("token_type") or "Bearer"),
        "access_token": str(token_data.get("access_token") or ""),
        "refresh_token": token_data.get("refresh_token"),
        "obtained_at": now.isoformat(),
        "expires_at": datetime.fromtimestamp(now.timestamp() + ttl, tz=timezone.utc).isoformat(),
        "expires_in": ttl,
        "tls": {"insecure": False, "ca_bundle": None},
        "agent_key": None, "agent_key_id": None, "agent_key_expires_at": None,
        "agent_key_expires_in": None, "agent_key_reused": None, "agent_key_obtained_at": None,
    }
    try:
        auth_state = refresh_nous_oauth_from_state(auth_state, timeout_seconds=15.0)
        persist_nous_credentials(auth_state)
    except Exception as exc:
        answer({"ok": False, "pending": False, "error": "%s" % (exc,)})
    answer({"ok": True, "pending": False})


# -------------------------------------------------------------------- answer

try:
    if WHAT == "skills":
        answer({"ok": True, "skills": scoped(skills_of)})
    elif WHAT == "skill-toggle":
        answer(scoped(skill_toggle))
    elif WHAT == "toolsets":
        answer({"ok": True, "toolsets": scoped(toolsets_of)})
    elif WHAT == "toolset-toggle":
        answer(scoped(toolset_toggle))
    elif WHAT == "connectors":
        answer(dict(connectors_of(), ok=True))
    elif WHAT == "connector-connect":
        connector_connect()
    elif WHAT == "mcp-install":
        mcp_install_with_values()
    elif WHAT == "nous-login-start":
        answer(nous_login_start())
    elif WHAT == "nous-login-poll":
        nous_login_poll()
    else:
        answer({"ok": False, "error": "Nothing is asked for that the host knows."})
except SystemExit:
    raise
except Exception as exc:
    answer({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
`;

// The Python that runs Hermes, and the bootstrap that leases its
// dependencies. The script is run through the same door Hermes itself walks
// through: the modules it imports, and the packages they need, are the ones
// Hermes has.
const HERMES_BOOTSTRAP = [
  "import os, sys, runpy",
  "os.environ.pop('PYTHONHOME', None)",
  "os.environ.pop('PYTHONPATH', None)",
  "os.environ.pop('VIRTUAL_ENV', None)",
  "sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))",
  "os.environ['HERMES_HOME'] = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')",
  "import hermes_bootstrap",
  "runpy.run_path(os.environ['HERMES_BOT_SCRIPT'], run_name='__main__')",
].join('; ');

// The command that asks the host, with the script that knows the answer.
function capabilityCommand(scriptPath, env) {
  const exports = Object.entries(env)
    .map(([key, value]) => `export ${key}=${shellQuote(String(value))}`)
    .join('; ');
  return [
    exports,
    `export HERMES_BOT_SCRIPT=${shellQuote(scriptPath)}`,
    // The Python of Hermes: the one that runs it, not the one of the system.
    'PY=$(ls -1d "$HOME"/.hermes/tools/python-*/bin/python3 2>/dev/null | tail -1)',
    '[ -n "$PY" ] || PY=python3',
    `"$PY" -I -c ${shellQuote(HERMES_BOOTSTRAP)}`,
  ].join('\n');
}

// A question for the host, asked with the script that knows the answer.
async function askHost(what, env = {}, timeoutMs = 45000, timeoutMessage, input) {
  const script = Buffer.from(CAPABILITIES_PYTHON, 'utf8').toString('base64');
  const path = '/tmp/hermesbot-capabilities.py';
  // The cleanup must not mask the script: without the exit round-trip a
  // Python crash looks like success with an empty answer.
  const command = [
    `printf %s ${shellQuote(script)} | base64 -d > ${path}`,
    capabilityCommand(path, { HERMES_BOT_WHAT: what, ...env }),
    'code=$?',
    `rm -f ${path}`,
    'exit $code',
  ].join('\n');
  // Answers grew past the old 8k window the day the local catalogue joined
  // them: a cut answer parses as nothing, and the page blamed the host.
  const result = await runHostCommand(storedConnection(), command, timeoutMs, input, {
    maxStdout: 512 * 1024,
    timeoutMessage,
  });
  if (!result.ok) {
    return {
      ok: false,
      error:
        stderrOf(result) || result.error || 'The host did not answer',
    };
  }
  const answer = lastJsonObject(result.stdout);
  if (!answer) {
    const tail = stderrOf(result).split('\n').slice(-3).join('\n').trim();
    return {
      ok: false,
      error:
        tail || 'The host did not answer with anything the app understands.',
    };
  }
  return answer;
}

// The skills of a profile: what a bot can be taught to do.
ipcMain.handle('hermes:skills', async (_event, payload) => {
  const answer = await askHost('skills', {
    HERMES_BOT_PROFILE: String(payload?.profile ?? ''),
  });
  return {
    ok: Boolean(answer.ok),
    skills: Array.isArray(answer.skills) ? answer.skills : [],
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// A skill is turned on or off on the host, where the skill lives.
ipcMain.handle('hermes:skills:toggle', async (_event, payload) => {
  const name = String(payload?.name ?? '').trim();
  if (!name) return { ok: false, error: 'A skill needs a name' };
  const answer = await askHost('skill-toggle', {
    HERMES_BOT_PROFILE: String(payload?.profile ?? ''),
    HERMES_BOT_VALUE: name,
    HERMES_BOT_ENABLED: payload?.enabled ? '1' : '0',
  });
  return {
    ok: Boolean(answer.ok),
    name,
    enabled: Boolean(payload?.enabled),
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// The tools of a profile: what a bot can use besides Hermes itself.
ipcMain.handle('hermes:toolsets', async (_event, payload) => {
  const answer = await askHost('toolsets', {
    HERMES_BOT_PROFILE: String(payload?.profile ?? ''),
  });
  return {
    ok: Boolean(answer.ok),
    toolsets: Array.isArray(answer.toolsets) ? answer.toolsets : [],
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// A tool is turned on or off on the host, where the tools live.
ipcMain.handle('hermes:toolsets:toggle', async (_event, payload) => {
  const name = String(payload?.name ?? '').trim();
  if (!name) return { ok: false, error: 'A tool needs a name' };
  const answer = await askHost('toolset-toggle', {
    HERMES_BOT_PROFILE: String(payload?.profile ?? ''),
    HERMES_BOT_VALUE: name,
    HERMES_BOT_ENABLED: payload?.enabled ? '1' : '0',
  });
  return {
    ok: Boolean(answer.ok),
    name,
    enabled: Boolean(payload?.enabled),
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// The connectors of the account: the services a bot can reach. The read is
// slow — it boots Python on the host — so it is asked once and given again:
// the dock, the settings page and the double mount of a dev build all wait on
// the same answer instead of waking the host three times.
const connectorsOfHost = createConnectorsReader(async () => {
  const answer = await askHost(
    'connectors',
    {},
    60000,
    'The host took too long to list the services. Try again in a moment.',
  );
  const messages = Array.isArray(answer.messages) ? answer.messages : [];
  const catalog = Array.isArray(answer.catalog) ? answer.catalog : [];
  const toolkit = Array.isArray(answer.toolkit) ? answer.toolkit : [];
  const accounts = Array.isArray(answer.accounts) ? answer.accounts : [];
  const ok = Boolean(answer.ok);
  // Open means the host answered with services, not merely without
  // complaints: a failed ask (ok:false) is never open, and a partial ask
  // that still brought rows is open with a warning attached.
  const hasData =
    catalog.length > 0 || toolkit.length > 0 || accounts.length > 0;
  return {
    ok,
    available: ok && (hasData || messages.length === 0),
    catalog,
    toolkit,
    accounts,
    messages,
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

ipcMain.handle('hermes:connectors', (_event, payload) =>
  connectorsOfHost({ fresh: Boolean(payload?.fresh) }),
);

// The schedules of a bot: they live in the host's `cron/jobs.json`, and the
// gateway serves them on the API this app already talks to, scoped to the
// profile like the sessions. No shell, no Python boot: the gateway is the
// one that owns them, and reading them is one request.
ipcMain.handle('hermes:jobs', async (_event, payload) => {
  const profile = String(payload?.profile ?? '');
  const answer = await apiCall('/api/jobs?include_disabled=true', {
    profile,
    timeoutMs: 15000,
  });
  if (!answer.ok) {
    return {
      ok: false,
      jobs: [],
      error: apiErrorText(answer, 'The host did not answer with its schedules.'),
      status: answer.status,
    };
  }
  const list = answer.body?.jobs ?? answer.body?.data ?? answer.body;
  return {
    ok: true,
    jobs: Array.isArray(list) ? list : [],
    error: '',
    status: answer.status,
  };
});

// Pausing and resuming are the host's calls: the app asks, and the row it
// draws afterwards is the one the host answered with on the next read.
function jobAction(action) {
  return async (_event, payload) => {
    const jobId = String(payload?.jobId ?? '').trim();
    if (!jobId) return { ok: false, error: 'A schedule needs an id' };
    const answer = await apiCall(
      `/api/jobs/${encodeURIComponent(jobId)}/${action}`,
      { method: 'POST', profile: String(payload?.profile ?? ''), timeoutMs: 15000 },
    );
    if (!answer.ok) {
      return {
        ok: false,
        error: apiErrorText(answer, `The host could not ${action} that schedule.`),
      };
    }
    return { ok: true, error: '' };
  };
}

ipcMain.handle('hermes:jobs:pause', jobAction('pause'));
ipcMain.handle('hermes:jobs:resume', jobAction('resume'));

// Creating and running now are the host's calls too. A create carries the
// gateway's own body; its `400` says what is wrong with the draft, in words
// the page shows as they are. A run is not run in the request: `trigger_job`
// sets the next run to this moment, and the gateway's ticker fires it.
ipcMain.handle('hermes:jobs:create', async (_event, payload) => {
  const body = {
    name: String(payload?.name ?? ''),
    schedule: String(payload?.schedule ?? ''),
    prompt: String(payload?.prompt ?? ''),
    deliver: String(payload?.deliver ?? 'local'),
  };
  if (payload?.repeat !== undefined && payload?.repeat !== null) {
    body.repeat = Number(payload.repeat);
  }
  const answer = await apiCall('/api/jobs', {
    method: 'POST',
    body,
    profile: String(payload?.profile ?? ''),
    timeoutMs: 30000,
  });
  if (!answer.ok) {
    return {
      ok: false,
      error: apiErrorText(answer, 'The host did not create that schedule.'),
      status: answer.status,
    };
  }
  return { ok: true, job: answer.body?.job ?? null, error: '' };
});

ipcMain.handle('hermes:jobs:run', async (_event, payload) => {
  const jobId = String(payload?.jobId ?? '').trim();
  if (!jobId) return { ok: false, error: 'A schedule needs an id' };
  const answer = await apiCall(
    `/api/jobs/${encodeURIComponent(jobId)}/run`,
    { method: 'POST', profile: String(payload?.profile ?? ''), timeoutMs: 30000 },
  );
  if (!answer.ok) {
    return {
      ok: false,
      error: apiErrorText(answer, 'The host did not run that schedule.'),
    };
  }
  return { ok: true, job: answer.body?.job ?? null, error: '' };
});

// ------------------------------------------------- the local MCP services
//
// A service the host knows by itself — the entries of the local MCP
// catalogue — is connected on the host, and the provider runs its own
// browser flow. Nothing here goes through the Nous portal: the host prints
// the link, the browser comes back to the host's loopback, and the shell
// forwards that port for the length of the flow.

const HERMES_CLI_BOOTSTRAP = [
  'import os, sys',
  "os.environ.pop('PYTHONHOME', None)",
  "os.environ.pop('PYTHONPATH', None)",
  "os.environ.pop('VIRTUAL_ENV', None)",
  "sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))",
  "os.environ['HERMES_HOME'] = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')",
  'import hermes_bootstrap',
  'from hermes_cli.main import main',
  "sys.argv[0] = 'hermes'",
  'main()',
].join('\n');

/** The host's own command, run with the Python that runs Hermes. */
function hermesCli(args) {
  return [
    'PY=$(ls -1d "$HOME"/.hermes/tools/python-*/bin/python3 2>/dev/null | tail -1)',
    '[ -n "$PY" ] || PY=python3',
    `"$PY" -u -I -c ${shellQuote(HERMES_CLI_BOOTSTRAP)} ${args
      .map((arg) => shellQuote(arg))
      .join(' ')}`,
  ].join('\n');
}

function mcpInstallCommand(name) {
  return hermesCli(['mcp', 'install', name]);
}

function mcpLoginCommand(name) {
  return hermesCli(['mcp', 'login', name, '--flow', 'browser']);
}

// A connection in flight, one per service: the link the host printed, the
// port it comes back to, and the two processes that make it happen.
const mcpFlows = new Map();

function stopForward(flow) {
  if (!flow?.forward) return;
  try {
    flow.forward.kill('SIGTERM');
  } catch {
    // Already gone: nothing to stop.
  }
  flow.forward = null;
}

/**
 * The port the provider answers on, held open on this Mac.
 *
 * The redirection is to the loopback of the machine that runs Hermes: the
 * browser opens on this Mac, so the same port number is the one the shell
 * has to answer on. `ExitOnForwardFailure` makes a busy port say so instead
 * of hanging on nothing.
 */
function forwardPort(sshHost, port) {
  const child = spawn(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      // The forward belongs to this process: a shared connection would keep
      // the port open after the flow it served is gone.
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=30',
      '-N',
      '-L',
      `127.0.0.1:${port}:127.0.0.1:${port}`,
      sshHost,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  child.stderr.on('data', () => undefined);
  child.on('error', () => undefined);
  return child;
}

/** True once the forward has been up a moment; false if the port was taken. */
function forwardReady(child) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(true);
    }, 700);
    child.once('exit', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** Open the link, once the port it comes back to can be reached. */
async function showAuthorization(connection, flow) {
  try {
    if (connection.mode !== 'local' && flow.port) {
      flow.forward = forwardPort(connection.sshHost, flow.port);
      const bound = await forwardReady(flow.forward);
      if (!bound) {
        flow.error =
          `Port ${flow.port} is already taken on this Mac, so the service cannot answer. ` +
          'Close what uses it, then try again.';
        if (flow.child) flow.child.kill('SIGTERM');
        return;
      }
    }
    if (!/^https:\/\//.test(flow.url)) return;
    await shell.openExternal(flow.url).catch(() => undefined);
  } finally {
    // The page may open the link too: it only does so once the way back is
    // open, and this is what says that it is.
    flow.opened = true;
  }
}

/**
 * Wait for the link, the end of the command, or the point where it is slow.
 *
 * @returns {Promise<void>}
 */
function waitForLink(flow, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if ((flow.url && flow.opened) || flow.done || Date.now() > deadline) {
        resolve();
        return;
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function startMcpConnect(name, installed, env = {}) {
  // Only the values the service asked for, and only as a name and a string:
  // what arrives here comes from form fields, not from the manifest.
  const values = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    const field = String(key ?? '').trim();
    const text = String(value ?? '').trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(field) && text) {
      values[field] = text;
    }
  }
  const asked = Object.keys(values).length > 0;
  const running = mcpFlows.get(name);
  if (running && !running.done) {
    return { ok: true, url: running.url, port: running.port, error: '' };
  }
  const flow = {
    name,
    url: '',
    port: 0,
    opened: false,
    done: false,
    ok: false,
    error: '',
    child: null,
    forward: null,
  };
  mcpFlows.set(name, flow);
  const connection = storedConnection();

  void (async () => {
    try {
      // Nothing is asked for a service the host already has: a second
      // install would only rewrite the entry. The one exception is a service
      // that needs values it does not have yet: the install is what writes
      // them, into the env file for the secrets and into the block for the
      // rest, so it runs again with the fields the person filled in.
      if (!installed || asked) {
        const answer = asked
          ? await askHost(
              'mcp-install',
              { HERMES_BOT_VALUE: name },
              180000,
              'The host took too long to install the service.',
              JSON.stringify(values),
            )
          : await runHostCommand(
              connection,
              mcpInstallCommand(name),
              180000,
              undefined,
              {
                maxStdout: 64 * 1024,
                maxStderr: 16 * 1024,
                timeoutMessage: 'The host took too long to install the service.',
              },
            );
        if (!answer.ok) {
          flow.error =
            stderrOf(answer) ||
            answer.error ||
            'The service could not be installed on the host.';
          return;
        }
      }

      // The link can be printed in pieces: the whole text is read each time.
      const rememberLink = (text) => {
        const link = authUrlIn(text);
        if (!link || flow.url) return;
        flow.url = link;
        flow.port = callbackPort(link);
        void showAuthorization(connection, flow);
      };

      const answer = await runHostCommand(
        connection,
        mcpLoginCommand(name),
        330000,
        undefined,
        {
          maxStdout: 128 * 1024,
          maxStderr: 32 * 1024,
          timeoutMessage: 'The authorization took too long to complete.',
          onSpawn: (child) => {
            flow.child = child;
          },
          // The host writes the link to its error stream, between the lines
          // that say what it is doing: both streams are read for it.
          onStdout: (text) => rememberLink(text),
          onStderr: (text) => rememberLink(text),
        },
      );
      const outcome = loginOutcome(
        `${answer.stdout || ''}\n${stderrOf(answer)}`,
      );
      flow.ok = Boolean(answer.ok) && outcome.ok;
      flow.error = flow.ok ? '' : outcome.error || stderrOf(answer) || answer.error;
    } catch (reason) {
      flow.error =
        reason instanceof Error
          ? reason.message
          : 'The authorization did not complete.';
    } finally {
      flow.done = true;
      flow.child = null;
      // The page may reconnect later; the port does not stay open on its own.
      setTimeout(() => stopForward(flow), 1000);
    }
  })();

  // The page answers with the link as soon as the host prints it, and polls
  // after that: waiting for the whole flow would hold the click for minutes.
  await waitForLink(flow, 60000);
  return {
    ok: Boolean(flow.url) || !flow.error,
    url: flow.url,
    port: flow.port,
    error: flow.error,
  };
}

ipcMain.handle('hermes:mcp:connect', async (_event, payload) => {
  const name = String(payload?.name ?? '').trim();
  if (!name) return { ok: false, error: 'A service needs a name' };
  if (!/^[a-z0-9_-]+$/i.test(name)) {
    return { ok: false, error: 'That is not a service the host can install' };
  }
  return startMcpConnect(
    name,
    Boolean(payload?.installed),
    payload?.env && typeof payload.env === 'object' ? payload.env : {},
  );
});

ipcMain.handle('hermes:mcp:connect-status', (_event, payload) => {
  const flow = mcpFlows.get(String(payload?.name ?? '').trim());
  if (!flow) {
    return { done: true, ok: false, error: 'Nothing was started for it.' };
  }
  return { done: flow.done, ok: flow.ok, error: flow.error };
});

ipcMain.handle('hermes:mcp:connect-cancel', (_event, payload) => {
  const flow = mcpFlows.get(String(payload?.name ?? '').trim());
  if (!flow) return { ok: true };
  if (!flow.done) {
    flow.error = 'The authorization was cancelled.';
    if (flow.child) flow.child.kill('SIGTERM');
  }
  stopForward(flow);
  return { ok: true };
});

// Sign in with Nous without the terminal: the host mints a device code, the
// page opens where the person approves it, and the poll below waits for that.
ipcMain.handle('hermes:nous:login-start', async () => {
  const answer = await askHost('nous-login-start', {}, 30000);
  return {
    ok: Boolean(answer.ok),
    url: typeof answer.url === 'string' ? answer.url : '',
    user_code: typeof answer.user_code === 'string' ? answer.user_code : '',
    device_code:
      typeof answer.device_code === 'string' ? answer.device_code : '',
    expires_in:
      typeof answer.expires_in === 'number' ? answer.expires_in : 600,
    interval: typeof answer.interval === 'number' ? answer.interval : 5,
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// One poll for the device code above: pending keeps waiting, approval signs
// the host in, denial ends the attempt.
ipcMain.handle('hermes:nous:login-poll', async (_event, payload) => {
  const deviceCode = String(payload?.device_code ?? '').trim();
  if (!deviceCode) return { ok: false, pending: false, error: 'Start again.' };
  const answer = await askHost(
    'nous-login-poll',
    { HERMES_BOT_VALUE: deviceCode },
    30000,
  );
  return {
    ok: Boolean(answer.ok),
    pending: Boolean(answer.pending),
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// The mark of a connector: the shell asks the vendor's service for it and
// hands the bytes over. The window touches no network of its own, and the
// only address it will fetch is the one of that service.
ipcMain.handle('hermes:connectors:logo', async (_event, payload) => {
  const url = String(payload?.url ?? '').trim();
  if (!/^https:\/\/logos\.composio\.dev\/api\/[a-z0-9_-]+$/i.test(url)) {
    return { ok: false };
  }
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { ok: false };
    const type = response.headers.get('content-type') || 'image/svg+xml';
    if (!/^image\//.test(type)) return { ok: false };
    const bytes = Buffer.from(await response.arrayBuffer());
    // A mark is a mark: a picture bigger than this is not one.
    if (bytes.length > 256 * 1024) return { ok: false };
    return {
      ok: true,
      logo: `data:${type};base64,${bytes.toString('base64')}`,
    };
  } catch {
    return { ok: false };
  }
});

// Connecting one is a question the host answers: it mints the link the
// service wants the person to open. The shell hands that link to the Mac,
// and nothing else.
ipcMain.handle('hermes:connectors:connect', async (_event, payload) => {
  const slug = String(payload?.slug ?? '').trim();
  if (!slug) return { ok: false, error: 'A connector needs a name' };
  const answer = await askHost(
    'connector-connect',
    { HERMES_BOT_VALUE: slug },
    90000,
  );
  return {
    ok: Boolean(answer.ok),
    slug,
    url: typeof answer.url === 'string' ? answer.url : '',
    error: typeof answer.error === 'string' ? answer.error : '',
  };
});

// The link the service asked for opens in the browser: the shell is the one
// allowed to hand an address to the Mac.
ipcMain.handle('hermes:open', (_event, url) => {
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
    return Promise.resolve({ ok: false });
  }
  return shell
    .openExternal(url)
    .then(() => ({ ok: true }), () => ({ ok: false }));
});



// ------------------------------------------------------------------ chat

// Everything below talks to 127.0.0.1. When Hermes runs on this machine that
// is the port it answers on; when it runs somewhere else, it is the port the
// tunnel forwards to. Either way the key never leaves the app, and nothing
// new needs to be exposed on a server.

// Whether the app is talking to Hermes right now.
function isLive() {
  return Boolean(tunnel) || directPort > 0;
}

// Where Hermes answers, as it answers right now. The tunnel may have taken
// a neighbouring port when the one that was asked for was taken, so the port
// that is live is the one that is used.
function liveEndpoint() {
  const connection = storedConnection();
  if (connection.mode === 'local') {
    if (!directPort) {
      return { error: 'Not connected to Hermes — open Settings and connect first.' };
    }
    return {
      baseUrl: apiBaseUrl('local', { apiPort: directPort }),
      mode: 'local',
    };
  }
  if (!tunnel) {
    return { error: 'Not connected to Hermes — open Settings and connect first.' };
  }
  return {
    baseUrl: apiBaseUrl('ssh', { localPort: tunnel.localPort }),
    mode: 'ssh',
  };
}

// The app can be opened with no tunnel (auto-connect off, or the server was
// asleep). Any request that needs Hermes tries once to connect instead of
// answering "not connected" to someone who never asked to be offline.
let lastConnectAttempt = 0;

async function ensureConnected() {
  if (isLive()) return true;
  // Someone who asked to stay offline stays offline.
  if (manualDisconnect) return false;
  if (Date.now() - lastConnectAttempt < 5000) return false;
  lastConnectAttempt = Date.now();
  await connectNow().catch(() => undefined);
  return isLive();
}

function liveTunnelOrError() {
  const endpoint = liveEndpoint();
  if (endpoint.error) return endpoint;
  const apiKey = storedApiKey();
  if (!apiKey) return { error: 'No API key configured — import it in Settings.' };
  return { ...endpoint, apiKey };
}

// Every profile mints its own API_SERVER_KEY when it is created, and the
// gateway checks /p/<name>/ against THAT key: a bot's turns cannot ride the
// primary profile's key. Keys are read from the profile's .env over the
// connection the app already has, then kept for the rest of the session.
const profileKeys = new Map();

async function apiKeyFor(profile) {
  const stored = storedApiKey();
  if (!profile || profile === 'default') return stored;
  if (profileKeys.has(profile)) return profileKeys.get(profile);
  if (!PROFILE_NAME_RE.test(profile)) return stored;
  const result = await runHostCommand(
    storedConnection(),
    `grep -m1 '^API_SERVER_KEY=' "$HOME/.hermes/profiles/${profile}/.env" | cut -d= -f2-`,
    15000,
  );
  const key = String(result.stdout ?? '').trim().split('\n')[0].trim();
  if (!key) return stored;
  profileKeys.set(profile, key);
  return key;
}

// A bot that was made a moment ago is not served by the gateway yet. The
// person asking for it is waiting for an answer anyway, so the wait happens
// here rather than failing a message that would have worked.
async function awaitWarming(profile) {
  if (!profile) return;
  const warming = warmingBots.get(profile);
  if (!warming) return;
  await Promise.race([
    warming.promise,
    new Promise((resolve) => setTimeout(resolve, 35000)),
  ]);
}

/**
 * A call to the Hermes API of one profile, once the link to the host is up.
 *
 * @param {string} pathname
 * @param {{ method?: string, body?: unknown, profile?: string, timeoutMs?: number, waitForWarming?: boolean }} [options]
 */
async function apiCall(pathname, { method = 'GET', body, profile, timeoutMs = 30000, waitForWarming = true } = {}) {
  if (waitForWarming) await awaitWarming(profile);
  if (!isLive()) await ensureConnected();
  const live = liveTunnelOrError();
  if (live.error) return { ok: false, status: 0, error: live.error };
  const apiKey = await apiKeyFor(profile);
  if (!apiKey) return { ok: false, status: 0, error: 'No API key configured — import it in Settings.' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(apiUrl(live.baseUrl, profile, pathname), {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, body: json, text };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error:
        error.name === 'AbortError'
          ? 'The server took too long to answer'
          : error.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function apiErrorText(result, fallback) {
  const body = result?.body;
  if (body && typeof body === 'object') {
    if (typeof body.message === 'string' && body.message.trim()) return body.message;
    if (typeof body.error === 'string' && body.error.trim()) return body.error;
    if (body.error && typeof body.error.message === 'string') return body.error.message;
  }
  return result?.error || result?.text?.slice(0, 240) || fallback;
}

// A thread in the app is a session in Hermes: created on its first message and
// reused for every turn after that, so the bot keeps the conversation's memory.
// Hermes refuses a second session with a title already in use, which is exactly
// what happens when a thread is reopened after an app restart: the conversation
// still exists on the server under that title. Finding it is the correct answer
// — the thread resumes instead of the composer dying on an id nobody shows.
async function sessionIdByTitle(title, profile) {
  const list = await apiCall('/api/sessions', { profile, timeoutMs: 15000 });
  if (!list.ok) return '';
  const rows = list.body?.data ?? list.body?.sessions ?? [];
  const hit = rows
    .filter(
      (row) => row && String(row.title ?? '') === title && !row.archived,
    )
    .sort((a, b) => Number(b.last_active ?? 0) - Number(a.last_active ?? 0))[0];
  return hit?.id ? String(hit.id) : '';
}

ipcMain.handle('hermes:session', async (_event, payload) => {
  const title = String(payload?.title ?? '').slice(0, 120) || 'Hermes Bot';
  const create = (value) =>
    apiCall('/api/sessions', {
      method: 'POST',
      profile: payload?.profile,
      body: { title: value },
    });

  let result = await create(title);
  if (!result.ok && /title already in use/i.test(apiErrorText(result, ''))) {
    const existing = await sessionIdByTitle(title, payload?.profile);
    if (existing) return { ok: true, sessionId: existing, resumed: true };
    // The title is taken by something we cannot see (another profile, an
    // archived row): a suffixed title keeps the user's message flowing.
    result = await create(`${title} · ${String(Date.now()).slice(-5)}`);
  }
  if (!result.ok) {
    return {
      ok: false,
      error: apiErrorText(result, 'Could not open a conversation with the bot'),
    };
  }
  const sessionId = result.body?.session?.id || result.body?.id;
  if (!sessionId) {
    return { ok: false, error: 'The server did not return a session id' };
  }
  return { ok: true, sessionId };
});

// The conversations Hermes holds. A session IS a conversation: it keeps the
// whole transcript, and it is the only place the app stores one. Listing them
// is how the app rebuilds its sidebar after a restart, without a single local
// trace of what was said.
const SESSION_PAGE = 100;
const SESSION_PAGES = 10;

ipcMain.handle('hermes:sessions', async (_event, payload) => {
  const profile = payload?.profile;
  const sessions = [];
  const seen = new Set();
  let offset = 0;
  // The gateway labels a session by the source that opened it; the app's own
  // conversations all come from the API server. A server that ignores the
  // filter says so with the rows it sends back.
  let honoured = true;
  for (let page = 0; page < SESSION_PAGES; page += 1) {
    const result = await apiCall(
      `/api/sessions?limit=${SESSION_PAGE}&offset=${offset}&order=recent&source=api_server`,
      { profile, timeoutMs: 20000 },
    );
    if (!result.ok) {
      return {
        ok: false,
        error: apiErrorText(result, 'Could not list the conversations'),
      };
    }
    const rows = result.body?.data ?? result.body?.sessions ?? [];
    if (!rows.length) break;
    for (const row of rows) {
      const id = String(row?.id ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (String(row?.source ?? 'api_server') !== 'api_server') {
        honoured = false;
        continue;
      }
      sessions.push({
        id,
        title: String(row?.title ?? ''),
        messageCount: Number(row?.message_count ?? 0),
        lastActive: lastActiveMs(row?.last_active),
        archived: Boolean(row?.archived),
      });
    }
    if (result.body?.has_more === false) break;
    if (honoured && rows.length < SESSION_PAGE) break;
    offset += rows.length;
  }
  return { ok: true, sessions };
});

// The conversations the host already held: the sessions the app did not open —
// written by the CLI, another client, an older install. It is the same list the
// sidebar rebuilds from, asked without the `source` filter that keeps the app's
// own conversations apart. Nothing is adopted here: the rows go back as the host
// wrote them, and the window decides which ones are already on screen.
const HISTORY_PAGE = 100;
const HISTORY_PAGES = 5;

/**
 * When a session was last spoken in, in the milliseconds the window counts
 * with. Hermes writes `last_active` as Unix seconds with a fraction, the way
 * a SQLite stamp and a JSON number both survive the trip; reading it as
 * milliseconds dates every conversation to January 1970.
 */
function lastActiveMs(value) {
  const seconds = Number(value ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return seconds < 1e12 ? Math.round(seconds * 1000) : Math.round(seconds);
}

ipcMain.handle('hermes:history', async (_event, payload) => {
  const profile = payload?.profile;
  const sessions = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    const result = await apiCall(
      `/api/sessions?limit=${HISTORY_PAGE}&offset=${offset}&order=recent`,
      { profile, timeoutMs: 20000 },
    );
    if (!result.ok) {
      return {
        ok: false,
        error: apiErrorText(result, 'Could not read the conversations of before'),
      };
    }
    const rows = result.body?.data ?? result.body?.sessions ?? [];
    if (!rows.length) break;
    for (const row of rows) {
      const id = String(row?.id ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      sessions.push({
        id,
        title: String(row?.title ?? ''),
        messageCount: Number(row?.message_count ?? 0),
        lastActive: lastActiveMs(row?.last_active),
        archived: Boolean(row?.archived),
      });
    }
    if (result.body?.has_more === false) break;
    if (rows.length < HISTORY_PAGE) break;
    offset += rows.length;
  }
  return { ok: true, sessions };
});

// The transcript of one conversation, oldest first: what the app shows when a
// conversation is reopened.
ipcMain.handle('hermes:messages', async (_event, payload) => {
  const sessionId = String(payload?.sessionId ?? '').trim();
  if (!sessionId) return { ok: false, error: 'No conversation to read' };
  const limit = Math.min(Math.max(Number(payload?.limit ?? 200) || 200, 1), 500);
  const result = await apiCall(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}&order=oldest&inline_images=false`,
    { profile: payload?.profile, timeoutMs: 30000 },
  );
  if (!result.ok) {
    return {
      ok: false,
      error: apiErrorText(result, 'Could not read the conversation'),
    };
  }
  const rows = result.body?.data ?? result.body?.messages ?? [];
  const messages = [];
  for (const row of rows) {
    messages.push({
      role: String(row?.role ?? ''),
      content: typeof row?.content === 'string' ? row.content : '',
      timestamp: Number(row?.timestamp ?? 0),
    });
  }
  return { ok: true, messages };
});

// Renaming a conversation keeps it findable: the app links a thread to its
// session by title, so a bot that changes its name must carry its session
// along. Hermes refuses a title already in use, which is the right answer.
ipcMain.handle('hermes:session:rename', async (_event, payload) => {
  const sessionId = String(payload?.sessionId ?? '').trim();
  const title = String(payload?.title ?? '').trim().slice(0, 120);
  if (!sessionId) return { ok: false, error: 'No conversation to rename' };
  if (!title) return { ok: false, error: 'A conversation needs a name' };
  const result = await apiCall(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    profile: payload?.profile,
    body: { title },
  });
  if (!result.ok) {
    return {
      ok: false,
      error: apiErrorText(result, 'Could not rename the conversation'),
    };
  }
  return { ok: true, title: String(result.body?.title ?? title) };
});

// The identity of a bot — its name, its colour, the shape it wears — is kept
// in the profile's own metadata, the same block Hermes paints the bot with.
// Writing it there is what makes the bot the same bot after a restart.
//
// The primary profile is not a named one: it lives at the root of the Hermes
// home, and it is the bot the app always has. The name "default" reaches it.
const UPDATE_BOT_META_PYTHON = `import json
import os
import pathlib
import sys

import yaml

path = pathlib.Path(os.environ.get("HERMES_BOT_PROFILE", ""))
title = sys.argv[1].strip()
color = sys.argv[2].strip()
shape = sys.argv[3].strip()

data = {}
if path.exists():
    try:
        data = yaml.safe_load(path.read_text()) or {}
    except Exception:
        data = {}
if not isinstance(data, dict):
    data = {}

ui = data.get("ui_meta") if isinstance(data.get("ui_meta"), dict) else {}
bots = ui.get("hermes-bots") if isinstance(ui.get("hermes-bots"), dict) else {}

changed = False
if title and title != str(bots.get("title") or ""):
    bots["title"] = title
    changed = True
if color and color != str(bots.get("color") or ""):
    bots["color"] = color
    changed = True
if shape and shape != str(bots.get("shape") or ""):
    bots["shape"] = shape
    changed = True

if changed:
    ui["hermes-bots"] = bots
    data["ui_meta"] = ui
    tmp = path.with_name(path.name + ".hermesbot-tmp")
    tmp.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    os.replace(tmp, path)

print(json.dumps({
    "title": str(bots.get("title") or ""),
    "color": str(bots.get("color") or ""),
    "shape": str(bots.get("shape") or ""),
}, separators=(",", ":")))
`;

ipcMain.handle('hermes:bot:update', async (_event, payload) => {
  const name = String(payload?.name ?? '').trim().toLowerCase();
  // The primary profile is the one the app always has; it is not a named one.
  const isPrimary = name === 'default' || name === '';
  if (!isPrimary && !PROFILE_NAME_RE.test(name)) {
    return { ok: false, error: 'That is not a bot name Hermes knows.' };
  }
  const title = String(payload?.title ?? '').trim().slice(0, 80);
  const color = sanitizeBotColor(payload?.color);
  const shape = String(payload?.shape ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .slice(0, 24);
  if (!title && !color && !shape) {
    return { ok: false, error: 'Nothing to change on that bot.' };
  }
  const connection = storedConnection();
  if (!isLive()) await ensureConnected();
  const script = Buffer.from(UPDATE_BOT_META_PYTHON, 'utf8').toString('base64');
  const target = isPrimary
    ? '"$HOME/.hermes/profile.yaml"'
    : `"$HOME/.hermes/profiles/${name}/profile.yaml"`;
  const label = isPrimary ? 'default' : name;
  const result = await runHostCommand(
    connection,
    [
      `printf %s ${shellQuote(script)} | base64 -d > /tmp/hermesbot-style-${label}.py`,
      `HERMES_BOT_PROFILE=${target} python3 /tmp/hermesbot-style-${label}.py ${shellQuote(title)} ${shellQuote(color)} ${shellQuote(shape)}`,
      `rm -f /tmp/hermesbot-style-${label}.py`,
    ].join('\n'),
    30000,
  );
  if (!result.ok) {
    return {
      ok: false,
      error: stderrOf(result) || result.error || 'Could not update the bot',
    };
  }
  let meta = { title: '', color: '', shape: '' };
  try {
    const parsed = JSON.parse(result.stdout.trim().split('\n').pop() || '{}');
    meta = {
      title: String(parsed.title || ''),
      color: String(parsed.color || ''),
      shape: String(parsed.shape || ''),
    };
  } catch {
    meta = { title, color, shape };
  }
  return { ok: true, name: isPrimary ? 'default' : name, ...meta };
});

// Deleting a conversation deletes the session that holds it: the transcript
// lives there, and nowhere else.
ipcMain.handle('hermes:session:delete', async (_event, payload) => {
  const sessionId = String(payload?.sessionId ?? '').trim();
  if (!sessionId) return { ok: false, error: 'No conversation to delete' };
  const result = await apiCall(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    profile: payload?.profile,
    timeoutMs: 30000,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: apiErrorText(result, 'Could not delete the conversation'),
    };
  }
  return { ok: true };
});

// Deleting a bot deletes the profile that is the bot. A bot that only left
// the app's sidebar would come back with the next refresh, which is no
// deletion at all.
//
// The tombstone comes first: Hermes skips a name that carries one, so nothing
// can relist the bot while it is being torn down. The gateway is then told to
// stop serving it, and the profile goes.
const DELETE_BOT_SCRIPT = `set -u

ROOT="$HOME/.hermes"
NAME="$1"
P="$ROOT/profiles/$NAME"

mkdir -p "$ROOT/profiles/.deleted"
: > "$ROOT/profiles/.deleted/$NAME"

python3 - "$ROOT" "$NAME" <<'PY' >/dev/null 2>&1 || true
import sys
from pathlib import Path

root = Path(sys.argv[1])
sys.path.insert(0, str(root / "hermes-agent"))
try:
    from gateway.control_socket import request_unserve_profile
    try:
        request_unserve_profile(root, sys.argv[2], timeout=5.0)
    except TypeError:
        request_unserve_profile(root, sys.argv[2])
except Exception:
    pass
PY

rm -rf "$P"
echo "OK $NAME"
`;

ipcMain.handle('hermes:bot:delete', async (_event, payload) => {
  const name = String(payload?.name ?? '').trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(name)) {
    return { ok: false, error: 'That is not a bot name Hermes knows.' };
  }
  if (RESERVED_PROFILE_NAMES.has(name)) {
    return { ok: false, error: 'That bot cannot be deleted.' };
  }
  const connection = storedConnection();
  const script = Buffer.from(DELETE_BOT_SCRIPT, 'utf8').toString('base64');
  const result = await runHostCommand(
    connection,
    [
      `printf %s ${shellQuote(script)} | base64 -d > /tmp/hermesbot-delete-${name}.sh`,
      `bash /tmp/hermesbot-delete-${name}.sh ${shellQuote(name)}`,
      `rm -f /tmp/hermesbot-delete-${name}.sh`,
    ].join('\n'),
    60000,
  );
  const line = result.stdout
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('OK '));
  if (!result.ok || !line) {
    return {
      ok: false,
      error:
        stderrOf(result) ||
        result.error ||
        'Could not delete the bot on the server',
    };
  }
  profileKeys.delete(name);
  return { ok: true, name };
});

// A file the person attaches has to live where the bot can read it: the app
// copies it to the server over the SSH it already uses, and the message
// carries its path. The bytes go down the pipe, never through a command line.
const ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;

ipcMain.handle('hermes:attachment:upload', async (_event, payload) => {
  const name = String(payload?.name ?? '').trim();
  const data = String(payload?.data ?? '');
  if (!name) return { ok: false, error: 'The file has no name' };
  if (!data) return { ok: false, error: 'The file is empty' };
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) return { ok: false, error: 'The file is empty' };
  if (bytes.length > ATTACHMENT_MAX_BYTES) {
    return { ok: false, error: 'The file is too large (8 MB max)' };
  }
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-60) || 'file';
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  // The path is built here and quoted with double quotes, so the shell that
  // runs the command expands the home it knows and the bot reads a real path.
  const remote = `"$HOME/.hermes/attachments/${stamp}-${safe}"`;
  const connection = storedConnection();
  const result = await runHostCommand(
    connection,
    [
      'mkdir -p "$HOME/.hermes/attachments"',
      `cat > ${remote}`,
      // The bot reads a real path, not the tilde the shell knows.
      `printf %s ${remote}`,
    ].join(' && '),
    60000,
    bytes,
  );
  if (!result.ok) {
    return {
      ok: false,
      error:
        stderrOf(result) ||
        result.error ||
        `Could not copy ${name} to ${
          connection.mode === 'local' ? 'this Mac' : connection.sshHost
        }`,
    };
  }
  return {
    ok: true,
    name,
    path: result.stdout.trim() || remote,
    bytes: bytes.length,
  };
});

// The dictation: the browser's own speech service is not an option — the key
// Chromium carries is refused by the service, and a refusal looks exactly like
// a broken connection. Hermes transcribes instead: the recording is copied to
// the machine that runs Hermes and handed to the transcription Hermes already
// has.
const TRANSCRIBE_VOICE_PYTHON = `import json
import os
import sys

# The agent's own directory, told by the shell that runs this: the home of
# the person is not the same on every machine.
agent_home = os.environ.get("HERMES_AGENT_HOME", "")
if agent_home:
    sys.path.insert(0, agent_home)

from tools.transcription_tools import transcribe_audio

try:
    print(json.dumps(transcribe_audio(sys.argv[1]), separators=(",", ":")))
except Exception as exc:
    print(json.dumps({"success": False, "transcript": "", "error": str(exc)}, separators=(",", ":")))
`;

ipcMain.handle('hermes:voice:transcribe', async (_event, payload) => {
  const data = String(payload?.data ?? '');
  const mimeType = String(payload?.mimeType ?? 'audio/webm');
  if (!data) return { ok: false, error: 'Nothing was recorded' };
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) return { ok: false, error: 'Nothing was recorded' };
  if (bytes.length > ATTACHMENT_MAX_BYTES) {
    return { ok: false, error: 'The recording is too large (8 MB max)' };
  }
  const extension = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : 'webm';
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const remote = `"$HOME/.hermes/attachments/${stamp}-voice.${extension}"`;
  const script = Buffer.from(TRANSCRIBE_VOICE_PYTHON, 'utf8').toString('base64');
  const connection = storedConnection();
  const result = await runHostCommand(
    connection,
    [
      `printf %s ${shellQuote(script)} | base64 -d > /tmp/hermesbot-voice.py`,
      'mkdir -p "$HOME/.hermes/attachments"',
      `cat > ${remote}`,
      // Hermes runs with its own python and its own dependencies: the ones the
      // gateway was started with are the ones that can transcribe.
      'PY=$(ls "$HOME"/.hermes/tools/python-*/bin/python3 2>/dev/null | head -1)',
      'PP=$(ls -d "$HOME"/.hermes/cache/uv/archive-v0/*/ 2>/dev/null | tr "\\n" ":")',
      `cd "$HOME/.hermes/hermes-agent" && HERMES_AGENT_HOME="$HOME/.hermes/hermes-agent" PYTHONPATH="$PP" "$PY" /tmp/hermesbot-voice.py ${remote}`,
      'rm -f /tmp/hermesbot-voice.py',
    ].join('\n'),
    180000,
    bytes,
  );
  if (!result.ok) {
    return {
      ok: false,
      error:
        stderrOf(result) ||
        result.error ||
        'The recording could not be transcribed on the server',
    };
  }
  const answer = lastJsonObject(result.stdout);
  if (!answer) {
    return {
      ok: false,
      error:
        stderrOf(result) ||
        'The server did not answer with a transcription',
    };
  }
  if (!answer.success) {
    return {
      ok: false,
      error: String(answer.error || 'The recording could not be transcribed'),
    };
  }
  const transcript = String(answer.transcript || '').trim();
  if (!transcript) {
    return { ok: false, error: 'Nothing was heard.' };
  }
  return { ok: true, transcript };
});

// The app's own preferences — the models the picker offers, the ones that are
// pinned, the model each bot falls back to — live with the bot that is always
// there: the primary profile. Nothing about them is written on this machine.
const PREFS_PYTHON = `import json
import os
import pathlib
import sys

import yaml

path = pathlib.Path(os.environ.get("HERMES_BOT_PROFILE", ""))
mode = sys.argv[1] if len(sys.argv) > 1 else "read"

data = {}
if path.exists():
    try:
        data = yaml.safe_load(path.read_text()) or {}
    except Exception:
        data = {}
if not isinstance(data, dict):
    data = {}

ui = data.get("ui_meta") if isinstance(data.get("ui_meta"), dict) else {}

if mode == "read":
    # The app was called Grok Bot before: those preferences are read once and
    # carried over, so the rename costs the person nothing.
    prefs = ui.get("hermes-bot")
    if not isinstance(prefs, dict) or not prefs:
        prefs = ui.get("grok-bot") if isinstance(ui.get("grok-bot"), dict) else {}
    print(json.dumps({"ok": True, "prefs": prefs}, separators=(",", ":")))
else:
    # The preferences come down the pipe, so they never pass through a command
    # line.
    try:
        prefs = json.loads(sys.stdin.read() or "{}")
    except Exception:
        prefs = {}
    if not isinstance(prefs, dict):
        prefs = {}
    ui["hermes-bot"] = prefs
    data["ui_meta"] = ui
    tmp = path.with_name(path.name + ".hermesbot-tmp")
    tmp.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    os.replace(tmp, path)
    print(json.dumps({"ok": True}, separators=(",", ":")))
`;

function prefsCommand(script, action, payload) {
  const connection = storedConnection();
  const parts = [
    `printf %s ${shellQuote(script)} | base64 -d > /tmp/hermesbot-prefs.py`,
    `HERMES_BOT_PROFILE="$HOME/.hermes/profile.yaml" python3 /tmp/hermesbot-prefs.py ${action}`,
    'rm -f /tmp/hermesbot-prefs.py',
  ];
  return runHostCommand(connection, parts.join('\n'), 20000, payload);
}

ipcMain.handle('hermes:prefs', async () => {
  const script = Buffer.from(PREFS_PYTHON, 'utf8').toString('base64');
  const result = await prefsCommand(script, 'read');
  if (!result.ok) {
    return {
      ok: false,
      error:
        stderrOf(result) ||
        result.error ||
        'The preferences could not be read from the server',
    };
  }
  const answer = lastJsonObject(result.stdout);
  return { ok: true, prefs: answer?.prefs ?? {} };
});

ipcMain.handle('hermes:prefs:save', async (_event, payload) => {
  const script = Buffer.from(PREFS_PYTHON, 'utf8').toString('base64');
  const result = await prefsCommand(
    script,
    'write',
    Buffer.from(JSON.stringify(payload?.prefs ?? {}), 'utf8'),
  );
  if (!result.ok) {
    return {
      ok: false,
      error:
        stderrOf(result) ||
        result.error ||
        'The preferences could not be saved on the server',
    };
  }
  return { ok: true };
});

// Model inventory for the picker. Hermes answers with one row per provider;
// only the authenticated ones can actually run a turn, so those are the ones
// worth offering, plus whatever is currently configured.
ipcMain.handle('hermes:models', async (_event, payload) => {
  const result = await apiCall('/api/model/options', {
    profile: payload?.profile,
    timeoutMs: 20000,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: apiErrorText(result, 'Could not list the models'),
    };
  }
  const body = result.body || {};
  // The host names its configured model the way its own config does — `auto`
  // with the provider inside the id. The app, the picker and the lock use a
  // pair, so the shorthand is read once, here.
  const current = modelRef(body.provider, body.model);
  const models = [];
  for (const provider of body.providers ?? []) {
    // Only providers that can run a turn: an unconfigured row would fail on
    // send and looks like a choice the app could not keep.
    if (!provider?.authenticated) continue;
    for (const model of provider.models ?? []) {
      const id = typeof model === 'string' ? model : model?.id;
      if (!id) continue;
      models.push({
        model: id,
        provider: provider.slug,
        providerName: provider.name,
        current: id === current.model && provider.slug === current.provider,
      });
    }
  }
  return {
    ok: true,
    current: current.model,
    currentProvider: current.provider,
    models,
  };
});

// Which bots exist is the gateway's answer, not the disk's: a profile
// directory outlives the bot (deleted names leave one behind until cleanup)
// and a profile the gateway has not picked up yet is not one the app can talk
// to. `served_profiles` on the control socket is what Hermes itself shows.
const LIST_PROFILES_PY = `
import json, socket
from pathlib import Path

home = Path.home() / ".hermes"
path = home / "gateway.sock"
pointer = home / "gateway.sock.path"
if not path.exists() and pointer.is_file():
    candidate = Path(pointer.read_text(encoding="utf-8-sig").strip())
    if candidate.exists():
        path = candidate

if not path.exists():
    print(json.dumps({"ok": False, "error": "The Hermes gateway is not running"}))
    raise SystemExit(0)

try:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(4)
    client.connect(str(path))
    client.sendall(b'{"verb": "identify"}\\n')
    answer = b""
    while True:
        chunk = client.recv(65536)
        if not chunk:
            break
        answer += chunk
    client.close()
    payload = json.loads(answer.decode() or "{}")
    served = (payload.get("result") or {}).get("served_profiles")
    if not isinstance(served, list):
        raise ValueError("the gateway did not report its profiles")
    profiles = []
    for raw in served:
        # The gateway names a served profile by its home rather than by a bare
        # string: an entry is the record it publishes, with the home it runs
        # from. The primary profile is the Hermes home itself, which is the
        # bot the app already has and not one of the named ones.
        if isinstance(raw, dict):
            place = str(raw.get("home") or raw.get("profile_id") or "").strip()
            name = "" if place in ("", str(home)) else Path(place).name
        else:
            name = str(raw).strip()
        if not name or name == "default":
            continue
        title = ""
        color = ""
        shape = ""
        # The same ui_meta block the Hermes desktop app reads for the name and
        # colour it paints this bot with.
        try:
            import yaml
            meta = home / "profiles" / name / "profile.yaml"
            data = yaml.safe_load(meta.read_text()) or {}
            bots = (data.get("ui_meta") or {}).get("hermes-bots") or {}
            title = str(bots.get("title") or "")
            color = str(bots.get("color") or "")
            shape = str(bots.get("shape") or "")
        except Exception:
            pass
        profiles.append({"name": name, "title": title, "color": color, "shape": shape})
    # The primary profile is the bot the app always has. It is not a named
    # one: its metadata sits at the root of the Hermes home.
    primary = {"title": "", "color": "", "shape": ""}
    try:
        import yaml
        data = yaml.safe_load((home / "profile.yaml").read_text()) or {}
        bots = (data.get("ui_meta") or {}).get("hermes-bots") or {}
        primary = {
            "title": str(bots.get("title") or ""),
            "color": str(bots.get("color") or ""),
            "shape": str(bots.get("shape") or ""),
        }
    except Exception:
        pass
    print(json.dumps({"ok": True, "profiles": profiles, "primary": primary}))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
`;

// Disk profiles with their bot metadata, tombstones excluded. Warming bots
// live here before the gateway serves them, so the list can union them with
// the served ones instead of hiding them until the next rescan.
const LIST_DISK_PROFILES_PY = `
import json
from pathlib import Path

home = Path.home() / ".hermes"
root = home / "profiles"
deleted = root / ".deleted"
out = []
try:
    if root.is_dir():
        for child in sorted(root.iterdir()):
            if not child.is_dir():
                continue
            name = child.name.strip()
            if not name or name.startswith("."):
                continue
            if (deleted / name).exists():
                continue
            title = ""
            color = ""
            shape = ""
            try:
                import yaml
                data = yaml.safe_load((child / "profile.yaml").read_text()) or {}
                bots = (data.get("ui_meta") or {}).get("hermes-bots") or {}
                title = str(bots.get("title") or "")
                color = str(bots.get("color") or "")
                shape = str(bots.get("shape") or "")
            except Exception:
                pass
            out.append({"name": name, "title": title, "color": color, "shape": shape})
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
    raise SystemExit(0)
print(json.dumps({"ok": True, "profiles": out}))
`;

// Only used when the gateway cannot answer: the profile directories minus the
// tombstoned names, which is the closest offline guess at the bot list.
const LIST_PROFILES_SH = `
root="$HOME/.hermes/profiles"
for dir in "$root"/*; do
  [ -d "$dir" ] || continue
  name=$(basename "$dir")
  case "$name" in .*) continue ;; esac
  [ -e "$root/.deleted/$name" ] && continue
  printf '%s\\n' "$name"
done
`;

function lastJsonObject(text) {
  const lines = String(text ?? '').trim().split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Keep looking: Python warnings can precede the answer.
    }
  }
  return null;
}

function cleanProfiles(values) {
  const seen = new Map();
  for (const value of values ?? []) {
    const raw = typeof value === 'string' ? { name: value } : value ?? {};
    const name = String(raw.name ?? '').trim();
    if (!name || name === 'default') continue;
    if (!PROFILE_NAME_RE.test(name)) continue;
    if (RESERVED_PROFILE_NAMES.has(name)) continue;
    seen.set(name, {
      name,
      title: String(raw.title ?? '').trim(),
      color: String(raw.color ?? '').trim(),
      shape: String(raw.shape ?? '').trim(),
      // A disk-only profile the gateway does not serve yet warms up in the
      // sidebar instead of vanishing until the next rescan.
      ...(raw.served === false ? { served: false } : {}),
    });
  }
  return [...seen.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function cleanPrimary(value) {
  const raw = value ?? {};
  return {
    title: String(raw.title ?? '').trim(),
    color: String(raw.color ?? '').trim(),
    shape: String(raw.shape ?? '').trim(),
  };
}

ipcMain.handle('hermes:profiles', async () => {
  const connection = storedConnection();
  if (connection.mode === 'ssh' && !connection.sshHost) {
    return {
      ok: false,
      error:
        'No host configured — open Settings to say where Hermes runs.',
    };
  }
  const live = await runHostCommand(
    connection,
    `python3 - <<'PY'\n${LIST_PROFILES_PY}PY`,
    20000,
  );
  const answer = lastJsonObject(live.stdout);
  const gatewayOk = live.ok && answer?.ok && Array.isArray(answer.profiles);
  // Disk is always read: a bot just created is on disk before the gateway
  // serves it, and it must stay visible across a restart instead of vanishing
  // until the next rescan.
  const diskLive = await runHostCommand(
    connection,
    `python3 - <<'PY'\n${LIST_DISK_PROFILES_PY}PY`,
    15000,
  );
  const diskAnswer = lastJsonObject(diskLive.stdout);
  const diskProfiles = Array.isArray(diskAnswer?.profiles)
    ? diskAnswer.profiles
    : [];
  if (gatewayOk) {
    const served = new Set(
      (answer.profiles ?? []).map((entry) => String(entry?.name ?? '').trim()),
    );
    const unserved = diskProfiles.filter(
      (entry) => !served.has(String(entry?.name ?? '').trim()),
    ).map((entry) => ({ ...entry, served: false }));
    const profiles = cleanProfiles([
      ...(answer.profiles ?? []),
      ...unserved,
    ]);
    const warming = profiles.filter((entry) => entry.served === false);
    return {
      ok: true,
      source: 'gateway',
      profiles,
      primary: cleanPrimary(answer.primary),
      ...(warming.length
        ? { warning: `${warming.length} bot${warming.length > 1 ? 's' : ''} starting — Hermes is connecting.` }
        : {}),
    };
  }

  const disk = await runHostCommand(connection, LIST_PROFILES_SH, 15000);
  if (!disk.ok) {
    return {
      ok: false,
      error:
        live.error ||
        answer?.error ||
        String(disk.stderr ?? '').trim() ||
        'Could not list the bots',
    };
  }
  return {
    ok: true,
    source: 'disk',
    warning: answer?.error || 'The gateway is not answering, so this list comes from disk.',
    profiles: cleanProfiles(String(disk.stdout ?? '').split('\n')),
    primary: cleanPrimary(answer?.primary),
  };
});

/** A tool's own words as one line: the host sends a string, or an object with text. */
function toolPreview(preview) {
  if (typeof preview === 'string') return preview.trim();
  if (preview && typeof preview.text === 'string') return preview.text.trim();
  return '';
}

function parseSseFrame(frame) {
  let event = 'message';
  const data = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  return { event, data: data.join('\n') };
}

// Turns in flight, so the renderer can abandon one when a new message lands in
// the same conversation.
const chatRequests = new Map();

// One agent turn, streamed. Hermes emits the assistant's text as it is written
// and reports failures (a rejected key, an exhausted quota) as an `error`
// event long before the turn would end, so the app can stop waiting instead of
// sitting on a request that the server keeps retrying.
ipcMain.handle('hermes:chat:send', async (event, payload) => {
  const result = await runChatTurn(event, payload);
  announceTurnEnd(payload, result);
  return result;
});

/**
 * The stream went quiet while the host kept the run. Rather than telling the
 * person the turn died, the app asks the host how that run is doing, and
 * brings the answer back when there is one. A build that takes forty minutes
 * still ends with its result.
 */
async function watchRun(runId, { profile, send, canceled }) {
  send('hermes:chat:watch', { runId });
  const until = Date.now() + WATCH_LIMIT_MS;
  let misses = 0;
  // The question this watch already put on screen, so a poll every five
  // seconds does not redraw it.
  let askedPrompt = '';
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, WATCH_POLL_MS));
    if (canceled()) return { ok: false, canceled: true };
    const result = await apiCall(`/v1/runs/${encodeURIComponent(runId)}`, {
      profile,
      timeoutMs: 15000,
    });
    // A host that stopped answering is not a host that is working: five
    // silent polls in a row and the app says so instead of waiting two hours.
    if (!result.ok) {
      misses += 1;
      if (misses >= WATCH_MISS_LIMIT) {
        return {
          ok: false,
          error: 'The app lost contact with the host while watching this turn.',
        };
      }
      continue;
    }
    misses = 0;
    const run = result.body;
    if (!runFinished(run)) {
      // A turn can sit paused on a question: the run says so on its own status,
      // and a client that only listens to the stream would wait for an answer
      // nobody was asked for.
      const prompt = (run.pending_controls ?? []).find(
        (control) => control?.kind === 'clarify',
      );
      if (prompt && prompt.prompt_id !== askedPrompt) {
        askedPrompt = String(prompt.prompt_id ?? '');
        send('hermes:chat:clarify', { clarify: { ...prompt, run_id: runId } });
      }
      continue;
    }
    return runOutcome(run);
  }
  return {
    ok: false,
    error: 'The bot is still working on this turn - the app stopped watching after two hours.',
  };
}

/**
 * The question a run is holding, read from the run itself.
 *
 * Hermes reports a paused turn as `pending_controls` on `GET /v1/runs/<id>`,
 * which is also what a websocket viewer reads. A streaming client learns the
 * tool started; it learns what to ask by asking the run.
 */
async function readPendingClarify(runId, profile, send) {
  // The prompt is registered as the tool starts, a beat after the frame that
  // says it did: a few tries, a beat apart, is the difference between a card
  // and a turn that waits on nothing.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 400));
    const state = await apiCall(`/v1/runs/${encodeURIComponent(runId)}`, {
      profile: String(profile ?? ''),
      timeoutMs: 15000,
    });
    if (!state?.ok) continue;
    const controls = state.body?.pending_controls;
    if (!Array.isArray(controls)) continue;
    const prompt = controls.find((control) => control?.kind === 'clarify');
    if (!prompt) continue;
    send('hermes:chat:clarify', { clarify: { ...prompt, run_id: runId } });
    return;
  }
}

async function runChatTurn(event, payload) {
  if (!isLive()) await ensureConnected();
  // A bot that was made a moment ago is not served yet: the person is waiting
  // for the answer anyway, so the wait belongs here.
  await awaitWarming(payload?.profile);
  const live = liveTunnelOrError();
  if (live.error) return { ok: false, error: live.error };
  const apiKey = await apiKeyFor(payload?.profile);
  if (!apiKey) return { ok: false, error: 'No API key configured — import it in Settings.' };

  const sessionId = String(payload?.sessionId ?? '').trim();
  const message = String(payload?.message ?? '');
  if (!sessionId) return { ok: false, error: 'No conversation to talk to' };
  if (!message.trim()) return { ok: false, error: 'Empty message' };

  const body = { message };
  if (payload?.model) {
    // One provider and one model id, never the host's `auto` shorthand: the
    // lock compares this pair with what actually ran, and a prefix left in
    // the model id fails a turn that worked.
    const ref = modelRef(payload.provider, payload.model);
    body.model = ref.model;
    if (ref.provider) body.provider = ref.provider;
    // The session row remembers the model of its last turn, and Hermes prefers
    // it over a plain `model` in the body. A lock makes the model the picker
    // shows the one that actually runs, including when it changes mid-thread.
    body.require_model_lock = true;
  } else if (payload?.provider) {
    body.provider = String(payload.provider);
  }
  // Ephemeral per-turn instructions: Hermes appends them to the system prompt
  // and leaves the stored conversation untouched.
  if (payload?.instructions) body.system_message = String(payload.instructions);
  // How hard the model thinks this turn. Absent means the host decides, which
  // is what every turn did before the window offered the choice.
  if (payload?.reasoning) body.model_options = { reasoning: payload.reasoning };

  /** @type {AbortController & { canceled?: boolean, runId?: string, profile?: string }} */
  const controller = new AbortController();
  const requestId = String(payload?.requestId ?? '');
  // What stopping or steering this turn needs: the run it opened on the host,
  // and the profile that run belongs to.
  controller.profile = String(payload?.profile ?? '');
  // A new message in the same thread cancels the previous turn by request id.
  if (requestId) chatRequests.set(requestId, controller);
  const send = (channel, data) => {
    if (event.sender.isDestroyed()) return;
    event.sender.send(channel, { requestId, ...data });
  };
  // Two different waits. A whole turn may legitimately take minutes, and a
  // tool at work — a build, an install, a scan — says nothing while it does
  // it, so the window widens while one runs. Silence is the signal; a turn
  // that keeps painting is not quiet, and is only stopped at the ceiling.
  let silent = false;
  let toolRunning = false;
  // A held approval is not silence. The turn is paused on the host until the
  // person answers, so the clock must not kill it while the card is up.
  let awaitingApproval = false;
  let activeTool = '';
  // The run the host opened for this turn: what the app watches when the
  // stream goes quiet but the work goes on.
  let runId = '';
  const hardStop = setTimeout(() => controller.abort(), TURN_LIMIT_MS);
  let silenceTimer = null;
  const armSilence = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (awaitingApproval) return armSilence();
      silent = true;
      controller.abort();
    }, silenceWindow({ toolRunning }));
  };
  armSilence();

  let text = '';
  let failure = '';
  // The terminal status Hermes sends with the last frame of the turn: what
  // the turn settled to, and why when it did not finish.
  let runStatus = '';
  let runReason = '';

  try {
    const response = await fetch(
      apiUrl(live.baseUrl, payload?.profile, `/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      const raw = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      return {
        ok: false,
        error: apiErrorText({ status: response.status, body: parsed, text: raw }, `HTTP ${response.status}`),
      };
    }

    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let split = buffer.indexOf('\n\n');
      while (split !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf('\n\n');
        if (!frame.trim() || frame.startsWith(':')) continue;

        const { event: name, data } = parseSseFrame(frame);
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch {
          parsed = null;
        }

        if (name === 'assistant.delta' && parsed?.delta) {
          awaitingApproval = false;
          text += parsed.delta;
          send('hermes:chat:delta', { text: parsed.delta });
        } else if (name === 'tool.started' && parsed?.tool_name) {
          awaitingApproval = false;
          toolRunning = true;
          activeTool = parsed.tool_name;
          // The host names the tool and says what it is doing with it, in the
          // same frame: the command, the file, the query. Dropping the second
          // half leaves the window saying "a tool" about everything.
          send('hermes:chat:tool', {
            tool: parsed.tool_name,
            detail: toolPreview(parsed.preview),
          });
          // A question does not ride the stream as its own frame on every
          // host: the run reports it as a pending control, and the status of
          // the run is where a streaming client reads it. The tool starting is
          // the moment to ask.
          if (activeTool === 'clarify' && runId) {
            void readPendingClarify(runId, payload?.profile, send);
          }
        } else if (
          name === 'tool.completed' ||
          name === 'tool.failed'
        ) {
          toolRunning = false;
          activeTool = '';
        } else if (name === 'tool.progress') {
          // What the model is thinking while it thinks it: the host folds the
          // reasoning channel into a progress frame named `_thinking`, and this
          // is the only place a window can see it.
          const thought = parsed?.tool_name === '_thinking' ? parsed?.delta : '';
          if (thought) send('hermes:chat:reasoning', { delta: String(thought) });
        } else if (name === 'assistant.commentary' && parsed?.text) {
          // A line the model writes beside its tool calls: its own event, never
          // folded into the answer, and never part of the stored message.
          send('hermes:chat:commentary', { text: String(parsed.text) });
        } else if (name === 'approval.request') {
          // The turn is paused until this is answered: the window draws the
          // command and posts the choice back against the run it names.
          awaitingApproval = true;
          send('hermes:chat:approval', { approval: parsed });
        } else if (name === 'approval.settled') {
          // Answered here, or timed out on the host: the card is stale either
          // way, and the next turn's answer must not be read as this one's.
          awaitingApproval = false;
          send('hermes:chat:approval-settled', {
            approvalId: String(parsed?.request_id ?? ''),
          });
        } else if (name === 'clarify.request') {
          // A question the host is holding the turn on. The card belongs to the
          // thread that asked, exactly like an approval.
          send('hermes:chat:clarify', { clarify: parsed });
        } else if (name === 'clarify.settled') {
          // Answered here, or given up on the host: the card is stale either way.
          send('hermes:chat:clarify-settled', {
            clarifyId: String(parsed?.prompt_id ?? ''),
          });
        } else if (name === 'run.started') {
          runId = String(parsed?.run_id ?? '');
          // The handle a steer needs: the renderer only knows its request id.
          controller.runId = runId;
        } else if (name === 'assistant.completed') {
          const final = parsed?.message?.content ?? parsed?.text ?? parsed?.content;
          if (typeof final === 'string' && !text) text = final;
        } else if (name === 'error') {
          failure = parsed?.message || 'The bot stopped before answering';
        } else if (name === 'run.completed' || name === 'run.failed' || name === 'run.cancelled') {
          runStatus = name.slice('run.'.length);
          runReason = String(parsed?.turn_exit_reason ?? '');
        } else if (name === 'done') {
          return settleStreamTurn({
            text,
            status: runStatus,
            reason: runReason,
            failure,
          });
        }

        // Keepalives are not progress; anything else restarts the clock — and
        // a running tool restarts it on the longer one.
        armSilence();
      }
    }

    // A stream that closed without its last frame still said what it had.
    return settleStreamTurn({
      text,
      status: runStatus,
      reason: runReason,
      failure,
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      if (controller.canceled) return { ok: false, canceled: true };
      // The stream went quiet but the host may well be working: a turn that
      // runs a tool for half an hour is not a turn that died. Watch the run
      // instead of apologising for it.
      if (silent && runId) {
        // The listening ceiling was about the stream; watching has its own.
        clearTimeout(hardStop);
        return await watchRun(runId, {
          profile: payload?.profile,
          send,
          canceled: () => Boolean(controller.canceled),
        });
      }
      return settleStreamTurn({
        text,
        status: 'failed',
        failure: silent
          ? quietNotice({ tool: activeTool, quietMs: silenceWindow({ toolRunning }) })
          : 'the turn ran past its ceiling of twenty minutes',
      });
    }
    return { ok: false, error: error.message };
  } finally {
    clearTimeout(hardStop);
    clearTimeout(silenceTimer);
    chatRequests.delete(requestId);
  }
}

// A turn that ends while the window is not in front is easy to miss: a build
// that ran for minutes, an answer that arrived after the person looked away.
// The app says so the way the system does, and a click brings the conversation
// back - the thread id travels with the turn so the click knows where to go.
function announceTurnEnd(payload, result) {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  const view = {
    supported: Notification.isSupported(),
    focused: win.isFocused(),
    minimized: win.isMinimized(),
  };
  if (!shouldAnnounce(result, view)) return;
  const name = String(payload?.botName ?? '').trim() || 'Hermes Bot';
  const notification = new Notification({
    title: name,
    body: notificationBody(result.text),
  });
  notification.on('click', () => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send('hermes:notification:open', {
      threadId: String(payload?.threadId ?? ''),
    });
  });
  if (process.env.HERMES_BOT_DEBUG) {
    console.log('[notify] asked for', name, {
      focused: view.focused,
      minimized: view.minimized,
    });
    notification.on('show', () => console.log('[notify] shown'));
  }
  notification.show();
}

// Abandon a turn: the renderer has a newer message for the same conversation,
// or the person pressed Stop. Dropping the stream is only half of it - the
// host keeps the run until it is told, and a run nobody listens to still
// writes into the session and still burns tokens. So: stop the run too.
ipcMain.handle('hermes:chat:cancel', async (_event, requestId) => {
  const controller = chatRequests.get(String(requestId ?? ''));
  if (!controller) return { ok: false };
  controller.canceled = true;
  controller.abort();
  const runId = String(controller.runId ?? '');
  if (!runId) return { ok: true, stopped: false };
  const result = await apiCall(`/v1/runs/${encodeURIComponent(runId)}/stop`, {
    method: 'POST',
    profile: controller.profile,
    timeoutMs: 10000,
  });
  return { ok: true, stopped: result.ok };
});

// Copying a line: the page cannot reach the clipboard by itself (it is served
// from the app, not from a page with a clipboard grant), so the window asks the
// process that owns one.
ipcMain.handle('hermes:copy', (_event, text) => {
  const value = String(text ?? '');
  if (!value) return { ok: false };
  clipboard.writeText(value);
  return { ok: true };
});

// A message typed while the turn is still running joins that turn instead of
// killing it: Hermes carries the text into the run at its next tool boundary,
// and the answer keeps coming to the window that asked for it. A run that has
// already ended refuses, and the renderer falls back to starting the next turn.
ipcMain.handle('hermes:chat:steer', async (_event, payload) => {
  const requestId = String(payload?.requestId ?? '');
  const text = String(payload?.text ?? '').trim();
  if (!text) return { ok: false, error: 'Nothing to add' };
  const controller = chatRequests.get(requestId);
  const runId = String(controller?.runId ?? '').trim();
  if (!runId) return { ok: false, error: 'No turn to add this to' };
  const answer = await apiCall(`/v1/runs/${encodeURIComponent(runId)}/steer`, {
    method: 'POST',
    body: { input: text },
    profile: String(controller?.profile ?? ''),
    timeoutMs: 20000,
  });
  if (!answer.ok) {
    return { ok: false, error: apiErrorText(answer, 'The turn did not take that.') };
  }
  return { ok: true };
});

// The answer to a question a bot is holding. The run is paused until this
// lands, so a failure is said in the card rather than swallowed.
ipcMain.handle('hermes:chat:clarify', async (_event, payload) => {
  const runId = String(payload?.runId ?? '').trim();
  const promptId = String(payload?.promptId ?? '').trim();
  const answerText = String(payload?.answer ?? '').trim();
  if (!runId) return { ok: false, error: 'No run to answer' };
  if (!promptId) return { ok: false, error: 'No question to answer' };
  if (!answerText) return { ok: false, error: 'An empty answer is not an answer' };
  // The authority path refuses a body with any other key set, so the
  // generation only rides along when the event actually carried one.
  const body = { request_id: promptId, answer: answerText };
  const generation = payload?.executionGeneration;
  if (Number.isInteger(generation)) body.execution_generation = generation;
  const answer = await apiCall(
    `/v1/runs/${encodeURIComponent(runId)}/clarify`,
    {
      method: 'POST',
      body,
      profile: String(payload?.profile ?? ''),
      timeoutMs: 20000,
    },
  );
  if (!answer.ok) {
    return {
      ok: false,
      error: apiErrorText(answer, 'The host did not take that answer.'),
    };
  }
  return { ok: true };
});

// The answer to a command a bot is holding. Hermes keeps the run paused until
// this lands, so a failure is said in the card rather than swallowed: the
// person can try again without the turn dying behind their back.
ipcMain.handle('hermes:chat:approve', async (_event, payload) => {
  const runId = String(payload?.runId ?? '').trim();
  const choice = String(payload?.choice ?? '').trim();
  if (!runId) return { ok: false, error: 'No run to answer' };
  if (!['once', 'session', 'always', 'deny'].includes(choice)) {
    return { ok: false, error: 'Unknown answer' };
  }
  // The request inside the run: the authority path matches it against the
  // prompt it is holding, and takes the generation the prompt was fenced with.
  const approvalId = String(payload?.approvalId ?? '').trim();
  const body = { request_id: approvalId, choice };
  // The authority path refuses a body with any other key set, so the
  // generation only rides along when the event actually carried one.
  const generation = payload?.executionGeneration;
  if (Number.isInteger(generation)) body.execution_generation = generation;
  const answer = await apiCall(
    `/v1/runs/${encodeURIComponent(runId)}/approval`,
    {
      method: 'POST',
      body,
      profile: String(payload?.profile ?? ''),
      timeoutMs: 20000,
    },
  );
  if (!answer.ok) {
    return {
      ok: false,
      error: apiErrorText(answer, 'The host did not take that answer.'),
    };
  }
  return { ok: true };
});



// ------------------------------------------------------------------ bots

// A bot IS a Hermes profile. These names are reserved by Hermes itself
// (hermes_constants.PROFILE_ID_RE + hermes_cli.profiles._RESERVED_NAMES), so we
// refuse them early instead of surfacing a confusing remote failure.
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED_PROFILE_NAMES = new Set([
  'hermes',
  'default',
  'test',
  'tmp',
  'root',
  'sudo',
]);

function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

// Colours travel into the profile's bot metadata, so they must be something a
// browser can paint — nothing else reaches the remote python that writes it.
const BOT_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|hsl\(\s*\d{1,3}(?:\.\d+)?\s+\d{1,3}%\s+\d{1,3}%\s*\))$/;

function sanitizeBotColor(value) {
  const color = String(value ?? '').trim();
  return BOT_COLOR_RE.test(color) ? color : '';
}

// Writes the bot's title and colour into its profile metadata, the same file
// and the same keys the Hermes desktop app reads, so both apps draw the bot
// identically. Atomic replace: a half-written profile would confuse Hermes.
const META_PYTHON = `import os
import pathlib
import sys

import yaml

path = pathlib.Path(sys.argv[1])
title = sys.argv[2].strip()
color = sys.argv[3].strip()
description = sys.argv[4].strip() if len(sys.argv) > 4 else ""
shape = sys.argv[5].strip() if len(sys.argv) > 5 else ""

data = {}
if path.exists():
    try:
        data = yaml.safe_load(path.read_text()) or {}
    except Exception:
        data = {}
if not isinstance(data, dict):
    data = {}

if description:
    data["description"] = description
    data["description_auto"] = False

ui = data.get("ui_meta") if isinstance(data.get("ui_meta"), dict) else {}
bots = ui.get("hermes-bots") if isinstance(ui.get("hermes-bots"), dict) else {}
if title:
    bots["title"] = title
if color:
    bots["color"] = color
if shape:
    bots["shape"] = shape
ui["hermes-bots"] = bots
data["ui_meta"] = ui

tmp = path.with_name(path.name + ".hermesbot-tmp")
tmp.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
os.replace(tmp, path)
`;

// Reading a profile's bot metadata back, compact JSON so it can ride one line
// of the job log. Prints "" fields when nothing is stored.
const READ_META_PYTHON = `import json
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
data = {}
try:
    import yaml
    data = yaml.safe_load(path.read_text()) or {}
except Exception:
    data = {}

bots = {}
if isinstance(data, dict) and isinstance(data.get("ui_meta"), dict):
    bots = data["ui_meta"].get("hermes-bots") or {}
if not isinstance(bots, dict):
    bots = {}

print(json.dumps({"title": bots.get("title") or "", "color": bots.get("color") or ""}, separators=(",", ":")))
`;

// Opening a bot that already exists: read what Hermes shows for it, and only
// write the title/colour when they actually change, so the colour someone
// picked in Hermes is never overwritten by a guess. One process, one round
// trip — this is the difference between 8 seconds and one.
const ADOPT_BOT_META_PYTHON = `import json
import os
import pathlib
import sys

import yaml

path = pathlib.Path(os.environ.get("HERMES_BOT_PROFILE", ""))
title = sys.argv[1].strip()
color = sys.argv[2].strip()

data = {}
if path.exists():
    try:
        data = yaml.safe_load(path.read_text()) or {}
    except Exception:
        data = {}
if not isinstance(data, dict):
    data = {}

ui = data.get("ui_meta") if isinstance(data.get("ui_meta"), dict) else {}
bots = ui.get("hermes-bots") if isinstance(ui.get("hermes-bots"), dict) else {}
now_title = str(bots.get("title") or "")
now_color = str(bots.get("color") or "")

changed = False
if title and title != now_title:
    bots["title"] = title
    now_title = title
    changed = True
if color and color != now_color:
    bots["color"] = color
    now_color = color
    changed = True

if changed:
    ui["hermes-bots"] = bots
    data["ui_meta"] = ui
    tmp = path.with_name(path.name + ".hermesbot-tmp")
    tmp.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    os.replace(tmp, path)

print(json.dumps({"title": now_title, "color": now_color}, separators=(",", ":")))
`;

// A bot IS a Hermes profile: a directory under ~/.hermes/profiles carrying the
// files that make it one. Hermes lists any directory with a config.yaml,
// profile.yaml, .env or SOUL.md in it, but listing is not serving: the gateway
// answers /p/<name>/ only for the profiles it holds adapters for, so a profile
// written to disk behind its back answers "Unknown or unconfigured profile"
// until the next rescan (30 s) — or forever, when the name carries a tombstone
// from an earlier delete, which makes Hermes treat the directory as dead.
//
// `hermes profile create` builds that properly but costs ~9 s of work per bot
// (config migration, wrapper alias, bookkeeping), and cloning the primary
// profile adds 52 MB of skills copied file by file: that is the minute and a
// half people were waiting. Laying the profile out directly takes ~90 ms, and
// the skills arrive as HARD LINKS — same bytes, no second copy, nothing extra
// on disk. Real copies remain the fallback for another filesystem.
//
// The tree is built in a staging sibling and published with one rename, so the
// profile scanner can never adopt a half-built bot. Messaging tokens and the
// primary's server key stay behind: a bot account belongs to one profile, and
// each bot mints a key of its own (the gateway resolves it per profile, never
// through another profile's env).
const CREATE_BOT_SCRIPT = `set -u

ROOT="$HOME/.hermes"
NAME="$1"
TITLE="$2"
DESC="$3"
COLOR="$4"
SHAPE="$5"
P="$ROOT/profiles/$NAME"
STAGING="$ROOT/profiles/.$NAME.staging-hermesbot"

# Reusing a deleted bot's name is normal, but Hermes keeps a tombstone at
# profiles/.deleted/<name> and skips every profile carrying one — the bot would
# exist and never be served. Creating the bot revives the name.
rm -f "$ROOT/profiles/.deleted/$NAME"

# Already there: nothing to build, and the caller adopts it as it stands.
if [ -e "$P" ]; then
  echo "EXISTS"
  exit 0
fi

rm -rf "$STAGING"
cleanup() { rm -rf "$STAGING"; }
trap cleanup EXIT

mkdir -p "$STAGING/memories" "$STAGING/sessions" "$STAGING/skills" \
  "$STAGING/skins" "$STAGING/logs" "$STAGING/plans" "$STAGING/workspace" \
  "$STAGING/cron" "$STAGING/home"

if [ -f "$ROOT/config.yaml" ]; then cp -f "$ROOT/config.yaml" "$STAGING/config.yaml"; fi
if [ -f "$ROOT/SOUL.md" ]; then cp -f "$ROOT/SOUL.md" "$STAGING/SOUL.md"; fi

# The copied soul opens with the primary agent's identity ("You are Hermes").
# A bot answering "I am Hermes" to "who are you?" is the wrong agent wearing
# the right name, so the first line is rewritten before the profile is published.
python3 - "$STAGING/SOUL.md" "$TITLE" "$NAME" <<'PY'
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
if path.is_file():
    name = (sys.argv[2] or "").strip() or (sys.argv[3] or "").strip()
    text = path.read_text(encoding="utf-8")
    if name and "You are Hermes" in text:
        path.write_text(text.replace("You are Hermes", "You are " + name, 1), encoding="utf-8")
PY
for F in memories/MEMORY.md memories/USER.md; do
  if [ -f "$ROOT/$F" ]; then cp -f "$ROOT/$F" "$STAGING/$F"; fi
done

if [ -f "$ROOT/.env" ]; then
  grep -v -E '^(API_SERVER_KEY|GATEWAY_ALLOW_ALL_USERS|GATEWAY_ALLOWED_USERS|GATEWAY_RELAY_[A-Z_]*|TELEGRAM_[A-Z_]*|DISCORD_[A-Z_]*|SLACK_[A-Z_]*|WHATSAPP_[A-Z_]*|SIGNAL_[A-Z_]*|IMESSAGE_[A-Z_]*|MATRIX_[A-Z_]*|TEAMS_[A-Z_]*|WECOM_[A-Z_]*|QQ_[A-Z_]*|SMS_[A-Z_]*)[A-Z_]*=' "$ROOT/.env" > "$STAGING/.env" || true
fi
printf '\\nAPI_SERVER_KEY=%s\\n' "$(openssl rand -hex 32)" >> "$STAGING/.env"
chmod 600 "$STAGING/.env"

if [ -d "$ROOT/skills" ]; then
  rm -rf "$STAGING/skills"
  cp -al "$ROOT/skills" "$STAGING/skills" 2>/dev/null || cp -a "$ROOT/skills" "$STAGING/skills" 2>/dev/null || true
fi

python3 - "$STAGING/profile.yaml" "$TITLE" "$COLOR" "$DESC" "$SHAPE" <<'PY'
${META_PYTHON}PY

mv "$STAGING" "$P"
trap - EXIT

# Ask the gateway to hot-serve the new profile so the first message does not
# 404 while the 30 s rescan waits; bounded to 3 s and silent on failure, since
# the bot already exists either way.
python3 - "$ROOT" "$NAME" <<'PY' >/dev/null 2>&1 || true
import sys
from pathlib import Path

root = Path(sys.argv[1])
sys.path.insert(0, str(root / "hermes-agent"))
try:
    from gateway.control_socket import request_serve_profile_hot
    try:
        request_serve_profile_hot(root, sys.argv[2], timeout=3.0)
    except TypeError:
        request_serve_profile_hot(root, sys.argv[2])
except Exception:
    pass
PY

META=$(python3 - "$P/profile.yaml" <<'PY'
${READ_META_PYTHON}PY
)
echo "OK $NAME $META"
`;

// Asking the gateway to serve a profile, on its own. The build asks once,
// with the profile's creation; the gateway may not have been able to serve it
// then — the profile it reads is written a moment before. The ask is cheap
// (a python that answers in a tenth of a second) and it is worth asking
// again: a bot that is served now does not wait for the next rescan.
const SERVE_PROFILE_SCRIPT = `set -u

ROOT="$HOME/.hermes"
NAME="$1"

python3 - "$ROOT" "$NAME" <<'PY'
import sys
from pathlib import Path

root = Path(sys.argv[1])
sys.path.insert(0, str(root / "hermes-agent"))
try:
    from gateway.control_socket import request_serve_profile_hot
    try:
        request_serve_profile_hot(root, sys.argv[2], timeout=3.0)
    except TypeError:
        request_serve_profile_hot(root, sys.argv[2])
except Exception:
    pass
PY
`;

// The ask, as a command on the machine that runs Hermes.
function serveProfileCommand(name) {
  const encoded = Buffer.from(SERVE_PROFILE_SCRIPT, 'utf8').toString('base64');
  const remoteScript = `/tmp/hermesbot-serve-${name}.sh`;
  return [
    'set -u',
    `printf %s ${shellQuote(encoded)} | base64 -d > ${remoteScript}`,
    `bash ${remoteScript} ${shellQuote(name)}`,
    `rm -f ${remoteScript}`,
  ].join('\n');
}

// "OK <name> <metadata json>" from the script above.
function parseCreateOutcome(line) {  const rest = line.slice(3).trim();
  const split = rest.indexOf(' ');
  const created = split === -1 ? rest : rest.slice(0, split);
  const rawMeta = split === -1 ? '' : rest.slice(split + 1).trim();
  let meta = { title: '', color: '' };
  if (rawMeta) {
    try {
      const parsed = JSON.parse(rawMeta);
      meta = {
        title: String(parsed.title || ''),
        color: String(parsed.color || ''),
      };
    } catch {
      meta = { title: '', color: '' };
    }
  }
  return { created, meta };
}

// A bot that was made is on the host, but the gateway does not serve a
// profile the moment it is written: Hermes holds its adapters and takes a
// new profile at its next rescan (30 s). The gateway can be asked to serve it
// sooner, and that ask is bounded to 3 s.
//
// So the person, clicking a colour, waited for a question nobody could
// answer faster — and the app said the bot had failed while it was only
// warming up. The wait is taken out of the click: the bot is made, the app
// remembers that it is not served yet, and the waiting happens in the
// background. Anything that asks for the bot waits for it where the person is
// already waiting for an answer.
const warmingBots = new Map();

// The window is told when a bot is served, or when it is not: the page that
// made it has something to say about it.
function tellWindows(name, served) {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send('hermes:bot:ready', { name, served });
  }
}

// One question, asked once: is the gateway serving this profile yet?
async function botServed(name) {
  const probe = await apiCall('/api/sessions', {
    profile: name,
    timeoutMs: 3000,
    waitForWarming: false,
  });
  return probe.ok;
}

// The waiting, in the background: the profile is asked for until the gateway
// answers, or until the rescan has certainly happened. A link that dropped is
// opened again — the throttle of `ensureConnected` is for an app that is
// idling, not for a bot that is being born.
function startWarming(name, timeoutMs = 60000) {
  const already = warmingBots.get(name);
  if (already) return already;
  const promise = (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isLive() && !manualDisconnect) {
        lastConnectAttempt = Date.now();
        await connectNow().catch(() => undefined);
      }
      // The gateway is asked again: the build asked once, and the gateway may
      // not have been able to serve a profile that was written a moment ago.
      await runHostCommand(storedConnection(), serveProfileCommand(name), 10000).catch(
        () => undefined,
      );
      const probe = await apiCall('/api/sessions', {
        profile: name,
        timeoutMs: 4000,
        waitForWarming: false,
      });
      if (probe.ok) return true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return false;
  })();
  warmingBots.set(name, { promise });
  promise.then((served) => {
    warmingBots.delete(name);
    tellWindows(name, served);
  });
  return promise;
}

ipcMain.handle('hermes:bot:create', async (_event, payload) => {
  const connection = storedConnection();
  if (!isLive()) {
    // A person asking for a bot is asking for the link: the throttle that
    // keeps an idle app from reconnecting every few seconds is not for them.
    if (!manualDisconnect) {
      lastConnectAttempt = Date.now();
      await connectNow().catch(() => undefined);
    }
  }
  if (!isLive()) {
    return {
      ok: false,
      error: 'Not connected to Hermes — connect in Settings, then create the bot.',
    };
  }
  const name = String(payload?.name ?? '').trim().toLowerCase();
  const title = String(payload?.title ?? '').trim();
  const description = String(payload?.description ?? '').trim();
  const color = sanitizeBotColor(payload?.color);
  const shape = String(payload?.shape ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .slice(0, 24);

  if (!PROFILE_NAME_RE.test(name)) {
    return {
      ok: false,
      error:
        'A bot name becomes a Hermes profile id: lowercase letters, digits, dashes or underscores only.',
    };
  }
  if (RESERVED_PROFILE_NAMES.has(name)) {
    return {
      ok: false,
      error: `"${name}" is reserved by Hermes — pick another name.`,
    };
  }

  // A bot that is already there is not a failure: the earlier attempt may have
  // finished on the server while the app was closed, so hand it back instead of
  // dead-ending on "already exists". The build script answers EXISTS for that,
  // so both cases cost the same single round trip.
  const encoded = Buffer.from(CREATE_BOT_SCRIPT, 'utf8').toString('base64');
  const remoteScript = `/tmp/hermesbot-create-${name}.sh`;
  const command = [
    'set -u',
    `printf %s ${shellQuote(encoded)} | base64 -d > ${remoteScript}`,
    `bash ${remoteScript} ${shellQuote(name)} ${shellQuote(title)} ${shellQuote(description)} ${shellQuote(color)} ${shellQuote(shape)}`,
    `rm -f ${remoteScript}`,
  ].join('\n');

  const result = await runHostCommand(connection, command, 60000);
  const line =
    result.stdout
      .split('\n')
      .map((entry) => entry.trim())
      .find(
        (entry) =>
          entry.startsWith('OK ') ||
          entry.startsWith('EXISTS') ||
          entry.startsWith('ERR '),
      ) || '';

  if (line.startsWith('OK ')) {
    const { created, meta } = parseCreateOutcome(line);
    const profile = created || name;
    // The build mints a fresh API_SERVER_KEY: drop any key cached for this name.
    profileKeys.delete(profile);
    // The bot is on the host: it is made. Whether the gateway serves it yet is
    // another question, and one nobody has to wait for here — the profile is
    // served at Hermes' next rescan, or at once if the gateway can be asked.
    // The app asks in the background and says which of the two it is.
    const served = await botServed(profile);
    if (!served) startWarming(profile);
    return {
      ok: true,
      name: profile,
      title: meta.title || title || name,
      color: meta.color,
      served,
    };
  }

  if (line.startsWith('EXISTS')) {
    // The colour Hermes already shows wins. We only write one when the person
    // picked it here, so opening a bot never repaints it behind their back.
    const adopter = Buffer.from(ADOPT_BOT_META_PYTHON, 'utf8').toString('base64');
    const adopted = await runHostCommand(
      connection,
      [
        `printf %s ${shellQuote(adopter)} | base64 -d > /tmp/hermesbot-adopt-${name}.py`,
        `HERMES_BOT_PROFILE="$HOME/.hermes/profiles/${name}/profile.yaml" python3 /tmp/hermesbot-adopt-${name}.py ${shellQuote(title)} ${shellQuote(color)}`,
        `rm -f /tmp/hermesbot-adopt-${name}.py`,
      ].join('\n'),
    );
    let before = { title: '', color: '' };
    try {
      const parsed = JSON.parse(adopted.stdout.trim().split('\n').pop() || '{}');
      before = {
        title: String(parsed.title || ''),
        color: String(parsed.color || ''),
      };
    } catch {
      before = { title: '', color: '' };
    }
    // A bot that was already there is served the same way a new one is: the
    // gateway may still be holding its adapters for it.
    const served = await botServed(name);
    if (!served) startWarming(name);
    return {
      ok: true,
      name,
      title: before.title || title || name,
      color: before.color,
      exists: true,
      served,
    };
  }

  if (line.startsWith('ERR ')) {
    // One line, always: a python traceback belongs in the log, not in a dialog.
    return {
      ok: false,
      error: line.slice(4).trim().slice(0, 240) || 'Could not create the bot',
    };
  }

  return {
    ok: false,
    error:
      result.error ||
      stderrOf(result) ||
      `Could not create the bot on ${connection.sshHost}`,
  };
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 420,
    minHeight: 520,
    show: false,
    backgroundColor: '#1b1b1d',
    title: 'Hermes Bot',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  // The dictation needs the microphone, and only the dictation asks for it.
  // Everything else the window could ask for is denied. The microphone is
  // 'media': Electron 44 has no 'audioCapture' permission, so a clause on
  // that word could never be true.
  win.webContents.session.setPermissionRequestHandler(
    (_webContents, permission, callback) => {
      callback(permission === 'media');
    },
  );
  win.webContents.session.setPermissionCheckHandler(
    (_webContents, permission) => permission === 'media',
  );

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (isDev) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]),
  );
}

function shutdown() {
  stopTunnel();
  for (const flow of mcpFlows.values()) {
    if (flow.child) flow.child.kill('SIGTERM');
    stopForward(flow);
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    shutdown();
    app.quit();
  });
}

app.on('will-quit', shutdown);

app.whenReady().then(() => {
  protocol.handle('hermes-ui', (request) =>
    serveDashboard(dashboardStore, request.url),
  );
  reapOrphanTunnel();
  buildMenu();
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'));
  }
  createWindow();
  // A window shown on a host that is not there (`VITE_DEMO=1`) has no reason
  // to open a tunnel to the host that is: the renderer answers itself.
  const demo = process.env.VITE_DEMO === '1';
  if (!demo && storedConnection().autoConnect && storedApiKey()) {
    connectNow().catch(() => undefined);
  }
  // The update test presses the button itself: it asks the launch to leave
  // the looking for the update to that hand alone.
  if (!process.argv.includes('--no-update-on-launch')) updater.checkInBackground();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('before-quit', stopTunnel);

// The new version waits for the app to close: quitting is the moment the
// update takes over.
app.on('before-quit', () => {
  updater.installOnQuit();
});

app.on('window-all-closed', () => {
  stopTunnel();
  if (process.platform !== 'darwin') app.quit();
});
