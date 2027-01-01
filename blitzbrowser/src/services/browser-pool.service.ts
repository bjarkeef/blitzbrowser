import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { BrowserInstance } from 'src/components/browser-instance.component';
import * as EventEmitter from 'events';
import { ModuleRef } from '@nestjs/core';
import { MaxBrowserReachedError } from 'src/errors/max-browser-reached.error';
import { findStaleInstanceIds } from './browser-reaper.util';
import { readLimits } from './env.util';

type PoolServiceEvents = {
  browser_instance_created: [BrowserInstance];
}

export interface BrowserPoolInstanceInfo {
  id: string;
  created_at: string;
  age_ms: number;
  idle_ms: number;
  in_use: boolean;
}

export interface BrowserPoolStatus {
  id: string;
  started_at: string;
  max_browser_instances: number;
  tags: { [key: string]: string; };
  active_instances: number;
  oldest_age_ms: number | null;
  instances: BrowserPoolInstanceInfo[];
}

@Injectable()
export class BrowserPoolService extends EventEmitter<PoolServiceEvents> implements OnModuleInit {

  private readonly logger = new Logger(BrowserPoolService.name);

  readonly #id: string = crypto.randomUUID();
  readonly #started_at = new Date().toISOString();
  readonly #tags: { [key: string]: string; } = {};

  readonly #limits = readLimits();
  readonly max_browser_instances = this.#limits.max_browser_instances;
  #reap_timer: NodeJS.Timeout | undefined;

  readonly #browser_instances = new Map<string, BrowserInstance>();

  #sigterm_received: boolean = false;

  constructor(
    private readonly module_ref: ModuleRef,
  ) {
    super();

    (process.env.TAGS || '').split(',').forEach(tag => {
      const [key, value] = tag.split('=');

      this.#tags[key] = value;
    })
  }

  get status(): BrowserPoolStatus {
    const now = Date.now();
    const instances: BrowserPoolInstanceInfo[] = this.browser_instances.map((i) => ({
      id: i.id,
      created_at: i.created_at,
      age_ms: now - new Date(i.created_at).getTime(),
      idle_ms: i.idle_ms,
      in_use: i.in_use,
    }));
    return {
      id: this.#id,
      started_at: this.#started_at,
      max_browser_instances: this.max_browser_instances,
      tags: this.#tags,
      active_instances: instances.length,
      oldest_age_ms: instances.length > 0 ? instances.reduce((max, i) => Math.max(max, i.age_ms), 0) : null,
      instances,
    };
  }

  get id() {
    return this.#id;
  }

  get started_at() {
    return this.#started_at;
  }

  get tags() {
    return this.#tags;
  }

  get sigterm_received() {
    return this.#sigterm_received;
  }

  get nb_browser_instances_alive() {
    return this.#browser_instances.size;
  }

  get browser_instances() {
    return [...this.#browser_instances.values()]
  }

  async onModuleInit() {
    process.on('SIGTERM', () => {
      this.logger.log('SIGTERM received');
      this.shutdown();
    });

    const { max_lifetime_ms, idle_timeout_ms, reap_interval_ms } = this.#limits;

    if (max_lifetime_ms > 0 || idle_timeout_ms > 0) {
      this.logger.log(
        `Reaper enabled: ${max_lifetime_ms}ms max lifetime, ${idle_timeout_ms}ms max idle (0 = off), sweeping every ${reap_interval_ms}ms.`,
      );
      this.#reap_timer = setInterval(() => this.reapStaleInstances(), reap_interval_ms);
      this.#reap_timer.unref();
    }
  }

  getBrowserInstanceById(id: string): BrowserInstance | undefined {
    return this.#browser_instances.get(id);
  }

  reapStaleInstances() {
    const staleIds = findStaleInstanceIds(
      this.browser_instances.map((i) => ({ id: i.id, created_at: i.created_at, in_use: i.in_use, idle_ms: i.idle_ms })),
      Date.now(),
      this.#limits.max_lifetime_ms,
      this.#limits.idle_timeout_ms,
    );
    for (const id of staleIds) {
      const instance = this.getBrowserInstanceById(id);
      if (!instance) continue;
      this.logger.warn(
        `Reaping stale browser instance ${id} (created ${instance.created_at}, idle for ${instance.idle_ms}ms).`,
      );
      void instance.close();
    }
  }

  createBrowserInstance(id: string = crypto.randomUUID()) {
    if (this.sigterm_received) {
      this.logger.log(`Can't create new browser instance. Sigterm has been received.`);
      return;
    }

    if (this.#browser_instances.size >= this.max_browser_instances) {
      throw new MaxBrowserReachedError();
    }

    const browser_instance = new BrowserInstance(id, this.module_ref);

    this.logger.log(`Created browser instance ${browser_instance.id}.`);

    browser_instance.on('terminated', () => {
      this.logger.log(`Browser instance ${browser_instance.id} terminated. Removing from pool.`);
      this.#browser_instances.delete(browser_instance.id);
    });

    this.#browser_instances.set(browser_instance.id, browser_instance);

    this.emit('browser_instance_created', browser_instance);

    return browser_instance;
  }

  async shutdown() {
    if (this.#sigterm_received) {
      return;
    }

    this.#sigterm_received = true;

    if (this.#reap_timer) {
      clearInterval(this.#reap_timer);
      this.#reap_timer = undefined;
    }

    this.logger.log('Shutdown requested.');

    // Running scans get a little time to finish, then their browsers are closed
    // here rather than cut off by Docker's SIGKILL. The container's
    // stop_grace_period must be longer than this (see docker-compose.yml).
    const drain_until = Date.now() + this.#limits.shutdown_drain_ms;

    this.logger.log(`Waiting up to ${this.#limits.shutdown_drain_ms}ms for ${this.#browser_instances.size} browser instance(s).`);

    const interval_id = setInterval(() => {
      if (this.#browser_instances.size === 0) {
        clearInterval(interval_id);
        this.logger.log(`All browser instances are closed.`);
        process.exit(0);
        return;
      }

      const drained = Date.now() >= drain_until;

      for (const browser_instance of this.#browser_instances.values()) {
        if (drained || !browser_instance.in_use) {
          void browser_instance.close(); // Does nothing the second time.
        }
      }
    }, 200);
  }

}
