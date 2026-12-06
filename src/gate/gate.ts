import type { RuntimeSettings } from "../config/settings.ts";
import type { MessageGatewayClient } from "../gateway/client.ts";
import type { IdentityDirectory } from "../identity/keycloak.ts";
import type { AccessRole } from "../identity/permissions.ts";
import { resolveAccessRole } from "../identity/permissions.ts";
import type { MediaProcessor } from "../media/processor.ts";
import type { Store } from "../store/index.ts";
import type { GateAction, JobRecord, MessageRecord } from "../types.ts";
import { Logger } from "../utils/logger.ts";
import type { GateBotActivity, SmallModelClassifier } from "./classifier.ts";

const RESET_CMD_RE = /^(?:#new#|\/new)$/i;

function isResetCommand(message: MessageRecord, botQQ: string): boolean {
  if (message.segments.length === 0) {
    return RESET_CMD_RE.test(message.text.trim());
  }

  let plain = "";

  for (const seg of message.segments) {
    if (seg.type === "at") {
      const qq = String(seg.data.qq ?? "").trim();

      if (qq && (!botQQ || qq !== botQQ)) {
        return false;
      }
    } else if (seg.type === "text") {
      plain += String(seg.data.text ?? "");
    } else if (seg.type !== "reply") {
      return false;
    }
  }

  return RESET_CMD_RE.test(plain.trim());
}

export class MessageGate {
  #store: Store;
  #classifier: SmallModelClassifier;
  #gateway: MessageGatewayClient;
  #media: MediaProcessor;
  #directory: IdentityDirectory;
  #getSettings: () => RuntimeSettings;
  #wake: () => void;
  #logger = new Logger("gate");

  constructor(
    store: Store,
    classifier: SmallModelClassifier,
    gateway: MessageGatewayClient,
    media: MediaProcessor,
    directory: IdentityDirectory,
    getSettings: () => RuntimeSettings,
    wake: () => void,
  ) {
    this.#store = store;
    this.#classifier = classifier;
    this.#gateway = gateway;
    this.#media = media;
    this.#directory = directory;
    this.#getSettings = getSettings;
    this.#wake = wake;
  }

  async #resolveRole(
    userId: string,
    settings: RuntimeSettings,
  ): Promise<AccessRole> {
    if (settings.policy.adminQQs.includes(userId)) {
      return "admin";
    }

    if (!this.#directory.enabled) {
      return "guest";
    }

    const identity = await this.#directory.byQQ(userId).catch(() => null);

    return resolveAccessRole({
      userId,
      adminQQs: settings.policy.adminQQs,
      permissions: identity?.permissions,
    });
  }

  #recordL0(message: MessageRecord, action: GateAction, reason: string) {
    return this.#store.gate.record({
      chatKey: message.chatKey,
      messageId: message.id,
      action,
      stage: "l0_rule",
      confidence: 1,
      reason,
      model: "l0-rule",
      durationMs: 0,
    });
  }

  public async ingest(message: MessageRecord): Promise<void> {
    if (message.isBot) {
      return;
    }

    const settings = this.#getSettings();
    const chat = await this.#store.chats.ensure(message.kind, message.chatId, {
      enabled:
        message.kind === "group"
          ? settings.policy.groupDefaultMode !== "off"
          : settings.policy.privateDefaultEnabled,
      triggerMode:
        message.kind === "group"
          ? settings.policy.groupDefaultMode
          : "smart_observe",
    });
    const isDirect =
      message.kind === "private" || message.mentionedBot || message.quotedBot;

    if (
      !chat.enabled ||
      (message.kind === "group" && chat.triggerMode === "off")
    ) {
      if (isDirect) {
        await this.#recordL0(message, "ignore", "该会话或群触发模式当前已关闭");
      }

      return;
    }

    let cachedRole: AccessRole | null = null;
    const getRole = async (): Promise<AccessRole> =>
      (cachedRole ??= await this.#resolveRole(message.userId, settings));

    if (
      message.kind === "private" &&
      settings.policy.privateAccessMode !== "all"
    ) {
      const role = await getRole();
      const adminsOnly = settings.policy.privateAccessMode === "admins_only";

      if (adminsOnly ? role !== "admin" : role === "guest") {
        await this.#recordL0(
          message,
          "ignore",
          adminsOnly
            ? "私聊门禁已设为仅管理员或网协管理层开放，已忽略私聊"
            : "私聊门禁已设为仅管理员及网协在籍成员开放，已忽略外部人员私聊",
        );

        return;
      }
    }

    if (
      message.kind === "group" &&
      chat.triggerMode === "mention_only" &&
      !message.mentionedBot &&
      !message.quotedBot
    ) {
      return;
    }

    if (isDirect && isResetCommand(message, settings.bot.botQQ)) {
      const admin = (await getRole()) === "admin";

      if (admin) {
        const maxId = await this.#store.messages.maxId();

        await this.#store.conversations.reset(Math.max(message.id, maxId));
      }

      await Promise.all([
        this.#recordL0(
          message,
          "ignore",
          admin
            ? "管理员执行全局上下文重置指令（#NEW# / /new）"
            : "非管理员尝试执行重置上下文指令，已拒绝",
        ),
        this.#gateway.dispatchUnit(
          message.chatKey,
          {
            kind: "qq_reply",
            text: admin
              ? "已开启新的全局对话上下文，新的对话开始啦。"
              : "树莓娘当前使用全局统一上下文，仅管理员或网协管理层可开启新对话（#NEW# / /new）。",
            quoteMessageId: message.onebotMessageId,
          },
          settings.bot.botQQ,
        ),
      ]);

      return;
    }

    if (
      settings.policy.adminBypassGate &&
      isDirect &&
      !message.onebotMessageId.startsWith("poke:") &&
      (await getRole()) === "admin"
    ) {
      await Promise.all([
        this.#recordL0(
          message,
          "reply",
          "管理员/管理层直连指令，跳过小模型分类",
        ),
        this.#enqueueInvoke([message], { [message.userId]: "admin" }),
      ]);
      this.#wake();

      return;
    }

    await this.#store.jobs.coalesceGateBatch(
      message.chatKey,
      message.id,
      isDirect
        ? message.receivedAt
        : message.receivedAt + settings.gateModel.batchWindowMs,
    );
    this.#wake();
  }

  public async processBatch(job: JobRecord<"gate_batch">): Promise<void> {
    const settings = this.#getSettings();
    const [chat, rawCandidates, head] = await Promise.all([
      this.#store.chats.get(job.payload.chatKey),
      this.#store.messages.getByIds(job.payload.messageIds),
      this.#store.conversations.head(),
    ]);

    if (!chat?.enabled) {
      return;
    }

    const active = rawCandidates.filter(
      (m) => m.recalledAt === null && !m.isBot && m.id > head.afterMessageId,
    );

    if (active.length === 0) {
      return;
    }

    const activeIds = new Set(active.map((m) => m.id));
    const userIds = [...new Set(active.map((m) => m.userId))];
    const ctxLimit = settings.gateModel.contextMessages;

    const [recentContext, memIndex, rolePairs, botActivity] = await Promise.all(
      [
        ctxLimit > 0
          ? this.#loadRecent(chat, ctxLimit, head.afterMessageId, activeIds)
          : Promise.resolve([]),
        this.#store.memories.index(chat.chatKey, userIds),
        Promise.all(
          userIds.map(
            async (u) => [u, await this.#resolveRole(u, settings)] as const,
          ),
        ),
        chat.kind === "group"
          ? this.#loadBotActivity(chat.chatKey, settings)
          : Promise.resolve(undefined),
        this.#media.waitForMessages(active.map((m) => m.id)),
      ],
    );
    const senderRoles = Object.fromEntries(rolePairs) as Record<
      string,
      AccessRole
    >;
    const textMap = await this.#media.enrichMessagesText(chat.chatKey, [
      ...active,
      ...recentContext,
    ]);
    const { results, model, durationMs } = await this.#classifier.classifyBatch(
      settings,
      chat,
      active.map((m) => ({ ...m, text: textMap.get(m.id) ?? m.text })),
      recentContext.map((m) => ({
        id: m.id,
        userId: m.userId,
        senderName: m.senderName,
        text: textMap.get(m.id) ?? m.text,
        isBot: m.isBot,
        sentAt: m.sentAt,
      })),
      { global: memIndex.global, chat: memIndex.chat, users: memIndex.users },
      senderRoles,
      { jobId: job.id, botActivity },
    );

    const byId = new Map(active.map((m) => [m.id, m]));
    const replyMessages: MessageRecord[] = [];
    const memoryIds: number[] = [];
    const records = results.map((d) => {
      const msg = byId.get(d.messageId)!;
      const action =
        d.action === "memory" && senderRoles[msg.userId] !== "admin"
          ? "ignore"
          : d.action;

      if (action === "reply") {
        replyMessages.push(msg);
      } else if (action === "memory") {
        memoryIds.push(msg.id);
      }

      return {
        chatKey: chat.chatKey,
        messageId: d.messageId,
        action,
        stage: "l1_classifier" as const,
        confidence: d.confidence,
        reason:
          action === d.action
            ? d.reason
            : `${d.reason}（非管理员不触发静默记忆写入，已忽略）`,
        model,
        durationMs,
      };
    });

    await Promise.all([
      this.#store.gate.recordBatch(records),
      ...memoryIds.map((id) =>
        this.#store.jobs.enqueue(
          "memory_update",
          `memory:${chat.chatKey}:${id}`,
          chat.chatKey,
          { chatKey: chat.chatKey, messageId: id },
        ),
      ),
    ]);

    if (replyMessages.length > 0) {
      await this.#enqueueInvoke(replyMessages, senderRoles);
      this.#wake();
    } else if (memoryIds.length > 0) {
      this.#wake();
    }

    this.#logger.info("Gate batch processed", {
      chatKey: chat.chatKey,
      candidates: active.length,
      replies: replyMessages.length,
      durationMs,
    });
  }

  async #loadRecent(
    chat: Pick<MessageRecord, "chatKey" | "kind" | "chatId">,
    ctxLimit: number,
    afterId: number,
    activeIds: ReadonlySet<number>,
  ): Promise<MessageRecord[]> {
    let rows = await this.#store.messages.recent(
      chat.chatKey,
      ctxLimit + activeIds.size,
      { afterId },
    );

    if (rows.length < ctxLimit && this.#gateway.configured) {
      await this.#gateway.warmChatHistory(
        chat.kind,
        chat.chatId,
        Math.max(50, ctxLimit * 4),
      );
      rows = await this.#store.messages.recent(
        chat.chatKey,
        ctxLimit + activeIds.size,
        { afterId },
      );
    }

    return rows.filter((m) => !activeIds.has(m.id)).slice(-ctxLimit);
  }

  async #loadBotActivity(
    chatKey: string,
    settings: RuntimeSettings,
  ): Promise<GateBotActivity> {
    const windowMinutes = settings.gateModel.cooldownWindowMinutes;
    const softLimit = settings.gateModel.proactiveSoftLimit;
    const stats = await this.#store.gate.recentReplyStats(
      chatKey,
      windowMinutes * 60_000,
    );

    return {
      windowMinutes,
      proactiveReplies: stats.proactiveReplies,
      totalReplies: stats.totalReplies,
      softLimit,
      cooldownActive: softLimit > 0 && stats.proactiveReplies >= softLimit,
      secondsSinceLastReply:
        stats.lastReplyAt === null
          ? null
          : Math.max(0, Math.round((Date.now() - stats.lastReplyAt) / 1000)),
    };
  }

  async #enqueueInvoke(
    messages: MessageRecord[],
    senderRoles: Record<string, AccessRole>,
  ): Promise<void> {
    const byRole = new Map<AccessRole, MessageRecord[]>();

    for (const msg of messages) {
      const role = senderRoles[msg.userId] ?? "guest";
      const list = byRole.get(role) ?? [];

      list.push(msg);
      byRole.set(role, list);
    }

    for (const [accessRole, group] of byRole.entries()) {
      const first = group[0]!;
      const last = group.at(-1)!;
      const single = new Set(group.map((m) => m.userId)).size === 1;

      await this.#store.jobs.coalesceInvoke({
        source: "qq_batch",
        chatKey: first.chatKey,
        kind: first.kind,
        chatId: first.chatId,
        triggerMessageIds: group.map((m) => m.id),
        accessRole,
        ...(single
          ? { senderId: last.userId, senderName: last.senderName }
          : {}),
      });
    }
  }
}
