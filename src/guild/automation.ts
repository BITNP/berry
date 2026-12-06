import { TZDate } from "@date-fns/tz";
import { format, startOfWeek, subWeeks } from "date-fns";

import { completeChat } from "../agent/llm.ts";
import type { BunkoClient } from "../bunko/client.ts";
import type { EnvConfig } from "../config/env.ts";
import type { RuntimeSettings } from "../config/settings.ts";
import {
  resolveMaxOutputTokens,
  resolveThinkingEffort,
} from "../config/settings.ts";
import type {
  MessageGatewayClient,
  SubjectNotifyOutcome,
} from "../gateway/client.ts";
import { notifySubjectByQQ } from "../gateway/client.ts";
import type { IdentityDirectory } from "../identity/keycloak.ts";
import type { Store } from "../store/index.ts";
import { computeNextRunAt } from "../store/schedules.ts";
import { Logger } from "../utils/logger.ts";
import type { ShortLinkClient } from "../utils/shortlink.ts";
import { runSseLoop } from "../utils/sse.ts";
import { errorMessage, formatDateTime, formatDay } from "../utils/time.ts";
import type { GuildEvent, GuildInternalClient } from "./client.ts";

const DUE_CURSOR = "guild_due_cursor";
const EVENT_CURSOR = "guild_event_cursor";
const WEEKLY_CURSOR = "guild_weekly_last_period";
const WEEKLY_NEXT_RUN_CURSOR = "guild_weekly_next_run";
const DUE_NOTIFY_CONCURRENCY = 5;

export function previousNaturalWeek(
  atMs = Date.now(),
  timeZone = "Asia/Shanghai",
): { start: Date; end: Date; label: string } {
  const thisMonday = startOfWeek(new TZDate(atMs, timeZone), {
    weekStartsOn: 1,
  });
  const prevMonday = subWeeks(thisMonday, 1);

  return {
    start: new Date(prevMonday),
    end: new Date(thisMonday),
    label: format(prevMonday, "yyyy-MM-dd"),
  };
}

export class GuildAutomationRunner {
  #env: EnvConfig;
  #guild: GuildInternalClient;
  #store: Store;
  #directory: IdentityDirectory;
  #gateway: MessageGatewayClient;
  #bunko: BunkoClient;
  #shortlink: ShortLinkClient;
  #getSettings: () => RuntimeSettings;
  #logger = new Logger("guild:auto");
  #timer: ReturnType<typeof setInterval> | null = null;
  #started = false;
  #running = false;
  #lastPollAt = 0;
  #streamConnected = false;
  #streamAbort: AbortController | null = null;
  #streamPromise: Promise<void> | null = null;
  #eventQueue: Promise<unknown> = Promise.resolve();

  constructor(
    env: EnvConfig,
    guild: GuildInternalClient,
    store: Store,
    directory: IdentityDirectory,
    gateway: MessageGatewayClient,
    bunko: BunkoClient,
    shortlink: ShortLinkClient,
    getSettings: () => RuntimeSettings,
  ) {
    this.#env = env;
    this.#guild = guild;
    this.#store = store;
    this.#directory = directory;
    this.#gateway = gateway;
    this.#bunko = bunko;
    this.#shortlink = shortlink;
    this.#getSettings = getSettings;
  }

  public get streamConnected(): boolean {
    return this.#streamConnected;
  }

  public start(): void {
    this.#started = true;
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        void this.tick();
      }, 15_000);
      this.#timer.unref();
    }

    this.syncState();
  }

  public async stop(): Promise<void> {
    this.#started = false;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }

    await this.#stopStream();
    await this.#eventQueue.catch(() => undefined);
  }

  public syncState(): void {
    if (!this.#started) {
      return;
    }

    if (!this.#shouldStream()) {
      void this.#stopStream();

      return;
    }

    if (this.#streamPromise) {
      return;
    }

    const ctrl = new AbortController();

    this.#streamAbort = ctrl;
    const promise = this.#startStream(ctrl).finally(() => {
      if (this.#streamPromise === promise) {
        this.#streamPromise = null;
      }

      if (this.#streamAbort === ctrl) {
        this.#streamAbort = null;
      }
    });

    this.#streamPromise = promise;
  }

  public async tick(): Promise<void> {
    const settings = this.#getSettings();

    if (
      this.#running ||
      !this.#guild.enabled ||
      !settings.guildAutomation.enabled ||
      Date.now() - this.#lastPollAt <
        settings.guildAutomation.pollSeconds * 1000
    ) {
      return;
    }

    this.#running = true;
    this.#lastPollAt = Date.now();

    try {
      if (settings.guildAutomation.dueReminderEnabled) {
        await this.runDueReminders();
      }

      if (
        settings.guildAutomation.assignmentsEnabled &&
        !this.#streamConnected
      ) {
        await this.runAssignments();
      }

      await this.#maybeRunWeeklyReport(settings);
    } catch (error) {
      this.#logger.warn("Guild automation tick failed", {
        error: errorMessage(error),
      });
    } finally {
      this.#running = false;
    }
  }

  public async runDueReminders(): Promise<{ notified: number }> {
    this.#guild.assertEnabled();
    const settings = this.#getSettings();
    const saved = await this.#store.cursors.get(DUE_CURSOR);

    if (!saved) {
      const seed = await this.#guild.listDueNodes({
        dueBefore: "1970-01-01T00:00:00Z",
        includeOverdue: false,
        limit: 1,
      });

      await this.#store.cursors.set(DUE_CURSOR, seed.serverTime);

      return { notified: 0 };
    }

    const res = await this.#guild.listDueNodes({
      since: saved,
      advanceHours: settings.guildAutomation.dueAdvanceHours,
      includeOverdue: false,
    });
    const tasks = res.items.flatMap((item) => {
      const deadline = formatDateTime(
        Date.parse(item.dueAt),
        settings.bot.timezone,
      );
      const url = this.#env.guildPublicUrl
        ? `\n${this.#env.guildPublicUrl}/nodes/${item.id}`
        : "";
      const text = `任务即将到期：${item.title}\n截止时间：${deadline}${url}`;

      return item.leaders.map((subject) => ({ subject, text }));
    });
    let notified = 0;
    let retryableFailures = 0;

    for (let i = 0; i < tasks.length; i += DUE_NOTIFY_CONCURRENCY) {
      const results = await Promise.all(
        tasks
          .slice(i, i + DUE_NOTIFY_CONCURRENCY)
          .map((t) =>
            this.#notifySubject(t.subject, t.text, settings.bot.botQQ),
          ),
      );

      for (const r of results) {
        if (r.status === "accepted") {
          notified++;
        } else if (r.status === "failed" || r.status === "indeterminate") {
          retryableFailures++;
        }
      }
    }

    if (notified > 0 || retryableFailures === 0) {
      await this.#store.cursors.set(DUE_CURSOR, res.serverTime);
    }

    return { notified };
  }

  public async runAssignments(): Promise<{ notified: number }> {
    this.#guild.assertEnabled();

    return this.#enqueueEventWork(async () => {
      const settings = this.#getSettings();
      const saved = await this.#store.cursors.get(EVENT_CURSOR);

      if (saved === null) {
        await this.#seedEventCursor();

        return { notified: 0 };
      }

      let cursor = Number(saved);
      let notified = 0;

      while (true) {
        const batch = await this.#guild.listEvents(cursor, 100);
        let blocked = false;

        for (const ev of batch.items) {
          const outcome = await this.#processEvent(ev, settings);

          if (outcome === "retry") {
            blocked = true;

            break;
          }

          if (outcome === "notified") {
            notified++;
          }

          cursor = ev.id;
        }

        await this.#store.cursors.set(EVENT_CURSOR, String(cursor));
        if (blocked || !batch.hasMore) {
          break;
        }
      }

      return { notified };
    });
  }

  public async runWeeklyReport(atMs = Date.now()): Promise<{
    documentId: string;
    title: string;
    url: string;
    created: boolean;
    periodStart: string;
  }> {
    this.#guild.assertEnabled();
    if (!this.#bunko.enabled) {
      throw new Error(
        "Bunko 云文档未配置（BERRY_BUNKO_API_URL / BERRY_BUNKO_API_KEY），无法归档公会周报",
      );
    }

    const settings = this.#getSettings();
    const period = previousNaturalWeek(atMs);
    const data = await this.#guild.getActivitySummary(
      period.start.toISOString(),
      period.end.toISOString(),
    );
    const endDisplay = formatDay(
      period.end.getTime() - 86_400 * 1000,
      "Asia/Shanghai",
    );
    const title = `看板周报 ${period.label} 至 ${endDisplay}`;
    let summary = "本周无新增自动化总结（主模型未配置）。";

    if (settings.mainModel.apiKey && settings.mainModel.model) {
      const reportThinking = resolveThinkingEffort(settings, "report");
      const res = await completeChat({
        apiKey: settings.mainModel.apiKey,
        baseURL: settings.mainModel.baseURL,
        model: settings.mainModel.model,
        timeoutMs: settings.mainModel.timeoutMs,
        maxRetries: 2,
        store: this.#store,
        timeZone: settings.bot.timezone,
        purpose: "report",
        params: {
          temperature: 0.2,
          max_tokens: resolveMaxOutputTokens(settings, "report"),
          ...(reportThinking === "none"
            ? {}
            : { reasoning_effort: reportThinking }),
          messages: [
            {
              role: "system",
              content:
                "你是 BITNP 公会周报整理助手。统计区间为 UTC+8 上一自然周，当前未完成和逾期是生成时刻的实时状态，不是历史快照。只依据提供的数据总结进展、讨论、未完成事项及需要关注的问题，使用标准 GFM 中文 Markdown（禁止原始 HTML 标签、图片语法或公式语法）。",
            },
            {
              role: "user",
              content: JSON.stringify({
                periodStart: data.start,
                periodEndExclusive: data.end,
                snapshotAt: data.snapshotAt,
                createdInPeriod: data.createdNodes.map(({ id, title: t }) => ({
                  id,
                  title: t,
                })),
                completedInPeriod: data.completedNodes.map(
                  ({ id, title: t }) => ({ id, title: t }),
                ),
                commentsInPeriod: data.recentComments
                  .slice(0, 100)
                  .map((c) => ({
                    nodeId: c.nodeId,
                    nodeTitle: c.nodeTitle,
                    body: c.bodyPreview,
                  })),
                currentlyOpenCount: data.openCount,
                currentlyOverdue: data.overdueNodes.map((n) => ({
                  id: n.id,
                  title: n.title,
                  dueAt: n.dueAt,
                })),
              }),
            },
          ],
        },
      });

      summary = res.choices[0]?.message?.content?.trim() || summary;
    }

    const markdown = `# ${title}

统计区间：[${period.start.toISOString()}, ${period.end.toISOString()})
状态采集时间：${formatDateTime(Date.parse(data.snapshotAt), "Asia/Shanghai")} (UTC+8)

- 周内新增：${data.createdCount}
- 周内完成：${data.completedCount}
- 周内评论：${data.commentCount}
- 当前未完成：${data.openCount}
- 当前逾期：${data.overdueCount}

${summary}
`;
    const published = await this.#bunko.publishOrAppend({
      title,
      folderId: settings.guildAutomation.weeklyFolderId || null,
      markdown,
      idempotencyKey: `guild-weekly:${period.label}:${Math.floor(atMs / 1000)}`,
    });
    const url = await this.#shortlink.shortenOrFallback(published.url);

    await this.#store.cursors.set(WEEKLY_CURSOR, period.label);
    this.#logger.info("Published guild weekly report to Bunko", {
      documentId: published.documentId,
      title: published.title,
      created: published.created,
      url,
    });

    return {
      documentId: published.documentId,
      title: published.title,
      url,
      created: published.created,
      periodStart: period.label,
    };
  }

  #shouldStream(): boolean {
    const settings = this.#getSettings();

    return (
      this.#started &&
      this.#guild.enabled &&
      settings.guildAutomation.enabled &&
      settings.guildAutomation.assignmentsEnabled
    );
  }

  async #stopStream(): Promise<void> {
    this.#streamConnected = false;
    this.#streamAbort?.abort();
    this.#streamAbort = null;
    await this.#streamPromise?.catch(() => undefined);
  }

  #startStream(ctrl: AbortController): Promise<void> {
    return runSseLoop({
      name: "Guild",
      logger: this.#logger,
      signal: ctrl.signal,
      shouldContinue: () => this.#shouldStream(),
      buildRequest: async () => {
        const after = await this.#enqueueEventWork(async () => {
          const saved = await this.#store.cursors.get(EVENT_CURSOR);

          return saved === null ? this.#seedEventCursor() : Number(saved);
        });

        return this.#guild.eventStreamRequest(after);
      },
      onConnected: () => {
        this.#streamConnected = true;
      },
      onDisconnected: () => {
        this.#streamConnected = false;
      },
      onEvent: async (frame) => {
        if (!frame.data) {
          return;
        }

        let parsed: GuildEvent;

        try {
          parsed = JSON.parse(frame.data) as GuildEvent;
        } catch {
          this.#logger.warn("Ignored malformed Guild SSE event", {
            event: frame.event,
          });

          return;
        }

        await this.#enqueueEventWork(async () => {
          const saved = await this.#store.cursors.get(EVENT_CURSOR);

          if (parsed.id <= (saved ? Number(saved) : 0)) {
            return;
          }

          if (
            (await this.#processEvent(parsed, this.#getSettings())) === "retry"
          ) {
            throw new Error(
              `Deferred Guild event #${parsed.id} due to transient delivery failure`,
            );
          }

          await this.#store.cursors.set(EVENT_CURSOR, String(parsed.id));
        });
      },
    });
  }

  async #seedEventCursor(): Promise<number> {
    const seed = await this.#guild.listEvents(0, 1);

    await this.#store.cursors.set(EVENT_CURSOR, String(seed.latestId));

    return seed.latestId;
  }

  #enqueueEventWork<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#eventQueue.then(fn, fn);

    this.#eventQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  async #processEvent(
    ev: GuildEvent,
    settings: RuntimeSettings,
  ): Promise<"notified" | "skipped" | "retry"> {
    if (ev.kind !== "member.assigned") {
      return "skipped";
    }

    const subject =
      typeof ev.payload.subject === "string" ? ev.payload.subject.trim() : "";

    if (
      !subject ||
      (ev.payload.onCreate === true && subject === ev.actorSubject)
    ) {
      return "skipped";
    }

    const roleLabel = ev.payload.role === "leader" ? "负责人" : "成员";
    const rawTitle =
      typeof ev.payload.nodeTitle === "string"
        ? ev.payload.nodeTitle.trim()
        : "";
    const title = rawTitle || (ev.nodeId ? `节点 #${ev.nodeId}` : "公会任务");
    const url =
      ev.nodeId && this.#env.guildPublicUrl
        ? `\n${this.#env.guildPublicUrl}/nodes/${ev.nodeId}`
        : "";
    const assignor =
      ev.actorSubject && ev.actorSubject !== subject
        ? await this.#directory
            .bySubject(ev.actorSubject)
            .then((u) => u?.name?.trim() || "")
            .catch(() => "")
        : "";
    const text = assignor
      ? `${assignor} 已将你指定为公会任务的${roleLabel}：${title}${url}`
      : `你已被指定为公会任务的${roleLabel}：${title}${url}`;
    const outcome = await this.#notifySubject(
      subject,
      text,
      settings.bot.botQQ,
    );

    return outcome.status === "accepted"
      ? "notified"
      : outcome.status === "skipped_no_qq"
        ? "skipped"
        : "retry";
  }

  async #maybeRunWeeklyReport(settings: RuntimeSettings): Promise<void> {
    const { weeklyReportEnabled, weeklySchedule } = settings.guildAutomation;

    if (!weeklyReportEnabled || !weeklySchedule) {
      return;
    }

    const storedNext = await this.#store.cursors.get(WEEKLY_NEXT_RUN_CURSOR);
    const now = Date.now();

    if (storedNext && now < Number(storedNext)) {
      return;
    }

    if (storedNext) {
      await this.runWeeklyReport(now);
    }

    const next = computeNextRunAt(weeklySchedule, now, "Asia/Shanghai");

    if (next !== null) {
      await this.#store.cursors.set(WEEKLY_NEXT_RUN_CURSOR, String(next));
    }
  }

  async #notifySubject(
    subject: string,
    text: string,
    botQQ: string,
  ): Promise<SubjectNotifyOutcome> {
    const outcome = await notifySubjectByQQ({
      directory: this.#directory,
      gateway: this.#gateway,
      subject,
      text,
      botQQ,
    });

    if (outcome.status === "skipped_no_qq") {
      this.#logger.warn("Skipped notification: no QQ binding", { subject });
    } else if (
      outcome.status === "failed" ||
      outcome.status === "indeterminate"
    ) {
      this.#logger.warn("Guild notification failed", {
        subject,
        outcome: outcome.status,
        error: outcome.error,
      });
    }

    return outcome;
  }
}
