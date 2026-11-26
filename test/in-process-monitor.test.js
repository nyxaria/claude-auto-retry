// The monitor runs inside the launcher's own node process (one node per session, not two),
// and SIGUSR2 releases the pane: the in-process monitor stops and clears its status file so
// an updater or exclude-self can arm a fresh monitor, or none.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMonitor } from '../src/monitor.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { releaseOnSignal, settleWithin } from '../src/launcher.js';

const IDLE = '❯ \n';
const quietLogger = { info: async () => {}, warn: async () => {}, error: async () => {} };

function harness({ alive = () => true, capture = async () => IDLE } = {}) {
  const statusDir = mkdtempSync(join(tmpdir(), 'car-inproc-'));
  const captures = [];
  const adapter = {
    capturePane: async (...a) => { captures.push(a); return capture(); },
    sendKeys: async () => {}, sendKey: async () => {}, getPaneCommand: async () => 'node',
    isClaudeForeground: async () => true, readEvent: async () => null, clearEvent: async () => {},
  };
  const options = {
    inProcess: true, statusDir, adapter, isAlive: alive, logger: quietLogger,
    config: { ...DEFAULT_CONFIG, pollIntervalSeconds: 0.01 },
  };
  return { statusDir, captures, options, statusFiles: () => readdirSync(statusDir).filter(f => f.endsWith('.json')) };
}

const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 5));
  }
};

describe('in-process monitor', () => {
  it('stamps the status file with the pid of the process that monitors', async () => {
    const h = harness();
    const monitor = await startMonitor('%7', 4242, h.options);
    await until(() => h.statusFiles().length === 1);
    const status = JSON.parse(readFileSync(join(h.statusDir, h.statusFiles()[0]), 'utf-8'));
    assert.equal(status.monitorPid, process.pid);
    await monitor.release();
  });

  it('writes its status file before the first tick finishes, so reconcile sees the pane covered at once', async () => {
    const h = harness({ capture: () => new Promise(() => {}) });  // the first tick never returns
    const monitor = await startMonitor('%7', 4242, h.options);
    assert.equal(h.statusFiles().length, 1);
    const status = JSON.parse(readFileSync(join(h.statusDir, h.statusFiles()[0]), 'utf-8'));
    assert.equal(status.monitorPid, process.pid);
    assert.equal(status.status, 'monitoring');
    monitor.release();  // never settles: the tick in flight is stuck
  });

  it('installs no signal handlers of its own: the launcher owns SIGINT/SIGTERM', async () => {
    const before = ['SIGINT', 'SIGTERM', 'SIGUSR2'].map(s => process.listenerCount(s));
    const monitor = await startMonitor('%7', 4242, harness().options);
    assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGUSR2'].map(s => process.listenerCount(s)), before);
    await monitor.release();
  });

  it('stops without exiting the process once claude is gone, clearing its status', async () => {
    let alive = true;
    const h = harness({ alive: () => alive });
    const monitor = await startMonitor('%7', 4242, h.options);
    await until(() => h.statusFiles().length === 1);
    alive = false;
    assert.equal(await monitor.stopped, 'exit');
    assert.deepEqual(h.statusFiles(), []);
  });

  it('release stops the ticks and clears the status file', async () => {
    const h = harness();
    const monitor = await startMonitor('%7', 4242, h.options);
    await until(() => h.captures.length >= 2);
    await monitor.release();
    assert.equal(await monitor.stopped, 'released');
    const seen = h.captures.length;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(h.captures.length, seen, 'no tick after release');
    assert.deepEqual(h.statusFiles(), []);
  });

  it('a tick in flight at release never rewrites the status file afterwards', async () => {
    let unblock;
    let block = false;
    const h = harness({ capture: () => (block ? new Promise(r => { unblock = () => r(IDLE); }) : IDLE) });
    const monitor = await startMonitor('%7', 4242, h.options);
    await until(() => h.statusFiles().length === 1);
    block = true;
    await until(() => !!unblock);
    const released = monitor.release();
    unblock();
    await released;
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(h.statusFiles(), []);
  });

  it('gives up after repeated tick errors without exiting the process', async () => {
    const h = harness({ capture: async () => { throw new Error('no pane'); } });
    const monitor = await startMonitor('%7', 4242, h.options);
    assert.equal(await monitor.stopped, 'errors');
  });
});

describe('releaseOnSignal', () => {
  it('SIGUSR2 releases the monitor, once', async () => {
    const proc = new EventEmitter();
    let releases = 0;
    releaseOnSignal(Promise.resolve({ release: async () => { releases++; } }), proc);
    proc.emit('SIGUSR2');
    proc.emit('SIGUSR2');
    await new Promise(r => setImmediate(r));
    assert.equal(releases, 1);
  });

  it('a SIGUSR2 before the monitor has started still releases it, and never kills the launcher', async () => {
    const proc = new EventEmitter();
    let resolveStart;
    let released = false;
    const release = releaseOnSignal(new Promise(r => { resolveStart = r; }), proc);
    assert.equal(proc.listenerCount('SIGUSR2'), 1, 'handler installed before the monitor starts');
    proc.emit('SIGUSR2');
    resolveStart({ release: async () => { released = true; } });
    await release();
    assert.equal(released, true);
  });

  it('a monitor that failed to start leaves the launcher running', async () => {
    const proc = new EventEmitter();
    const release = releaseOnSignal(Promise.reject(new Error('config unreadable')), proc);
    proc.emit('SIGUSR2');
    await release();
  });
});

describe('settleWithin', () => {
  it('resolves with the promise when it settles in time', async () => {
    assert.equal(await settleWithin(Promise.resolve('done'), 1000), 'done');
  });

  it('gives up on a promise that hangs (a tmux call that never returns at claude\'s exit)', async () => {
    const t = Date.now();
    assert.equal(await settleWithin(new Promise(() => {}), 30), undefined);
    assert.ok(Date.now() - t < 1000);
  });

  it('swallows a rejection', async () => {
    assert.equal(await settleWithin(Promise.reject(new Error('x')), 1000), undefined);
  });
});
