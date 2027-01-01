export interface ReapableInstance {
  id: string;
  created_at: string;
  in_use: boolean;
  /** Time since the last CDP message in either direction. */
  idle_ms: number;
}

/**
 * Returns the ids of instances that are older than maxLifetimeMs, or whose
 * client has sent and received nothing for idleTimeoutMs. Max lifetime is a
 * hard cap: in_use is ignored on purpose (a scan never legitimately needs a
 * browser longer than the cap, and a stuck in_use instance is exactly the zombie
 * we must reap). A limit <= 0 is off.
 */
export function findStaleInstanceIds(
  instances: ReapableInstance[],
  nowMs: number,
  maxLifetimeMs: number,
  idleTimeoutMs = 0,
): string[] {
  return instances
    .filter((i) =>
      (maxLifetimeMs > 0 && nowMs - new Date(i.created_at).getTime() > maxLifetimeMs)
      || (idleTimeoutMs > 0 && i.idle_ms > idleTimeoutMs))
    .map((i) => i.id);
}
