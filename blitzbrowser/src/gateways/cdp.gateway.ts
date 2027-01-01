import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { BrowserInstance, ConnectionOptions, ConnectionOptionsEvent } from 'src/components/browser-instance.component';
import { BrowserPoolService } from 'src/services/browser-pool.service';
import { WebSocket } from 'ws';
import z from 'zod';
import { Message, Tunnel } from '@blitzbrowser/tunnel';
import { MaxBrowserReachedError } from 'src/errors/max-browser-reached.error';
import { BrowserVersionService } from 'src/services/browser-version.service';
import { safeClose, watchLiveness } from './websocket.util';

export const PROXY_URL_QUERY_PARAM = 'proxyUrl';
export const TIMEZONE_QUERY_PARAM = 'timezone';
export const USER_DATA_ID_QUERY_PARAM = 'userDataId';
export const USER_DATA_READ_ONLY_QUERY_PARAM = 'userDataReadOnly';
export const LIVE_VIEW_QUERY_PARAM = 'liveView';
export const BROWSER_FAMILY_QUERY_PARAM = 'browserFamily';
export const BROWSER_VERSION_QUERY_PARAM = 'browserVersion';

const ConnectionOptionQueryParams = z.object({
  proxy_url: z.url().optional(),
  timezone: z.string().optional(),
  // Becomes a folder name or a storage key.
  user_data_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  user_data_read_only: z.boolean().optional().default(false),
  live_view: z.boolean().optional().default(false),
  browser_family: z.string().optional().default('chrome'),
  browser_version: z.string().optional().default('default'),
});

type ConnectionOptionQueryParams = z.infer<typeof ConnectionOptionQueryParams>;

const ALL_OPTIONS = [
  PROXY_URL_QUERY_PARAM, TIMEZONE_QUERY_PARAM, USER_DATA_ID_QUERY_PARAM, USER_DATA_READ_ONLY_QUERY_PARAM,
  LIVE_VIEW_QUERY_PARAM, BROWSER_FAMILY_QUERY_PARAM, BROWSER_VERSION_QUERY_PARAM,
];

/** The first connection option in the URL that this server doesn't accept (ALLOWED_CONNECTION_OPTIONS). */
export function findRefusedOption(url: URL, allowed = process.env.ALLOWED_CONNECTION_OPTIONS ?? `${TIMEZONE_QUERY_PARAM},${LIVE_VIEW_QUERY_PARAM}`): string | undefined {
  const allowed_options = allowed.split(',').map(s => s.trim());

  return ALL_OPTIONS.find(option => url.searchParams.has(option) && !allowed_options.includes(option));
}

@Injectable()
export class CDPWebSocketGateway implements OnModuleDestroy {

  private static readonly WAITING_BROWSER_TIMEOUT_MS = 10_000;

  private static readonly PING_INTERVAL_MS = 3_000;

  /** Well above how long a client's event loop can be busy with one large result. */
  private static readonly CLIENT_SILENCE_TIMEOUT_MS = 30_000;

  private static readonly MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

  static readonly INTERNAL_SERVER_ERROR_CODE = 4000;
  static readonly BAD_REQUEST_CODE = 4002;
  static readonly NO_BROWSER_INSTANCE_AVAILABLE = 4003;

  readonly #logger = new Logger(CDPWebSocketGateway.name);

  constructor(
    private readonly browser_pool_service: BrowserPoolService,
    private readonly browser_version_service: BrowserVersionService,
  ) { }

  onModuleDestroy() {
    this.browser_pool_service.shutdown();
  }

  async connectCDP(cdp_websocket_client: WebSocket, url: URL) {
    const tunnel = new Tunnel();

    // Registered before the first await: a client can leave while it waits for
    // a browser, and nobody would close the one it is then given.
    const client_gone = () => cdp_websocket_client.readyState !== WebSocket.OPEN;

    cdp_websocket_client.on('close', () => {
      tunnel.close();
    });

    watchLiveness(
      cdp_websocket_client,
      CDPWebSocketGateway.PING_INTERVAL_MS,
      CDPWebSocketGateway.CLIENT_SILENCE_TIMEOUT_MS,
      () => this.#logger.warn('Client stopped answering pings. Closing its connection.'),
    );

    try {
      const refused_option = findRefusedOption(url);

      if (refused_option) {
        safeClose(cdp_websocket_client, CDPWebSocketGateway.BAD_REQUEST_CODE, `Option ${refused_option} is turned off on this server.`);
        return;
      }

      const parsed_connection_options = this.#parseConnectionOptionQueryParams(url);

      if (!parsed_connection_options.success) {
        safeClose(cdp_websocket_client, CDPWebSocketGateway.BAD_REQUEST_CODE, parsed_connection_options.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join(', '));
        return;
      }

      tunnel.on('message', message => {
        if (message.channel_id !== BrowserInstance.CDP_CHANNEL_ID || client_gone()) {
          return;
        }

        if (cdp_websocket_client.bufferedAmount > CDPWebSocketGateway.MAX_BUFFERED_BYTES) {
          this.#logger.warn('Client reads too slowly. Closing its connection.');
          cdp_websocket_client.terminate();
          return;
        }

        cdp_websocket_client.send(message.data, { binary: false });
      });

      tunnel.once('closed', () => {
        cdp_websocket_client.close();
      })

      cdp_websocket_client.on('message', message => {
        tunnel.receiveMessage(Message.of(BrowserInstance.CDP_CHANNEL_ID, message as Buffer));
      });

      const { browser_family, browser_version } = parsed_connection_options.data;

      try {
        if (await this.browser_version_service.isValidVersion(browser_family, browser_version)) {
          if (!await this.browser_version_service.isVersionInstalled(browser_family, browser_version)) {
            await this.browser_version_service.installVersion(browser_family, browser_version);
          }
        } else {
          throw `Invalid browser version.`;
        }
      } catch (e) {
        this.#logger.error(`Error while checking browser version: ${e}`);
        safeClose(cdp_websocket_client, CDPWebSocketGateway.BAD_REQUEST_CODE, typeof e === 'string' ? e : 'Error with browser version manager.');
        return;
      }

      const browser_instance = await this.#getBrowserInstance(client_gone);

      if (!browser_instance) {
        this.#logger.log('Client left while waiting for a browser instance.');
        return;
      }

      browser_instance.connectTunnel(tunnel);

      tunnel.receiveMessage(Message.of(BrowserInstance.EVENT_CHANNEL_ID, JSON.stringify({
        type: 'CONNECTION_OPTIONS',
        options: {
          proxy_url: parsed_connection_options.data.proxy_url,
          timezone: parsed_connection_options.data.timezone,
          user_data_id: parsed_connection_options.data.user_data_id,
          user_data_read_only: parsed_connection_options.data.user_data_read_only,
          vnc_enabled: parsed_connection_options.data.live_view === true,
          browser_executable_path: this.browser_version_service.getExecutablePath(browser_family, browser_version),
        } satisfies ConnectionOptions
      } satisfies ConnectionOptionsEvent)));

      this.#logger.log('Sent connection options');
    } catch (e) {
      if (e instanceof MaxBrowserReachedError) {
        safeClose(cdp_websocket_client, CDPWebSocketGateway.NO_BROWSER_INSTANCE_AVAILABLE, 'No browser instance available.');
        return;
      }

      this.#logger.error(`Error while handling client websocket.`, e?.stack || e)

      safeClose(cdp_websocket_client, CDPWebSocketGateway.INTERNAL_SERVER_ERROR_CODE, 'Internal error.');
    }
  }

  /** Waits for a free slot. Undefined when the client left meanwhile. */
  async #getBrowserInstance(client_gone: () => boolean): Promise<BrowserInstance | undefined> {
    const start = Date.now();

    while (start + CDPWebSocketGateway.WAITING_BROWSER_TIMEOUT_MS > Date.now()) {
      if (client_gone()) {
        return undefined;
      }

      try {
        const browser_instance = this.browser_pool_service.createBrowserInstance();

        if (browser_instance) {
          return browser_instance;
        }

        break; // Shutting down.
      } catch (e) {
        if (!(e instanceof MaxBrowserReachedError)) {
          throw e;
        }

        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
      }
    }

    throw new MaxBrowserReachedError();
  }

  #parseConnectionOptionQueryParams(url: URL) {
    return ConnectionOptionQueryParams.safeParse({
      timezone: this.getQueryParamValue(TIMEZONE_QUERY_PARAM, url),
      proxy_url: this.getQueryParamValue(PROXY_URL_QUERY_PARAM, url),
      user_data_id: this.getQueryParamValue(USER_DATA_ID_QUERY_PARAM, url),
      user_data_read_only: this.getQueryParamValue(USER_DATA_READ_ONLY_QUERY_PARAM, url)?.toLowerCase() === 'true',
      live_view: this.getQueryParamValue(LIVE_VIEW_QUERY_PARAM, url)?.toLowerCase() === 'true',
      browser_family: this.getQueryParamValue(BROWSER_FAMILY_QUERY_PARAM, url),
      browser_version: this.getQueryParamValue(BROWSER_VERSION_QUERY_PARAM, url),
    });
  }

  private getQueryParamValue(param: string, url: URL) {
    return url.searchParams.has(param) ? url.searchParams.get(param) : undefined;
  }

}
