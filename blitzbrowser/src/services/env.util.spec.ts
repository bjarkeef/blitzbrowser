import { readLimits } from './env.util';

describe('readLimits', () => {
  it('uses the defaults for unset and empty values', () => {
    expect(readLimits({ MAX_BROWSER_INSTANCES: '' })).toEqual({
      max_browser_instances: 99, max_lifetime_ms: 3_600_000, idle_timeout_ms: 300_000, reap_interval_ms: 60_000, shutdown_drain_ms: 20_000,
    });
  });
  it('reads valid values, 0 turning a time limit off', () => {
    expect(readLimits({ MAX_BROWSER_INSTANCES: '5', BROWSER_MAX_LIFETIME_MS: '0', BROWSER_IDLE_TIMEOUT_MS: ' 120000 ' }))
      .toMatchObject({ max_browser_instances: 5, max_lifetime_ms: 0, idle_timeout_ms: 120_000 });
  });
  it.each([
    ['MAX_BROWSER_INSTANCES', 'abc'], ['MAX_BROWSER_INSTANCES', '0'], ['BROWSER_MAX_LIFETIME_MS', '1h'], ['BROWSER_MAX_LIFETIME_MS', '60'],
    ['BROWSER_IDLE_TIMEOUT_MS', '-1'], ['BROWSER_REAP_INTERVAL_MS', 'x'], ['SHUTDOWN_DRAIN_MS', '1.5'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => readLimits({ [name]: value })).toThrow(name);
  });
});
