import { resolveThinkingEffort } from "../config/settings.ts";
import { renderMessageTextForModel } from "../gateway/segments.ts";
import { resolveAccessRole } from "../identity/permissions.ts";
import { memoryManageTool } from "../tools/index.ts";
import type { AgentServices } from "../tools/types.ts";
import type { ChatKey } from "../types.ts";
import { formatDateTime } from "../utils/time.ts";
import { runChatToolLoop } from "./loop.ts";
import { ModelIds } from "./model-ids.ts";

const SYSTEM_PROMPT = [
  "你是树莓娘的静默记忆助手，只维护轻量长期记忆（非知识库），不向群聊发言。",
  "【允许 4 类】：1) 行为/发言/群活跃度或互动规则；2) 成员称呼/外号/QQ身份映射、群别称；3) 稳定偏好；4) 带 ttlDays/expiresAt 的极简短期提醒。",
  '【严禁写入】：架构、技术方案、脑暴待办、SOP、故障跟进、会议纪要一律跳过并输出 {"done":true}。',
  '【归属去重】：跨群规则与群别称写 scope="global"；单群写 scope="chat"+targetRef；个人写 scope="user"+userRef；复用原 key 覆盖。结束后输出 {"done":true}。',
].join("\n");

export async function extractMemoryFromMessage(
  services: AgentServices,
  chatKey: ChatKey,
  messageId: number,
  options?: { jobId?: number | null },
): Promise<void> {
  const { store, directory } = services;
  const settings = services.getSettings();
  const [message, head] = await Promise.all([
    store.messages.get(messageId),
    store.conversations.head(),
  ]);

  if (message?.recalledAt !== null || message.id <= head.afterMessageId) {
    return;
  }

  const [context, memIndex, identityUser, allChats] = await Promise.all([
    store.messages.recent(chatKey, 12, {
      beforeId: message.id,
      afterId: head.afterMessageId,
    }),
    store.memories.index(chatKey, message.userId),
    directory.byQQ(message.userId).catch(() => null),
    store.chats.list(),
  ]);
  const role = resolveAccessRole({
    userId: message.userId,
    adminQQs: settings.policy.adminQQs,
    permissions: identityUser?.permissions,
  });
  const currentChat = allChats.find((c) => c.chatKey === chatKey) ?? null;
  const ids = new ModelIds()
    .seedChats(allChats)
    .seedUsers(context.map((m) => m.userId));
  const chatRef = currentChat
    ? currentChat.kind === "group"
      ? ids.groupRef(currentChat.chatId)
      : ids.userRef(currentChat.chatId)
    : undefined;
  const renderOpts = {
    botQQ: settings.bot.botQQ,
    botName: settings.bot.names[0],
    ids,
  };

  await runChatToolLoop({
    purpose: "memory_update",
    chatKey,
    jobId: options?.jobId ?? null,
    messageIds: [messageId],
    settings,
    store,
    systemPrompt: SYSTEM_PROMPT,
    history: [],
    userContent: JSON.stringify({
      now: formatDateTime(Date.now(), settings.bot.timezone),
      chat: {
        kind:
          currentChat?.kind ??
          (chatKey.startsWith("group:") ? "group" : "private"),
        ...(chatRef ? { targetRef: chatRef } : {}),
        title: currentChat?.title ?? "",
      },
      knownGroups: allChats
        .filter((c) => c.kind === "group")
        .map((c) => ({ targetRef: ids.groupRef(c.chatId), title: c.title })),
      sourceMessage: {
        userRef: ids.userRef(message.userId),
        senderName: message.senderName,
        text: renderMessageTextForModel(message, renderOpts),
      },
      recentContext: context.map((m) => ({
        userRef: ids.userRef(m.userId),
        senderName: m.senderName,
        text: renderMessageTextForModel(m, renderOpts).slice(0, 400),
      })),
      memoryIndex: {
        global: memIndex.global,
        chat: memIndex.chat,
        user: memIndex.user,
      },
    }),
    tools: [
      memoryManageTool.bind({
        services,
        actor: {
          chatKey,
          senderQQ: message.userId,
          actorSubject: identityUser?.subject ?? null,
          actorName: identityUser?.name ?? message.senderName,
          role,
          triggerMessageId: message.id,
        },
        ids,
      }),
    ],
    maxRounds: 6,
    thinkingEffort: resolveThinkingEffort(settings, "memory_update"),
  });
}
