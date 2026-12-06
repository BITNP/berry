import type { JobCatalog } from "./jobs.ts";
import type { Store } from "./store/index.ts";
import type { JobLane, JobRecord } from "./types.ts";
import { Logger } from "./utils/logger.ts";
import { errorMessage } from "./utils/time.ts";

interface LaneConfig {
  lane: JobLane;
  concurrency: number;
  serializePerChat: boolean;
}

const LANES: readonly LaneConfig[] = [
  { lane: "gate", concurrency: 6, serializePerChat: true },
  { lane: "dialog", concurrency: 8, serializePerChat: true },
  { lane: "background", concurrency: 6, serializePerChat: false },
];

export class JobWorker {
  #store: Store;
  #registry: JobCatalog;
  #logger = new Logger("worker");
  #started = false;
  #stopped = false;
  #runningCount = new Map<JobLane, number>();
  #activeChats = new Map<JobLane, Set<string>>();
  #inFlight = new Set<Promise<void>>();
  #wakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(store: Store, registry: JobCatalog) {
    this.#store = store;
    this.#registry = registry;
  }

  public get running(): boolean {
    return this.#started && !this.#stopped;
  }

  public start(): void {
    this.#started = true;
    this.#stopped = false;
    this.wake();
  }

  public wake(): void {
    if (!this.#started || this.#stopped) {
      return;
    }

    for (const cfg of LANES) {
      this.#pumpLane(cfg);
    }

    this.#scheduleNextWake();
  }

  public async drainOnce(): Promise<void> {
    while (true) {
      const job = this.#store.jobs.claimSync(
        this.#registry.allKinds(),
        Date.now(),
      );

      if (!job) {
        return;
      }

      await this.#runOne(job);
    }
  }

  public async stop(): Promise<void> {
    this.#started = false;
    this.#stopped = true;
    this.#clearWakeTimer();
    await Promise.all(this.#inFlight);
  }

  #pumpLane(cfg: LaneConfig): void {
    const kinds = this.#registry.kindsForLane(cfg.lane);

    if (kinds.length === 0) {
      return;
    }

    let chatSet = this.#activeChats.get(cfg.lane);

    if (!chatSet) {
      chatSet = new Set();
      this.#activeChats.set(cfg.lane, chatSet);
    }

    while (
      (this.#runningCount.get(cfg.lane) ?? 0) < cfg.concurrency &&
      !this.#stopped
    ) {
      const job = this.#store.jobs.claimSync(kinds, Date.now(), {
        excludeChatKeys: cfg.serializePerChat ? [...chatSet] : undefined,
      });

      if (!job) {
        break;
      }

      this.#runningCount.set(
        cfg.lane,
        (this.#runningCount.get(cfg.lane) ?? 0) + 1,
      );
      if (cfg.serializePerChat) {
        chatSet.add(job.chatKey);
      }

      const task = this.#runOne(job)
        .catch((error) => {
          this.#logger.warn("Worker lane error", {
            lane: cfg.lane,
            error: errorMessage(error),
          });
        })
        .finally(() => {
          this.#runningCount.set(
            cfg.lane,
            Math.max(0, (this.#runningCount.get(cfg.lane) ?? 1) - 1),
          );
          if (cfg.serializePerChat) {
            chatSet.delete(job.chatKey);
          }

          this.#inFlight.delete(task);
          if (!this.#stopped) {
            this.wake();
          }
        });

      this.#inFlight.add(task);
    }
  }

  async #runOne(job: JobRecord): Promise<void> {
    const def = this.#registry.get(job.kind);

    if (!def) {
      throw new Error(`Unknown job kind: ${job.kind}`);
    }

    try {
      await def.execute(job);
      await this.#store.jobs.done(job.id);
    } catch (error) {
      if (this.#stopped) {
        await this.#store.jobs.interrupt(job.id);

        return;
      }

      const msg = errorMessage(error);
      const nextState = await this.#store.jobs.retryOrFail(job, msg, true);

      this.#logger.warn("Job execution failed", {
        jobId: job.id,
        kind: job.kind,
        chatKey: job.chatKey,
        state: nextState,
        error: msg,
      });
    }
  }

  #scheduleNextWake(): void {
    this.#clearWakeTimer();
    if (!this.#started || this.#stopped) {
      return;
    }

    const nextRunAt = this.#store.jobs.nextPendingRunAt(
      this.#registry.allKinds(),
    );

    if (nextRunAt === null) {
      return;
    }

    const waitMs = Math.min(60_000, Math.max(20, nextRunAt - Date.now()));

    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = null;
      this.wake();
    }, waitMs);
    this.#wakeTimer.unref();
  }

  #clearWakeTimer(): void {
    if (this.#wakeTimer) {
      clearTimeout(this.#wakeTimer);
      this.#wakeTimer = null;
    }
  }
}
