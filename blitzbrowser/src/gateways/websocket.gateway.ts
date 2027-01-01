import { ExpressAdapter } from '@nestjs/platform-express';
import { Server } from "http";
import { Duplex } from "stream";
import { WebSocket, WebSocketServer } from "ws";
import { CDPWebSocketGateway } from "./cdp.gateway";
import { VNCWebSocketGateway } from "./vnc.gateway";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { BrowserPoolService } from 'src/services/browser-pool.service';
import { BrowserInstanceWebSocketGateway } from './browser-instance.gateway';
import { ApiKeyGuard } from 'src/guards/api-key.guard';
import { safeClose } from './websocket.util';

@Injectable()
export class WebSocketGateway implements OnModuleInit {

    private static readonly BROWSER_INSTANCES_PATH = /^\/browser-instances\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/;

    // What a client sends: CDP commands, the largest being injected scripts.
    // Screenshots go the other way and aren't limited by this.
    private static readonly MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

    static readonly NOT_FOUND_CODE = 4004;

    readonly #logger = new Logger(WebSocketGateway.name);

    constructor(
        readonly api_key_guard: ApiKeyGuard,
        readonly http_adapter_host: HttpAdapterHost,
        readonly cdp_ws_gateway: CDPWebSocketGateway,
        readonly vnc_ws_gateway: VNCWebSocketGateway,
        readonly browser_pool_service: BrowserPoolService,
        readonly browser_instance_ws_gateway: BrowserInstanceWebSocketGateway,
    ) { }

    onModuleInit() {
        const http_server: Server = (this.http_adapter_host.httpAdapter as ExpressAdapter).getHttpServer();

        // noServer: the key is checked on the HTTP request, before there is a WebSocket.
        const websocket_server = new WebSocketServer({ noServer: true, maxPayload: WebSocketGateway.MAX_PAYLOAD_BYTES });

        http_server.on('upgrade', (request, socket, head) => {
            socket.on('error', err => this.#logger.warn(`Error on a connecting socket: ${err.message}`));

            let url: URL;

            try {
                url = new URL(`http://127.0.0.1${request.url}`);
            } catch {
                refuseUpgrade(socket, '400 Bad Request');
                return;
            }

            if (!this.api_key_guard.canActivateWebsocket(request, url)) {
                refuseUpgrade(socket, '401 Unauthorized');
                return;
            }

            websocket_server.handleUpgrade(request, socket, head, websocket_client => {
                // Without a listener, one client's protocol error stops the process.
                websocket_client.on('error', err => this.#logger.error(`Error with a client websocket: ${err.message}`));

                try {
                    this.#connect(websocket_client, url);
                } catch (e) {
                    this.#logger.error('Error while connecting a client websocket.', e?.stack || e);
                    websocket_client.terminate();
                }
            });
        });
    }

    #connect(websocket_client: WebSocket, url: URL) {
        if (url.pathname === '/') {
            void this.cdp_ws_gateway.connectCDP(websocket_client, url);
            return;
        }

        if (url.pathname === '/browser-instances') {
            this.browser_instance_ws_gateway.connectBrowserInstancesEvents(websocket_client);
            return;
        }

        const [, browser_instance_id, endpoint] = WebSocketGateway.BROWSER_INSTANCES_PATH.exec(url.pathname) ?? [];
        const browser_instance = browser_instance_id && this.browser_pool_service.getBrowserInstanceById(browser_instance_id);

        if (!browser_instance || endpoint !== 'vnc') {
            safeClose(websocket_client, WebSocketGateway.NOT_FOUND_CODE, 'Not found.');
            return;
        }

        this.vnc_ws_gateway.connectVNC(websocket_client, browser_instance);
    }

}

function refuseUpgrade(socket: Duplex, status: string) {
    socket.once('finish', () => socket.destroy());
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
