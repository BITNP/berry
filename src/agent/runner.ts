import { setTimeout as delay } from "node:timers/promises";

import { isGroupAllowed, resolveThinkingEffort } from "../config/settings.ts";
import { extractMessageMentions } from "../gateway/segments.ts";
import type { DirectoryUser } from "../identity/keycloak.ts";
import type { AccessRole } from "../identity/permissions.ts";
import { resolveAccessRole } from "../identity/permissions.ts";
import type { ToolRegistry } from "../tools/index.ts";
import { createDefaultMainToolRegistry } from "../tools/index.ts";
import type { AgentServices, ToolContext } from "../tools/types.ts";
import type {
  MessageRecord,
  OutputUnit,
  TurnMessage,
  UnifiedInput,
} from "../types.ts";
import { Logger } from "../utils/logger.ts";
import { formatDateTime } from "../utils/time.ts";
import { ConversationCompactor } from "./compactor.ts";
import type { PlannedOutput, RawOutputUnit } from "./dispatch.ts";
import {
  agentOutputSchema,
  computeReplyPaceDelayMs,
  planOutputUnits,
} from "./dispatch.ts";
import { runChatToolLoop } from "./loop.ts";
import { ModelIds } from "./model-ids.ts";
import { buildStaticSystemPrompt } from "./prompt.ts";
import type { SubagentRegistry } from "./subagents/index.ts";
import { createDefaultSubagentRegistry } from "./subagents/index.ts";

const ROLE_RANK: Record<AccessRole, number> = { guest: 0, member: 1, admin: 2 };
const MAX_PERSISTED_TOOL_CHARS = 1500;

const truncate = (text: string, limit: number): string =>
  text.length <= limit
    ? text
    : `${text.slice(0, limit)}…[原长 ${text.length} 字，已截断前 ${limit} 字]`;

const clipTapeMessages = (messages: readonly TurnMessage[]): TurnMessage[] =>
  messages.map((m) =>
    m.role === "tool" && m.content.length > MAX_PERSISTED_TOOL_CHARS
      ? {
          ...m,
          content: `${m.content.slice(0, MAX_PERSISTED_TOOL_CHARS)}…[已截断工具输出，原长 ${m.content.length} 字]`,
        }
      : m,
  );

export class BerryAgent {
  #services: AgentServices;
  #mainTools: ToolRegistry;
  #compactor: ConversationCompactor;
  #logger = new Logger("agent");

  constructor(
    services: AgentServices,
    options: { subagents?: SubagentRegistry; mainTools?: ToolRegistry } = {},
  ) {
    this.#services = services;
    const subagents = options.subagents ?? createDefaultSubagentRegistry();

    this.#mainTools =
      options.mainTools ?? createDefaultMainToolRegistry(subagents);
    this.#compactor = new ConversationCompactor(services.store);
  }

  public async invoke(
    input: UnifiedInput,
    options?: { jobId?: number | null },
  ): Promise<{ units: OutputUnit[]; mutated: boolean }> {
    const { store, gateway, media, directory } = this.#services;
    const settings = this.#services.getSettings();
    const isGroup = input.kind === "group";

    // Wave 1: independent reads.
    const [
      allChats,
      head,
      recentSenders,
      rawTriggers,
      stickerCatalog,
      botProfile,
    ] = await Promise.all([
      store.chats.list(),
      store.conversations.head(),
      store.messages.recentSenderIds(200),
      store.messages.getByIds(input.triggerMessageIds),
      store.stickers.searchApproved("", 12),
      isGroup && gateway.configured && settings.bot.botQQ
        ? gateway
            .getGroupMemberProfile(input.chatId, settings.bot.botQQ)
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    let requestMessages = rawTriggers.filter(
      (m) => m.recalledAt === null && m.id > head.afterMessageId,
    );

    if (input.source === "qq_batch" && requestMessages.length > 0) {
      const existingReplies = await store.messages.findBotRepliesTo(
        input.chatKey,
        requestMessages.map((m) => m.onebotMessageId),
      );
      const repliedIds = new Set(
        existingReplies
          .filter((r) => r.recalledAt === null && r.replyToMessageId)
          .map((r) => r.replyToMessageId!),
      );

      if (repliedIds.size > 0) {
        requestMessages = requestMessages.filter(
          (m) => !repliedIds.has(m.onebotMessageId),
        );
      }
    }

    if (input.source === "qq_batch" && requestMessages.length === 0) {
      return { units: [], mutated: false };
    }

    const chat = allChats.find((c) => c.chatKey === input.chatKey) ?? null;
    const ids = new ModelIds().seedChats(allChats).seedUsers(recentSenders);
    const requestIdSet = new Set(requestMessages.map((m) => m.id));
    const isSystem =
      input.source === "admin_inject" || input.source === "schedule";

    const speakerMap = new Map<string, string>();

    for (const m of requestMessages) {
      if (!speakerMap.has(m.userId)) {
        speakerMap.set(m.userId, m.senderName);
      }
    }

    if (speakerMap.size === 0 && input.senderId) {
      speakerMap.set(input.senderId, input.senderName ?? input.senderId);
    }

    const speakerEntries = [...speakerMap.entries()];
    const speakerIds = speakerEntries.map(([uid]) => uid);

    // Wave 2: quotes, recent context, speaker identities/profiles, memories, impressions, media wait.
    const [
      quotedMessages,
      recentContext,
      resolvedSpeakers,
      speakerProfiles,
      memIndex,
      impressionsByUser,
    ] = await Promise.all([
      this.#loadQuotes(input.chatKey, requestMessages, requestIdSet),
      this.#loadRecent(
        input,
        head.afterMessageId,
        requestMessages,
        requestIdSet,
      ),
      Promise.all(
        speakerEntries.map(async ([userId, displayName]) => {
          const identity = await directory.byQQ(userId).catch(() => null);

          return {
            userId,
            displayName,
            identity,
            role: resolveAccessRole({
              userId,
              adminQQs: settings.policy.adminQQs,
              permissions: identity?.permissions,
              isSystemSource: isSystem,
            }),
          };
        }),
      ),
      isGroup && gateway.configured
        ? Promise.all(
            speakerIds.map((uid) =>
              gateway
                .getGroupMemberProfile(input.chatId, uid)
                .catch(() => null),
            ),
          )
        : Promise.resolve(speakerIds.map(() => null)),
      store.memories.index(input.chatKey, speakerIds),
      store.impressions.getMany(speakerIds),
      media.waitForMessages(requestMessages.map((m) => m.id)),
    ]);

    const role: AccessRole =
      resolvedSpeakers.length === 0
        ? resolveAccessRole({
            userId: null,
            adminQQs: settings.policy.adminQQs,
            isSystemSource: isSystem,
          })
        : resolvedSpeakers.reduce<AccessRole>(
            (low, s) => (ROLE_RANK[s.role] < ROLE_RANK[low] ? s.role : low),
            resolvedSpeakers[0]!.role,
          );
    const multiSpeaker = resolvedSpeakers.length > 1;
    const singleSpeaker = multiSpeaker ? null : (resolvedSpeakers[0] ?? null);
    const speakerQQ = singleSpeaker?.userId ?? null;
    const roleByUid = new Map(resolvedSpeakers.map((s) => [s.userId, s.role]));
    const profileByUid = new Map(
      speakerIds.flatMap((uid, i) =>
        speakerProfiles[i] ? [[uid, speakerProfiles[i]]] : [],
      ),
    );

    if (quotedMessages.length > 0) {
      await media.waitForMessages(quotedMessages.map((m) => m.id));
    }

    const visibleMsgs = [
      ...requestMessages,
      ...quotedMessages,
      ...recentContext,
    ];
    const mentionQQs = new Set<string>();

    for (const msg of visibleMsgs) {
      for (const seg of msg.segments) {
        const qq = seg.type === "at" ? String(seg.data.qq ?? "").trim() : "";

        if (qq && /^\d+$/.test(qq)) {
          mentionQQs.add(qq);
        }
      }
    }

    // Wave 3: role-scoped Tape view + enrichment + mention names in parallel.
    const [conversation, enrichedText, knownNames] = await Promise.all([
      store.conversations.buildView({ role, chatKey: input.chatKey }),
      media.enrichMessagesText(input.chatKey, visibleMsgs, ids),
      mentionQQs.size > 0
        ? media.resolveUserNames(input.chatKey, mentionQQs, visibleMsgs)
        : Promise.resolve(new Map<string, string>()),
    ]);

    for (const m of visibleMsgs) {
      if (!m.isBot && m.senderName.trim() && !knownNames.has(m.userId)) {
        knownNames.set(m.userId, m.senderName.trim());
      }
    }

    for (const s of resolvedSpeakers) {
      if (s.displayName.trim() && !knownNames.has(s.userId)) {
        knownNames.set(s.userId, s.displayName.trim());
      }
    }

    const matchedJargon = await store.jargon.matchInText(
      visibleMsgs.map((m) => enrichedText.get(m.id) ?? m.text).join("\n"),
      8,
    );

    const fmtSpeaker = (
      s: {
        userId: string;
        displayName: string;
        identity: DirectoryUser | null;
        role: AccessRole;
      },
      withImp: boolean,
    ) => {
      const gp = profileByUid.get(s.userId);
      const imp = withImp
        ? impressionsByUser.get(s.userId)?.impression
        : undefined;

      return {
        userRef: ids.userRef(s.userId),
        displayName: s.displayName,
        role: s.role,
        ...(gp ? { qqGroupRole: gp.role } : {}),
        ...(gp?.title ? { qqGroupTitle: gp.title } : {}),
        ...(imp ? { impression: imp } : {}),
        keycloak: s.identity
          ? {
              bound: true,
              admitted: s.identity.permissions.admitted,
              subject: s.identity.subject,
              name: s.identity.name,
              departments: s.identity.permissions.accessDepartments,
              positions: s.identity.permissions.positions.map((p) => p.label),
            }
          : { bound: false, admitted: false },
      };
    };

    const mapMsg = (
      m: MessageRecord,
      opts: { includeRole?: boolean; maxChars?: number } = {},
    ) => {
      const mentions = extractMessageMentions(m.segments, settings.bot.botQQ, {
        ids,
        userNames: knownNames,
      });

      return {
        id: m.id,
        quoteRef: ids.messageRef(m.onebotMessageId, m.chatKey),
        ...(m.replyToMessageId
          ? {
              replyToQuoteRef: ids.messageRef(m.replyToMessageId, m.chatKey),
            }
          : {}),
        userRef: ids.userRef(m.userId),
        senderName: m.isBot ? "树莓娘(bot)" : m.senderName,
        ...(opts.includeRole && roleByUid.has(m.userId)
          ? { role: roleByUid.get(m.userId) }
          : {}),
        mentionedBot: m.mentionedBot,
        ...(mentions.mentionedAll ? { mentionedAll: true } : {}),
        ...(mentions.mentionedUsers.length > 0
          ? {
              mentionedUsers: mentions.mentionedUsers.map((u) => ({
                userRef: u.userRef!,
                ...(u.name ? { name: u.name } : {}),
              })),
            }
          : {}),
        text: truncate(enrichedText.get(m.id) ?? m.text, opts.maxChars ?? 3000),
        time: formatDateTime(m.sentAt, settings.bot.timezone),
      };
    };

    const coreEnvelope = {
      now: formatDateTime(Date.now(), settings.bot.timezone),
      source: input.source,
      chat: {
        kind: input.kind,
        targetRef: isGroup
          ? ids.groupRef(input.chatId)
          : ids.userRef(input.chatId),
        title: chat?.title ?? "",
        ...(botProfile?.role ? { botQqGroupRole: botProfile.role } : {}),
      },
      speaker: singleSpeaker ? fmtSpeaker(singleSpeaker, false) : null,
      ...(multiSpeaker
        ? { speakers: resolvedSpeakers.map((s) => fmtSpeaker(s, false)) }
        : {}),
      requestMessages: requestMessages.map((m) =>
        mapMsg(m, { includeRole: multiSpeaker }),
      ),
      ...(quotedMessages.length > 0
        ? { quotedMessages: quotedMessages.map((m) => mapMsg(m)) }
        : {}),
      ...(input.content ? { instruction: input.content } : {}),
    };

    const knownGroups = allChats
      .filter(
        (c) =>
          c.kind === "group" &&
          (role === "admin" || c.chatKey === input.chatKey),
      )
      .map((c) => ({ targetRef: ids.groupRef(c.chatId), title: c.title }));

    const fullTurnPayload = {
      ...coreEnvelope,
      chat: {
        ...coreEnvelope.chat,
        ...(chat?.stylePrompt.trim()
          ? { styleHint: chat.stylePrompt.trim() }
          : {}),
      },
      speaker: singleSpeaker ? fmtSpeaker(singleSpeaker, true) : null,
      ...(multiSpeaker
        ? { speakers: resolvedSpeakers.map((s) => fmtSpeaker(s, true)) }
        : {}),
      ...(matchedJargon.length > 0 ? { jargonHints: matchedJargon } : {}),
      ...(stickerCatalog.items.length > 0
        ? {
            availableStickers: {
              total: stickerCatalog.libraryTotal,
              items: stickerCatalog.items.map((item) => ({
                stickerId: item.id,
                meaning: item.meaning.slice(0, 60),
                tags: item.tags.slice(0, 5),
              })),
            },
          }
        : {}),
      ...(conversation.handoff
        ? {
            conversationHandoff: {
              anchorEntryId: conversation.anchorEntryId,
              ...conversation.handoff,
            },
          }
        : {}),
      recentContext: recentContext.map((m) => mapMsg(m, { maxChars: 600 })),
      ...(knownGroups.length > 0 ? { knownGroups } : {}),
      memoryIndex: {
        global: memIndex.global,
        chat: memIndex.chat,
        user: multiSpeaker
          ? resolvedSpeakers.flatMap((s) =>
              (memIndex.users[s.userId] ?? []).map((e) => ({
                userRef: ids.userRef(s.userId),
                ...e,
              })),
            )
          : memIndex.user,
      },
    };

    const toolCtx: ToolContext = {
      services: this.#services,
      actor: {
        chatKey: input.chatKey,
        senderQQ: speakerQQ,
        actorSubject: singleSpeaker?.identity?.subject ?? null,
        actorName: multiSpeaker
          ? resolvedSpeakers.map((s) => s.displayName).join(" / ")
          : (singleSpeaker?.identity?.name ??
            singleSpeaker?.displayName ??
            null),
        role,
        ...(multiSpeaker ? { multiSpeaker: true } : {}),
        triggerMessageId: requestMessages.at(-1)?.id ?? null,
      },
      ids,
      trace: {
        jobId: options?.jobId ?? null,
        messageIds: requestMessages.map((m) => m.id),
      },
    };

    const planCtx = {
      store,
      ids,
      input,
      requestMessages,
      speakerQQ,
      role,
      botQQ: settings.bot.botQQ,
      isGroupAllowed: (groupId: string) => isGroupAllowed(settings, groupId),
      userNames: knownNames,
    };
    const cachedPlan: {
      entry: { raw: readonly RawOutputUnit[]; plan: PlannedOutput } | null;
    } = { entry: null };

    const result = await runChatToolLoop({
      purpose: "dialog",
      chatKey: input.chatKey,
      jobId: options?.jobId ?? null,
      messageIds: requestMessages.map((m) => m.id),
      settings,
      store,
      systemPrompt: buildStaticSystemPrompt({
        personaPrompt: settings.bot.personaPrompt,
        appearance: settings.bot.appearance,
        capabilities: this.#mainTools.describeCapabilities(this.#services),
      }),
      history: conversation.messages,
      userContent: JSON.stringify(fullTurnPayload),
      tools: this.#mainTools.resolve(toolCtx),
      maxRounds: 12,
      outputSchema: agentOutputSchema,
      validateOutput: async (output) => {
        const plan = await planOutputUnits(output.units, planCtx);

        cachedPlan.entry = { raw: output.units, plan };

        return plan.retryIssue;
      },
      thinkingEffort: resolveThinkingEffort(settings, "dialog"),
    });

    const plan =
      cachedPlan.entry?.raw === result.structured.units
        ? cachedPlan.entry.plan
        : await planOutputUnits(result.structured.units, planCtx);

    for (const detail of plan.errors) {
      this.#logger.warn("Dropped output unit during dispatch", {
        chatKey: input.chatKey,
        detail,
      });
    }

    const pacedChats = new Set<string>();

    for (const { targetChatKey, unit } of plan.dispatches) {
      const paced = unit.kind === "qq_reply" || unit.kind === "qq_image";

      if (paced && pacedChats.has(targetChatKey)) {
        const ms = computeReplyPaceDelayMs(
          unit.kind === "qq_reply" ? unit.text : (unit.summary ?? ""),
          settings.bot.replyPaceMinMs,
          settings.bot.replyPaceMaxMs,
        );

        if (ms > 0) {
          await delay(ms);
        }
      }

      await gateway.dispatchUnit(targetChatKey, unit, settings.bot.botQQ);
      if (paced) {
        pacedChats.add(targetChatKey);
      }
    }

    const units = plan.dispatches.map((d) => d.unit);

    if (units.length > 0 || result.mutated) {
      const updated = await store.conversations.appendTurn(
        conversation.sessionId,
        [
          { role: "user", content: JSON.stringify(coreEnvelope) },
          ...clipTapeMessages(result.turnMessages),
        ],
        { chatKey: input.chatKey },
      );

      if (updated) {
        this.#compactor.schedule(settings, result.lastPromptTokens);
      }
    }

    this.#logger.info("Invocation finished", {
      chatKey: input.chatKey,
      units: units.length,
      mutated: result.mutated,
    });

    return { units, mutated: result.mutated };
  }

  async #loadQuotes(
    chatKey: UnifiedInput["chatKey"],
    requests: readonly MessageRecord[],
    seen: ReadonlySet<number>,
  ): Promise<MessageRecord[]> {
    const out: MessageRecord[] = [];
    const seenIds = new Set(seen);
    let frontier = requests
      .map((m) => m.replyToMessageId)
      .filter((id): id is string => Boolean(id));

    for (let hop = 0; hop < 2 && frontier.length > 0; hop++) {
      const found = await this.#services.store.messages.findByOnebotIds(
        chatKey,
        frontier,
      );
      const next: string[] = [];

      for (const id of frontier) {
        const msg = found.get(id);

        if (msg?.recalledAt !== null || seenIds.has(msg.id)) {
          continue;
        }

        seenIds.add(msg.id);
        out.push(msg);
        if (msg.replyToMessageId) {
          next.push(msg.replyToMessageId);
        }
      }

      frontier = next;
    }

    return out;
  }

  async #loadRecent(
    input: UnifiedInput,
    afterId: number,
    requestMessages: readonly MessageRecord[],
    requestIds: ReadonlySet<number>,
  ): Promise<MessageRecord[]> {
    const { store, gateway } = this.#services;
    const limit = requestIds.size === 0 ? 12 : 20 + requestIds.size;
    let beforeId: number | undefined;

    if (input.source === "qq_batch" && requestMessages.length > 0) {
      let latest = requestMessages[0]!;

      for (const msg of requestMessages) {
        if (
          msg.sentAt > latest.sentAt ||
          (msg.sentAt === latest.sentAt && msg.id > latest.id)
        ) {
          latest = msg;
        }
      }

      beforeId = latest.id;
    }

    let rows = await store.messages.recent(input.chatKey, limit, {
      afterId,
      beforeId,
    });

    if (rows.length < 6 && gateway.configured) {
      await gateway.warmChatHistory(input.kind, input.chatId, 100);
      rows = await store.messages.recent(input.chatKey, limit, {
        afterId,
        beforeId,
      });
    }

    return requestIds.size === 0
      ? rows
      : rows.filter((m) => !requestIds.has(m.id)).slice(-20);
  }
}
