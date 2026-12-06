import assert from "node:assert/strict";
import test from "node:test";

import { ModelIds } from "../src/agent/model-ids.ts";
import {
  qfaceName,
  resolveReactionEmojiId,
  searchQFaceCatalog,
} from "../src/gateway/qface.ts";
import {
  parseOneBotSegments,
  renderMessageTextForModel,
} from "../src/gateway/segments.ts";
import { previousNaturalWeek } from "../src/guild/automation.ts";
import { computeNextRunAt } from "../src/store/schedules.ts";
import {
  readChatWindowTool,
  searchChatMessagesTool,
} from "../src/tools/chat.ts";
import { memoryManageTool } from "../src/tools/memory.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { Logger, formatPrettyLogLine } from "../src/utils/logger.ts";
import {
  captureText,
  chatReply,
  chatToolCalls,
  createTestBerryApp,
  startStubServer,
} from "./helpers.ts";

test("Pino LogHub redaction, level/scope filtering, and clear endpoint", async (t) => {
  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      gatewayToken: "gw-super-secret-xyz",
    },
    {},
    t,
  );

  app.logs.clear();
  const logger = new Logger("ops-test");

  logger.info("Connected with token gw-super-secret-xyz", {
    apiKey: "test-main-key",
    host: "127.0.0.1",
  });
  logger.warn("Gateway timeout warning", { retries: 2 });

  const { items } = app.logs.list({ scope: "ops-test" });

  assert.equal(items.length, 2);
  assert.equal(items[0]!.message.includes("gw-super-secret-xyz"), false);
  assert.ok(items[0]!.message.includes("[已脱敏]"));
  assert.equal(items[0]!.context.apiKey, "[已脱敏]");

  const { url } = await app.listen();
  const listRes = await fetch(
    `${url}/api/admin/logs?level=warn&scope=ops-test`,
  );

  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as {
    items: { level: string; message: string }[];
  };

  assert.equal(listJson.items.length, 1);
  assert.equal(listJson.items[0]!.level, "warn");

  const statusJson = (await (await fetch(`${url}/api/auth/status`)).json()) as {
    csrfToken?: string;
  };
  const clearRes = await fetch(`${url}/api/admin/logs/clear`, {
    method: "POST",
    headers: { "X-CSRF-Token": statusJson.csrfToken ?? "" },
  });

  assert.equal(clearRes.status, 200);
  assert.equal(app.logs.list().items.length, 0);

  // Pretty formatter aligns columns, formats inline key=value pairs, and renders error sub-lines.
  const prettyLine = formatPrettyLogLine(
    {
      time: Date.UTC(2026, 10, 21, 1, 2, 3, 45),
      level: "error",
      scope: "gateway",
      message: "Delivery failed",
      context: { deliveryId: 7, retry: false, error: "timeout\nat line 2" },
    },
    false,
  );

  assert.match(prettyLine, /ERROR │ \[gateway\]\s+› Delivery failed/);
  assert.match(prettyLine, /deliveryId=7/);
  assert.match(prettyLine, /retry=false/);
  assert.match(prettyLine, /└─ timeout/);
  assert.match(prettyLine, /at line 2/);

  const infoLine = formatPrettyLogLine(
    {
      time: Date.UTC(2026, 10, 21, 1, 2, 3, 45),
      level: "info",
      scope: "main",
      message: "berry ready",
      context: {},
    },
    false,
  );
  const warnLine = formatPrettyLogLine(
    {
      time: Date.UTC(2026, 10, 21, 1, 2, 3, 45),
      level: "warn",
      scope: "main",
      message: "slow request",
      context: {},
    },
    false,
  );

  assert.match(infoLine, /│ {2}INFO │ \[main\]/);
  assert.match(warnLine, /│ {2}WARN │ \[main\]/);
});

test("QFace, JSON card parsing, emoji_like notice, qq_reaction dispatch, pause, and backfill", async (t) => {
  const gatewayCalls: { path: string; body: unknown }[] = [];
  const gatewayStub = await startStubServer((req, res, bodyText) => {
    gatewayCalls.push({
      path: req.url ?? "",
      body: bodyText ? JSON.parse(bodyText) : {},
    });
    res.setHeader("Content-Type", "application/json");

    if (req.url?.includes("/get_group_msg_history")) {
      res.end(
        JSON.stringify({
          status: "ok",
          data: {
            messages: [
              {
                message_id: "hist-1",
                user_id: 20_002,
                time: 1_700_000_010,
                message: "[CQ:face,id=76] 历史消息",
                sender: { card: "老群友" },
              },
            ],
          },
        }),
      );

      return;
    }

    res.end(JSON.stringify({ status: "ok", data: {} }));
  }, t);

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      gatewayUrl: gatewayStub.url,
      gatewayAccount: "qq-bot",
      gatewayToken: "gw-token",
    },
    {},
    t,
  );

  const jsonCard = JSON.stringify({
    meta: {
      news: {
        title: "BITNP 纳新公告",
        desc: "欢迎加入网协",
        jumpUrl: "https://bitnp.net/join",
      },
    },
  });
  const parsed = parseOneBotSegments(
    [
      { type: "at", data: { qq: "999999" } },
      { type: "text", data: { text: " " } },
      { type: "face", data: { id: "76" } },
      { type: "text", data: { text: " 看这个 " } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " " } },
      { type: "json", data: { data: jsonCard } },
    ],
    "999999",
  );

  assert.equal(parsed.mentionedBot, true);
  assert.ok(parsed.text.includes("@树莓娘"));
  assert.equal(parsed.text.includes("@999999"), false);
  assert.ok(parsed.text.includes("@12345"));
  assert.ok(parsed.text.includes("[表情: 赞]"));
  assert.ok(parsed.text.includes("BITNP 纳新公告"));
  assert.ok(parsed.text.includes("https://bitnp.net/join"));

  // Contact cards, group share cards, native contact segments, mqqapi:// links,
  // and @ mentions never leak raw QQ/group IDs to the model and register u_*/g_* handles.
  const friendCardJson = JSON.stringify({
    app: "com.tencent.contact.lua",
    prompt: "推荐联系人：Kat",
    view: "contact",
    meta: {
      contact: {
        nickname: "Kat",
        contact: "账号：1215926530",
        tag: "推荐好友",
        jumpUrl:
          "mqqapi://card/show_pslcard?src_type=internal&source=sharecard&version=1&uin=1215926530",
      },
    },
  });
  const groupCardJson = JSON.stringify({
    app: "com.tencent.troopsharecard",
    prompt: "推荐群聊：技术群",
    view: "contact",
    meta: {
      contact: {
        nickname: "技术群",
        tag: "推荐群聊",
        jumpUrl:
          "mqqapi://card/show_pslcard?card_type=group&group_code=88776655",
      },
    },
  });
  const internalLinkCardJson = JSON.stringify({
    app: "com.tencent.structmsg",
    prompt: "群活动",
    meta: {
      news: {
        title: "活动卡片",
        jumpUrl: "mqqapi://internal/action?uin=987654321",
      },
    },
  });

  const storedFriendCard = parseOneBotSegments(
    [{ type: "json", data: { data: friendCardJson } }],
    "999999",
  );

  assert.equal(storedFriendCard.text, "[推荐好友: Kat]");
  assert.equal(storedFriendCard.text.includes("1215926530"), false);
  assert.equal(storedFriendCard.text.includes("mqqapi://"), false);

  const ids = new ModelIds();
  const modelText = renderMessageTextForModel(
    {
      text: "[分享: mqqapi://card/show_pslcard?uin=1215926530]",
      segments: [
        { type: "json", data: { data: friendCardJson } },
        { type: "text", data: { text: " " } },
        { type: "json", data: { data: groupCardJson } },
        { type: "text", data: { text: " " } },
        { type: "contact", data: { type: "qq", id: "555666777" } },
        { type: "text", data: { text: " " } },
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: " " } },
        { type: "json", data: { data: internalLinkCardJson } },
      ],
    },
    { botQQ: "999999", ids },
  );

  const katRef = ids.userRef("1215926530");
  const groupRef = ids.groupRef("88776655");
  const nativeContactRef = ids.userRef("555666777");
  const atRef = ids.userRef("12345");

  assert.ok(modelText.includes(`[推荐好友: Kat (${katRef})]`));
  assert.ok(modelText.includes(`[推荐群聊: 技术群 (${groupRef})]`));
  assert.ok(modelText.includes(`[推荐好友: ${nativeContactRef}]`));
  assert.ok(modelText.includes(`@${atRef}`));
  assert.ok(modelText.includes("[分享: 活动卡片]"));
  assert.equal(modelText.includes("1215926530"), false);
  assert.equal(modelText.includes("88776655"), false);
  assert.equal(modelText.includes("555666777"), false);
  assert.equal(modelText.includes("12345"), false);
  assert.equal(modelText.includes("987654321"), false);
  assert.equal(modelText.includes("mqqapi://"), false);
  assert.equal(ids.resolveUser(katRef), "1215926530");
  assert.equal(ids.resolveTargetChatKey(katRef), "private:1215926530");
  assert.equal(ids.resolveTargetChatKey(groupRef), "group:88776655");

  // Even previously stored messages with legacy unsanitized text are desensitized via segments.
  const { message: legacyCardMsg } = await app.store.messages.capture({
    kind: "private",
    chatId: "20001",
    onebotMessageId: "ob-card-legacy-1",
    userId: "20001",
    senderName: "主席",
    text: "[分享: mqqapi://card/show_pslcard?uin=1215926530]",
    segments: [{ type: "json", data: { data: friendCardJson } }],
    replyToMessageId: null,
    isBot: false,
    mentionedBot: false,
    sentAt: Date.now(),
  });
  const enrichIds = new ModelIds();
  const enrichedMap = await app.media.enrichMessagesText(
    "private:20001",
    [legacyCardMsg],
    enrichIds,
  );
  const enrichedCardText = enrichedMap.get(legacyCardMsg.id)!;

  assert.equal(
    enrichedCardText,
    `[推荐好友: Kat (${enrichIds.userRef("1215926530")})]`,
  );
  assert.equal(enrichedCardText.includes("1215926530"), false);

  await captureText(app, {
    kind: "group",
    chatId: "555666",
    id: "ob-react-speaker",
    userId: "20001",
    senderName: "李哲",
    text: "围观一下",
  });

  const reactMsg = await captureText(app, {
    kind: "group",
    chatId: "555666",
    id: "ob-react-1",
    userId: "10001",
    senderName: "测试君",
    text: "好耶",
  });

  await app.gatewayEvents.handleEvent({
    post_type: "notice",
    notice_type: "group_msg_emoji_like",
    group_id: 555_666,
    user_id: 20_001,
    message_id: "ob-react-1",
    is_add: true,
    likes: [{ emoji_id: 76, count: 1 }],
  });

  const reactionMap = await app.store.reactions.aggregateForMessages(
    "group:555666",
    ["ob-react-1"],
  );
  const agg = reactionMap.get("ob-react-1") ?? [];

  assert.equal(agg.length, 1);
  assert.equal(agg[0]!.emojiName, "赞");
  assert.equal(agg[0]!.count, 1);

  const delivery = await app.gateway.dispatchUnit(
    "group:555666",
    {
      kind: "qq_reaction",
      messageId: "ob-react-1",
      emojiId: "㊗️",
    },
    "999999",
  );

  assert.equal(delivery.status, "sent");
  const reactionCall = gatewayCalls.find((c) =>
    c.path.endsWith("/set_msg_emoji_like"),
  );

  assert.ok(reactionCall);
  assert.equal((reactionCall.body as { emoji_id?: string }).emoji_id, "12951");
  assert.equal((reactionCall.body as { set?: boolean }).set, true);

  // Bot's own reaction is stored and an explicit OutputResult receipt is pushed for the next turn.
  const pendingAfterReact = await app.store.conversations.drainPendingResults();

  assert.ok(
    pendingAfterReact.some(
      (item) => item.status === "ok" && item.detail === "qq_reaction sent",
    ),
  );

  const reactIds = new ModelIds();
  const enrichedReactMap = await app.media.enrichMessagesText(
    "group:555666",
    [reactMsg.message],
    reactIds,
  );
  const enrichedReactText = enrichedReactMap.get(reactMsg.message.id) ?? "";

  assert.match(
    enrichedReactText,
    new RegExp(`赞×1\\(李哲\\(${reactIds.userRef("20001")}\\)\\)`),
  );
  assert.match(enrichedReactText, /㊗️×1\(树莓娘\)/);
  assert.equal(enrichedReactText.includes("20001"), false);

  const removeDelivery = await app.gateway.dispatchUnit(
    "group:555666",
    {
      kind: "qq_reaction",
      messageId: "ob-react-1",
      emojiId: "㊗️",
      remove: true,
    },
    "999999",
  );

  assert.equal(removeDelivery.status, "sent");
  const removeCall = gatewayCalls.findLast((c) =>
    c.path.endsWith("/set_msg_emoji_like"),
  );

  assert.ok(removeCall);
  assert.equal((removeCall.body as { emoji_id?: string }).emoji_id, "12951");
  assert.equal((removeCall.body as { set?: boolean }).set, false);

  const afterRemoveMap = await app.store.reactions.aggregateForMessages(
    "group:555666",
    ["ob-react-1"],
  );

  assert.deepEqual(
    (afterRemoveMap.get("ob-react-1") ?? []).map((r) => r.emojiName),
    ["赞"],
  );

  const privReactionDelivery = await app.gateway.dispatchUnit(
    "private:12345",
    { kind: "qq_reaction", messageId: "ob-priv-1", emojiId: "👍" },
    "999999",
  );

  assert.equal(privReactionDelivery.status, "failed");
  assert.match(privReactionDelivery.error ?? "", /仅支持群聊消息/);

  // QQNT catalog & supported Unicode reaction whitelist.
  assert.equal(qfaceName("12951"), "㊗️");
  assert.equal(qfaceName("129397"), "🥵");
  assert.equal(qfaceName("478"), "对的对的");
  assert.equal(qfaceName("179"), "doge");
  assert.equal(qfaceName("277"), "汪汪");
  assert.equal(resolveReactionEmojiId("㊗️"), "12951");
  assert.equal(resolveReactionEmojiId("❤️"), "10084");
  assert.equal(resolveReactionEmojiId("👍"), "128077");
  assert.equal(resolveReactionEmojiId("对的对的"), "478");
  assert.equal(resolveReactionEmojiId("狗头"), "277");
  assert.equal(searchQFaceCatalog("狗头").items[0]?.id, "277");
  assert.equal(resolveReactionEmojiId("76"), "76");
  assert.equal(resolveReactionEmojiId("12951"), "12951");
  assert.throws(() => resolveReactionEmojiId("🥵"), /不支持的表情回应/);
  assert.throws(() => resolveReactionEmojiId("129397"), /不支持的表情数字 ID/);
  assert.throws(
    () => resolveReactionEmojiId("99999999"),
    /不支持的表情数字 ID/,
  );
  assert.throws(() => resolveReactionEmojiId("99999"), /不支持的表情数字 ID/);
  assert.throws(
    () => resolveReactionEmojiId("不存在的乱码文字"),
    /不支持的表情回应/,
  );

  const searchRes = searchQFaceCatalog("西格玛");

  assert.ok(searchRes.items.some((item) => item.id === "469"));
  assert.equal(searchQFaceCatalog("㊗️").resolvedUnicodeId, "12951");
  assert.equal(searchQFaceCatalog("🥵").resolvedUnicodeId, undefined);

  // Supported Unicode reaction emojis are searchable by emoji char, Chinese name, and associate words.
  const breadByChar = searchQFaceCatalog("🍞");

  assert.equal(breadByChar.resolvedUnicodeId, "127838");
  assert.equal(breadByChar.total, 1);
  assert.equal(breadByChar.items[0]?.emoji, "🍞");
  assert.equal(breadByChar.items[0]?.kind, "unicode");
  assert.ok(
    searchQFaceCatalog("面包").items.some((item) => item.id === "127838"),
  );
  assert.ok(
    searchQFaceCatalog("吐司").items.some((item) => item.id === "127838"),
  );
  assert.ok(
    searchQFaceCatalog("庆祝").items.some((item) => item.id === "127881"),
  );
  assert.equal(resolveReactionEmojiId("面包"), "127838");
  assert.equal(resolveReactionEmojiId("🎉"), "127881");
  assert.equal(resolveReactionEmojiId("庆祝"), "320");

  const { url } = await app.listen();
  const { csrfToken } = (await (
    await fetch(`${url}/api/auth/status`)
  ).json()) as { csrfToken: string };

  const pauseRes = await fetch(`${url}/api/admin/bot/state`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ paused: true }),
  });

  assert.equal(pauseRes.status, 200);
  assert.equal(app.settings.bot.paused, true);

  const pausedEvent = await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 555_666,
    user_id: 10_002,
    message_id: "ob-paused-1",
    time: 1_700_000_200,
    message: "[CQ:at,qq=999999] 在吗？",
    sender: { card: "小王" },
  });

  assert.equal(pausedEvent.accepted, true);
  assert.ok(
    await app.store.messages.findByOnebotId("group:555666", "ob-paused-1"),
  );
  const jobCounts = await app.store.jobs.counts();

  assert.equal(jobCounts.pending + jobCounts.running, 0);

  const backfill = (await (
    await fetch(`${url}/api/admin/chats/group%3A555666/backfill`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ count: 20 }),
    })
  ).json()) as { total: number; imported: number };

  assert.equal(backfill.total, 1);
  assert.equal(backfill.imported, 1);

  const repeat = (await (
    await fetch(`${url}/api/admin/chats/group%3A555666/backfill`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ count: 20 }),
    })
  ).json()) as { imported: number };

  assert.equal(repeat.imported, 0);

  const windowRes = (await readChatWindowTool
    .bind({
      services: {
        store: app.store,
        gateway: app.gateway,
        media: app.media,
        bunko: app.bunko,
        shortlink: app.shortlink,
        directory: app.directory,
        guild: app.guild,
        mcp: app.mcp,
        getSettings: () => app.settings,
      },
      actor: {
        chatKey: "group:555666",
        senderQQ: "10001",
        actorSubject: null,
        actorName: "测试君",
        role: "member",
      },
      ids: reactIds,
    })
    .execute({ limit: 10 })) as {
    messages: {
      text: string;
      reactions: {
        emojiName: string;
        count: number;
        users: { userRef: string | null; name: string | null }[];
      }[];
    }[];
  };
  const winReactMsg = windowRes.messages.find((m) => m.text.includes("好耶"));

  assert.ok(winReactMsg);
  assert.deepEqual(
    winReactMsg.reactions.map((r) => [r.emojiName, r.users]),
    [["赞", [{ userRef: reactIds.userRef("20001"), name: "李哲" }]]],
  );
});

test("MaintenanceStore.purgeOldData preserves memory-referenced messages", async (t) => {
  const { app } = await createTestBerryApp({}, {}, t);
  const oldTs = Date.now() - 45 * 86_400_000;

  const { message: referenced } = await captureText(app, {
    kind: "group",
    chatId: "888",
    id: "old-keep",
    userId: "1",
    senderName: "甲",
    text: "记住这条服务器密码规则",
    sentAt: oldTs,
  });

  const { message: disposable } = await captureText(app, {
    kind: "group",
    chatId: "888",
    id: "old-drop",
    userId: "2",
    senderName: "乙",
    text: "水群消息",
    sentAt: oldTs,
  });

  await app.store.memories.upsert({
    scope: "chat",
    ownerId: "group:888",
    key: "rule",
    summary: "引用测试",
    content: "重要规定",
    sourceMessageId: referenced.id,
  });
  await app.store.gate.record({
    chatKey: "group:888",
    messageId: disposable.id,
    action: "ignore",
    stage: "l1_classifier",
    confidence: 0.9,
    reason: "闲聊",
    model: "gpt-test",
    durationMs: 20,
    createdAt: oldTs,
  });

  // Seed bulky old llm_usage payload (token stats must survive, trace text must be trimmed)
  // and old sidecar tape entry (must be deleted) while keeping recent active tape.
  await app.store.usage.record({
    purpose: "dialog",
    model: "gpt-test",
    chatKey: "group:888",
    inputTokens: 1200,
    cachedInputTokens: 600,
    outputTokens: 80,
    durationMs: 300,
    requestPreview: "x".repeat(8000),
    responseText: "y".repeat(4000),
    toolCalls: [{ name: "search", arguments: "{}", result: "z".repeat(4000) }],
  });
  await app.store.database.db
    .updateTable("llm_usage")
    .set({ created_at: oldTs })
    .execute();

  await app.store.conversations.appendSidecar(
    "old-sidecar",
    {
      chatKey: "group:888",
      kind: "chat_analyst",
      task: "old task",
      forked: false,
    },
    [{ role: "user", content: "old sidecar payload" }],
  );
  await app.store.database.db
    .updateTable("tape_entries")
    .set({ created_at: oldTs })
    .where("tape_id", "=", "sidecar:old-sidecar")
    .execute();

  const beforeStorage = await app.store.maintenance.inspectStorage();

  assert.ok(beforeStorage.tableBytes.llmUsage > 0);
  assert.ok(beforeStorage.tables.tapeEntries >= 1);

  // 1. Operational auto-purge cleans llm_traces, archived_tape, and runtime_logs,
  //    and NEVER deletes local chat messages.
  const autoRan = await app.scheduler.runStorageAutoPurge(Date.now());

  assert.equal(autoRan, true);
  assert.ok(await app.store.messages.findByOnebotId("group:888", "old-keep"));
  assert.ok(await app.store.messages.findByOnebotId("group:888", "old-drop"));

  // LLM usage row and token counters survive, while bulky trace previews are cleared.
  const { items: usageRows } = await app.store.usage.listRecent({ limit: 10 });

  assert.equal(usageRows.length, 1);
  assert.equal(usageRows[0]?.inputTokens, 1200);
  assert.equal(usageRows[0]?.requestPreview, null);
  assert.equal(usageRows[0]?.responseText, null);
  assert.deepEqual(usageRows[0]?.toolCalls, []);

  // Old sidecar tape entries and old gate decisions were pruned by auto-purge.
  const afterAutoStorage = await app.store.maintenance.inspectStorage();

  assert.equal(afterAutoStorage.tables.gateDecisions, 0);
  assert.equal(afterAutoStorage.tables.tapeEntries, 0);

  // 2. Explicit manual cleanup of messages deletes unprotected old messages while keeping memory-referenced ones.
  const purgedMsgs = await app.store.maintenance.purgeData({
    olderThanDays: 30,
    scopes: ["messages"],
  });

  assert.equal(purgedMsgs.deletedMessages, 1);
  assert.ok(await app.store.messages.findByOnebotId("group:888", "old-keep"));
  assert.equal(
    await app.store.messages.findByOnebotId("group:888", "old-drop"),
    null,
  );
});

test("computeNextRunAt and previousNaturalWeek handle DST/leap-year/boundary rules", () => {
  const beforeNineMs = Date.parse("2026-11-19T08:59:59+08:00");
  const atNineMs = Date.parse("2026-11-19T09:00:00+08:00");
  const afterNineMs = Date.parse("2026-11-19T09:00:00.500+08:00");

  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, beforeNineMs),
    atNineMs,
  );
  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, atNineMs),
    Date.parse("2026-11-20T09:00:00+08:00"),
  );
  assert.equal(
    computeNextRunAt({ kind: "daily", time: "09:00" }, afterNineMs),
    Date.parse("2026-11-20T09:00:00+08:00"),
  );
  assert.equal(
    computeNextRunAt(
      { kind: "weekly", weekdays: ["mon", "fri"], time: "18:30" },
      beforeNineMs,
    ),
    Date.parse("2026-11-20T18:30:00+08:00"),
  );
  assert.equal(
    computeNextRunAt(
      { kind: "monthly", daysOfMonth: [1, 15], time: "10:00" },
      beforeNineMs,
    ),
    Date.parse("2026-12-01T10:00:00+08:00"),
  );
  assert.equal(
    computeNextRunAt(
      { kind: "yearly", month: 2, day: 29, time: "09:00" },
      beforeNineMs,
    ),
    Date.parse("2028-02-29T09:00:00+08:00"),
  );
  assert.equal(
    computeNextRunAt(
      { kind: "yearly", month: 2, day: 30, time: "09:00" },
      beforeNineMs,
    ),
    null,
  );

  const week = previousNaturalWeek(Date.parse("2026-11-19T12:00:00+08:00"));

  assert.equal(week.label, "2026-11-09");
  assert.equal(week.start.toISOString(), "2026-11-08T16:00:00.000Z");
  assert.equal(week.end.toISOString(), "2026-11-15T16:00:00.000Z");
});

test("MediaProcessor detects MIME via file-type magic bytes rather than headers", async (t) => {
  const minimalPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
    "base64",
  );
  const mediaStub = await startStubServer((req, res) => {
    if (req.url === "/valid.png") {
      res.setHeader("Content-Type", "application/octet-stream");
      res.end(minimalPng);

      return;
    }

    res.setHeader("Content-Type", "image/png");
    res.end("not-real-png-bytes");
  }, t);

  const { app } = await createTestBerryApp(
    {},
    { media: { autoAnalyzeImages: false } },
    t,
  );

  const capOk = await captureText(app, {
    kind: "group",
    chatId: "901",
    id: "img-ok",
    userId: "101",
    senderName: "测试",
    text: "[图片]",
  });
  const capBad = await captureText(app, {
    kind: "group",
    chatId: "901",
    id: "img-bad",
    userId: "101",
    senderName: "测试",
    text: "[图片]",
  });

  await app.media.enqueueMessageAssets(capOk.message, [
    { kind: "image", rawUrl: `${mediaStub.url}/valid.png`, name: "" },
  ]);
  await app.media.enqueueMessageAssets(capBad.message, [
    { kind: "image", rawUrl: `${mediaStub.url}/bad.bin`, name: "" },
  ]);
  await app.media.waitForMessages([capOk.message.id, capBad.message.id]);

  const assetsMap = await app.store.assets.listForMessages([
    capOk.message.id,
    capBad.message.id,
  ]);
  const okAsset = assetsMap.get(capOk.message.id)?.[0];
  const badAsset = assetsMap.get(capBad.message.id)?.[0];

  assert.equal(okAsset?.status, "ready");
  assert.equal(okAsset?.mimeType, "image/png");
  assert.match(okAsset?.filePath ?? "", /\.png$/);

  assert.equal(badAsset?.status, "failed");
  assert.match(badAsset?.error ?? "", /不支持的图片格式/);
});

test("automatic history warm-up, backward pagination, and chronological ordering", async (t) => {
  const historyCalls: Record<string, unknown>[] = [];
  const tOldest = Date.UTC(2026, 10, 18, 10, 0, 0);
  const tOlder = Date.UTC(2026, 10, 19, 10, 0, 0);
  const tRecent = Date.UTC(2026, 10, 20, 10, 0, 0);
  const tLive = Date.UTC(2026, 10, 21, 1, 50, 0);

  const gwStub = await startStubServer((req, res, bodyText) => {
    res.setHeader("Content-Type", "application/json");
    const action = req.url?.split("/").pop() ?? "";
    const body = bodyText
      ? (JSON.parse(bodyText) as Record<string, unknown>)
      : {};

    if (action === "get_group_msg_history") {
      historyCalls.push(body);
      const seq = body.message_seq;

      if (seq === undefined) {
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 2001,
                  message_seq: 2001,
                  user_id: 201,
                  time: Math.floor(tRecent / 1000),
                  message: [{ type: "text", data: { text: "网关限流讨论" } }],
                  sender: { card: "同学A" },
                },
              ],
            },
          }),
        );

        return;
      }

      if (Number(seq) === 2001 && body.reverseOrder === true) {
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 1001,
                  message_seq: 1001,
                  user_id: 202,
                  time: Math.floor(tOlder / 1000),
                  message: [{ type: "text", data: { text: "云文档压测安排" } }],
                  sender: { card: "同学B" },
                },
                {
                  message_id: 2001,
                  message_seq: 2001,
                  user_id: 201,
                  time: Math.floor(tRecent / 1000),
                  message: [{ type: "text", data: { text: "网关限流讨论" } }],
                  sender: { card: "同学A" },
                },
              ],
            },
          }),
        );

        return;
      }

      if (Number(seq) === 1001 && body.reverseOrder === true) {
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 900,
                  message_seq: 900,
                  user_id: 203,
                  time: Math.floor(tOldest / 1000),
                  message: [
                    { type: "text", data: { text: "字体吐槽思源黑体" } },
                  ],
                  sender: { card: "同学C" },
                },
              ],
            },
          }),
        );

        return;
      }

      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { messages: [] },
        }),
      );

      return;
    }

    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gwStub.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
    },
    {},
    t,
  );

  // Live message arrives first (smaller auto-increment id, newer sentAt).
  const live = await captureText(app, {
    kind: "group",
    chatId: "777",
    id: "3001",
    userId: "301",
    senderName: "Kat",
    text: "这几天聊了啥",
    sentAt: tLive,
  });

  // Warm-up runs once per chat and deduplicates repeated calls.
  await Promise.all([
    app.gateway.warmChatHistory("group", "777", 100),
    app.gateway.warmChatHistory("group", "777", 100),
  ]);
  await app.gateway.warmChatHistory("group", "777", 100);
  assert.equal(historyCalls.length, 1);

  // Recent context before the live message sees backfilled older message despite larger row id.
  const beforeLive = await app.store.messages.recent("group:777", 10, {
    beforeId: live.message.id,
  });

  assert.deepEqual(
    beforeLive.map((m) => m.text),
    ["网关限流讨论"],
  );

  // Step-back backfill advances to older pages instead of returning 0 forever.
  const step1 = await app.gateway.syncChatHistory("group", "777", {
    count: 200,
    mode: "latest",
    maxPages: 1,
    stepBackIfLatestCached: true,
  });

  assert.equal(step1.imported, 1);

  // Multi-page older sync reaches targetStartTimeMs.
  const older = await app.gateway.syncChatHistory("group", "777", {
    count: 200,
    mode: "older",
    maxPages: 3,
    targetStartTimeMs: tOldest,
  });

  assert.equal(older.imported, 1);
  assert.equal(older.oldestSentAt, tOldest);

  const ordered = await app.store.messages.recent("group:777", 10);

  assert.deepEqual(
    ordered.map((m) => m.text),
    ["字体吐槽思源黑体", "云文档压测安排", "网关限流讨论", "这几天聊了啥"],
  );
});

test("syncChatHistory skips synthetic poke cursors, re-anchors expired NapCat short IDs, and surfaces real gateway failures", async (t) => {
  const tNov18 = Date.parse("2026-11-18T10:00:00.000Z");
  const tNov19 = Date.parse("2026-11-19T10:00:00.000Z");
  const tNov20 = Date.parse("2026-11-20T04:33:25.000Z");
  const tNov25 = Date.parse("2026-11-25T10:00:00.000Z");
  const tDec06 = Date.parse("2026-12-06T06:00:00.000Z");

  const warmIds = new Set<number>([3001]);
  const calls: Record<string, unknown>[] = [];
  let failAll = false;
  let omitAnchorInBridge = false;

  const gwStub = await startStubServer((req, res, bodyText) => {
    const body = bodyText
      ? (JSON.parse(bodyText) as Record<string, unknown>)
      : {};

    res.setHeader("content-type", "application/json");

    if (req.url?.endsWith("/get_group_msg_history")) {
      calls.push(body);

      if (failAll) {
        res.end(
          JSON.stringify({
            status: "failed",
            retcode: 1200,
            data: null,
            message: "群不存在",
          }),
        );

        return;
      }

      const seq = body.message_seq;

      if (seq === undefined) {
        warmIds.add(3001);
        warmIds.add(2001);
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 2001,
                  message_seq: 2001,
                  user_id: 201,
                  time: Math.floor(tNov25 / 1000),
                  message: [{ type: "text", data: { text: "11月25日消息" } }],
                  sender: { card: "同学A" },
                },
                {
                  message_id: 3001,
                  message_seq: 3001,
                  user_id: 202,
                  time: Math.floor(tDec06 / 1000),
                  message: [
                    { type: "text", data: { text: "12月6日最新消息" } },
                  ],
                  sender: { card: "同学B" },
                },
              ],
            },
          }),
        );

        return;
      }

      const numericSeq = Number(seq);

      if (!warmIds.has(numericSeq)) {
        res.end(
          JSON.stringify({
            status: "failed",
            retcode: 1200,
            data: null,
            message: `消息${String(seq)}不存在`,
          }),
        );

        return;
      }

      if (numericSeq === 2001) {
        if (omitAnchorInBridge) {
          warmIds.add(1500);
          res.end(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  {
                    message_id: 1500,
                    message_seq: 1500,
                    user_id: 203,
                    time: Math.floor(tNov19 / 1000),
                    message: [
                      { type: "text", data: { text: "镜像站11月19日讨论" } },
                    ],
                    sender: { card: "同学C" },
                  },
                  {
                    message_id: 2001,
                    message_seq: 2001,
                    user_id: 201,
                    time: Math.floor(tNov25 / 1000),
                    message: [{ type: "text", data: { text: "11月25日消息" } }],
                    sender: { card: "同学A" },
                  },
                ],
              },
            }),
          );

          return;
        }

        warmIds.add(1_718_767_016);
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 1_718_767_016,
                  message_seq: 1_718_767_016,
                  user_id: 201,
                  time: Math.floor(tNov20 / 1000),
                  message: [{ type: "text", data: { text: "11月20日锚点" } }],
                  sender: { card: "同学A" },
                },
                {
                  message_id: 2001,
                  message_seq: 2001,
                  user_id: 201,
                  time: Math.floor(tNov25 / 1000),
                  message: [{ type: "text", data: { text: "11月25日消息" } }],
                  sender: { card: "同学A" },
                },
              ],
            },
          }),
        );

        return;
      }

      if (numericSeq === 1_718_767_016) {
        warmIds.add(1500);
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 1500,
                  message_seq: 1500,
                  user_id: 203,
                  time: Math.floor(tNov19 / 1000),
                  message: [
                    { type: "text", data: { text: "镜像站11月19日讨论" } },
                  ],
                  sender: { card: "同学C" },
                },
                {
                  message_id: 1_718_767_016,
                  message_seq: 1_718_767_016,
                  user_id: 201,
                  time: Math.floor(tNov20 / 1000),
                  message: [{ type: "text", data: { text: "11月20日锚点" } }],
                  sender: { card: "同学A" },
                },
              ],
            },
          }),
        );

        return;
      }

      if (numericSeq === 1500) {
        warmIds.add(1400);
        res.end(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 1400,
                  message_seq: 1400,
                  user_id: 204,
                  time: Math.floor(tNov18 / 1000),
                  message: [
                    { type: "text", data: { text: "镜像站11月18日讨论" } },
                  ],
                  sender: { card: "同学D" },
                },
                {
                  message_id: 1500,
                  message_seq: 1500,
                  user_id: 203,
                  time: Math.floor(tNov19 / 1000),
                  message: [
                    { type: "text", data: { text: "镜像站11月19日讨论" } },
                  ],
                  sender: { card: "同学C" },
                },
              ],
            },
          }),
        );

        return;
      }

      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: {
            messages: [
              {
                message_id: 1400,
                message_seq: 1400,
                user_id: 204,
                time: Math.floor(tNov18 / 1000),
                message: [
                  { type: "text", data: { text: "镜像站11月18日讨论" } },
                ],
                sender: { card: "同学D" },
              },
            ],
          },
        }),
      );

      return;
    }

    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gwStub.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
    },
    {},
    t,
  );

  // Earliest row is a synthetic poke event; oldest real gateway message is 1718767016 (expired in NapCat).
  await captureText(app, {
    kind: "group",
    chatId: "888",
    id: "poke:group:888:201:1700000000",
    userId: "201",
    senderName: "同学A",
    text: "[戳一戳]",
    sentAt: tNov20 - 10_000,
  });
  await captureText(app, {
    kind: "group",
    chatId: "888",
    id: "1718767016",
    userId: "201",
    senderName: "同学A",
    text: "11月20日锚点",
    sentAt: tNov20,
  });
  await captureText(app, {
    kind: "group",
    chatId: "888",
    id: "2001",
    userId: "201",
    senderName: "同学A",
    text: "11月25日消息",
    sentAt: tNov25,
  });
  await captureText(app, {
    kind: "group",
    chatId: "888",
    id: "3001",
    userId: "202",
    senderName: "同学B",
    text: "12月6日最新消息",
    sentAt: tDec06,
  });

  // 1. Expired cursor triggers lightweight bridge -> exact anchor match -> fetches Nov 19 & Nov 18.
  const older = await app.gateway.syncChatHistory("group", "888", {
    mode: "older",
    count: 200,
    maxPages: 2,
  });

  assert.equal(older.imported, 2);
  assert.equal(older.pages, 2);
  assert.equal(older.oldestSentAt, tNov18);
  assert.equal(older.reachedStart, false);
  assert.equal(calls[0]?.message_seq, 1_718_767_016);
  assert.equal(calls[1]?.message_seq, undefined);
  assert.equal(calls[1]?.disable_get_url, true);
  assert.equal(calls[1]?.parse_mult_msg, false);
  assert.equal(calls[2]?.message_seq, 2001);
  assert.equal(calls[2]?.disable_get_url, true);
  assert.equal(calls[3]?.message_seq, 1_718_767_016);
  assert.equal(calls[3]?.disable_get_url, undefined);

  // 2. When stepBackIfLatestCached hits an expired cursor whose exact anchor is gone, it re-anchors to oldest >= anchor.
  await captureText(app, {
    kind: "group",
    chatId: "889",
    id: "1718767016",
    userId: "201",
    senderName: "同学A",
    text: "已删除锚点",
    sentAt: tNov20,
  });
  await captureText(app, {
    kind: "group",
    chatId: "889",
    id: "2001",
    userId: "201",
    senderName: "同学A",
    text: "11月25日消息",
    sentAt: tNov25,
  });
  await captureText(app, {
    kind: "group",
    chatId: "889",
    id: "3001",
    userId: "202",
    senderName: "同学B",
    text: "12月6日最新消息",
    sentAt: tDec06,
  });

  warmIds.clear();
  warmIds.add(3001);
  omitAnchorInBridge = true;

  const stepped = await app.gateway.syncChatHistory("group", "889", {
    mode: "latest",
    count: 200,
    maxPages: 1,
    stepBackIfLatestCached: true,
  });

  assert.equal(stepped.imported, 1);
  assert.equal(stepped.oldestSentAt, tNov19);

  // 3. Real gateway errors throw instead of silently returning reachedStart: true.
  failAll = true;
  await assert.rejects(
    app.gateway.syncChatHistory("group", "888", {
      mode: "older",
      count: 200,
      maxPages: 1,
    }),
    /群不存在/,
  );
});

test("search_chat_messages supports regex OR, userRef filter, and contextLines; memories support expiresAt and automatic cleanup", async (t) => {
  const { app } = await createTestBerryApp({}, {}, t);
  const baseTs = Date.now() - 60_000;

  await app.store.chats.upsert({
    kind: "group",
    chatId: "600",
    title: "运维值班群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const timeline = [
    { id: "m1", userId: "101", senderName: "甲", text: "大家早安" },
    { id: "m2", userId: "102", senderName: "乙", text: "机房刚刚监控告警" },
    { id: "m3", userId: "101", senderName: "甲", text: "好像是 UPS 切电池了" },
    { id: "m4", userId: "102", senderName: "乙", text: "我去楼下看一眼" },
    { id: "m5", userId: "103", senderName: "丙", text: "中午吃什么" },
    { id: "m6", userId: "102", senderName: "乙", text: "反代开始报 502 了" },
    { id: "m7", userId: "101", senderName: "甲", text: "已重启恢复" },
  ];

  for (const [idx, item] of timeline.entries()) {
    await captureText(app, {
      kind: "group",
      chatId: "600",
      id: item.id,
      userId: item.userId,
      senderName: item.senderName,
      text: item.text,
      sentAt: baseTs + idx * 1000,
    });
  }

  const ids = new ModelIds();
  const ctx: ToolContext = {
    services: {
      store: app.store,
      gateway: app.gateway,
      media: app.media,
      bunko: app.bunko,
      shortlink: app.shortlink,
      directory: app.directory,
      guild: app.guild,
      mcp: app.mcp,
      getSettings: () => app.settings,
    },
    actor: {
      chatKey: "group:600",
      senderQQ: "101",
      actorSubject: "sub-admin",
      actorName: "甲",
      role: "admin",
    },
    ids,
  };

  // 1) Regex multi-keyword OR + contextLines=1 returns merged chronological context with matched flags.
  const rgRes = (await searchChatMessagesTool.bind(ctx).execute({
    query: "断电|UPS|502",
    regex: true,
    contextLines: 1,
  })) as {
    matchCount: number;
    count: number;
    messages: { text: string; matched?: boolean }[];
  };

  assert.equal(rgRes.matchCount, 2);
  assert.deepEqual(
    rgRes.messages.map((m) => [m.text, m.matched]),
    [
      ["机房刚刚监控告警", false],
      ["好像是 UPS 切电池了", true],
      ["我去楼下看一眼", false],
      ["中午吃什么", false],
      ["反代开始报 502 了", true],
      ["已重启恢复", false],
    ],
  );

  // 2) userRef filter narrows search to a single speaker.
  const user102Ref = ids.userRef("102");
  const byUserRes = (await searchChatMessagesTool.bind(ctx).execute({
    query: "UPS|502",
    regex: true,
    userRef: user102Ref,
  })) as { messages: { text: string }[] };

  assert.deepEqual(
    byUserRes.messages.map((m) => m.text),
    ["反代开始报 502 了"],
  );

  // 3) Invalid regex reports clear error.
  await assert.rejects(
    () =>
      searchChatMessagesTool
        .bind(ctx)
        .execute({ query: "[unclosed", regex: true }),
    /无效的正则表达式/,
  );

  // 4) Memories expiration: expired entries are hidden from index/get/list and purged on cleanup.
  const pastIso = new Date(Date.now() - 60_000).toISOString();

  await memoryManageTool.bind(ctx).execute({
    action: "upsert",
    scope: "chat",
    key: "temp_event",
    summary: "已结束的临时排期",
    content: "昨晚值班",
    expiresAt: pastIso,
  });
  await memoryManageTool.bind(ctx).execute({
    action: "upsert",
    scope: "chat",
    key: "active_event",
    summary: "进行中的短期活动",
    content: "本周六招新",
    ttlDays: 7,
  });

  const idx = await app.store.memories.index("group:600");

  assert.deepEqual(
    idx.chat.map((m) => m.key),
    ["active_event"],
  );
  assert.equal(
    await app.store.memories.get("chat", "group:600", "temp_event"),
    null,
  );
  assert.equal(
    (await app.store.memories.list({ scope: "chat", ownerId: "group:600" }))
      .length,
    1,
  );

  const purgedCount = await app.store.memories.purgeExpired();

  assert.equal(purgedCount, 1);
  assert.equal(
    (
      await app.store.memories.list({
        scope: "chat",
        ownerId: "group:600",
        includeExpired: true,
      })
    ).length,
    1,
  );
});

test("Vision empty output fails asset instead of caching placeholder, and AI trace APIs link messages to multi-step calls", async (t) => {
  const visionRequests: { maxTokens?: number }[] = [];
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );

  const stub = await startStubServer((req, res, bodyText) => {
    if (req.url === "/img.png") {
      res.setHeader("Content-Type", "image/png");
      res.end(tinyPng);

      return;
    }

    if (req.url === "/v1/chat/completions") {
      const parsed = JSON.parse(bodyText) as { max_tokens?: number };

      visionRequests.push({ maxTokens: parsed.max_tokens });
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          id: "chatcmpl-empty",
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                reasoning_content: "thinking only...",
              },
              finish_reason: "length",
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 400,
            total_tokens: 520,
          },
        }),
      );

      return;
    }

    res.statusCode = 404;
    res.end();
  }, t);

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
    },
    {
      media: {
        autoAnalyzeImages: true,
        visionBaseURL: `${stub.url}/v1`,
        visionApiKey: "test-vision-key",
        visionModel: "vision-test-model",
      },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "8801",
    title: "技术保障中心",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const { message: userMsg } = await app.store.messages.capture({
    kind: "group",
    chatId: "8801",
    onebotMessageId: "ob-u-1",
    userId: "12345",
    senderName: "测试同学",
    text: "[图片] 这张图写了啥",
    segments: [],
    replyToMessageId: null,
    isBot: false,
    mentionedBot: true,
    sentAt: Date.now() - 2000,
  });

  // Enqueue image where vision model returns null content (e.g. exhausted reasoning tokens).
  await app.media.enqueueMessageAssets(userMsg, [
    { kind: "image", rawUrl: `${stub.url}/img.png`, name: "img.png" },
  ]);
  await app.media.waitForMessages([userMsg.id]);

  assert.equal(visionRequests.length, 1);
  assert.ok((visionRequests[0]?.maxTokens ?? 0) >= 2048);

  const [updatedAsset] =
    (await app.store.assets.listForMessages([userMsg.id])).get(userMsg.id) ??
    [];

  assert.equal(updatedAsset?.status, "failed");
  assert.match(updatedAsset?.error ?? "", /空内容/);

  // Record a gate decision + dialog call linked to the same message, plus bot reply.
  await app.store.gate.record({
    chatKey: "group:8801",
    messageId: userMsg.id,
    action: "reply",
    stage: "l0_rule",
    reason: "@提及了树莓娘",
    confidence: 1,
    model: "rule",
    durationMs: 1,
  });

  await app.store.usage.record({
    purpose: "dialog",
    model: "test-main",
    chatKey: "group:8801",
    jobId: 42,
    messageIds: [userMsg.id],
    inputTokens: 1000,
    outputTokens: 80,
    cachedInputTokens: 512,
    durationMs: 1200,
    status: "ok",
    error: null,
    toolCalls: [],
    requestPreview: null,
    responseText: JSON.stringify({
      units: [{ kind: "qq_reply", text: "图片刚下载失败了，再发一次试试" }],
    }),
  });

  await app.store.messages.capture({
    kind: "group",
    chatId: "8801",
    onebotMessageId: "ob-bot-1",
    userId: "999999",
    senderName: "树莓娘",
    text: "图片刚下载失败了，再发一次试试",
    segments: [],
    replyToMessageId: "ob-u-1",
    isBot: true,
    mentionedBot: false,
    sentAt: Date.now() - 500,
  });

  const { url } = await app.listen();

  // 1) /api/admin/ai/traces groups vision + dialog under the same message with real chat title & reply.
  const tracesRes = await fetch(`${url}/api/admin/ai/traces?limit=20`);

  assert.equal(tracesRes.status, 200);
  const tracesJson = (await tracesRes.json()) as {
    items: {
      chatTitle: string;
      triggerMessages: { id: number; text: string }[];
      replyMessages: { text: string }[];
      gateDecisions: { action: string }[];
      steps: { purpose: string }[];
      outcome: { kind: string; label: string };
    }[];
  };

  assert.equal(tracesJson.items.length, 1);
  const trace = tracesJson.items[0]!;

  assert.equal(trace.chatTitle, "技术保障中心");
  assert.equal(trace.triggerMessages[0]?.id, userMsg.id);
  assert.equal(trace.replyMessages[0]?.text, "图片刚下载失败了，再发一次试试");
  assert.equal(trace.gateDecisions[0]?.action, "reply");
  assert.deepEqual(trace.steps.map((s) => s.purpose).toSorted(), [
    "dialog",
    "vision",
  ]);
  assert.equal(trace.outcome.kind, "reply");

  // 2) /api/admin/messages/:id/trace returns the same correlated trace.
  const msgTraceRes = await fetch(
    `${url}/api/admin/messages/${userMsg.id}/trace`,
  );

  assert.equal(msgTraceRes.status, 200);
  const msgTraceJson = (await msgTraceRes.json()) as {
    chatTitle: string;
    steps: { purpose: string }[];
  };

  assert.equal(msgTraceJson.chatTitle, "技术保障中心");
  assert.equal(msgTraceJson.steps.length, 2);

  // 3) /api/admin/chats/:chatKey/messages attaches traceSummary to the user message.
  const chatMsgsRes = await fetch(
    `${url}/api/admin/chats/${encodeURIComponent("group:8801")}/messages`,
  );

  assert.equal(chatMsgsRes.status, 200);
  const chatMsgsJson = (await chatMsgsRes.json()) as {
    items: {
      id: number;
      traceSummary?: {
        hasTrace: boolean;
        gateAction: string | null;
        aiCalls: number;
      };
    }[];
  };
  const fetchedUserMsg = chatMsgsJson.items.find((m) => m.id === userMsg.id);

  assert.equal(fetchedUserMsg?.traceSummary?.hasTrace, true);
  assert.equal(fetchedUserMsg?.traceSummary?.gateAction, "reply");
  assert.equal(fetchedUserMsg?.traceSummary?.aiCalls, 2);
});

test("QQ poke notice ingests group/private pokes at bot, ignores others/self, and qq_poke dispatches send_poke", async (t) => {
  const gatewayCalls: { action: string; body: Record<string, unknown> }[] = [];

  const gwStub = await startStubServer((req, res, bodyText) => {
    const action = req.url?.split("/").pop() ?? "";
    const body = bodyText
      ? (JSON.parse(bodyText) as Record<string, unknown>)
      : {};

    gatewayCalls.push({ action, body });
    res.setHeader("Content-Type", "application/json");

    if (action === "get_group_member_list") {
      res.end(
        JSON.stringify({
          status: "ok",
          data: [{ user_id: 20_001, card: "小甲", nickname: "甲" }],
        }),
      );

      return;
    }

    if (action === "get_stranger_info") {
      res.end(
        JSON.stringify({
          status: "ok",
          data: { user_id: 20_002, nickname: "私聊乙" },
        }),
      );

      return;
    }

    res.end(JSON.stringify({ status: "ok", data: {} }));
  }, t);

  const llmStub = await startStubServer((_req, res, bodyText) => {
    const reqJson = JSON.parse(bodyText) as {
      messages: { role: string; content: string }[];
    };
    const userContent = reqJson.messages.at(-1)?.content ?? "";

    res.setHeader("Content-Type", "application/json");

    if (userContent.includes('"candidates"')) {
      const parsed = JSON.parse(userContent) as {
        candidates: { messageId: number }[];
      };

      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  decisions: parsed.candidates.map((c) => ({
                    messageId: c.messageId,
                    action: "reply",
                    confidence: 0.95,
                    reason: "戳了戳树莓娘",
                  })),
                }),
              },
            },
          ],
        }),
      );

      return;
    }

    // Main dialog pokes back (omitting userRef in single-speaker turn to test default resolution).
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                units: [
                  { kind: "qq_poke" },
                  { kind: "qq_reply", text: "戳回去～" },
                ],
              }),
            },
          },
        ],
      }),
    );
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gwStub.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: `${llmStub.url}/v1`,
      gateBaseUrl: `${llmStub.url}/v1`,
      botQQ: "999999",
    },
    { policy: { groupDefaultMode: "mention_only", adminQQs: ["20001"] } },
    t,
  );

  // 1) Poke targeting another human is ignored.
  const ignoredOther = await app.gatewayEvents.handleEvent({
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    group_id: 777,
    user_id: 20_001,
    target_id: 20_002,
    self_id: 999_999,
    time: 1_700_000_001,
  });

  assert.equal(ignoredOther.reason, "poke_other_target");

  // 2) Self-poke echo from bot is ignored.
  const ignoredSelf = await app.gatewayEvents.handleEvent({
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    group_id: 777,
    user_id: 999_999,
    target_id: 20_001,
    self_id: 999_999,
    time: 1_700_000_002,
  });

  assert.equal(ignoredSelf.reason, "poke_ignored_self");

  // 3) Group poke at bot is captured with mentionedBot=true and triggers qq_poke back.
  const groupPoke = await app.gatewayEvents.handleEvent({
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    group_id: 777,
    user_id: 20_001,
    target_id: 999_999,
    self_id: 999_999,
    time: 1_700_000_003,
  });

  assert.equal(groupPoke.reason, "poke");
  assert.ok(groupPoke.messageId);

  const capturedGroup = await app.store.messages.get(groupPoke.messageId);

  assert.equal(capturedGroup?.text, "[戳了戳树莓娘]");
  assert.equal(capturedGroup?.senderName, "小甲");
  assert.equal(capturedGroup?.mentionedBot, true);

  await app.worker.drainOnce();

  const groupPokeCall = gatewayCalls.find((c) => c.action === "send_poke");

  assert.deepEqual(groupPokeCall?.body, {
    user_id: 20_001,
    group_id: 777,
  });

  // 4) Private poke at bot is captured and direct qq_poke dispatch omits group_id.
  const privatePoke = await app.gatewayEvents.handleEvent({
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    user_id: 20_002,
    target_id: 999_999,
    self_id: 999_999,
    time: 1_700_000_004,
  });

  assert.equal(privatePoke.reason, "poke");
  const privDelivery = await app.gateway.dispatchUnit(
    "private:20002",
    { kind: "qq_poke", userId: "20002" },
    "999999",
  );

  assert.equal(privDelivery.status, "sent");
  const privPokeCall = gatewayCalls.filter((c) => c.action === "send_poke")[1];

  assert.deepEqual(privPokeCall?.body, { user_id: 20_002 });
});

test("sticker library auto-collects group stickers, enforces review, searches via search_stickers, and dispatches qq_image", async (t) => {
  // Minimal valid 1x1 PNG.
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
  );
  const sentPrivatePayloads: unknown[] = [];

  const assetStub = await startStubServer((req, res) => {
    if (req.url === "/sticker.png") {
      res.setHeader("Content-Type", "image/png");
      res.end(pngBytes);

      return;
    }

    if (req.url?.includes("/send_private_msg_async")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));

      return;
    }

    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  }, t);

  const gwStub = await startStubServer((req, res, bodyText) => {
    if (req.url?.includes("/send_private_msg_async") && bodyText) {
      sentPrivatePayloads.push(JSON.parse(bodyText));
    }

    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  }, t);

  const llmStub = await startStubServer((_req, res, bodyText) => {
    const reqJson = JSON.parse(bodyText) as {
      messages: { role: string; content: unknown }[];
    };
    const isVision = reqJson.messages.some((m) => Array.isArray(m.content));

    res.setHeader("Content-Type", "application/json");
    if (isVision) {
      res.end(
        JSON.stringify({
          id: "vis-sticker",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "gpt-test-main",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "一只可爱的傲娇猫猫表情包，写着才不理你",
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
        }),
      );

      return;
    }

    const toolMsgs = reqJson.messages.filter((m) => m.role === "tool");

    if (toolMsgs.length === 0) {
      res.end(
        JSON.stringify(
          chatToolCalls([
            {
              id: "call-search-sticker",
              name: "search_stickers",
              args: { query: "傲娇" },
            },
          ]),
        ),
      );

      return;
    }

    const toolOut = JSON.parse(String(toolMsgs[0]!.content ?? "{}")) as {
      ok: boolean;
      result?: { items: { stickerId: number }[] };
    };
    const stickerId = toolOut.result?.items[0]?.stickerId;

    res.end(
      JSON.stringify(
        chatReply({
          units: stickerId
            ? [
                { kind: "qq_reply", text: "哼" },
                { kind: "qq_image", stickerId },
              ]
            : [{ kind: "qq_reply", text: "没找到图" }],
        }),
      ),
    );
  }, t);

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      gatewayUrl: gwStub.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: `${llmStub.url}/v1`,
    },
    {
      media: { autoAnalyzeImages: true },
      social: {
        stickerCollectEnabled: true,
        stickerAutoApprove: false,
      },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "654321",
    title: "斗图群",
    enabled: true,
    triggerMode: "mention_only",
  });

  // 1) Group sticker arrives -> downloaded, analyzed, auto-collected as pending.
  const eventRes = await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 654_321,
    user_id: 12_345,
    message_id: "ob-sticker-in-1",
    time: 1_700_000_100,
    message: [
      {
        type: "image",
        data: {
          url: `${assetStub.url}/sticker.png`,
          summary: "[动画表情]",
          sub_type: 1,
        },
      },
    ],
    sender: { card: "群友" },
  });

  assert.equal(eventRes.accepted, true);
  assert.ok(eventRes.messageId);
  await app.media.waitForMessages([eventRes.messageId]);

  const { url } = await app.listen();
  const { csrfToken } = (await (
    await fetch(`${url}/api/auth/status`)
  ).json()) as { csrfToken: string };
  const listed = (await (await fetch(`${url}/api/admin/stickers`)).json()) as {
    items: {
      id: number;
      status: string;
      enabled: boolean;
      tags: string[];
      meaning: string;
    }[];
  };

  assert.equal(listed.items.length, 1);
  const collected = listed.items[0]!;

  assert.equal(collected.status, "pending");
  assert.ok(collected.tags.includes("傲娇"));

  // Pending stickers are hidden from searchApproved until approved.
  assert.equal((await app.store.stickers.searchApproved("傲娇")).total, 0);

  // 2) Approve sticker via admin API and verify thumbnail streaming works.
  await fetch(`${url}/api/admin/stickers/${collected.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ status: "approved", enabled: true }),
  });

  const fileRes = await fetch(`${url}/api/admin/stickers/${collected.id}/file`);

  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get("content-type"), "image/png");

  // 3) Private chat turn searches stickers and dispatches qq_image as base64 OneBot image.
  await app.store.chats.upsert({
    kind: "private",
    chatId: "20009",
    title: "私聊测试",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const dm = await captureText(app, {
    kind: "private",
    chatId: "20009",
    id: "ob-dm-sticker-req",
    userId: "20009",
    senderName: "呆唯",
    text: "发个傲娇表情包看看",
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:20009",
    kind: "private",
    chatId: "20009",
    triggerMessageIds: [dm.message.id],
    senderId: "20009",
    senderName: "呆唯",
  });

  assert.equal(sentPrivatePayloads.length, 2);
  const imagePayload = sentPrivatePayloads[1] as {
    message?: { type: string; data: { file?: string; sub_type?: number } }[];
  };
  const imgSeg = imagePayload.message?.find((s) => s.type === "image");

  assert.ok(imgSeg);
  assert.ok(imgSeg.data.file?.startsWith("base64://"));
  assert.equal(imgSeg.data.sub_type, 1);
  assert.equal((await app.store.stickers.get(collected.id))?.useCount, 1);

  // 4) Admin manual upload endpoint validates image bytes and saves approved sticker.
  const badUploadRes = await fetch(`${url}/api/admin/stickers/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({
      dataUrl: `data:text/plain;base64,${Buffer.from("not an image").toString("base64")}`,
      filename: "bad.txt",
    }),
  });

  assert.equal(badUploadRes.status, 400);

  const gifBytes = Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    "base64",
  );
  const uploadRes = await fetch(`${url}/api/admin/stickers/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({
      dataUrl: `data:image/gif;base64,${gifBytes.toString("base64")}`,
      filename: "回应了你的消息.gif",
      meaning: "回应了你的消息整活图",
      tags: ["回应", "整活"],
    }),
  });

  assert.equal(uploadRes.status, 200);
  const uploaded = (await uploadRes.json()) as {
    ok: boolean;
    created: boolean;
    item: { id: number; status: string; enabled: boolean; meaning: string };
  };

  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.created, true);
  assert.equal(uploaded.item.status, "approved");
  assert.equal(uploaded.item.enabled, true);
  assert.equal(uploaded.item.meaning, "回应了你的消息整活图");

  // 5) Admin save_sticker tool directly saves a cached chat image asset; non-admin is rejected.
  const { ModelIds } = await import("../src/agent/model-ids.ts");
  const { saveStickerToolProvider } = await import("../src/tools/stickers.ts");
  const groupAssets = await app.store.assets.listForMessages([
    eventRes.messageId,
  ]);
  const cachedAsset = groupAssets.get(eventRes.messageId)?.[0];

  assert.ok(cachedAsset);

  const memberTools = saveStickerToolProvider.resolve({
    services: app.services,
    actor: {
      chatKey: "group:654321",
      senderQQ: "30001",
      actorSubject: null,
      actorName: "普通群友",
      role: "member",
    },
    ids: new ModelIds(),
  });

  assert.equal(memberTools.length, 0);

  const adminTools = saveStickerToolProvider.resolve({
    services: app.services,
    actor: {
      chatKey: "group:654321",
      senderQQ: "10001",
      actorSubject: null,
      actorName: "管理员",
      role: "admin",
    },
    ids: new ModelIds(),
  });

  assert.equal(adminTools.length, 1);
  const savedViaTool = (await adminTools[0]!.execute({
    assetId: cachedAsset.id,
    meaning: "管理员钦定傲娇猫猫图",
    tags: ["傲娇", "钦定"],
  })) as { ok: boolean; stickerId: number; meaning: string; status: string };

  assert.equal(savedViaTool.ok, true);
  assert.equal(savedViaTool.stickerId, collected.id);
  assert.equal(savedViaTool.meaning, "管理员钦定傲娇猫猫图");
  assert.equal(savedViaTool.status, "approved");

  // 6) save_sticker rejects screenshots / extreme aspect ratios and deduplicates re-encoded copies by meaning.
  const { checkStickerEligibility, readImageDimensions } =
    await import("../src/media/sticker-filter.ts");

  function makePngHeader(w: number, h: number) {
    const buf = Buffer.alloc(24);

    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(w, 16);
    buf.writeUInt32BE(h, 20);

    return buf;
  }

  assert.deepEqual(readImageDimensions(makePngHeader(256, 256)), {
    width: 256,
    height: 256,
  });
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(600, 60),
      meaning: "回应通知",
    }).ok,
    false,
  );
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(400, 900),
      meaning: "聊天记录",
    }).ok,
    false,
  );
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(256, 256),
      meaning: "好树莓…（兔耳女孩树莓娘表情包）",
    }).ok,
    true,
  );
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(300, 300),
      transcript: "一张动画截图风格的树莓娘震惊表情包，睁大眼睛张嘴惊讶",
      meaning: "震惊表情包",
    }).ok,
    true,
  );

  await assert.rejects(
    () =>
      adminTools[0]!.execute({
        assetId: cachedAsset.id,
        meaning: "树莓娘AI工作流截图",
        tags: ["截图"],
      }),
    /不是表情包/,
  );

  const forcedSave = (await adminTools[0]!.execute({
    assetId: cachedAsset.id,
    meaning: "树莓娘AI工作流截图",
    tags: ["强制收录"],
    force: true,
  })) as { ok: boolean; stickerId: number };

  assert.equal(forcedSave.ok, true);
  assert.equal(forcedSave.stickerId, collected.id);

  // Quoting a reply message that itself quotes the image message resolves the image via 1-hop replyToMessageId.
  const imgMsgRow = (await app.store.messages.get(eventRes.messageId))!;
  const replyToImg = await app.store.messages.capture({
    kind: "group",
    chatId: "654321",
    onebotMessageId: "ob-reply-to-sticker-img",
    userId: "999999",
    senderName: "树莓娘",
    text: "哟，发了个震惊表情包",
    segments: [{ type: "text", data: { text: "哟，发了个震惊表情包" } }],
    replyToMessageId: imgMsgRow.onebotMessageId,
    isBot: true,
    mentionedBot: false,
    sentAt: Date.now(),
  });
  const quoteIds = new ModelIds();
  const replyRef = quoteIds.messageRef(
    replyToImg.message.onebotMessageId,
    replyToImg.message.chatKey,
  );
  const quoteBoundTool = saveStickerToolProvider.resolve({
    services: app.services,
    actor: {
      chatKey: "group:654321",
      senderQQ: "10001",
      actorSubject: null,
      actorName: "管理员",
      role: "admin",
    },
    ids: quoteIds,
  })[0]!;
  const quotedSave = (await quoteBoundTool.execute({
    messageRef: replyRef,
    meaning: "震惊表情包",
    tags: ["震惊"],
  })) as { ok: boolean; stickerId: number };

  assert.equal(quotedSave.ok, true);
  assert.equal(quotedSave.stickerId, collected.id);

  // Re-encoded sticker with different sha256 but same meaning deduplicates instead of creating a duplicate row.
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dupPath = join(app.store.assetsDir, "images", "dup-reencoded.png");

  await writeFile(dupPath, pngBytes);
  const dupAsset = await app.store.assets.create({
    messageId: eventRes.messageId,
    chatKey: "group:654321",
    kind: "image",
    rawUrl: "https://example.invalid/dup.png",
    filePath: dupPath,
    mimeType: "image/png",
    sha256: "different-sha256-after-qq-reencode",
    transcript: "树莓娘举牌表情包",
    status: "ready",
  });
  const countBefore = await app.store.stickers.count();
  const dedupRes = (await adminTools[0]!.execute({
    assetId: dupAsset.id,
    meaning: "回应了你的消息整活图",
    tags: ["回应"],
  })) as { ok: boolean; created: boolean; stickerId: number };

  assert.equal(dedupRes.ok, true);
  assert.equal(dedupRes.created, false);
  assert.equal(dedupRes.stickerId, uploaded.item.id);
  assert.equal(await app.store.stickers.count(), countBefore);
});

test("recall_message calls OneBot delete_msg, updates recalledAt, and enforces role/chat boundaries", async (t) => {
  const deletedIds: unknown[] = [];
  let failNextDelete = false;

  const gwStub = await startStubServer((req, res, bodyText) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/accounts/qq/delete_msg") {
      const body = JSON.parse(bodyText) as { message_id?: unknown };

      if (failNextDelete) {
        failNextDelete = false;
        res.end(
          JSON.stringify({
            status: "failed",
            retcode: 100,
            message: "recall window expired",
          }),
        );

        return;
      }

      deletedIds.push(body.message_id);
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: null }));

      return;
    }

    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gwStub.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
    },
    {},
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "88001",
    title: "撤回测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await app.store.chats.upsert({
    kind: "private",
    chatId: "10001",
    title: "管理员私聊",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const { message: userMsg } = await app.store.messages.capture({
    kind: "group",
    chatId: "88001",
    onebotMessageId: "90001",
    userId: "30001",
    senderName: "群友甲",
    text: "群友发的一条消息",
    segments: [],
    isBot: false,
    mentionedBot: false,
    replyToMessageId: null,
    sentAt: Date.now(),
  });
  const { message: botMsg1 } = await app.store.messages.capture({
    kind: "group",
    chatId: "88001",
    onebotMessageId: "90002",
    userId: "999999",
    senderName: "树莓娘",
    text: "树莓娘说错的第一句",
    segments: [],
    isBot: true,
    mentionedBot: false,
    replyToMessageId: null,
    sentAt: Date.now() + 100,
  });
  const { message: botMsg2 } = await app.store.messages.capture({
    kind: "group",
    chatId: "88001",
    onebotMessageId: "90003",
    userId: "999999",
    senderName: "树莓娘",
    text: "树莓娘说错的第二句",
    segments: [],
    isBot: true,
    mentionedBot: false,
    replyToMessageId: null,
    sentAt: Date.now() + 200,
  });

  const { ModelIds } = await import("../src/agent/model-ids.ts");
  const { recallMessageTool } = await import("../src/tools/qq.ts");

  const memberIds = new ModelIds();
  const userMsgRef = memberIds.messageRef(
    userMsg.onebotMessageId,
    userMsg.chatKey,
  );
  const memberBound = recallMessageTool.bind({
    services: app.services,
    actor: {
      chatKey: "group:88001",
      senderQQ: "30001",
      actorSubject: null,
      actorName: "群友甲",
      role: "member",
    },
    ids: memberIds,
  });

  // 1) Omitting messageRef recalls the bot's own latest message in current chat.
  const selfRecall = (await memberBound.execute({})) as {
    ok: boolean;
    recalled: boolean;
    isBotMessage: boolean;
  };

  assert.equal(selfRecall.ok, true);
  assert.equal(selfRecall.recalled, true);
  assert.equal(selfRecall.isBotMessage, true);
  assert.deepEqual(deletedIds, [90_003]);
  assert.notEqual((await app.store.messages.get(botMsg2.id))?.recalledAt, null);

  // 2) Non-admin cannot recall another member's message.
  await assert.rejects(
    () => memberBound.execute({ messageRef: userMsgRef }),
    /仅管理员/,
  );

  // 3) Admin in private chat can recall another member's group message and bot's older group message.
  const adminIds = new ModelIds();
  const adminUserMsgRef = adminIds.messageRef(
    userMsg.onebotMessageId,
    userMsg.chatKey,
  );
  const adminGroupRef = adminIds.groupRef("88001");
  const adminBound = recallMessageTool.bind({
    services: app.services,
    actor: {
      chatKey: "private:10001",
      senderQQ: "10001",
      actorSubject: null,
      actorName: "管理员",
      role: "admin",
    },
    ids: adminIds,
  });

  const adminRecallOther = (await adminBound.execute({
    messageRef: adminUserMsgRef,
  })) as { ok: boolean; isBotMessage: boolean };

  assert.equal(adminRecallOther.ok, true);
  assert.equal(adminRecallOther.isBotMessage, false);
  assert.deepEqual(deletedIds, [90_003, 90_001]);
  assert.notEqual((await app.store.messages.get(userMsg.id))?.recalledAt, null);

  // 4) Gateway failure surfaces clear error and leaves recalledAt untouched.
  failNextDelete = true;
  await assert.rejects(
    () => adminBound.execute({ targetRef: adminGroupRef }),
    /撤回失败.*recall window expired/,
  );
  assert.equal((await app.store.messages.get(botMsg1.id))?.recalledAt, null);

  // Retry succeeds and recalls botMsg1 cross-chat via targetRef.
  const crossRecall = (await adminBound.execute({
    targetRef: adminGroupRef,
  })) as { ok: boolean; recalled: boolean };

  assert.equal(crossRecall.ok, true);
  assert.equal(crossRecall.recalled, true);
  assert.deepEqual(deletedIds, [90_003, 90_001, 90_002]);
  assert.notEqual((await app.store.messages.get(botMsg1.id))?.recalledAt, null);
});

test("qq_image pre-dispatch validation self-corrects stale stickerId before sending cross-chat", async (t) => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");

  const sentGroupPayloads: Record<string, unknown>[] = [];
  let llmRound = 0;

  const gw = await startStubServer((req, res, body) => {
    if (req.url?.includes("/send_group_msg_async")) {
      sentGroupPayloads.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: `grp-${sentGroupPayloads.length}` },
        }),
      );

      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: [] }));
  });

  t.after(() => gw.close());

  const llm = await startStubServer((req, res, body) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();

      return;
    }

    const parsed = JSON.parse(body) as {
      messages: { role: string; content?: string }[];
    };

    llmRound++;

    if (llmRound === 1) {
      // Model mistakenly reuses a deleted stickerId=1 from history without calling search_stickers.
      const userMsg =
        parsed.messages.findLast((m) => m.role === "user")?.content ?? "";
      const groupRefMatch = /"targetRef":"(g_[a-z0-9]+)"/.exec(userMsg);
      const groupRef = groupRefMatch?.[1] ?? "g_missing";

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          chatReply(
            JSON.stringify({
              units: [
                { kind: "qq_image", stickerId: 1, targetRef: groupRef },
                {
                  kind: "qq_reply",
                  text: "我最喜欢这张回应了你的消息",
                  targetRef: groupRef,
                },
              ],
            }),
          ),
        ),
      );

      return;
    }

    if (llmRound === 2) {
      const correction = parsed.messages.at(-1)?.content ?? "";

      assert.match(correction, /表情包 #1/);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          chatToolCalls([
            {
              id: "call_search_live_sticker",
              name: "search_stickers",
              args: { query: "回应了你的消息" },
            },
          ]),
        ),
      );

      return;
    }

    const toolTurn = parsed.messages.findLast((m) => m.role === "tool");
    const toolResult = JSON.parse(toolTurn?.content ?? "{}") as {
      result?: { items?: { stickerId: number }[] };
    };
    const liveStickerId = toolResult.result?.items?.[0]?.stickerId;
    const firstUserMsg =
      parsed.messages.find((m) => m.role === "user")?.content ?? "";
    const groupRef =
      /"targetRef":"(g_[a-z0-9]+)"/.exec(firstUserMsg)?.[1] ?? "";

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        chatReply(
          JSON.stringify({
            units: [
              {
                kind: "qq_image",
                stickerId: liveStickerId,
                targetRef: groupRef,
              },
              {
                kind: "qq_reply",
                text: "我最喜欢这张回应了你的消息",
                targetRef: groupRef,
              },
            ],
          }),
        ),
      ),
    );
  });

  t.after(() => llm.close());

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayToken: "gw-test-token",
      mainBaseUrl: `${llm.url}/v1`,
      mainApiKey: "test-main-key",
      mainModel: "test-main",
    },
    {
      policy: { adminQQs: ["10001"] },
      bot: { replyPaceMinMs: 0, replyPaceMaxMs: 0 },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "66001",
    title: "测试大群",
    enabled: true,
    triggerMode: "mention_only",
  });
  await app.store.chats.upsert({
    kind: "private",
    chatId: "10001",
    title: "管理员私聊",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const stickerDir = join(app.store.assetsDir, "stickers");

  await mkdir(stickerDir, { recursive: true });
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const stickerPath = join(stickerDir, "live-sticker.png");

  await writeFile(stickerPath, pngBytes);

  // Create and delete #1 so the surviving approved sticker gets id=2.
  const first = await app.store.stickers.collectIfAbsent({
    sha256: "sha-deleted-1",
    filePath: stickerPath,
    mimeType: "image/png",
    meaning: "旧重复图",
    tags: ["旧"],
    sourceChatKey: "group:66001",
    status: "approved",
    enabled: true,
  });

  await app.store.stickers.remove(first.record.id);

  const live = await app.store.stickers.collectIfAbsent({
    sha256: "sha-live-2",
    filePath: stickerPath,
    mimeType: "image/png",
    meaning: "回应了你的消息（Q版举牌）",
    tags: ["回应", "树莓娘"],
    sourceChatKey: "group:66001",
    status: "approved",
    enabled: true,
  });

  assert.notEqual(live.record.id, 1);

  const dm = await captureText(app, {
    kind: "private",
    chatId: "10001",
    id: "ob-dm-cross-sticker",
    userId: "10001",
    senderName: "Kat",
    text: "到大群里发一个你最喜欢的表情包",
  });

  const result = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:10001",
    kind: "private",
    chatId: "10001",
    triggerMessageIds: [dm.message.id],
    senderId: "10001",
    senderName: "Kat",
  });

  assert.equal(llmRound, 3);
  assert.equal(result.units.length, 2);
  assert.equal(sentGroupPayloads.length, 2);

  const firstMsg = sentGroupPayloads[0] as {
    group_id: number;
    message: { type: string; data: { file?: string } }[];
  };
  const secondMsg = sentGroupPayloads[1] as {
    group_id: number;
    message: { type: string; data: { text?: string } }[];
  };

  assert.equal(firstMsg.group_id, 66_001);
  assert.equal(firstMsg.message[0]?.type, "image");
  assert.ok(firstMsg.message[0]?.data.file?.startsWith("base64://"));
  assert.equal(secondMsg.group_id, 66_001);
  assert.equal(secondMsg.message[0]?.type, "text");
  assert.equal((await app.store.stickers.get(live.record.id))?.useCount, 1);
});

test("large or HTTP-413 qq_image stickers fall back to HMAC-signed /api/media/stickers/:id URL", async (t) => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { buildSignedStickerUrl } = await import("../src/media/sticker-url.ts");

  const sentFiles: string[] = [];
  let rejectBase64With413 = false;

  const gw = await startStubServer((req, res, body) => {
    if (req.url?.includes("/send_group_msg_async")) {
      const payload = JSON.parse(body) as {
        message: { type: string; data: { file?: string } }[];
      };
      const file =
        payload.message.find((s) => s.type === "image")?.data.file ?? "";

      if (rejectBase64With413 && file.startsWith("base64://")) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "request body too large" }));

        return;
      }

      sentFiles.push(file);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: `img-${sentFiles.length}` },
        }),
      );

      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  });

  t.after(() => gw.close());

  const { app } = await createTestBerryApp(
    {
      publicUrl: "https://berry.example.test",
      gatewayUrl: gw.url,
      gatewayToken: "gw-hmac-secret",
    },
    {},
    t,
  );
  const { url } = await app.listen();

  const stickerDir = join(app.store.assetsDir, "stickers");

  await mkdir(stickerDir, { recursive: true });
  const bigBytes = Buffer.alloc(600 * 1024, 0x42);
  const bigPath = join(stickerDir, "big-sticker.png");
  const smallBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const smallPath = join(stickerDir, "small-sticker.png");

  await writeFile(bigPath, bigBytes);
  await writeFile(smallPath, smallBytes);

  const { record: bigSticker } = await app.store.stickers.collectIfAbsent({
    sha256: "sha-big-sticker",
    filePath: bigPath,
    mimeType: "image/png",
    meaning: "超大高清表情包",
    tags: ["高清"],
    sourceChatKey: "group:77001",
    status: "approved",
    enabled: true,
  });
  const { record: smallSticker } = await app.store.stickers.collectIfAbsent({
    sha256: "sha-small-sticker",
    filePath: smallPath,
    mimeType: "image/png",
    meaning: "小表情包",
    tags: ["小图"],
    sourceChatKey: "group:77001",
    status: "approved",
    enabled: true,
  });

  // 1) Sticker > 512 KB uses signed HTTPS URL directly instead of base64://.
  const bigDelivery = await app.gateway.dispatchUnit(
    "group:77001",
    {
      kind: "qq_image",
      stickerId: bigSticker.id,
      filePath: bigPath,
      summary: "高清",
    },
    "999000",
  );

  assert.equal(bigDelivery.status, "sent");
  assert.equal(sentFiles.length, 1);
  assert.ok(
    sentFiles[0]!.startsWith(
      `https://berry.example.test/api/media/stickers/${bigSticker.id}?exp=`,
    ),
  );

  // 2) Small sticker retries automatically with signed URL if gateway returns HTTP 413.
  rejectBase64With413 = true;
  const smallDelivery = await app.gateway.dispatchUnit(
    "group:77001",
    {
      kind: "qq_image",
      stickerId: smallSticker.id,
      filePath: smallPath,
      summary: "小图",
    },
    "999000",
  );

  assert.equal(smallDelivery.status, "sent");
  assert.equal(sentFiles.length, 2);
  assert.ok(
    sentFiles[1]!.startsWith(
      `https://berry.example.test/api/media/stickers/${smallSticker.id}?exp=`,
    ),
  );

  // 3) /api/media/stickers/:id verifies HMAC signature & expiry and streams approved bytes without admin session.
  const signedPath =
    new URL(sentFiles[1]!).pathname + new URL(sentFiles[1]!).search;
  const okRes = await fetch(`${url}${signedPath}`);

  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), smallBytes);

  const badSigRes = await fetch(
    `${url}/api/media/stickers/${smallSticker.id}?exp=${Date.now() + 60_000}&sig=tampered`,
  );

  assert.equal(badSigRes.status, 403);

  const expiredUrl = buildSignedStickerUrl({
    publicUrl: "https://berry.example.test",
    secret: "gw-hmac-secret",
    stickerId: smallSticker.id,
    ttlMs: -1000,
  })!;
  const expiredPath = new URL(expiredUrl).pathname + new URL(expiredUrl).search;
  const expiredRes = await fetch(`${url}${expiredPath}`);

  assert.equal(expiredRes.status, 403);

  await app.store.stickers.update(smallSticker.id, { enabled: false });
  const disabledRes = await fetch(`${url}${signedPath}`);

  assert.equal(disabledRes.status, 404);

  // 4) Plain non-sticker qq_image sends sub_type=0 instead of sub_type=1.
  rejectBase64With413 = false;
  const plainSubTypes: (number | undefined)[] = [];
  const plainGw = await startStubServer((req, res, body) => {
    if (req.url?.includes("/send_group_msg_async")) {
      const payload = JSON.parse(body) as {
        message: { type: string; data: { sub_type?: number } }[];
      };

      plainSubTypes.push(
        payload.message.find((s) => s.type === "image")?.data.sub_type,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: "img-plain" },
        }),
      );

      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  });

  t.after(() => plainGw.close());

  const { app: plainApp } = await createTestBerryApp(
    { gatewayUrl: plainGw.url, gatewayToken: "gw-plain-secret" },
    {},
    t,
  );
  const plainDelivery = await plainApp.gateway.dispatchUnit(
    "group:77001",
    {
      kind: "qq_image",
      isSticker: false,
      filePath: smallPath,
      summary: "普通配图",
    },
    "999000",
  );

  assert.equal(plainDelivery.status, "sent");
  assert.deepEqual(plainSubTypes, [0]);
});

test("inspect_media supports targeted image detail Q&A by assetId without overwriting summary and enforces chat ACL", async (t) => {
  const { inspectMediaTool } = await import("../src/tools/media.ts");
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const visionCalls: { system: string; user: unknown }[] = [];

  const imgServer = await startStubServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(pngBytes);
  });

  t.after(() => imgServer.close());

  const visionServer = await startStubServer((req, res, body) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();

      return;
    }

    const parsed = JSON.parse(body) as {
      messages: { role: string; content: unknown }[];
    };
    const system = String(
      parsed.messages.find((m) => m.role === "system")?.content ?? "",
    );
    const user = parsed.messages.find((m) => m.role === "user")?.content;

    visionCalls.push({ system, user });
    const isDetailCall = Array.isArray(user)
      ? user.some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: string }).type === "text",
        )
      : false;

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        chatReply(
          isDetailCall
            ? "右下角版本号为 v0.2.1，报错为 ECONNREFUSED 127.0.0.1:5432"
            : "一张终端报错截图",
        ),
      ),
    );
  });

  t.after(() => visionServer.close());

  const { app } = await createTestBerryApp(
    {
      mainBaseUrl: `${visionServer.url}/v1`,
      mainApiKey: "test-key",
      mainModel: "vision-test",
    },
    {
      media: {
        autoAnalyzeImages: true,
        visionBaseURL: `${visionServer.url}/v1`,
        visionApiKey: "test-key",
        visionModel: "vision-test",
      },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "91001",
    title: "技术群",
    enabled: true,
    triggerMode: "mention_only",
  });

  const captured = await app.store.messages.capture({
    kind: "group",
    chatId: "91001",
    onebotMessageId: "ob-img-detail-1",
    userId: "40001",
    senderName: "群友",
    text: "[图片]",
    segments: [{ type: "image", data: { url: `${imgServer.url}/err.png` } }],
    replyToMessageId: null,
    isBot: false,
    mentionedBot: false,
    sentAt: Date.now(),
  });

  await app.media.enqueueMessageAssets(captured.message, [
    { kind: "image", rawUrl: `${imgServer.url}/err.png`, name: "err.png" },
  ]);
  await app.media.waitForMessages([captured.message.id]);

  const assets = await app.store.assets.listForMessage(captured.message.id);

  assert.equal(assets.length, 1);
  const asset = assets[0]!;

  assert.equal(asset.status, "ready");
  assert.equal(asset.transcript, "一张终端报错截图");

  const enriched = await app.media.enrichMessagesText("group:91001", [
    captured.message,
  ]);

  assert.match(
    enriched.get(captured.message.id) ?? "",
    new RegExp(`\\[图片内容 #${asset.id}: 一张终端报错截图\\]`),
  );

  const memberTool = inspectMediaTool.bind({
    services: app.services,
    actor: {
      chatKey: "group:91001",
      senderQQ: "40001",
      actorSubject: null,
      actorName: "群友",
      role: "member",
    },
    ids: new ModelIds(),
  });

  const detailRes = (await memberTool.execute({
    assetId: asset.id,
    question: "帮我看清右下角版本号和具体报错端口",
  })) as {
    assetId: number;
    summary: string | null;
    detail: string;
  };

  assert.equal(detailRes.assetId, asset.id);
  assert.equal(detailRes.summary, "一张终端报错截图");
  assert.match(detailRes.detail, /v0\.2\.1.*5432/);
  assert.equal(visionCalls.length, 2);
  assert.match(visionCalls[0]?.system ?? "", /珊瑚橙粉色.*双马尾/);
  assert.match(visionCalls[1]?.system ?? "", /珊瑚橙粉色.*双马尾/);
  // Original concise summary remains intact in DB.
  assert.equal(
    (await app.store.assets.get(asset.id))?.transcript,
    "一张终端报错截图",
  );

  // Non-admin in another chat cannot inspect this image asset by ID.
  const outsiderTool = inspectMediaTool.bind({
    services: app.services,
    actor: {
      chatKey: "group:99999",
      senderQQ: "40002",
      actorSubject: null,
      actorName: "外群成员",
      role: "member",
    },
    ids: new ModelIds(),
  });

  await assert.rejects(
    () =>
      outsiderTool.execute({
        assetId: asset.id,
        question: "看看里面写了什么",
      }),
    /仅管理员|无权/,
  );
});

test("availableStickers injects live catalog transiently and searchApproved supports fuzzy match + fallback candidates", async (t) => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");

  let capturedAvailableStickers:
    | { total: number; items: { stickerId: number; meaning: string }[] }
    | undefined;
  const sentGroupPayloads: Record<string, unknown>[] = [];

  const gw = await startStubServer((req, res, body) => {
    if (req.url?.includes("/send_group_msg_async")) {
      sentGroupPayloads.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: `grp-stk-${sentGroupPayloads.length}` },
        }),
      );

      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: [] }));
  });

  t.after(() => gw.close());

  const llm = await startStubServer((req, res, body) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();

      return;
    }

    const parsed = JSON.parse(body) as {
      messages: { role: string; content?: string }[];
    };
    const rawUser =
      parsed.messages.findLast((m) => m.role === "user")?.content ?? "{}";
    const jsonStart = rawUser.indexOf("{");
    const userPayload = JSON.parse(
      jsonStart === -1 ? "{}" : rawUser.slice(jsonStart),
    ) as {
      availableStickers?: {
        total: number;
        items: { stickerId: number; meaning: string }[];
      };
    };

    capturedAvailableStickers = userPayload.availableStickers;
    const pickedId = capturedAvailableStickers?.items[0]?.stickerId;

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        chatReply(
          JSON.stringify({
            units: pickedId
              ? [
                  { kind: "qq_reply", text: "哼，给你发一张" },
                  { kind: "qq_image", stickerId: pickedId },
                ]
              : [{ kind: "qq_reply", text: "没有图" }],
          }),
        ),
      ),
    );
  });

  t.after(() => llm.close());

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayToken: "gw-stk-test",
      mainBaseUrl: `${llm.url}/v1`,
      mainApiKey: "test-main-key",
      mainModel: "test-main",
    },
    { bot: { replyPaceMinMs: 0, replyPaceMaxMs: 0 } },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "55001",
    title: "斗图测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const stickerDir = join(app.store.assetsDir, "stickers");

  await mkdir(stickerDir, { recursive: true });
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const stickerPath = join(stickerDir, "daze.png");

  await writeFile(stickerPath, pngBytes);

  const { record: sticker } = await app.store.stickers.collectIfAbsent({
    sha256: "sha-daze-bunny",
    filePath: stickerPath,
    mimeType: "image/png",
    meaning: "好树莓…（兔耳女孩呆滞表情包）",
    tags: ["树莓娘", "呆滞"],
    sourceChatKey: "group:55001",
    status: "approved",
    enabled: true,
  });

  // 1) CJK character overlap fuzzy match ("呆住" hits "呆滞").
  const fuzzy = await app.store.stickers.searchApproved("呆住", 6);

  assert.equal(fuzzy.fallback, false);
  assert.equal(fuzzy.total, 1);
  assert.equal(fuzzy.items[0]?.id, sticker.id);

  // 2) Unmatched query gracefully falls back to available candidates instead of empty array.
  const unmatched = await app.store.stickers.searchApproved("完全无关的词", 6);

  assert.equal(unmatched.total, 0);
  assert.equal(unmatched.libraryTotal, 1);
  assert.equal(unmatched.fallback, true);
  assert.equal(unmatched.items[0]?.id, sticker.id);

  // 3) Dialog turn receives transient availableStickers and sends qq_image directly in 1 round.
  const msg = await captureText(app, {
    kind: "group",
    chatId: "55001",
    id: "ob-sticker-direct-1",
    userId: "30001",
    senderName: "群友",
    text: "@树莓娘 斗个图",
    mentionedBot: true,
  });

  const invokeRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:55001",
    kind: "group",
    chatId: "55001",
    triggerMessageIds: [msg.message.id],
    senderId: "30001",
    senderName: "群友",
  });

  assert.equal(capturedAvailableStickers?.total, 1);
  assert.equal(capturedAvailableStickers?.items[0]?.stickerId, sticker.id);
  assert.equal(invokeRes.units.length, 2);
  assert.equal(sentGroupPayloads.length, 2);

  // Persisted Tape does NOT store transient availableStickers payload.
  const view = await app.store.conversations.buildView({
    role: "admin",
    chatKey: "group:55001",
  });
  const persistedUser = view.messages.find((m) => m.role === "user");

  assert.equal(
    String(persistedUser?.content ?? "").includes("availableStickers"),
    false,
  );
});

test("QQ @ mentions resolve inbound @others cleanly and send outbound OneBot at segments via mentionUserRefs or inline handles", async (t) => {
  const sentGroupMessages: {
    group_id: number;
    message: { type: string; data: Record<string, unknown> }[];
  }[] = [];
  const sentPrivateMessages: {
    user_id: number;
    message: { type: string; data: Record<string, unknown> }[];
  }[] = [];
  const capturedReqMsgs: {
    mentionedBot?: boolean;
    mentionedAll?: boolean;
    mentionedUsers?: { userRef: string; name?: string }[];
    text?: string;
  }[] = [];
  let llmMode: "group" | "private" = "group";

  const gw = await startStubServer((req, res, body) => {
    if (req.url?.includes("/get_group_member_list")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: [
            { user_id: 50_002, nickname: "逸戈", card: "24-静B-郭逸戈" },
            { user_id: 50_003, nickname: "小李", card: "" },
          ],
        }),
      );

      return;
    }

    if (req.url?.includes("/send_group_msg_async")) {
      sentGroupMessages.push(
        JSON.parse(body) as (typeof sentGroupMessages)[number],
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: `grp-at-${sentGroupMessages.length}` },
        }),
      );

      return;
    }

    if (req.url?.includes("/send_private_msg_async")) {
      sentPrivateMessages.push(
        JSON.parse(body) as (typeof sentPrivateMessages)[number],
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          data: { message_id: `dm-at-${sentPrivateMessages.length}` },
        }),
      );

      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: [] }));
  });

  t.after(() => gw.close());

  const llm = await startStubServer((req, res, body) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();

      return;
    }

    const parsed = JSON.parse(body) as {
      messages: { role: string; content?: string }[];
    };
    const rawUser =
      parsed.messages.findLast((m) => m.role === "user")?.content ?? "{}";
    const jsonStart = rawUser.indexOf("{");
    const userPayload = JSON.parse(
      jsonStart === -1 ? "{}" : rawUser.slice(jsonStart),
    ) as {
      requestMessages?: {
        mentionedBot?: boolean;
        mentionedAll?: boolean;
        mentionedUsers?: { userRef: string; name?: string }[];
        text?: string;
      }[];
    };

    const reqMsg = userPayload.requestMessages?.[0];

    if (reqMsg) {
      capturedReqMsgs.push(reqMsg);
    }

    const targetRef = reqMsg?.mentionedUsers?.[0]?.userRef ?? "";
    const secondRef = reqMsg?.mentionedUsers?.[1]?.userRef ?? "";

    res.writeHead(200, { "Content-Type": "application/json" });
    if (llmMode === "group") {
      res.end(
        JSON.stringify(
          chatReply(
            JSON.stringify({
              units: [
                {
                  kind: "qq_reply",
                  text: "@24-静B-郭逸戈 这边修好了",
                  mentionUserRefs: [targetRef],
                },
                {
                  kind: "qq_reply",
                  text: `顺便问问 @小李 (${secondRef}) 和 @${targetRef} 意见`,
                },
              ],
            }),
          ),
        ),
      );
    } else {
      res.end(
        JSON.stringify(
          chatReply(
            JSON.stringify({
              units: [
                {
                  kind: "qq_reply",
                  text: `私聊提一下 @24-静B-郭逸戈 (${targetRef}) 不发 at`,
                  mentionUserRefs: [targetRef],
                },
              ],
            }),
          ),
        ),
      );
    }
  });

  t.after(() => llm.close());

  const { app } = await createTestBerryApp(
    {
      botQQ: "999999",
      gatewayUrl: gw.url,
      gatewayToken: "gw-at-test",
      mainBaseUrl: `${llm.url}/v1`,
      mainApiKey: "test-main-key",
      mainModel: "test-main",
    },
    { bot: { botQQ: "999999", replyPaceMinMs: 0, replyPaceMaxMs: 0 } },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "81001",
    title: "测试@群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  // Inbound message with leading "@" in name, raw QQ as name, @all, and @bot.
  const inboundSegments = [
    { type: "at", data: { qq: "999999" } },
    { type: "text", data: { text: " 帮我叫下 " } },
    { type: "at", data: { qq: "50002", name: "@24-静B-郭逸戈" } },
    { type: "text", data: { text: " 和 " } },
    { type: "at", data: { qq: "50003", name: "50003" } },
    { type: "text", data: { text: " " } },
    { type: "at", data: { qq: "all" } },
  ];

  await app.gateway.enrichMentionNames(
    "group",
    "81001",
    inboundSegments,
    "999999",
  );
  assert.equal(inboundSegments[2]?.data.name, "24-静B-郭逸戈");
  assert.equal(inboundSegments[4]?.data.name, "小李");

  const captured = await app.store.messages.capture({
    kind: "group",
    chatId: "81001",
    onebotMessageId: "ob-at-in-1",
    userId: "50001",
    senderName: "Kat",
    text: "@树莓娘 帮我叫下 @24-静B-郭逸戈 和 @小李 @全体成员",
    segments: inboundSegments,
    replyToMessageId: null,
    isBot: false,
    mentionedBot: true,
    sentAt: Date.now(),
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:81001",
    kind: "group",
    chatId: "81001",
    triggerMessageIds: [captured.message.id],
    senderId: "50001",
    senderName: "Kat",
  });

  // 1) Model received clean @name (u_*) without "@@" and structured mentionedUsers + mentionedAll.
  const firstCaptured = capturedReqMsgs[0];

  assert.ok(firstCaptured);
  assert.equal(firstCaptured.mentionedBot, true);
  assert.equal(firstCaptured.mentionedAll, true);
  assert.equal(firstCaptured.mentionedUsers?.length, 2);
  assert.equal(firstCaptured.mentionedUsers?.[0]?.name, "24-静B-郭逸戈");
  assert.equal(firstCaptured.mentionedUsers?.[1]?.name, "小李");
  assert.equal(firstCaptured.text?.includes("@@"), false);

  // 2) Outbound group replies sent real OneBot at segments without duplicate @name or leaked u_* handles.
  assert.equal(sentGroupMessages.length, 2);
  assert.deepEqual(sentGroupMessages[0]?.message, [
    { type: "at", data: { qq: "50002" } },
    { type: "text", data: { text: " 这边修好了" } },
  ]);
  assert.deepEqual(sentGroupMessages[1]?.message, [
    { type: "text", data: { text: "顺便问问 " } },
    { type: "at", data: { qq: "50003" } },
    { type: "text", data: { text: " 和 " } },
    { type: "at", data: { qq: "50002" } },
    { type: "text", data: { text: " 意见" } },
  ]);

  // 3) Private chat strips internal u_* handle and sends plain text without at segments.
  llmMode = "private";
  await app.store.chats.upsert({
    kind: "private",
    chatId: "50001",
    title: "Kat",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const dmCaptured = await app.store.messages.capture({
    kind: "private",
    chatId: "50001",
    onebotMessageId: "ob-dm-at-1",
    userId: "50001",
    senderName: "Kat",
    text: "提一下他",
    segments: [
      { type: "text", data: { text: "提一下 " } },
      { type: "at", data: { qq: "50002", name: "24-静B-郭逸戈" } },
    ],
    replyToMessageId: null,
    isBot: false,
    mentionedBot: false,
    sentAt: Date.now(),
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:50001",
    kind: "private",
    chatId: "50001",
    triggerMessageIds: [dmCaptured.message.id],
    senderId: "50001",
    senderName: "Kat",
  });

  assert.equal(sentPrivateMessages.length, 1);
  assert.deepEqual(sentPrivateMessages[0]?.message, [
    { type: "text", data: { text: "私聊提一下 @24-静B-郭逸戈 不发 at" } },
  ]);
});

test("stickers record reviewer on approval and upload, preserve reviewer on metadata edits, and support reviewer search", async (t) => {
  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      devAuthName: "李周任",
    },
    {},
    t,
  );

  const { record: pending } = await app.store.stickers.collectIfAbsent({
    sha256: "rev-sha-1",
    filePath: "/tmp/rev-1.png",
    mimeType: "image/png",
    meaning: "抽象熊猫头",
    tags: ["抽象"],
    sourceChatKey: "group:12345",
    status: "pending",
    enabled: true,
  });

  assert.equal(pending.reviewedBy, null);
  assert.equal(pending.reviewedAt, null);

  const { url } = await app.listen();
  const { csrfToken } = (await (
    await fetch(`${url}/api/auth/status`)
  ).json()) as { csrfToken: string };

  // Approve pending sticker -> records logged-in admin name.
  const approved = (await (
    await fetch(`${url}/api/admin/stickers/${pending.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ status: "approved" }),
    })
  ).json()) as {
    status: string;
    reviewedBy: string | null;
    reviewedAt: number | null;
  };

  assert.equal(approved.status, "approved");
  assert.equal(approved.reviewedBy, "李周任");
  assert.ok(typeof approved.reviewedAt === "number" && approved.reviewedAt > 0);

  // Subsequent metadata edit while staying approved preserves the original reviewer.
  const edited = await app.store.stickers.update(pending.id, {
    meaning: "抽象熊猫头（改文案）",
    status: "approved",
    reviewedBy: "另一位管理员",
  });

  assert.equal(edited?.reviewedBy, "李周任");
  assert.equal(edited?.reviewedAt, approved.reviewedAt);

  // Search by reviewer name finds the sticker.
  const searchRes = (await (
    await fetch(
      `${url}/api/admin/stickers?search=${encodeURIComponent("李周任")}`,
    )
  ).json()) as { items: { id: number; reviewedBy: string | null }[] };

  assert.deepEqual(
    searchRes.items.map((item) => item.id),
    [pending.id],
  );

  // Moving back to pending clears reviewer info.
  const reverted = (await (
    await fetch(`${url}/api/admin/stickers/${pending.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ status: "pending" }),
    })
  ).json()) as { reviewedBy: string | null; reviewedAt: number | null };

  assert.equal(reverted.reviewedBy, null);
  assert.equal(reverted.reviewedAt, null);

  // Direct upload with approved status records the uploader as reviewer.
  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const uploaded = (await (
    await fetch(`${url}/api/admin/stickers/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({
        dataUrl: `data:image/png;base64,${tinyPngBase64}`,
        filename: "ok.png",
        meaning: "严肃比OK",
        status: "approved",
      }),
    })
  ).json()) as {
    item: { reviewedBy: string | null; reviewedAt: number | null };
  };

  assert.equal(uploaded.item.reviewedBy, "李周任");
  assert.ok(uploaded.item.reviewedAt);
});
