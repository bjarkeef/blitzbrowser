import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Message, Tunnel } from '@blitzbrowser/tunnel';
import { TimezoneService } from 'src/services/timezone.service';
import { BrowserInstance } from './browser-instance.component';
import { killProcessTree, listDescendants } from './process-tree.util';

jest.mock('fs/promises', () => ({ mkdir: jest.fn(async () => undefined), rm: jest.fn(async () => undefined) }));
jest.setTimeout(40_000);

// A killed process can linger as a zombie until its new parent collects it.
const alive = (pid: number) => { try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('killProcessTree', () => {
  it('kills children in another process group too', async () => {
    const root = spawn('sh', ['-c', 'setsid sh -c "trap : TERM; while :; do sleep 1; done" & wait'], { stdio: 'ignore' });
    await sleep(300);
    const children = listDescendants(root.pid);
    expect(children.length).toBeGreaterThan(0);
    killProcessTree(root.pid);
    await sleep(200);
    expect([...children, root.pid].filter(alive)).toEqual([]);
  });
});

// A stand-in for tini on the PATH: the "browser" never opens its DevTools port and ignores SIGTERM.
describe('BrowserInstance', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-'));
  const pid_file = path.join(bin, 'pid');
  const original_path = process.env.PATH;
  let timezone: () => unknown;

  beforeAll(() => {
    fs.writeFileSync(path.join(bin, 'tini'), `#!/bin/sh\necho $$ > ${pid_file}\ntrap : TERM\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${original_path}`;
  });
  afterAll(() => { process.env.PATH = original_path; fs.rmSync(bin, { recursive: true }); });
  beforeEach(() => { fs.rmSync(pid_file, { force: true }); timezone = () => 'UTC'; });

  function start() {
    const module_ref = { get: (type: unknown) => type === TimezoneService ? { getDefaultTimezone: () => timezone() } : { status: {} } };
    const instance = new BrowserInstance('test-instance', module_ref as never);
    const tunnel = new Tunnel();
    const terminated = new Promise(res => instance.once('terminated', () => res(Date.now())));
    instance.connectTunnel(tunnel);
    tunnel.receiveMessage(Message.of(BrowserInstance.EVENT_CHANNEL_ID, JSON.stringify({ type: 'CONNECTION_OPTIONS', options: { vnc_enabled: false, browser_executable_path: '/chrome' } })));
    return { instance, tunnel, terminated };
  }

  it('kills a browser that ignores SIGTERM, and gives its slot back', async () => {
    const { instance, terminated, tunnel } = start();
    await sleep(500);
    const pid = Number(fs.readFileSync(pid_file, 'utf8'));
    expect(alive(pid)).toBe(true);
    void instance.close();
    await terminated;
    await sleep(100);
    expect(alive(pid)).toBe(false);
    expect(tunnel.closed).toBe(true);
  });

  it('launches nothing when it was closed while preparing', async () => {
    let finish: (v: string) => void;
    timezone = () => new Promise(res => { finish = res; });
    const { instance, terminated } = start();
    await sleep(100);
    void instance.close();
    await terminated;
    finish('UTC');
    await sleep(500);
    expect(fs.existsSync(pid_file)).toBe(false);
  });

  it('closes by itself when Chrome never opens its DevTools port', async () => {
    const { terminated, tunnel } = start();
    await terminated;
    expect(tunnel.closed).toBe(true);
  });
});
