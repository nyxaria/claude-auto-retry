import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync, chmodSync, writeFileSync, readFileSync, unlinkSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { getCurrentPane, buildSetWindowOptionArgs } from './tmux.js';
import { isRateLimited } from './patterns.js';
import { parseResetTime, calculateWaitMs } from './time-parser.js';
import { loadConfig, pickMarginSeconds } from './config.js';
import { createAccountReader, ACCOUNT_SETTLE_MS } from './account.js';
import { startMonitor } from './monitor.js';

const __filename = fileURLToPath(import.meta.url);

function findClaudeBinary() {
  try {
    return execFileSync('which', ['claude'], { encoding: 'utf-8' }).trim();
  } catch {
    return 'claude';
  }
}

function isPrintMode(args) {
  return args.includes('-p') || args.includes('--print');
}

// Optional launch wrapper. Set CLAUDE_AUTO_RETRY_LAUNCH_WRAPPER to a prefix command
// (e.g. "caffeinate -i" on macOS to keep the machine awake, or "nice", "chrt …") and it is
// prepended to the claude invocation: `<wrapper> <claudeBin> <args…>`. Generic — not tied to
// any one OS; unset/blank spawns claude directly (unchanged default). (#47)
export function resolveLaunchCommand(claudeBin, args, env = process.env) {
  const wrapper = (env.CLAUDE_AUTO_RETRY_LAUNCH_WRAPPER || '').trim();
  if (!wrapper) return { cmd: claudeBin, cmdArgs: args };
  const toks = wrapper.split(/\s+/);
  return { cmd: toks[0], cmdArgs: [...toks.slice(1), claudeBin, ...args] };
}

function shellEscape(s) {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// --- Env snapshot file (#68) ---
// The environment must cross into the tmux pane WITHOUT riding any argv. The previous
// `new-session -e KEY=VALUE` forwarding put every exported secret into the argv of the
// invocation that (often) STARTS the tmux server — and the server keeps that argv in
// /proc/<pid>/cmdline, world-readable (0444), for its entire multi-day lifetime. The
// < 3.2 inline-`export` branch had the same exposure through the pane command string.
// Instead: serialize the env to a 0600 JSON file in a 0700 dir, put only the PATH of
// that file on the command line, and have the inner launcher load it into process.env
// (Node round-trips names a POSIX `source` can't — BASH_FUNC_name%% exported functions,
// Windows `ProgramFiles(x86)` — which also removes the #58 class entirely: no env name
// ever reaches tmux's argv parser again) and unlink it. TMUX* never crosses: the inner
// pane's own server identity/pane id must win.
const ENV_SNAPSHOT_DIR = join(homedir(), '.claude-auto-retry', 'tmp');

export function writeEnvSnapshot(env = process.env, dir = ENV_SNAPSHOT_DIR) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);   // pre-existing dir may have been created looser
  const snap = {};
  for (const [k, v] of Object.entries(env)) {
    if (v == null) continue;
    if (k.startsWith('TMUX')) continue;
    if (k === 'CLAUDE_AUTO_RETRY_ENV_FILE') continue;
    snap[k] = v;
  }
  const path = join(dir, `env-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  writeFileSync(path, JSON.stringify(snap), { mode: 0o600 });
  return path;
}

// A failed snapshot write (unwritable / read-only / over-quota $HOME — NFS-mounted HPC
// homes especially) must not kill the launch, but it must not degrade SILENTLY either:
// on a pre-existing tmux server the pane then runs with the server's stale startup env,
// and a rotated API key or fresh proxy var quietly never reaches claude (PR #72 review).
export function writeEnvSnapshotSafe(env = process.env, dir = ENV_SNAPSHOT_DIR,
  warn = (msg) => process.stderr.write(msg)) {
  try { return writeEnvSnapshot(env, dir); }
  catch (err) {
    warn(`[claude-auto-retry] Warning: could not write env snapshot (${err.message}); `
      + 'the pane will run with the tmux server\'s environment, which may be stale or incomplete.\n');
    return null;
  }
}

export function applyEnvSnapshot(target, snap) {
  for (const [k, v] of Object.entries(snap)) {
    if (k.startsWith('TMUX')) continue;              // pane identity belongs to the inner session
    if (k === 'CLAUDE_AUTO_RETRY_ENV_FILE') continue;
    target[k] = v;
  }
}

// Inner-launcher side: load the snapshot the outer launcher wrote, then remove it from
// disk and from the env unconditionally — a corrupt snapshot must degrade to the pane's
// own (server) environment, never linger on disk or leak the pointer to claude's children.
export function consumeEnvSnapshot(env = process.env) {
  const path = env.CLAUDE_AUTO_RETRY_ENV_FILE;
  if (!path) return false;
  delete env.CLAUDE_AUTO_RETRY_ENV_FILE;
  let applied = false;
  try {
    applyEnvSnapshot(env, JSON.parse(readFileSync(path, 'utf-8')));
    applied = true;
  } catch { /* missing/corrupt snapshot → run with the pane env */ }
  try { unlinkSync(path); } catch { /* already gone */ }
  return applied;
}

// Crash resilience: a snapshot is normally unlinked within seconds by the inner launcher;
// one that survives means the session never started (or died pre-consume). Sweep those on
// the next launch so failed launches can't strand secrets files.
export function sweepStaleEnvSnapshots(dir = ENV_SNAPSHOT_DIR, maxAgeMs = 24 * 3600_000) {
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const f of readdirSync(dir)) {
      if (!/^env-.*\.json$/.test(f)) continue;
      const p = join(dir, f);
      try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch { /* raced */ }
    }
  } catch { /* dir absent */ }
}

// After the tmux session's own claude-auto-retry process exits, keep the pane ONLY when
// something went wrong: a non-zero launcher exit falls through to the user's login shell
// so the crash scrollback survives, while a clean exit lets the pane command end — tmux
// then reaps the session itself. The old unconditional `; exec $SHELL` tail meant NOTHING
// ever destroyed a session (nothing in the package calls kill-session), leaking every
// session for the host's uptime (#69: 66 sessions / 16.4 GB in 3 days).
// CLAUDE_AUTO_RETRY_KEEP_SHELL=1 restores the old always-keep tail. The user's actual
// login shell (env.SHELL) is used rather than hardcoded bash — tmux's default-shell is
// bypassed for panes started with an explicit command.
// `node` is spelled as the launching process.execPath: with no env forwarded via tmux, a
// pre-existing server's stale PATH must not decide whether the launcher can start.
export function launchCwd() {
  try { return process.cwd(); } catch { return null; }
}

// The command cds to the launching cwd itself: tmux 3.8 runs the pane in the SERVER's cwd
// and ignores new-session -c when that cwd is unreadable (a server started from a shell
// left in another user's home by `su`), and claude then exits with EACCES.
export function buildTmuxInnerCmd(launcherPath, args, env = process.env, envFilePath = null, cwd = launchCwd()) {
  const cd = cwd ? `cd ${shellEscape(cwd)}; ` : '';
  const escapedLauncher = shellEscape(launcherPath);
  const escapedArgs = args.map(a => shellEscape(a)).join(' ');
  const shell = env.SHELL || 'bash';
  const envPtr = envFilePath ? `CLAUDE_AUTO_RETRY_ENV_FILE=${shellEscape(envFilePath)} ` : '';
  const launch = `${cd}${envPtr}CLAUDE_AUTO_RETRY_ACTIVE=1 CLAUDE_AUTO_RETRY_NO_SUSPEND=1 ${shellEscape(process.execPath)} ${escapedLauncher} ${escapedArgs}`;
  if (env.CLAUDE_AUTO_RETRY_KEEP_SHELL) {
    return `${launch}; exec ${shellEscape(shell)}`;
  }
  return `${launch}; rc=$?; [ "$rc" -ne 0 ] && exec ${shellEscape(shell)}; exit "$rc"`;
}

// Claude Code reads ctrl+z itself (its tty is in raw mode, so `stty susp undef` never
// applies), then drops raw mode, leaves the alt screen and SIGTSTPs its whole process
// group, redrawing only on SIGCONT. The launcher is in that group, so with
// CLAUDE_AUTO_RETRY_NO_SUSPEND set it catches the SIGTSTP (which also keeps the launcher
// itself running) and continues the group at once: ctrl+z becomes a redraw. The session
// we create always sets it (buildTmuxInnerCmd): its pane command has no job control, so
// nothing could `fg` claude, and its group is orphaned, so the kernel discards the stop
// and claude sat waiting for a SIGCONT that never came — a dead pane.
export function installNoSuspend(env = process.env, proc = process) {
  if (!env.CLAUDE_AUTO_RETRY_NO_SUSPEND) return false;
  proc.on('SIGTSTP', () => {
    try { proc.kill(0, 'SIGCONT'); } catch {}
  });
  return true;
}

async function launchInteractive(args) {
  const claudeBin = findClaudeBinary();
  const pane = getCurrentPane();
  installNoSuspend();

  // CLAUDE_AUTO_RETRY_PANE is inherited by claude's child processes — notably the
  // StopFailure hook, which writes a pane-keyed event marker the monitor consumes.
  const { cmd, cmdArgs } = resolveLaunchCommand(claudeBin, args);
  const claude = spawn(cmd, cmdArgs, {
    stdio: 'inherit',
    env: { ...process.env, CLAUDE_AUTO_RETRY_ACTIVE: '1', ...(pane ? { CLAUDE_AUTO_RETRY_PANE: pane } : {}) },
  });

  // Check spawn succeeded before using PID
  if (claude.pid == null) {
    claude.on('error', (err) => {
      process.stderr.write(`[claude-auto-retry] Failed to start claude: ${err.message}\n`);
    });
    return new Promise((resolve) => {
      claude.on('exit', (code) => resolve(code ?? 1));
      claude.on('error', () => resolve(1));
    });
  }

  // Forward SIGWINCH for terminal resize
  process.on('SIGWINCH', () => {
    try { claude.kill('SIGWINCH'); } catch {}
  });

  // The monitor runs here, in the launcher's own process: a second node process per
  // session (the old detached fork) cost ~40 MiB of node baseline for nothing it needs
  // a process for. SIGUSR2 releases the pane (releaseOnSignal).
  const exited = new Promise((resolve) => claude.on('exit', (code) => resolve(code ?? 1)));
  const releaseMonitor = pane
    ? releaseOnSignal(startMonitor(pane, claude.pid, { inProcess: true }))
    : async () => {};

  // Forward signals to Claude
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try { claude.kill(sig); } catch {}
    });
  }

  const code = await exited;
  // claude is gone: stop the monitor and clear its status file, but never hold the
  // launcher (and its pane) open on a tick stuck in a tmux or ps call.
  await settleWithin(releaseMonitor(), MONITOR_RELEASE_MS);
  return code;
}

const MONITOR_RELEASE_MS = 3000;

// `promise`'s value if it settles within `ms`, else undefined; never rejects.
export function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([Promise.resolve(promise).catch(() => undefined), timeout])
    .finally(() => clearTimeout(timer));
}

// SIGUSR2 releases the pane: the in-process monitor stops and clears its status file, so
// an updater can arm a fresh monitor on the code now on disk (`node monitor.js <pane>
// <pid>`, as reconcile does) without touching claude, or exclude-self can leave the pane
// unmonitored. The handler goes in before the monitor has finished starting, since
// SIGUSR2's default action would kill the launcher and with it the session's pane. A
// monitor that fails to start leaves claude running unmonitored, never the launcher dead.
// Returns the release, idempotent, for the caller's own use on claude's exit.
export function releaseOnSignal(monitorStarting, proc = process) {
  const monitor = Promise.resolve(monitorStarting).catch(() => null);
  let releasing = null;
  const release = () => {
    if (!releasing) releasing = monitor.then((m) => m?.release()).catch(() => {});
    return releasing;
  };
  proc.on('SIGUSR2', () => { release(); });
  return release;
}

// Read stdin to EOF, but resolve with an empty buffer if NO data has arrived within
// graceMs (claude's own "no stdin data received in 3s, proceeding without it"). Once the
// first byte arrives the grace no longer applies — a real piped prompt delivers promptly
// and then EOFs.
export function readStdinWithGrace(stream, graceMs) {
  return new Promise((resolve) => {
    const parts = [];
    let received = false;
    const finish = () => { clearTimeout(timer); resolve(Buffer.concat(parts)); };
    const timer = setTimeout(() => {
      if (!received) {
        stream.pause();
        process.stderr.write('[claude-auto-retry] no stdin data received in 3s, proceeding without it\n');
        resolve(Buffer.alloc(0));
      }
    }, graceMs);
    stream.on('data', (c) => { received = true; parts.push(c); });
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

// Resolves once `data` has been handed to the OS (or the write failed, e.g. EPIPE).
export function writeFlushed(stream, data) {
  return new Promise((resolve) => stream.write(data, () => resolve()));
}

// How often a print-mode wait looks at the signed-in account. The read is one stat unless
// the file changed, and the waits it shortens run for hours.
export const ACCOUNT_POLL_MS = 5_000;

// Sleep out a print-mode limit wait, ending early if the machine moves to another account.
// The limit belonged to `limitedAccount` (the one signed in when the attempt started), and
// every retry is a fresh claude process that reads the credential anew, so once an account
// switcher (claude-swap, a manual /login) has moved off it there is nothing left to wait for.
// The change must hold for ACCOUNT_SETTLE_MS first, as in the interactive monitor: a switch
// rewrites .claude.json and the credential separately, and one switched back counts for
// nothing. An unreadable account (file mid-write, logged out) changes nothing; with no
// account known at launch (API key) this is a plain sleep. Resolves 'switched' or 'reset'.
export async function waitForResetOrSwitch(waitMs, limitedAccount, {
  readAccount = () => null,
  pollMs = ACCOUNT_POLL_MS,
  settleMs = ACCOUNT_SETTLE_MS,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const end = now() + waitMs;
  let other = null, since = 0;
  while (now() < end) {
    await sleep(Math.min(pollMs, end - now()));
    const account = limitedAccount ? readAccount() : null;
    if (!account) continue;
    if (account === limitedAccount) { other = null; continue; }
    if (account !== other) { other = account; since = now(); }
    if (now() - since >= settleMs) return 'switched';
  }
  return 'reset';
}

async function launchPrintMode(args) {
  const claudeBin = findClaudeBinary();
  const config = await loadConfig();
  const readAccount = createAccountReader();
  let retries = 0;

  // A piped prompt (`cat doc.md | claude -p`) is read to EOF by the FIRST attempt when
  // stdin is inherited — a retry would then run claude with an empty prompt and silently
  // produce a wrong answer. Buffer piped stdin once and re-feed it to every attempt.
  // A TTY stdin stays inherited (nothing to replay; claude reads the terminal directly).
  // Mirroring claude's own behavior, give up after a short no-data grace instead of
  // reading to EOF unconditionally: `ssh host claude -p '…'` and CI harnesses hold stdin
  // open without ever writing, and an unconditional read hangs forever ahead of claude
  // (which would have proceeded after ITS 3s grace).
  let stdinBuf = null;
  if (!process.stdin.isTTY) {
    stdinBuf = await readStdinWithGrace(process.stdin, 3000);
  }

  // eslint-disable-next-line no-constant-condition
  while (true) {
    // Whose limit a banner from this attempt is: the account signed in as it starts.
    const startAccount = readAccount();
    const result = await new Promise((resolve) => {
      const chunks = [];
      const errChunks = [];
      const claude = spawn(claudeBin, args, {
        stdio: [stdinBuf ? 'pipe' : 'inherit', 'pipe', 'pipe'],
        env: { ...process.env, CLAUDE_AUTO_RETRY_ACTIVE: '1' },
      });
      if (stdinBuf) {
        claude.stdin.on('error', () => {});   // EPIPE if claude exits without reading
        claude.stdin.end(stdinBuf);
      }

      claude.stdout.on('data', (d) => chunks.push(d));
      claude.stderr.on('data', (d) => errChunks.push(d));
      claude.on('error', (err) => {
        resolve({ code: 1, stdout: '', stderr: err.message });
      });
      // 'close', not 'exit': 'exit' can fire while claude's stdout pipe still holds
      // unread output, which would then be lost.
      claude.on('close', (code) => {
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(chunks).toString(),
          stderr: Buffer.concat(errChunks).toString(),
        });
      });
    });

    const combined = result.stdout + result.stderr;

    if (!isRateLimited(combined, config.customPatterns)) {
      // Clean exit — write buffered output, and wait until it is flushed: the caller
      // ends with process.exit(), which drops pending pipe writes (64 KiB survive).
      await Promise.all([
        writeFlushed(process.stdout, result.stdout),
        writeFlushed(process.stderr, result.stderr),
      ]);
      return result.code;
    }

    // Rate limited — discard buffer, wait and retry
    retries++;
    if (retries > config.maxRetries) {
      process.stderr.write(`[claude-auto-retry] Max retries (${config.maxRetries}) reached.\n`);
      return 1;
    }

    const parsed = parseResetTime(combined);
    const waitMs = calculateWaitMs(parsed, pickMarginSeconds(config), config.fallbackWaitHours);

    process.stderr.write(`[claude-auto-retry] Rate limited. Waiting ${Math.round(waitMs / 1000)}s before retry ${retries}/${config.maxRetries}...\n`);
    if (await waitForResetOrSwitch(waitMs, startAccount, { readAccount }) === 'switched') {
      process.stderr.write(`[claude-auto-retry] Signed-in account changed during the wait; retrying now (retry ${retries}/${config.maxRetries})\n`);
    }
  }
}

// --- Naming the auto-created tmux session ---
// A generated `claude-retry-<pid>-<ms>` name is unique but opaque: after a few launches
// `tmux ls` is a wall of timestamps with nothing to say which checkout each one belongs
// to, so re-attaching means guessing. `--tmux-session <name>` names one launch;
// CLAUDE_AUTO_RETRY_SESSION_NAME names every launch from a shell (direnv, per-project).
// The flag is CONSUMED by the launcher — it is ours, not claude's, and claude would
// reject it as an unknown option.
export const SESSION_NAME_FLAG = '--tmux-session';
export const SESSION_NAME_ENV = 'CLAUDE_AUTO_RETRY_SESSION_NAME';

export function defaultSessionName(pid = process.pid, now = Date.now()) {
  return `claude-retry-${pid}-${now}`;
}

// tmux reserves '.' and ':' as target separators and silently rewrites them to '_' as it
// creates the session (verified on 3.5a). Normalize up front so the name we hold IS the
// name tmux made — otherwise every later `-t <name>` misses the session we just created.
// Control characters are rejected rather than rewritten: tmux accepts them, but the
// resulting session name can't be typed back at `tmux attach -t`.
export function normalizeSessionName(raw) {
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error('tmux session name is empty');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`tmux session name contains a control character: ${JSON.stringify(trimmed)}`);
  }
  const name = trimmed.replace(/[.:]/g, '_');
  return { name, changed: name !== trimmed };
}

// Pull our flag out of the argv bound for claude. `--tmux-session name` and
// `--tmux-session=name` are both accepted, the last one wins, and the env var is the
// fallback. Returns the surviving argv as `rest`.
export function extractSessionName(args, env = process.env) {
  const rest = [];
  let raw = null;
  let fromFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === SESSION_NAME_FLAG) {
      if (i + 1 >= args.length) {
        throw new Error(`${SESSION_NAME_FLAG} requires a value (e.g. ${SESSION_NAME_FLAG} api)`);
      }
      raw = args[++i];
      fromFlag = true;
    } else if (a.startsWith(`${SESSION_NAME_FLAG}=`)) {
      raw = a.slice(SESSION_NAME_FLAG.length + 1);
      fromFlag = true;
    } else {
      rest.push(a);
    }
  }
  if (!fromFlag) {
    raw = (env[SESSION_NAME_ENV] || '').trim();
    if (!raw) return { name: null, changed: false, fromFlag: false, rest };
  }
  const { name, changed } = normalizeSessionName(raw);
  return { name, changed, fromFlag, rest };
}

// A chosen name can be a prefix of another session's ("api" vs "api-worker"), and tmux
// matches targets by prefix by default — it would attach to the wrong session. The '='
// prefix forces an exact-name match.
export function buildAttachSessionArgs(name) {
  return ['attach-session', '-t', `=${name}`];
}

export function buildFirstWindowTarget(name) {
  return `=${name}:0`;
}

// tmux refuses a second session under an existing name. Generated names never collided;
// a chosen one is the obvious way to trip, so it earns a message that says what to do
// next instead of a raw tmux error. Permanent, so retryTransientServerError must not
// treat it as transient — it doesn't: the two patterns are disjoint.
export function isDuplicateSessionError(err) {
  const text = [err?.message, err?.stderr].filter(Boolean).map(String).join('\n');
  return /duplicate session/.test(text);
}

export function duplicateSessionMessage(name) {
  return `[claude-auto-retry] A tmux session named '${name}' already exists.\n`
    + `  Attach to it:   tmux attach -t '=${name}'\n`
    + `  Or name a new one:   claude ${SESSION_NAME_FLAG} ${name}-2\n`;
}

// The name only means anything when this launch is the one creating a session. Inside an
// existing session, or in -p mode, there is nothing to name — say so for the per-launch
// flag, but stay quiet for the env var, which is ambient and would warn at every prompt.
export function sessionNameIgnoredWarning(mode, fromFlag) {
  if (!fromFlag || mode === 'tmux-session') return null;
  const why = mode === 'print'
    ? 'print mode (-p) runs claude directly, without a tmux session'
    : 'this launch reuses the tmux session you are already in';
  return `[claude-auto-retry] ${SESSION_NAME_FLAG} ignored: ${why}.\n`;
}

// Session creation carries NO environment: the env crosses via the snapshot file (#68),
// which also makes the tmux version irrelevant here — `-e` (3.2+) and the inline-export
// fallback (< 3.2) are both gone, and with them the whole class of "tmux rejects this
// env NAME" launch failures (#58). A server started fresh by this invocation still
// inherits the full launching env the normal Unix way (execFileSync passes process.env),
// so the pane's fallback shell keeps working; a pre-existing server's stale env only
// ever reaches that fallback shell, never claude itself.
//
// The session starts at a fixed size: one nobody attaches to keeps it, so Claude Code always
// lays out the same screen the monitor reads. An attaching client still resizes it.
export const SESSION_WIDTH = 118;
export const SESSION_HEIGHT = 32;
//
// The session starts in the launching cwd (-c). Without it tmux 3.8 uses the SERVER's cwd,
// so a server first started from an unreadable dir (e.g. a shell left there by `su`) made
// every later claude refuse to start with EACCES, wherever it was launched from.
export function buildNewSessionArgs(sessionName, innerCmd, cwd = launchCwd()) {
  return ['new-session', '-d', '-s', sessionName, ...(cwd ? ['-c', cwd] : []),
    '-x', String(SESSION_WIDTH), '-y', String(SESSION_HEIGHT), innerCmd];
}

// Session reaping (#69) means the tmux server now exits when the last claude session
// ends (exit-empty defaults on). A `new-session` landing while that server is tearing
// down — socket still on disk, server draining its event loop — connects, sees EOF
// mid-handshake, and fails with "server exited unexpectedly" ("lost server" is the
// same condition surfaced later). Both are momentary: the next attempt finds the
// socket gone/stale and cold-starts a fresh server. Anything else (duplicate session,
// ENOENT, bad option) is a real failure and must not be retried.
export function isTransientTmuxServerError(err) {
  const text = [err?.message, err?.stderr].filter(Boolean).map(String).join('\n');
  return /server exited unexpectedly|lost server/.test(text);
}

export async function retryTransientServerError(fn, {
  attempts = 3,
  delayMs = 250,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  for (let i = 1; ; i++) {
    try { return fn(); }
    catch (err) {
      if (i >= attempts || !isTransientTmuxServerError(err)) throw err;
      await sleep(delayMs);
    }
  }
}

async function createTmuxSession(args, sessionName = defaultSessionName()) {
  const launcherPath = __filename;

  sweepStaleEnvSnapshots();
  const envFile = writeEnvSnapshotSafe(process.env);

  const innerCmd = buildTmuxInnerCmd(launcherPath, args, process.env, envFile);

  try {
    // stderr: 'pipe' (not the default parent mirror) so a retried transient attempt
    // doesn't print "server exited unexpectedly" on a launch that then succeeds; on
    // real failure Node folds the captured stderr into err.message, printed below.
    await retryTransientServerError(() =>
      execFileSync('tmux', buildNewSessionArgs(sessionName, innerCmd), { stdio: ['pipe', 'pipe', 'pipe'] }));

    // Best-effort: enable mouse mode (scroll, copy-mode, pane/window click) and
    // vi-style copy-mode keys on the session's first window. Requires tmux >= 2.1;
    // wrapped so an older tmux that rejects these options doesn't fail the whole
    // session creation.
    try {
      const win = buildFirstWindowTarget(sessionName);
      execFileSync('tmux', buildSetWindowOptionArgs(win, 'mouse', 'on'));
      execFileSync('tmux', buildSetWindowOptionArgs(win, 'mode-keys', 'vi'));
    } catch { /* old tmux without these options — skip silently */ }

    // Attach to the session
    const attachResult = spawn('tmux', buildAttachSessionArgs(sessionName), {
      stdio: 'inherit',
    });

    return new Promise((resolve) => {
      attachResult.on('exit', (code) => resolve(code ?? 0));
      attachResult.on('error', () => resolve(1));
    });
  } catch (err) {
    // The inner launcher never ran, so nothing will consume the snapshot — remove it now
    // rather than leaving a secrets file for the 24h sweep.
    if (envFile) { try { unlinkSync(envFile); } catch { /* already gone */ } }
    if (isDuplicateSessionError(err)) {
      process.stderr.write(duplicateSessionMessage(sessionName));
      return 1;
    }
    process.stderr.write(`[claude-auto-retry] Failed to create tmux session: ${err.message}\n`);
    return 1;
  }
}

// CLAUDE_AUTO_RETRY_NO_TMUX=1 skips tmux session creation for users already inside a
// non-tmux multiplexer (Zellij, screen): without it every launch minted a fresh nested
// tmux session (#69). Explicit opt-out rather than auto-detection — the nested session
// is what the monitor drives, so skipping it trades auto-retry away, and that trade is
// the user's to make.
export function chooseLaunchMode(args, env = process.env) {
  if (isPrintMode(args)) return 'print';
  if (env.TMUX || env.CLAUDE_AUTO_RETRY_NO_TMUX) return 'interactive';
  return 'tmux-session';
}

// Main — only when executed directly (`node launcher.js …`), never when imported for its
// exported helpers (e.g. resolveLaunchCommand under test).
const isDirectRun = process.argv[1]?.endsWith('launcher.js');
if (isDirectRun) {
  // Inside the pane: adopt the launching shell's environment before anything reads it
  // (config load, claude spawn, monitor fork all inherit from here) — including
  // CLAUDE_AUTO_RETRY_SESSION_NAME, which extractSessionName reads next.
  consumeEnvSnapshot(process.env);

  let named;
  try {
    named = extractSessionName(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[claude-auto-retry] ${err.message}\n`);
    process.exit(2);
  }
  const args = named.rest;   // our flag stripped; everything else belongs to claude

  const mode = chooseLaunchMode(args);
  const ignored = sessionNameIgnoredWarning(mode, named.fromFlag);
  if (ignored) process.stderr.write(ignored);
  if (named.changed && mode === 'tmux-session') {
    process.stderr.write(`[claude-auto-retry] tmux reserves '.' and ':' in session names; `
      + `using '${named.name}'.\n`);
  }

  let exitCode;
  if (mode === 'print') {
    exitCode = await launchPrintMode(args);
  } else if (mode === 'interactive') {
    exitCode = await launchInteractive(args);
  } else {
    exitCode = await createTmuxSession(args, named.name || defaultSessionName());
  }

  process.exit(exitCode);
}
