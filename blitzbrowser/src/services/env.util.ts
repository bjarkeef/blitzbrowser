/**
 * Reads a whole number from the environment. Anything else ("1h", "abc", "-1")
 * throws, so a typo stops the service at startup instead of quietly turning a
 * limit off.
 */
export function readIntEnv(name: string, default_value: number, min: number, max: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name]?.trim();

  if (!raw) {
    return default_value;
  }

  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;

  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name}=${raw} is not a whole number between ${min} and ${max}.`);
  }

  return value;
}

export interface Limits {
  max_browser_instances: number;
  /** 0 turns the cap off. */
  max_lifetime_ms: number;
  /** 0 turns the cap off. */
  idle_timeout_ms: number;
  reap_interval_ms: number;
  shutdown_drain_ms: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// A shorter limit than this is a unit mistake, and would cut off running scans.
const SHORTEST_LIMIT_MS = 10_000;

function readLimitMs(name: string, default_value: number, env: NodeJS.ProcessEnv): number {
  const value = readIntEnv(name, default_value, 0, 7 * DAY_MS, env);

  if (value > 0 && value < SHORTEST_LIMIT_MS) {
    throw new Error(`${name}=${value} is too short. It is in milliseconds: use 0 (off) or at least ${SHORTEST_LIMIT_MS}.`);
  }

  return value;
}

export function readLimits(env: NodeJS.ProcessEnv = process.env): Limits {
  return {
    max_browser_instances: readIntEnv('MAX_BROWSER_INSTANCES', 99, 1, 1000, env),
    max_lifetime_ms: readLimitMs('BROWSER_MAX_LIFETIME_MS', 3_600_000, env),
    idle_timeout_ms: readLimitMs('BROWSER_IDLE_TIMEOUT_MS', 300_000, env),
    reap_interval_ms: readIntEnv('BROWSER_REAP_INTERVAL_MS', 60_000, 1000, DAY_MS, env),
    shutdown_drain_ms: readIntEnv('SHUTDOWN_DRAIN_MS', 20_000, 0, 600_000, env),
  };
}
