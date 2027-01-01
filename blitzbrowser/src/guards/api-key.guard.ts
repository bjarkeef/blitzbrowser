import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, timingSafeEqual } from 'crypto';
import { IncomingMessage } from 'http';
import { IS_AUTHENTICATION_REQUIRED } from 'src/decorators/authentication.decorator';

@Injectable()
export class ApiKeyGuard implements CanActivate {

    public static readonly API_KEY_HEADER = 'x-api-key';

    public static readonly API_KEY_PARAM = 'apiKey';

    readonly #api_key = process.env.API_KEY;
    readonly #skip_authentication = typeof this.#api_key !== 'string';

    constructor(private reflector: Reflector) { }

    canActivate(context: ExecutionContext): boolean {
        if (this.#skip_authentication) {
            return true;
        }

        const is_authentication_required = this.reflector.getAllAndOverride<boolean>(IS_AUTHENTICATION_REQUIRED, [
            context.getHandler(),
            context.getClass(),
        ]);

        // Open only when a route says so: one without a decorator needs the key.
        if (is_authentication_required === false) return true;

        const request = context.switchToHttp().getRequest();

        if (!this.#isApiKey(request.headers[ApiKeyGuard.API_KEY_HEADER])) {
            throw new UnauthorizedException('Invalid API Key.');
        }

        return true;
    }

    canActivateWebsocket(request: IncomingMessage, url: URL): boolean {
        if (this.#skip_authentication) {
            return true;
        }

        if (this.#isApiKey(request.headers[ApiKeyGuard.API_KEY_HEADER])) {
            return true;
        }

        // A key in the URL ends up in logs and error messages. Kept until every
        // client sends the header; ALLOW_API_KEY_IN_URL=false turns it off.
        return process.env.ALLOW_API_KEY_IN_URL !== 'false'
            && this.#isApiKey(url.searchParams.get(ApiKeyGuard.API_KEY_PARAM));
    }

    #isApiKey(value: unknown): boolean {
        return typeof value === 'string' && timingSafeEqual(sha256(value), sha256(this.#api_key));
    }

}

function sha256(value: string): Buffer {
    return createHash('sha256').update(value).digest();
}
