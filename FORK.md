# About this fork

This is the BlitzBrowser image the SiteCheck scan pipeline runs on.

## Provenance

- It is based on upstream BlitzBrowser `1.6.0` (commit `3e86847`, 2026-03-03).
- The upstream repository (`github.com/blitzbrowser/blitzbrowser`) and its docs site are gone; only its GHCR images remain.
- GitHub lists this repo as a fork of `freshy969/blitzbrowser`. That is a mirror account's January snapshot, not the upstream, so don't sync from it.

## What we changed

- **Reaper:** every browser instance is closed after `BROWSER_MAX_LIFETIME_MS` (1 h by default), or after `BROWSER_IDLE_TIMEOUT_MS` without a CDP message in either direction (5 min by default), so leaked instances can't fill the pool. `0` turns either off.
- **Slots always come back:** a client that leaves while it waits gets no browser, one that stops answering pings for 30 s is dropped, and a browser that doesn't close within 10 s is killed with everything it started.
- **Errors stay with their client:** a bad path, option or message closes that connection only.
- **Key before WebSocket:** a connection without the key gets a plain HTTP 401. Send it as the `x-api-key` header; `?apiKey=` still works until `ALLOW_API_KEY_IN_URL=false` is set.
- **Connection options** other than `timezone` and `liveView` are refused. List more in `ALLOWED_CONNECTION_OPTIONS` (`proxyUrl,userDataId,userDataReadOnly,browserFamily,browserVersion`).
- **Limits are checked at startup:** a value that isn't a whole number in range stops the service with a message.
- **Restarts:** on SIGTERM running browsers get `SHUTDOWN_DRAIN_MS` (20 s) to finish, then are closed. Set the container's `stop_grace_period` to 40 s or more. Profiles left by a crash are deleted at startup.
- **Timezone:** `DEFAULT_TIMEZONE` (`Europe/Copenhagen`) instead of a lookup at ip-api.com.
- **Chrome's own output** is only logged with `CHROME_DUMPIO=true`.
- **Pool status:** `GET /browser-pool` also returns `active_instances`, `oldest_age_ms` and `instances[]` (with `age_ms` and `idle_ms`).
- **Network guard** (`src/services/network-guard.util.ts`): the per-instance proxy refuses private, reserved, loopback and single-label targets, including redirect hops, iframes and WebSockets. It checks the address it actually connects to, so DNS rebinding can't get past it. Set `BLOCKED_CIDRS` to add the host's own public IP; startup logs the ranges, or warns when there are none. Set `ALLOW_PRIVATE_NETWORKS=true` to turn the guard off.
- **WebRTC** only sends UDP through the proxy (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`), so a page can't use STUN to probe internal hosts.
- **Chrome's DevTools port** is bound to `127.0.0.1` only.
- **Fails closed:** the server refuses to start without `API_KEY`, unless `ALLOW_NO_API_KEY=true` is set.
- **Chrome is pinned on its own** (`CHROME_VERSION` in the Dockerfile, a Chrome for Testing stable build). That way a Chrome security release doesn't have to wait for a Puppeteer release.

## Updating

1. Bump `CHROME_VERSION` in `blitzbrowser/Dockerfile` to the current Chrome for Testing stable. Check https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json.
2. When bumping Puppeteer, change the `FROM ghcr.io/puppeteer/puppeteer:<v>` tag and the `puppeteer` dependency together, then run `npm install` to refresh `package-lock.json`.
3. Bump `version` in `blitzbrowser/package.json`, merge to `main`, then run the CI/CD workflow on `main`. It publishes nothing from other branches, and it fails rather than move an existing version tag. Deploy by the version tag, not `latest`.
