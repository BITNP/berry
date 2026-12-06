import { ModelIds } from "../agent/model-ids.ts";
import type { SubagentRegistry } from "../agent/subagents/index.ts";
import type { AgentServices } from "../tools/types.ts";
import type { ChatKey, JobRecord, ScheduleRecord } from "../types.ts";
import { makeChatKey } from "../utils/chat-key.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage, formatDateTime, formatDay } from "../utils/time.ts";

export class ScheduleRunner {
  #services: AgentServices;
  #subagents: SubagentRegistry;
  #wake: () => void;
  #logger = new Logger("scheduler");
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking = false;
  #lastChecks = new Map<string, number>();

  constructor(
    services: AgentServices,
    subagents: SubagentRegistry,
    wake: () => void,
  ) {
    this.#services = services;
    this.#subagents = subagents;
    this.#wake = wake;
  }

  public start(): void {
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        void this.tick();
      }, 1000);
      this.#timer.unref();
    }
  }

  public stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  public async tick(): Promise<void> {
    if (this.#ticking) {
      return;
    }

    this.#ticking = true;

    try {
      const now = Date.now();
      const settings = this.#services.getSettings();
      const { store } = this.#services;
      const due = await store.schedules.due(now);

      // Commit schedule state + job enqueue atomically so a crash never drops one-shot tasks.
      if (due.length > 0) {
        store.database.tx(() => {
          for (const task of due) {
            store.schedules.markFiredSync(task, now, settings.bot.timezone);
            this.#enqueueScheduleInTx(task, now, "schedule", "触发");
          }
        });
        this.#wake();
      }

      if (
        settings.groupDigest.enabled &&
        this.#isCheckDue("digest", 30_000, now)
      ) {
        await this.#checkDigests(now);
      }

      if (
        settings.social.styleDistillEnabled &&
        this.#isCheckDue("style", 60_000, now)
      ) {
        await this.#checkPeriodicGroupJob(now, {
          kind: "style_distill",
          cursorPrefix: "style_distill",
          intervalHours: settings.social.styleDistillIntervalHours,
          minMessages: settings.social.styleDistillMinMessages,
        });
      }

      if (
        settings.social.jargonLearnEnabled &&
        this.#isCheckDue("jargon", 60_000, now)
      ) {
        await this.#checkPeriodicGroupJob(now, {
          kind: "jargon_distill",
          cursorPrefix: "jargon_distill",
          intervalHours: settings.social.jargonIntervalHours,
          minMessages: settings.social.jargonMinMessages,
        });
      }

      if (
        settings.social.impressionUpdateEnabled &&
        this.#isCheckDue("impression", 120_000, now)
      ) {
        await this.#checkImpressions(now);
      }

      if (this.#isCheckDue("memory_purge", 600_000, now)) {
        const purged = await store.memories.purgeExpired(now);

        if (purged > 0) {
          this.#logger.info("Purged expired memories", { count: purged });
        }
      }

      if (
        settings.storage.autoPurgeEnabled &&
        this.#isCheckDue("storage_purge", 600_000, now)
      ) {
        await this.runStorageAutoPurge(now);
      }
    } catch (error) {
      this.#logger.warn("Scheduler tick failed", {
        error: errorMessage(error),
      });
    } finally {
      this.#ticking = false;
    }
  }

  public async runGroupDigest(job: JobRecord<"group_digest">): Promise<void> {
    const { store, gateway, bunko } = this.#services;
    const settings = this.#services.getSettings();
    const { chatKey, groupId, startTimeMs, endTimeMs, prompt, folderId } =
      job.payload;

    if (!bunko.enabled) {
      throw new Error(
        "Bunko 云文档未配置（BERRY_BUNKO_API_URL / BERRY_BUNKO_API_KEY），无法归档群聊摘要",
      );
    }

    await gateway.warmChatHistory("group", groupId, 200);
    const messages = await store.messages.search(chatKey, {
      startTimeMs,
      endTimeMs,
      limit: 400,
    });

    if (
      messages.length < settings.groupDigest.minMessages ||
      !settings.mainModel.apiKey ||
      !settings.mainModel.model
    ) {
      return;
    }

    const chat = await store.chats.get(chatKey);
    const ids = new ModelIds();
    const gRef = ids.groupRef(groupId);
    const startIso = new Date(startTimeMs).toISOString();
    const endIso = new Date(endTimeMs).toISOString();
    const tz = settings.bot.timezone;
    const task = [
      `请整理 QQ 群「${chat?.title || groupId}」（targetRef=${gRef}）的阶段讨论摘要。`,
      `时间窗：${startIso} ~ ${endIso}（${formatDateTime(startTimeMs, tz)} ~ ${formatDateTime(endTimeMs, tz)}）。`,
      `请调用 search_chat_messages(targetRef="${gRef}", startTimeIso="${startIso}", endTimeIso="${endIso}", limit=120) 获取消息（需要更多上下文时配合 read_chat_window），`,
      "并在 brief 字段直接输出清晰简洁的标准 GFM 中文 Markdown 摘要，保留关键技术结论及待办，禁止原始 HTML 标签、图片或公式语法。",
      `总结重点：${prompt}`,
    ].join("\n");

    const res = await this.#subagents.run("chat_analyst", task, {
      services: this.#services,
      actor: {
        chatKey,
        senderQQ: null,
        actorSubject: null,
        actorName: null,
        role: "admin",
      },
      ids,
    });
    const markdown = res.brief.trim();

    if (!markdown) {
      return;
    }

    const published = await bunko.publishOrAppend({
      title: `${chat?.title?.trim() || `群 ${groupId}`} 讨论摘要 (${formatDay(endTimeMs, tz)})`,
      folderId: folderId || settings.groupDigest.folderId || null,
      markdown: `## ${formatDateTime(startTimeMs, tz)} - ${formatDateTime(endTimeMs, tz)}\n\n${markdown}\n`,
      idempotencyKey: `group-digest:${groupId}:${startTimeMs}-${endTimeMs}`,
    });

    this.#logger.info("Published group digest to Bunko", {
      groupId,
      documentId: published.documentId,
      created: published.created,
      url: await this.#services.shortlink.shortenOrFallback(published.url),
    });
  }

  public async triggerScheduleNow(scheduleId: string): Promise<boolean> {
    const task = await this.#services.store.schedules.get(scheduleId);

    if (!task) {
      return false;
    }

    this.#enqueueScheduleInTx(task, Date.now(), "schedule-manual", "立即执行");
    this.#wake();

    return true;
  }

  public async enqueueDigestNow(
    groupId: string,
    lookbackHours = 24,
  ): Promise<void> {
    const now = Date.now();
    const { groupDigest } = this.#services.getSettings();
    const chatKey = makeChatKey("group", groupId);

    await this.#services.store.jobs.enqueue(
      "group_digest",
      `digest-manual:${groupId}:${now}`,
      chatKey,
      {
        chatKey,
        groupId,
        startTimeMs: now - lookbackHours * 3_600_000,
        endTimeMs: now,
        prompt: groupDigest.prompt,
        folderId: groupDigest.folderId,
      },
      now,
    );
    this.#wake();
  }

  public async runStorageAutoPurge(now = Date.now()): Promise<boolean> {
    const { store } = this.#services;
    const { storage } = this.#services.getSettings();

    if (!storage.autoPurgeEnabled) {
      return false;
    }

    const cursorKey = "storage_auto_purge";
    const lastRunAt = Number((await store.cursors.get(cursorKey)) ?? 0);

    if (lastRunAt > 0 && now - lastRunAt < 86_400_000) {
      return false;
    }

    // Auto-purge ONLY operational records (never local chat messages).
    const llmRes = await store.maintenance.purgeData({
      olderThanDays: storage.llmTracesRetentionDays,
      scopes: ["llm_traces"],
      compact: false,
    });
    const tapeRes = await store.maintenance.purgeData({
      olderThanDays: storage.archivedTapeRetentionDays,
      scopes: ["archived_tape"],
      compact: false,
    });
    const logRes = await store.maintenance.purgeData({
      olderThanDays: storage.runtimeLogsRetentionDays,
      scopes: ["runtime_logs"],
      compact: false,
    });
    const affected =
      llmRes.trimmedLlmUsage +
      tapeRes.deletedTapeEntries +
      logRes.deletedDecisions +
      logRes.deletedJobs +
      logRes.deletedDeliveries +
      logRes.deletedExpiredMemories;

    if (affected > 0) {
      const { freedBytes } = await store.maintenance.compactDatabase();

      this.#logger.info("Auto-purged operational storage records", {
        trimmedLlmUsage: llmRes.trimmedLlmUsage,
        deletedTapeEntries: tapeRes.deletedTapeEntries,
        deletedDecisions: logRes.deletedDecisions,
        deletedJobs: logRes.deletedJobs,
        deletedDeliveries: logRes.deletedDeliveries,
        freedBytes,
      });
    }

    await store.cursors.set(cursorKey, String(now));

    return affected > 0;
  }

  #isCheckDue(key: string, intervalMs: number, now: number): boolean {
    if (now - (this.#lastChecks.get(key) ?? 0) < intervalMs) {
      return false;
    }

    this.#lastChecks.set(key, now);

    return true;
  }

  async #checkDigests(now: number): Promise<void> {
    const { store } = this.#services;
    const { groupDigest } = this.#services.getSettings();
    const intervalMs = groupDigest.intervalMinutes * 60_000;
    let enqueued = false;

    for (const groupId of groupDigest.groups) {
      const cursorKey = `digest_cursor:${groupId}`;
      const saved = await store.cursors.get(cursorKey);
      const startMs = saved ? Number(saved) : now - intervalMs;

      if (!saved) {
        await store.cursors.set(cursorKey, String(startMs));
      }

      if (now - startMs < intervalMs) {
        continue;
      }

      const chatKey = makeChatKey("group", groupId);

      store.database.tx(() => {
        store.jobs.enqueueSync(
          "group_digest",
          `digest:${groupId}:${startMs}-${now}`,
          chatKey,
          {
            chatKey,
            groupId,
            startTimeMs: startMs,
            endTimeMs: now,
            prompt: groupDigest.prompt,
            folderId: groupDigest.folderId,
          },
          now,
        );
        store.cursors.setSync(cursorKey, String(now));
      });
      enqueued = true;
    }

    if (enqueued) {
      this.#wake();
    }
  }

  async #checkPeriodicGroupJob(
    now: number,
    opts: {
      kind: "style_distill" | "jargon_distill";
      cursorPrefix: string;
      intervalHours: number;
      minMessages: number;
    },
  ): Promise<void> {
    const { store } = this.#services;
    const intervalMs = opts.intervalHours * 3_600_000;
    let enqueued = false;

    for (const chat of await store.chats.list()) {
      if (chat.kind !== "group" || !chat.enabled) {
        continue;
      }

      const cursorKey = `${opts.cursorPrefix}:${chat.chatKey}`;
      const lastRunAt = Number((await store.cursors.get(cursorKey)) ?? 0);

      if (lastRunAt > 0 && now - lastRunAt < intervalMs) {
        continue;
      }

      const userCount = await store.messages.countUserMessagesSince(
        chat.chatKey,
        lastRunAt > 0 ? lastRunAt : now - intervalMs,
        now,
      );

      if (userCount < opts.minMessages) {
        continue;
      }

      store.database.tx(() => {
        store.jobs.enqueueSync(
          opts.kind,
          `${opts.cursorPrefix}:${chat.chatKey}:${Math.floor(now / intervalMs)}`,
          chat.chatKey,
          { chatKey: chat.chatKey },
          now,
        );
        store.cursors.setSync(cursorKey, String(now));
      });
      enqueued = true;
    }

    if (enqueued) {
      this.#wake();
    }
  }

  async #checkImpressions(now: number): Promise<void> {
    const { store } = this.#services;
    const { social } = this.#services.getSettings();
    const intervalMs = social.impressionIntervalHours * 3_600_000;
    const active = await store.messages.activeUsersSince(
      now - intervalMs,
      social.impressionMinMessages,
      10,
    );
    let enqueued = false;

    for (const user of active) {
      if ((await store.impressions.get(user.userId))?.locked) {
        continue;
      }

      const cursorKey = `impression_update:${user.userId}`;
      const lastRunAt = Number((await store.cursors.get(cursorKey)) ?? 0);

      if (lastRunAt > 0 && now - lastRunAt < intervalMs) {
        continue;
      }

      store.database.tx(() => {
        store.jobs.enqueueSync(
          "impression_update",
          `impression-update:${user.userId}:${Math.floor(now / intervalMs)}`,
          makeChatKey("private", user.userId),
          { userId: user.userId, displayName: user.displayName },
          now,
        );
        store.cursors.setSync(cursorKey, String(now));
      });
      enqueued = true;
    }

    if (enqueued) {
      this.#wake();
    }
  }

  #enqueueScheduleInTx(
    task: ScheduleRecord,
    now: number,
    dedupePrefix: string,
    actionLabel: string,
  ): void {
    const hasTarget = Boolean(task.kind && task.chatId);
    const kind = hasTarget ? (task.kind as "group" | "private") : "private";
    const chatId = hasTarget ? task.chatId : "0";
    const chatKey: ChatKey = makeChatKey(kind, chatId);

    this.#services.store.jobs.enqueueSync(
      "invoke",
      `${dedupePrefix}:${task.id}:${now}`,
      chatKey,
      {
        source: "schedule",
        chatKey,
        kind,
        chatId,
        triggerMessageIds: [],
        content: hasTarget
          ? `定时任务${actionLabel}「${task.title}」：${task.content}`
          : `无目标聊天的定时任务${actionLabel}「${task.title}」：${task.content}（请通过工具完成并将 units 返回为空数组 []）`,
      },
      now,
    );
  }
}
