import { Injectable, Logger } from "@nestjs/common";
import axios from "axios";

// The scan pipeline's own timezone. Never looked up: every launch would depend
// on a third party answering. Clients can pick another with ?timezone=.
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Europe/Copenhagen';

@Injectable()
export class TimezoneService {

    private readonly logger = new Logger(TimezoneService.name);

    getDefaultTimezone(): string {
        return DEFAULT_TIMEZONE;
    }

    async getProxyTimezone(proxy_url: string): Promise<string> {
        try {
            const url = new URL(proxy_url);
            const response = await axios.get('http://ip-api.com/json?fields=timezone', {
                signal: AbortSignal.timeout(3000),
                proxy: {
                    protocol: url.protocol,
                    host: url.hostname,
                    port: parseInt(url.port),
                    auth: {
                        username: url.username,
                        password: url.password,
                    }
                }
            });

            return response.data.timezone || DEFAULT_TIMEZONE;
        } catch (e) {
            // Not the error itself: it holds the proxy's password.
            this.logger.error(`Error while getting timezone: ${e?.message}`);
            return DEFAULT_TIMEZONE;
        }
    }

}
