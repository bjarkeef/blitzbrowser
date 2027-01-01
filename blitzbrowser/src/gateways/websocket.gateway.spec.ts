import { EventEmitter } from 'events';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AddressInfo } from 'net';
import { WebSocket } from 'ws';

// The browser itself isn't under test here: this stands in for it.
const launched: { tunnel: unknown; close: () => void }[] = [];

jest.mock('src/components/browser-instance.component', () => ({
  BrowserInstance: class extends EventEmitter {
    static CDP_CHANNEL_ID = 2;
    static EVENT_CHANNEL_ID = 3;
    created_at = new Date().toISOString();
    idle_ms = 0;
    in_use = false;
    status = {};
    constructor(readonly id: string) { super(); }
    connectTunnel(tunnel: EventEmitter) {
      this.in_use = true;
      launched.push({ tunnel, close: () => this.close() });
      tunnel.on('closed', () => this.close());
    }
    close() { this.emit('terminated'); }
  },
}));

jest.mock('src/services/browser-version.service', () => ({ BrowserVersionService: class {} }));

process.env.API_KEY = 'right-key';
process.env.MAX_BROWSER_INSTANCES = '1';

/* eslint-disable import/first */
import { CDPWebSocketGateway, findRefusedOption } from './cdp.gateway';
import { VNCWebSocketGateway } from './vnc.gateway';
import { WebSocketGateway } from './websocket.gateway';
import { BrowserInstanceWebSocketGateway } from './browser-instance.gateway';
import { ApiKeyGuard } from 'src/guards/api-key.guard';
import { BrowserPoolService } from 'src/services/browser-pool.service';
import { BrowserVersionService } from 'src/services/browser-version.service';
import { safeClose } from './websocket.util';

describe('WebSocketGateway', () => {
  let app: INestApplication;
  let pool: BrowserPoolService;
  let port: number;
  const versions = { isValidVersion: jest.fn(async () => true), isVersionInstalled: async () => true, getExecutablePath: () => '/chrome' };
  const clients: WebSocket[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        WebSocketGateway, CDPWebSocketGateway, VNCWebSocketGateway, BrowserInstanceWebSocketGateway, BrowserPoolService,
        ApiKeyGuard, { provide: BrowserVersionService, useValue: versions },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
    pool = app.get(BrowserPoolService);
  });

  afterEach(async () => {
    clients.splice(0).forEach(c => c.terminate());
    await until(() => pool.nb_browser_instances_alive === 0);
    launched.length = 0;
  });

  afterAll(async () => {
    // Closing the app starts the pool's shutdown, which ends the process.
    const exited = new Promise<void>(res => jest.spyOn(process, 'exit').mockImplementation((() => res()) as never));
    await app.close();
    await exited;
  });

  function connect(path: string, key = 'right-key') {
    const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: key ? { 'x-api-key': key } : {} });
    clients.push(client);
    const closed = new Promise<{ code: number; reason: string }>(res => client.on('close', (code, reason) => res({ code, reason: reason.toString() })));
    const opened = new Promise<void>((res, rej) => { client.on('open', () => res()); client.on('error', rej); });
    opened.catch(() => undefined);
    return { client, closed, opened };
  }

  it.each(['', 'wrong-key'])('answers 401 without opening a WebSocket for the key "%s"', async (key) => {
    await expect(connect('/', key).opened).rejects.toThrow('401');
    expect(pool.nb_browser_instances_alive).toBe(0);
  });

  it('takes the key from the header or the URL', async () => {
    await connect('/browser-instances').opened;
    await connect('/browser-instances?apiKey=right-key', '').opened;
  });

  it.each([
    ['/nope', 4004], ['/browser-instances/x/vnc', 4004],
    ['/?proxyUrl=not-a-url', 4002], ['/?userDataId=../x', 4002], ['/?browserVersion=116', 4002],
  ])('closes %s with %i and keeps running', async (path, code) => {
    expect((await connect(path).closed).code).toBe(code);
    await connect('/').opened;
    await until(() => launched.length === 1);
  });

  it('tells a client nothing about an internal error', async () => {
    versions.isValidVersion.mockResolvedValueOnce(true);
    jest.spyOn(pool, 'createBrowserInstance').mockImplementationOnce(() => { throw new Error('secret path /x'.repeat(50)); });
    expect(await connect('/').closed).toEqual({ code: 4000, reason: 'Internal error.' });
  });

  it('gives no browser to a client that left while waiting for one', async () => {
    await connect('/').opened;
    await until(() => launched.length === 1);
    const waiting = connect('/');
    await waiting.opened;
    await new Promise(r => setTimeout(r, 150));
    waiting.client.terminate();
    await waiting.closed;
    await new Promise(r => setTimeout(r, 50));
    launched[0]!.close();
    await new Promise(r => setTimeout(r, 300));
    expect(launched).toHaveLength(1);
    expect(pool.nb_browser_instances_alive).toBe(0);
  });

  it('closes a connection whose message is over the limit', async () => {
    const { client, opened, closed } = connect('/');
    await opened;
    client.send(Buffer.alloc(32 * 1024 * 1024 + 1));
    expect((await closed).code).toBe(1009);
  });
});

describe('findRefusedOption', () => {
  const url = (query: string) => new URL(`http://x/${query}`);
  it('accepts only what is listed', () => {
    expect(findRefusedOption(url('?timezone=Europe/Copenhagen&liveView=true&apiKey=x'))).toBeUndefined();
    expect(findRefusedOption(url('?userDataId=a'))).toBe('userDataId');
    expect(findRefusedOption(url('?userDataId=a'), 'userDataId')).toBeUndefined();
    expect(findRefusedOption(url('?timezone=UTC'), '')).toBe('timezone');
  });
});

describe('safeClose', () => {
  it('cuts a reason to what a close frame holds', () => {
    const close = jest.fn();
    safeClose({ close } as unknown as WebSocket, 4000, 'é'.repeat(200));
    expect(Buffer.byteLength(close.mock.calls[0][1])).toBeLessThanOrEqual(123);
  });
});

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 20));
  expect(check()).toBe(true);
}
