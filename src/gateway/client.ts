import { LRUCache } from "lru-cache";
import type { $Fetch } from "ofetch";
import { ofetch } from "ofetch";

import type { EnvConfig } from "../config/env.ts";
import type { RuntimeSettings } from "../config/settings.ts";
import { isGroupAllowed } from "../config/settings.ts";
import type { DirectoryUser, IdentityDirectory } from "../identity/keycloak.ts";
import type { Store } from "../store/index.ts";
import type {
  ChatConfig,
  ChatKey,
  ChatKind,
  DeliveryRecord,
  GroupTriggerMode,
  MessageRecord,
  OneBotSegment,
  OutputUnit,
} from "../types.ts";
import { makeChatKey, parseChatKey } from "../utils/chat-key.ts";
import { errorMessage } from "../utils/time.ts";
import { GatewayDispatcher } from "./dispatcher.ts";
import type { SyncHistoryOptions, SyncHistoryResult } from "./history.ts";
import { GatewayHistorySync } from "./history.ts";
import { cleanMentionName, cleanOneBotName } from "./segments.ts";

export type { SyncHistoryOptions, SyncHistoryResult } from "./history.ts";
export { cleanOneBotName } from "./segments.ts";

export interface GatewayEnvelope<T = unknown> {
  status?: string;
  retcode?: number;
  data?: T;
  message?: string;
  wording?: string;
}

export interface GroupInfo {
  group_id: number;
  group_name: string;
  member_count?: number;
}

export type QqGroupRole = "owner" | "admin" | "member";

export interface GroupMemberProfile {
  name: string | null;
  role: QqGroupRole;
  title: string | null;
}

export interface GatewayClientOptions {
  pollDelaysMs?: number[];
  maxTrackMs?: number;
  getSettings?: () => RuntimeSettings;
}

export type SubjectNotifyOutcome =
  | { status: "skipped_no_qq" }
  | { status: "accepted"; delivery: DeliveryRecord }
  | { status: "failed"; error: string; delivery: DeliveryRecord }
  | { status: "indeterminate"; stage: "directory" | "gateway"; error: string };

const LOGIN_INFO_FAILURE_COOLDOWN_MS = 10_000;
const NAME_CACHE_TTL_MS = 10 * 60 * 1000;
const NAME_FAILURE_COOLDOWN_MS = 30_000;

export function assertOneBotOk<T>(
  action: string,
  body: GatewayEnvelope<T>,
  options: { allowAsync?: boolean } = {},
): void {
  const hasDeliveryId = Boolean(
    body.data &&
    typeof body.data === "object" &&
    "delivery_id" in body.data &&
    (body.data as { delivery_id?: unknown }).delivery_id,
  );

  if (
    options.allowAsync &&
    body.status !== "failed" &&
    body.retcode === 1 &&
    hasDeliveryId
  ) {
    return;
  }

  if (
    body.status === "failed" ||
    (typeof body.retcode === "number" && body.retcode !== 0)
  ) {
    const detail =
      body.message?.trim() ||
      body.wording?.trim() ||
      `retcode=${body.retcode ?? "unknown"}`;

    throw new Error(`Gateway ${action} failed: ${detail}`);
  }
}

export function defaultChatOptions(
  kind: ChatKind,
  settings?: RuntimeSettings,
): { enabled: boolean; triggerMode: GroupTriggerMode } {
  const groupMode = settings?.policy.groupDefaultMode ?? "mention_only";

  return kind === "group"
    ? { enabled: groupMode !== "off", triggerMode: groupMode }
    : {
        enabled: settings?.policy.privateDefaultEnabled ?? true,
        triggerMode: "smart_observe",
      };
}

export async function notifySubjectByQQ(input: {
  directory: Pick<IdentityDirectory, "bySubject">;
  gateway: Pick<MessageGatewayClient, "dispatchUnit">;
  subject: string;
  text: string;
  botQQ: string;
  fresh?: boolean;
}): Promise<SubjectNotifyOutcome> {
  let user: DirectoryUser | null;

  try {
    user = await input.directory.bySubject(input.subject, {
      fresh: input.fresh,
    });
  } catch (error) {
    return {
      status: "indeterminate",
      stage: "directory",
      error: errorMessage(error),
    };
  }

  if (!user?.qq) {
    return { status: "skipped_no_qq" };
  }

  try {
    const delivery = await input.gateway.dispatchUnit(
      makeChatKey("private", user.qq),
      { kind: "qq_reply", text: input.text },
      input.botQQ,
    );

    return delivery.status === "failed"
      ? {
          status: "failed",
          error: delivery.error || "gateway delivery failed",
          delivery,
        }
      : { status: "accepted", delivery };
  } catch (error) {
    return {
      status: "indeterminate",
      stage: "gateway",
      error: errorMessage(error),
    };
  }
}

export class MessageGatewayClient {
  public readonly baseUrl: string;
  public readonly account: string;
  public readonly token: string;
  public readonly api: $Fetch;
  #store: Store;
  #getSettings?: () => RuntimeSettings;
  #loginInfo: { user_id: number; nickname: string } | null = null;
  #loginInfoRetryAfter = 0;
  #nameCache = new LRUCache<string, { value: string | null }>({
    max: 4000,
    ttl: NAME_CACHE_TTL_MS,
  });

  #groupMembersCache = new LRUCache<
    string,
    { members: Map<string, GroupMemberProfile>; ok: boolean }
  >({ max: 500, ttl: NAME_CACHE_TTL_MS });

  #inFlight = new Map<string, Promise<unknown>>();
  #history: GatewayHistorySync;
  #dispatcher: GatewayDispatcher;

  constructor(
    env: Pick<EnvConfig, "gatewayUrl" | "gatewayAccount" | "gatewayToken"> &
      Partial<Pick<EnvConfig, "publicUrl">>,
    store: Store,
    options: GatewayClientOptions = {},
  ) {
    this.baseUrl = env.gatewayUrl.replace(/\/+$/, "");
    this.account = env.gatewayAccount || "qq";
    this.token = env.gatewayToken;
    this.#store = store;
    this.#getSettings = options.getSettings;
    this.api = ofetch.create({
      baseURL: this.baseUrl,
      retry: 0,
      headers: { Authorization: `Bearer ${this.token}` },
    });
    this.#history = new GatewayHistorySync(this, store);
    this.#dispatcher = new GatewayDispatcher(this, store, {
      publicUrl: env.publicUrl,
      mediaSignSecret: env.gatewayToken,
      pollDelaysMs: options.pollDelaysMs,
      maxTrackMs: options.maxTrackMs,
    });
  }

  public get configured(): boolean {
    return Boolean(this.baseUrl && this.account && this.token);
  }

  public getSettings(): RuntimeSettings | undefined {
    return this.#getSettings?.();
  }

  public isGroupAllowed(groupId: string): boolean {
    return !this.#getSettings || isGroupAllowed(this.#getSettings(), groupId);
  }

  public async checkHealth(): Promise<{
    configured: boolean;
    reachable: boolean;
    error?: string;
  }> {
    if (!this.configured) {
      return { configured: false, reachable: false, error: "网关未配置" };
    }

    try {
      const res = await ofetch.raw(`${this.baseUrl}/healthz`, {
        timeout: 4000,
        retry: 0,
        ignoreResponseError: true,
      });

      return res.ok
        ? { configured: true, reachable: true }
        : { configured: true, reachable: false, error: `HTTP ${res.status}` };
    } catch (error) {
      return { configured: true, reachable: false, error: errorMessage(error) };
    }
  }

  public async callAction<T = unknown>(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<{ httpStatus: number; body: GatewayEnvelope<T> }> {
    if (!this.configured) {
      throw new Error("message-gateway is not configured");
    }

    const res = await this.api.raw<GatewayEnvelope<T>>(
      `/api/v1/accounts/${encodeURIComponent(this.account)}/${action}`,
      {
        method: "POST",
        body: params,
        timeout: 30_000,
        ignoreResponseError: true,
      },
    );
    const body =
      res._data && typeof res._data === "object"
        ? res._data
        : ({} as GatewayEnvelope<T>);

    if (res.status >= 400) {
      throw new Error(
        `Gateway ${action} failed (HTTP ${res.status}): ${body.message ?? res.statusText}`,
      );
    }

    return { httpStatus: res.status, body };
  }

  public clearLoginInfoCache(): void {
    this.#loginInfo = null;
    this.#loginInfoRetryAfter = 0;

    for (const [key, entry] of this.#nameCache.entries()) {
      if (entry.value === null) {
        this.#nameCache.delete(key);
      }
    }

    for (const [key, entry] of this.#groupMembersCache.entries()) {
      if (!entry.ok) {
        this.#groupMembersCache.delete(key);
      }
    }
  }

  public async getLoginInfo(): Promise<{
    user_id: number;
    nickname: string;
  } | null> {
    if (!this.configured) {
      return null;
    }

    if (this.#loginInfo) {
      return this.#loginInfo;
    }

    if (Date.now() < this.#loginInfoRetryAfter) {
      return null;
    }

    return this.#dedup("login", async () => {
      try {
        const { body } = await this.callAction<{
          user_id: number;
          nickname: string;
        }>("get_login_info");

        if (body.status !== "failed" && body.data) {
          this.#loginInfo = body.data;
          this.#loginInfoRetryAfter = 0;

          return body.data;
        }
      } catch {
        // Fall through to cooldown.
      }

      this.#loginInfoRetryAfter = Date.now() + LOGIN_INFO_FAILURE_COOLDOWN_MS;

      return null;
    });
  }

  public async getGroupList(): Promise<GroupInfo[]> {
    if (!this.configured) {
      return [];
    }

    const { body } = await this.callAction<GroupInfo[]>("get_group_list");
    const groups = (body.data ?? []).filter((g) =>
      this.isGroupAllowed(String(g.group_id)),
    );

    for (const g of groups) {
      const name = cleanOneBotName(g.group_name);

      if (name) {
        this.#nameCache.set(`group:${g.group_id}`, { value: name });
      }
    }

    return groups;
  }

  public async getGroupName(groupId: string): Promise<string | null> {
    if (!this.configured || !this.isGroupAllowed(groupId)) {
      return null;
    }

    return this.#cachedName(`group:${groupId}`, async () => {
      const numericId = Number(groupId);

      if (!Number.isFinite(numericId)) {
        return null;
      }

      const { body } = await this.callAction<GroupInfo>("get_group_info", {
        group_id: numericId,
      });

      return body.status === "failed"
        ? null
        : cleanOneBotName(body.data?.group_name);
    });
  }

  public async getGroupMemberList(groupId: string): Promise<
    {
      user_id: number;
      nickname: string;
      card?: string;
      role?: string;
      title?: string;
    }[]
  > {
    if (!this.configured) {
      return [];
    }

    const { body } = await this.callAction<
      {
        user_id: number;
        nickname: string;
        card?: string;
        role?: string;
        title?: string;
      }[]
    >("get_group_member_list", { group_id: Number(groupId) });
    const members = body.data ?? [];
    const memberMap = new Map<string, GroupMemberProfile>();

    for (const m of members) {
      memberMap.set(String(m.user_id), {
        name: cleanOneBotName(m.card) ?? cleanOneBotName(m.nickname),
        role: m.role === "owner" || m.role === "admin" ? m.role : "member",
        title: m.title?.trim() || null,
      });
    }

    this.#groupMembersCache.set(groupId, { members: memberMap, ok: true });

    return members;
  }

  public async getGroupMemberProfile(
    groupId: string,
    userId: string,
  ): Promise<GroupMemberProfile | null> {
    return (await this.#getCachedGroupMembers(groupId))?.get(userId) ?? null;
  }

  public async getGroupMemberName(
    groupId: string,
    userId: string,
  ): Promise<string | null> {
    return (
      (await this.#getCachedGroupMembers(groupId))?.get(userId)?.name ??
      (await this.getUserDisplayName(userId))
    );
  }

  public async enrichMentionNames(
    kind: ChatKind,
    chatId: string,
    segments: OneBotSegment[],
    botQQ: string,
  ): Promise<boolean> {
    if (!this.configured) {
      return false;
    }

    let changed = false;
    const unresolved: { seg: OneBotSegment; qq: string }[] = [];

    for (const seg of segments) {
      if (seg.type !== "at") {
        continue;
      }

      const qq = String(seg.data.qq ?? "").trim();

      if (!qq || qq === "all" || qq === botQQ || !/^\d+$/.test(qq)) {
        continue;
      }

      const existingName = cleanMentionName(seg.data.name, qq);

      if (existingName) {
        if (seg.data.name !== existingName) {
          seg.data.name = existingName;
          changed = true;
        }
      } else {
        unresolved.push({ seg, qq });
      }
    }

    if (unresolved.length === 0) {
      return changed;
    }

    const resolved = new Map<string, string>();

    await Promise.all(
      [...new Set(unresolved.map((u) => u.qq))].map(async (qq) => {
        const name =
          kind === "group"
            ? await this.getGroupMemberName(chatId, qq)
            : await this.getUserDisplayName(qq);

        if (name) {
          resolved.set(qq, name);
        }
      }),
    );

    for (const { seg, qq } of unresolved) {
      const name = resolved.get(qq);

      if (name) {
        seg.data.name = name;
        changed = true;
      }
    }

    return changed;
  }

  public async getFriendList(): Promise<
    { user_id: number; nickname: string; remark?: string }[]
  > {
    if (!this.configured) {
      return [];
    }

    const { body } =
      await this.callAction<
        { user_id: number; nickname: string; remark?: string }[]
      >("get_friend_list");
    const friends = body.data ?? [];

    for (const f of friends) {
      const name = cleanOneBotName(f.remark) ?? cleanOneBotName(f.nickname);

      if (name) {
        this.#nameCache.set(`user:${f.user_id}`, { value: name });
      }
    }

    return friends;
  }

  public async getUserDisplayName(userId: string): Promise<string | null> {
    if (!this.configured) {
      return null;
    }

    return this.#cachedName(`user:${userId}`, async () => {
      const numericId = Number(userId);

      if (!Number.isFinite(numericId)) {
        return null;
      }

      const { body } = await this.callAction<{
        remark?: string;
        nickname?: string;
        nick?: string;
      }>("get_stranger_info", { user_id: numericId });

      if (body.status === "failed") {
        return null;
      }

      return (
        cleanOneBotName(body.data?.remark) ??
        cleanOneBotName(body.data?.nickname) ??
        cleanOneBotName(body.data?.nick)
      );
    });
  }

  public resolveChatTitle(
    kind: ChatKind,
    chatId: string,
  ): Promise<string | null> {
    return kind === "group"
      ? this.getGroupName(chatId)
      : this.getUserDisplayName(chatId);
  }

  public async resolveSenderName(input: {
    userId: string;
    isBot: boolean;
    card?: string | null;
    nickname?: string | null;
  }): Promise<string> {
    if (input.isBot) {
      return this.#getSettings?.().bot.names[0]?.trim() || "树莓娘";
    }

    return (
      cleanOneBotName(input.card) ??
      cleanOneBotName(input.nickname) ??
      (await this.getUserDisplayName(input.userId)) ??
      input.userId
    );
  }

  public async resolveUserNames(
    chatKey: ChatKey,
    userIds: Iterable<string>,
    seedMessages?: readonly MessageRecord[],
  ): Promise<Map<string, string>> {
    const settings = this.#getSettings?.();
    const botQQ = settings?.bot.botQQ ?? "";
    const botLabel = settings?.bot.names[0]?.trim() || "树莓娘";
    const resolved = new Map<string, string>();
    const requested = new Set<string>();

    for (const uid of userIds) {
      if (!uid || uid === "unknown") {
        continue;
      }

      if (uid === "bot" || (botQQ && uid === botQQ)) {
        resolved.set(uid, botLabel);
      } else {
        requested.add(uid);
      }
    }

    if (requested.size === 0) {
      return resolved;
    }

    for (const msg of seedMessages ?? []) {
      const name = msg.senderName.trim();

      if (
        !msg.isBot &&
        requested.has(msg.userId) &&
        !resolved.has(msg.userId) &&
        name
      ) {
        resolved.set(msg.userId, name);
      }
    }

    const missingForStore = [...requested].filter((id) => !resolved.has(id));

    if (missingForStore.length > 0) {
      for (const [uid, name] of await this.#store.messages.latestSenderNames(
        chatKey,
        missingForStore,
      )) {
        resolved.set(uid, name);
      }
    }

    const { kind, chatId } = parseChatKey(chatKey);

    if (kind === "group" && this.configured) {
      const missingForGw = [...requested].filter((id) => !resolved.has(id));

      await Promise.all(
        missingForGw.map(async (uid) => {
          const name = await this.getGroupMemberName(chatId, uid).catch(
            () => null,
          );

          if (name) {
            resolved.set(uid, name);
          }
        }),
      );
    }

    return resolved;
  }

  public async ensureChatWithTitle(
    kind: ChatKind,
    chatId: string,
    options: {
      titleHint?: string | null;
      enabled: boolean;
      triggerMode: GroupTriggerMode;
    },
  ): Promise<ChatConfig> {
    const hint = cleanOneBotName(options.titleHint);
    const chat = await this.#store.chats.ensure(kind, chatId, {
      ...(hint ? { title: hint } : {}),
      enabled: options.enabled,
      triggerMode: options.triggerMode,
    });

    if (chat.title.trim()) {
      return chat;
    }

    const resolved = await this.resolveChatTitle(kind, chatId);

    return resolved
      ? this.#store.chats.ensure(kind, chatId, {
          title: resolved,
          enabled: chat.enabled,
          triggerMode: chat.triggerMode,
        })
      : chat;
  }

  public async backfillEmptyChatTitles(): Promise<number> {
    if (!this.configured) {
      return 0;
    }

    const chats = (await this.#store.chats.list()).filter(
      (c) => !c.title.trim(),
    );

    if (chats.length === 0) {
      return 0;
    }

    await Promise.all([
      chats.some((c) => c.kind === "group")
        ? this.getGroupList().catch(() => [])
        : null,
      chats.some((c) => c.kind === "private")
        ? this.getFriendList().catch(() => [])
        : null,
    ]);

    let updated = 0;

    await Promise.all(
      chats.map(async (chat) => {
        const resolved = await this.resolveChatTitle(chat.kind, chat.chatId);

        if (resolved) {
          await this.#store.chats.ensure(chat.kind, chat.chatId, {
            title: resolved,
            enabled: chat.enabled,
            triggerMode: chat.triggerMode,
          });
          updated++;
        }
      }),
    );

    return updated;
  }

  public getForwardMsg(forwardId: string): Promise<unknown[]> {
    return this.#history.getForwardMsg(forwardId);
  }

  public syncChatHistory(
    kind: ChatKind,
    chatId: string,
    options?: SyncHistoryOptions,
  ): Promise<SyncHistoryResult> {
    return this.#history.syncChatHistory(kind, chatId, options);
  }

  public warmChatHistory(
    kind: ChatKind,
    chatId: string,
    count?: number,
  ): Promise<void> {
    return this.#history.warmChatHistory(kind, chatId, count);
  }

  public dispatchUnit(
    chatKey: ChatKey,
    unit: OutputUnit,
    botQQ: string,
  ): Promise<DeliveryRecord> {
    return this.#dispatcher.dispatchUnit(chatKey, unit, botQQ);
  }

  public async recallMessage(messageId: string): Promise<void> {
    if (!this.configured) {
      throw new Error("Message gateway is not configured");
    }

    const clean = messageId.trim();

    if (!clean || clean.startsWith("sent-")) {
      throw new Error("该消息没有可用的 QQ 消息 ID，无法撤回");
    }

    const numericId = Number(clean);
    const { body } = await this.callAction("delete_msg", {
      message_id: Number.isSafeInteger(numericId) ? numericId : clean,
    });

    try {
      assertOneBotOk("delete_msg", body);
    } catch {
      throw new Error(
        `撤回失败：${body.message || body.wording || `retcode=${body.retcode ?? "unknown"}`}（可能超过 2 分钟撤回时限或缺少群管理权限）`,
      );
    }
  }

  public waitForPendingTracks(): Promise<void> {
    return this.#dispatcher.waitForPendingTracks();
  }

  public close(): Promise<void> {
    return this.#dispatcher.close();
  }

  #cachedName(
    cacheKey: string,
    fetcher: () => Promise<string | null>,
  ): Promise<string | null> {
    const cached = this.#nameCache.get(cacheKey);

    if (cached !== undefined) {
      return Promise.resolve(cached.value);
    }

    return this.#dedup(cacheKey, async () => {
      const name = await fetcher().catch(() => null);

      this.#nameCache.set(
        cacheKey,
        { value: name },
        { ttl: name ? NAME_CACHE_TTL_MS : NAME_FAILURE_COOLDOWN_MS },
      );

      return name;
    });
  }

  #getCachedGroupMembers(
    groupId: string,
  ): Promise<Map<string, GroupMemberProfile> | null> {
    if (!this.configured) {
      return Promise.resolve(null);
    }

    const cached = this.#groupMembersCache.get(groupId);

    if (cached !== undefined) {
      return Promise.resolve(cached.members);
    }

    return this.#dedup(`members:${groupId}`, async () => {
      try {
        await this.getGroupMemberList(groupId);

        return this.#groupMembersCache.get(groupId)?.members ?? null;
      } catch {
        this.#groupMembersCache.set(
          groupId,
          { members: new Map(), ok: false },
          { ttl: NAME_FAILURE_COOLDOWN_MS },
        );

        return null;
      }
    });
  }

  #dedup<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.#inFlight.get(key) as Promise<T> | undefined;

    if (existing) {
      return existing;
    }

    const task = fn().finally(() => {
      if (this.#inFlight.get(key) === task) {
        this.#inFlight.delete(key);
      }
    });

    this.#inFlight.set(key, task);

    return task;
  }
}
