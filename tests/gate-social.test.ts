import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { extractMemoryFromMessage } from "../src/agent/memory-extractor.ts";
import { loadEnvConfig } from "../src/config/env.ts";
import {
  captureText,
  chatReply,
  chatToolCalls,
  createAdminClient,
  createTestBerryApp,
  sendJson,
  startGatewayStub,
  startKeycloakStub,
  startLlmStub,
} from "./helpers.ts";

test("mention_only vs smart_observe micro-batch, confidence threshold, anti-pollution stripping, and direct @ flush", async (t) => {
  const gateCalls: { candidates: { messageId: number; text: string }[] }[] = [];
  const mainCalls: { messages: unknown[] }[] = [];
  let mainMode: "silent" | "reply" = "reply";
  let gateShouldFail = false;

  const llm = await startLlmStub((req, _httpReq, res) => {
    if (req.model === "gpt-test-gate") {
      if (gateShouldFail) {
        sendJson(res, { error: "classifier down" }, 500);

        return;
      }

      const payload = JSON.parse(String(req.messages[1]?.content ?? "{}")) as {
        candidates: { messageId: number; text: string }[];
      };

      gateCalls.push({ candidates: payload.candidates });

      return chatReply({
        decisions: payload.candidates.map((item) => {
          if (item.text.includes("低置信度")) {
            return {
              messageId: item.messageId,
              action: "reply",
              confidence: 0.4,
              reason: "不确定是否在问机器人",
            };
          }

          if (item.text.includes("帮忙查一下")) {
            return {
              messageId: item.messageId,
              action: "reply",
              confidence: 0.92,
              reason: "明确提问请求",
            };
          }

          return {
            messageId: item.messageId,
            action: "ignore",
            confidence: 0.95,
            reason: "水群闲聊",
          };
        }),
      });
    }

    mainCalls.push({ messages: req.messages });

    return chatReply(
      mainMode === "silent"
        ? { units: [] }
        : { units: [{ kind: "qq_reply", text: "收到，已经处理好了" }] },
    );
  }, t);

  const gw = await startGatewayStub({}, t);
  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    {
      gateModel: {
        batchWindowMs: 100,
        minConfidence: 0.65,
        failClosed: true,
        contextMessages: 10,
      },
    },
    t,
  );

  // 1) Group in mention_only mode ignores non-@ messages with zero LLM cost.
  await app.store.chats.upsert({
    kind: "group",
    chatId: "100",
    title: "大水群",
    enabled: true,
    triggerMode: "mention_only",
  });
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 100,
    user_id: 2001,
    message_id: "m-noise-1",
    time: Math.floor(Date.now() / 1000),
    message: [{ type: "text", data: { text: "哈哈哈今天中午吃什么" } }],
    sender: { nickname: "群友A" },
  });
  assert.equal((await app.store.jobs.list()).length, 0);
  assert.equal(gateCalls.length, 0);

  // 2) smart_observe micro-batching + low-confidence downgrade + transient water stripping.
  await app.store.chats.update("group:100", { triggerMode: "smart_observe" });
  await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "m-pre-water",
    userId: "2000",
    senderName: "水友",
    text: "旧水群消息_TRANSIENT_MARKER",
    sentAt: Date.now() - 5000,
  });

  for (const [id, uid, name, text] of [
    ["m-2", 2001, "群友A", "低置信度的一句话"],
    ["m-3", 2002, "群友B", "树莓娘在吗，帮忙查一下昨天的事"],
  ] as const) {
    await app.gatewayEvents.handleEvent({
      post_type: "message",
      message_type: "group",
      group_id: 100,
      user_id: uid,
      message_id: id,
      time: Math.floor(Date.now() / 1000),
      message: [{ type: "text", data: { text } }],
      sender: { nickname: name },
    });
  }

  await delay(140);
  await app.worker.drainOnce();

  assert.equal(gateCalls.length, 1);
  assert.equal(gateCalls[0]!.candidates.length, 2);

  const gateHistory = await app.store.gate.list({ chatKey: "group:100" });

  assert.equal(
    gateHistory.items.find((d) => d.messageText?.includes("低置信度"))?.action,
    "ignore",
  );
  assert.equal(
    gateHistory.items.find((d) => d.messageText?.includes("帮忙查一下"))
      ?.action,
    "reply",
  );
  assert.equal(mainCalls.length, 1);
  assert.match(
    JSON.stringify(mainCalls[0]!.messages.at(-1)),
    /旧水群消息_TRANSIENT_MARKER/,
  );

  const conv = await app.store.conversations.get();

  assert.equal(conv?.messages.length, 2);
  assert.doesNotMatch(
    conv.messages[0]!.content ?? "",
    /旧水群消息_TRANSIENT_MARKER/,
  );
  assert.match(conv.messages[0]!.content ?? "", /帮忙查一下昨天的事/);

  // 3) Silent units: [] does not pollute conversation history.
  mainMode = "silent";
  await app.agent.invoke({
    source: "admin_inject",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [],
    content: "误触发测试",
  });
  assert.equal((await app.store.conversations.get())?.messages.length, 2);

  // 4) failClosed: true drops messages when gate endpoint errors.
  gateShouldFail = true;
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 100,
    user_id: 2003,
    message_id: "m-4",
    time: Math.floor(Date.now() / 1000),
    message: [{ type: "text", data: { text: "再来一条" } }],
    sender: { nickname: "群友C" },
  });
  await delay(140);
  await app.worker.drainOnce();
  assert.equal(mainCalls.length, 2);

  // 5) Direct @ advances pending gate_batch run_after immediately.
  await app.updateSettings({
    ...app.settings,
    gateModel: { ...app.settings.gateModel, batchWindowMs: 5000 },
  });
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 100,
    user_id: 2001,
    message_id: "m-5",
    time: Math.floor(Date.now() / 1000),
    message: [{ type: "text", data: { text: "先发一条普通消息" } }],
    sender: { nickname: "群友A" },
  });
  const delayed = (await app.store.jobs.list(20)).filter(
    (j) => j.kind === "gate_batch" && j.state === "pending",
  );

  assert.equal(delayed.length, 1);
  assert.ok(delayed[0]!.runAfter > Date.now() + 2000);

  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 100,
    user_id: 2002,
    message_id: "m-6",
    time: Math.floor(Date.now() / 1000),
    message: [
      { type: "at", data: { qq: "999999" } },
      { type: "text", data: { text: " 直接提问不等待" } },
    ],
    sender: { nickname: "群友B" },
  });
  const flushed = (await app.store.jobs.list(20)).filter(
    (j) => j.kind === "gate_batch" && j.state === "pending",
  );

  assert.equal(flushed.length, 1);
  assert.ok(flushed[0]!.runAfter <= Date.now() + 50);
});

test("paired normal + direct-@ classifier timeout under failClosed: true yields 0 main LLM calls and 0 deliveries", async (t) => {
  let gateAttempts = 0;
  let mainCalls = 0;
  const openRes = new Set<{ destroy: () => void }>();

  t.after(() => {
    for (const r of openRes) {
      r.destroy();
    }

    openRes.clear();
  });

  const llm = await startLlmStub(async (req, httpReq, res) => {
    if (req.model === "gpt-test-gate") {
      gateAttempts++;
      openRes.add(res);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4000);

        httpReq.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      openRes.delete(res);
      if (!res.writableEnded) {
        res.destroy();
      }

      return;
    }

    mainCalls++;

    return chatReply({ units: [{ kind: "qq_reply", text: "不应发出" }] });
  }, t);

  const gw = await startGatewayStub({}, t);
  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    {
      gateModel: {
        batchWindowMs: 100,
        timeoutMs: 1000,
        failClosed: true,
      },
      policy: { adminBypassGate: false },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "4040",
    title: "超时测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  // Send a normal message and a direct-@ message from a non-admin in the same batch.
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 4040,
    user_id: 2001,
    message_id: "m-to-norm",
    time: Math.floor(Date.now() / 1000),
    message: [{ type: "text", data: { text: "普通消息" } }],
    sender: { nickname: "群友甲" },
  });
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 4040,
    user_id: 2002,
    message_id: "m-to-at",
    time: Math.floor(Date.now() / 1000),
    message: [
      { type: "at", data: { qq: "999999" } },
      { type: "text", data: { text: " 直接@提问" } },
    ],
    sender: { nickname: "群友乙" },
  });

  await app.worker.drainOnce();

  assert.ok(gateAttempts >= 1);
  assert.equal(mainCalls, 0);
  assert.equal(
    gw.calls.filter((c) => c.action.endsWith("_msg_async")).length,
    0,
  );
  assert.equal((await app.store.deliveries.list()).length, 0);

  const decisions = (await app.store.gate.list({ chatKey: "group:4040" }))
    .items;

  assert.equal(decisions.length, 2);
  assert.ok(decisions.every((d) => d.action === "ignore"));
});

test("BERRY_ALLOWED_GROUPS restricts group events, group listing, and outbound group dispatch at the gateway boundary", async (t) => {
  assert.deepEqual(
    loadEnvConfig({ BERRY_ALLOWED_GROUPS: "100, 200, 100" }).allowedGroups,
    ["100", "200"],
  );
  assert.throws(
    () => loadEnvConfig({ BERRY_ALLOWED_GROUPS: "100,abc" }),
    /Invalid numeric ID/,
  );

  const gw = await startGatewayStub(
    {
      get_group_list: () => ({
        status: "ok",
        retcode: 0,
        data: [
          { group_id: 100, group_name: "白名单群" },
          { group_id: 200, group_name: "未授权群" },
        ],
      }),
    },
    t,
  );

  const { app } = await createTestBerryApp(
    {
      allowedGroups: ["100"],
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
    },
    {},
    t,
  );

  for (const event of [
    {
      post_type: "message",
      message_type: "group",
      group_id: 200,
      user_id: 3001,
      message_id: "m-200-1",
      time: Math.floor(Date.now() / 1000),
      message: "[CQ:at,qq=999999] 在吗",
      sender: { nickname: "群友甲" },
    },
    {
      post_type: "notice",
      notice_type: "group_recall",
      group_id: 200,
      user_id: 3001,
      message_id: "m-200-1",
      time: Math.floor(Date.now() / 1000),
    },
    {
      post_type: "notice",
      notice_type: "group_msg_emoji_like",
      group_id: 200,
      user_id: 3001,
      message_id: "m-200-1",
      likes: [{ emoji_id: "76", count: 1 }],
    },
  ]) {
    assert.deepEqual(await app.gatewayEvents.handleEvent(event), {
      accepted: true,
      reason: "group_restricted",
    });
  }

  assert.equal(await app.store.chats.get("group:200"), null);
  assert.equal(
    (await app.store.messages.search("group:200", { limit: 10 })).length,
    0,
  );

  // Whitelisted group, private DM, and group temp-session messages enter normally.
  for (const ev of [
    {
      post_type: "message",
      message_type: "group",
      group_id: 100,
      user_id: 3001,
      message_id: "m-100-1",
      time: Math.floor(Date.now() / 1000),
      message: "[CQ:at,qq=999999] 你好",
      sender: { nickname: "群友甲" },
    },
    {
      post_type: "message",
      message_type: "private",
      user_id: 555,
      message_id: "m-priv-1",
      time: Math.floor(Date.now() / 1000),
      message: "私聊测试",
      sender: { nickname: "私聊用户" },
    },
    {
      post_type: "message",
      message_type: "private",
      sub_type: "group",
      group_id: 200,
      user_id: 556,
      message_id: "m-temp-1",
      time: Math.floor(Date.now() / 1000),
      message: "群临时会话测试",
      sender: { nickname: "临时会话用户" },
    },
  ]) {
    const r = await app.gatewayEvents.handleEvent(ev);

    assert.ok(r.accepted && r.messageId);
  }

  assert.ok(await app.store.chats.get("private:556"));
  assert.deepEqual(await app.gateway.getGroupList(), [
    { group_id: 100, group_name: "白名单群" },
  ]);

  const sendCount = () =>
    gw.calls.filter((c) => c.action === "send_group_msg_async").length;
  const before = sendCount();
  const blocked = await app.gateway.dispatchUnit(
    "group:200",
    { kind: "qq_reply", text: "不应发出" },
    "999999",
  );

  assert.equal(blocked.status, "failed");
  assert.match(blocked.error ?? "", /白名单/);
  assert.equal(sendCount(), before);

  const allowed = await app.gateway.dispatchUnit(
    "group:100",
    { kind: "qq_reply", text: "允许群回复" },
    "999999",
  );

  assert.equal(allowed.status, "sent");
  assert.equal(sendCount(), before + 1);

  // Hot-clearing allowedGroups lifts restriction immediately.
  await app.updateSettings({
    ...app.settings,
    policy: { ...app.settings.policy, allowedGroups: [] },
  });
  const lifted = await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 200,
    user_id: 3001,
    message_id: "m-200-2",
    time: Math.floor(Date.now() / 1000),
    message: "[CQ:at,qq=999999] 放开了吗",
    sender: { nickname: "群友甲" },
  });

  assert.ok(lifted.accepted && lifted.messageId);
  assert.equal((await app.gateway.getGroupList()).length, 2);
  assert.equal(
    (
      await app.gateway.dispatchUnit(
        "group:200",
        { kind: "qq_reply", text: "放开后群回复" },
        "999999",
      )
    ).status,
    "sent",
  );
});

test("gate classifier sends max_tokens >= 2048, mentionedOthers/replyToOther flags, and real memoryHints in dryRun", async (t) => {
  interface GateReq {
    maxTokens?: number;
    systemPrompt: string;
    payload: {
      memoryHints: {
        global?: { key: string }[];
        chat: { key: string }[];
      };
      candidates: {
        messageId: number;
        mentionedBot: boolean;
        mentionedOthers: boolean;
        replyToOther: boolean;
      }[];
    };
  }

  const seen: GateReq[] = [];
  const llm = await startLlmStub((req) => {
    const payload = JSON.parse(
      String(req.messages[1]?.content ?? "{}"),
    ) as GateReq["payload"];

    seen.push({
      maxTokens: req.max_tokens,
      systemPrompt: String(req.messages[0]?.content ?? ""),
      payload,
    });

    return chatReply({
      decisions: payload.candidates.map((c) => ({
        messageId: c.messageId,
        action: c.mentionedBot ? "reply" : "ignore",
        confidence: 0.9,
        reason: "测试决策",
      })),
    });
  }, t);

  const { app } = await createTestBerryApp(
    { mainBaseUrl: llm.v1Url, gateBaseUrl: llm.v1Url, botQQ: "999999" },
    { gateModel: { batchWindowMs: 100 } },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "300",
    title: "活跃测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await app.store.memories.upsert({
    scope: "global",
    ownerId: "global",
    key: "bot_speaking_style",
    summary: "全局默认克制话少",
    content: "全局默认克制话少",
  });
  await app.store.memories.upsert({
    scope: "chat",
    ownerId: "group:300",
    key: "group_active_style",
    summary: "本群可以积极一点，多回应大家",
    content: "本群可以积极一点，多回应大家",
  });

  const humanOrig = await captureText(app, {
    kind: "group",
    chatId: "300",
    id: "m-human-1",
    userId: "2001",
    senderName: "甲",
    text: "原消息",
  });
  const atOther = await captureText(app, {
    kind: "group",
    chatId: "300",
    id: "m-at-other",
    userId: "2002",
    senderName: "乙",
    text: "@甲 讨论一下树莓娘的逻辑",
    segments: [
      { type: "at", data: { qq: "2001" } },
      { type: "text", data: { text: " 讨论一下树莓娘的逻辑" } },
    ],
    replyToMessageId: humanOrig.message.onebotMessageId,
  });

  await app.gate.ingest(atOther.message);
  await delay(140);
  await app.worker.drainOnce();

  assert.equal(seen.length, 1);
  assert.ok((seen[0]?.maxTokens ?? 0) >= 2048);
  assert.match(seen[0]!.systemPrompt, /memoryHints\.chat/);
  assert.equal(seen[0]!.payload.candidates[0]?.mentionedOthers, true);
  assert.equal(seen[0]!.payload.candidates[0]?.replyToOther, true);
  assert.equal(seen[0]!.payload.memoryHints.chat[0]?.key, "group_active_style");

  await app.classifier.dryRun(app.settings, {
    chatKey: "group:300",
    triggerMode: "smart_observe",
    senderName: "部员",
    userId: "2002",
    mentionedBot: true,
    quotedBot: false,
    text: "@树莓娘 🐱",
    recentContext: [],
  });
  assert.equal(seen.length, 2);
  assert.equal(
    seen[1]!.payload.memoryHints.global?.[0]?.key,
    "bot_speaking_style",
  );
  assert.equal(seen[1]!.payload.memoryHints.chat[0]?.key, "group_active_style");
});

test("memory_update exposes knownGroups so DM instructions save chat-scoped group memories and enforces memory vs Bunko boundary", async (t) => {
  let memorySystemPrompt = "";
  let memoryUserPayload: {
    chat?: { kind: string };
    knownGroups?: { targetRef: string; title: string }[];
  } = {};
  let dialogSystemPrompt = "";
  let memoryTurn = 0;

  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");

    if (sys.includes("静默记忆助手")) {
      memoryTurn++;
      memorySystemPrompt = sys;
      if (memoryTurn === 1) {
        memoryUserPayload = JSON.parse(
          String(req.messages[1]?.content ?? "{}"),
        ) as typeof memoryUserPayload;
        const targetGroupRef = memoryUserPayload.knownGroups?.find(
          (g) => g.title === "网络开拓者协会2026",
        )?.targetRef;

        assert.ok(targetGroupRef);

        return chatToolCalls([
          {
            id: "call_mem_1",
            name: "memory_manage",
            args: {
              action: "upsert",
              scope: "chat",
              targetRef: targetGroupRef,
              key: "group_active_style",
              summary: "本群发言积极一点，多用 reaction 互动",
              content: "在大群里发言积极一点，多用 reaction 回复",
            },
          },
        ]);
      }

      return chatReply({ done: true });
    }

    dialogSystemPrompt = sys;

    return chatReply({ units: [{ kind: "qq_reply", text: "收到" }] });
  }, t);

  const { app } = await createTestBerryApp(
    { mainBaseUrl: llm.v1Url, gateBaseUrl: llm.v1Url, botQQ: "999999" },
    { policy: { adminQQs: ["2832265139"] } },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "1048169934",
    title: "网络开拓者协会2026",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await app.store.chats.upsert({
    kind: "private",
    chatId: "2832265139",
    title: "硅硅草",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const dmMsg = await captureText(app, {
    kind: "private",
    chatId: "2832265139",
    id: "m-dm-rule-1",
    userId: "2832265139",
    senderName: "硅硅草",
    text: "你在大群里可以多用 reaction 回复，记下来",
  });

  await extractMemoryFromMessage(
    app.services,
    "private:2832265139",
    dmMsg.message.id,
  );
  assert.equal(memoryUserPayload.chat?.kind, "private");
  assert.match(memorySystemPrompt, /非知识库/);
  assert.match(memorySystemPrompt, /scope="chat"/);

  const saved = await app.store.memories.get(
    "chat",
    "group:1048169934",
    "group_active_style",
  );

  assert.match(saved?.summary ?? "", /reaction/);

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:2832265139",
    kind: "private",
    chatId: "2832265139",
    triggerMessageIds: [dmMsg.message.id],
    senderId: "2832265139",
    senderName: "硅硅草",
  });
  assert.match(dialogSystemPrompt, /三层存储分工/);
  assert.match(dialogSystemPrompt, /memory_manage\(upsert\)/);
});

test("gate proactive cooldown ramps threshold for ambient chatter while allowing direct follow-ups and @mentions", async (t) => {
  const capturedActivities: {
    proactiveReplies?: number;
    cooldownActive?: boolean;
  }[] = [];

  const llm = await startLlmStub((req) => {
    const payload = JSON.parse(String(req.messages[1]?.content ?? "{}")) as {
      botActivity?: { proactiveReplies: number; cooldownActive: boolean };
      candidates?: { messageId: number; text: string }[];
    };

    if (!payload.candidates) {
      return chatReply({ units: [] });
    }

    if (payload.botActivity) {
      capturedActivities.push(payload.botActivity);
    }

    return chatReply({
      decisions: payload.candidates.map((c) =>
        c.text.includes("撤回")
          ? {
              messageId: c.messageId,
              action: "reply",
              confidence: 0.76,
              addressingBot: true,
              reason: "紧接上文直接追问树莓娘",
            }
          : {
              messageId: c.messageId,
              action: "reply",
              confidence: 0.74,
              addressingBot: false,
              reason: "氛围不错可以接话",
            },
      ),
    });
  }, t);

  const { app } = await createTestBerryApp(
    { gateBaseUrl: llm.v1Url, mainBaseUrl: llm.v1Url },
    {
      gateModel: {
        batchWindowMs: 100,
        minConfidence: 0.65,
        cooldownWindowMinutes: 10,
        proactiveSoftLimit: 2,
        cooldownMinConfidence: 0.88,
      },
      policy: { adminBypassGate: false },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "6666",
    title: "吹水群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  for (let i = 1; i <= 2; i += 1) {
    const prev = await captureText(app, {
      kind: "group",
      chatId: "6666",
      id: `prev-proactive-${i}`,
      userId: "2001",
      senderName: "群友甲",
      text: `闲聊 ${i}`,
    });

    await app.store.gate.record({
      chatKey: "group:6666",
      messageId: prev.message.id,
      action: "reply",
      stage: "l1_classifier",
      confidence: 0.8,
      reason: "主动接话",
      model: "gate-test",
      durationMs: 10,
    });
  }

  const nonAt = await captureText(app, {
    kind: "group",
    chatId: "6666",
    id: "cool-nonat",
    userId: "2002",
    senderName: "群友乙",
    text: "哈哈确实",
  });
  const followUp = await captureText(app, {
    kind: "group",
    chatId: "6666",
    id: "cool-followup",
    userId: "2002",
    senderName: "群友乙",
    text: "你能撤回自己的发言吗",
  });
  const directAt = await captureText(app, {
    kind: "group",
    chatId: "6666",
    id: "cool-at",
    userId: "2003",
    senderName: "群友丙",
    text: "@树莓娘 帮我看看",
    mentionedBot: true,
  });

  for (const m of [nonAt, followUp, directAt]) {
    await app.gate.ingest(m.message);
  }

  await delay(130);
  await app.worker.drainOnce();

  assert.equal(capturedActivities[0]?.proactiveReplies, 2);
  assert.equal(capturedActivities[0]?.cooldownActive, true);

  const decisions = await app.store.gate.listByMessageIds([
    nonAt.message.id,
    followUp.message.id,
    directAt.message.id,
  ]);

  assert.equal(decisions.get(nonAt.message.id)?.[0]?.action, "ignore");
  assert.match(decisions.get(nonAt.message.id)?.[0]?.reason ?? "", /0\.77/);
  assert.equal(decisions.get(followUp.message.id)?.[0]?.action, "reply");
  assert.equal(decisions.get(directAt.message.id)?.[0]?.action, "reply");

  // 3rd proactive reply pushes past softLimit -> full 0.88 ceiling.
  const ambientAfter = await captureText(app, {
    kind: "group",
    chatId: "6666",
    id: "cool-nonat-2",
    userId: "2004",
    senderName: "群友丁",
    text: "确实如此",
  });

  await app.gate.ingest(ambientAfter.message);
  await delay(130);
  await app.worker.drainOnce();

  const later = (
    await app.store.gate.listByMessageIds([ambientAfter.message.id])
  ).get(ambientAfter.message.id)?.[0];

  assert.equal(later?.action, "ignore");
  assert.match(later?.reason ?? "", /0\.88/);
});

test("social distillation: group style, jargon approval/injection, and member impressions with locks & Keycloak name resolution", async (t) => {
  const dialogUsers: string[] = [];
  let lastDialogSys = "";

  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");

    if (sys.includes("风格提炼助手")) {
      return chatReply("本群偏轻松技术吹水，回复短句直给，偶尔接梗不端着。");
    }

    if (sys.includes("黑话词典提炼助手")) {
      const payload = JSON.parse(
        String(req.messages.at(-1)?.content ?? "{}"),
      ) as {
        botIdentity?: { names?: string[] };
      };

      assert.ok(payload.botIdentity?.names?.includes("树莓娘"));

      return chatReply({
        entries: [
          { term: "树莓娘", aliases: ["树莓"], meaning: "树莓派的拟人化称呼" },
          {
            term: "诊所",
            aliases: ["电脑诊所"],
            meaning: "电脑维修志愿服务点",
          },
          { term: "群呆唯", aliases: ["呆唯"], meaning: "群主郭逸戈的外号" },
          { term: "光速跑路", aliases: [], meaning: "下班或开溜的戏称" },
        ],
      });
    }

    if (sys.includes("成员印象提炼助手")) {
      return chatReply("爱开玩笑测试我，但也经常问正经技术问题");
    }

    lastDialogSys = sys;
    dialogUsers.push(String(req.messages.at(-1)?.content ?? ""));

    return chatReply({ units: [] });
  }, t);

  const kc = await startKeycloakStub(
    [
      {
        id: "sub-zmh",
        username: "zmh",
        firstName: "朱明浩",
        qq: "1971565258",
      },
      {
        id: "sub-noname",
        username: "1120240001",
        qq: "2681142127",
      },
    ],
    t,
  );
  const gw = await startGatewayStub(
    {
      get_stranger_info: (body) =>
        body.user_id === 2_681_142_127
          ? {
              status: "ok",
              retcode: 0,
              data: { user_id: 2_681_142_127, nickname: "IDA*" },
            }
          : { status: "failed", retcode: 1404, data: null },
    },
    t,
  );

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      mainBaseUrl: llm.v1Url,
      gatewayUrl: gw.url,
      gatewayToken: "gw-test-token",
      ...kc.env,
    },
    {},
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "7777",
    title: "技术吹水群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await app.store.chats.upsert({
    kind: "group",
    chatId: "9900",
    title: "另一个测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  for (let i = 1; i <= 12; i += 1) {
    await captureText(app, {
      kind: "group",
      chatId: "7777",
      id: `social-sample-${i}`,
      userId: i <= 6 ? "50505" : String(4000 + (i % 3)),
      senderName: i <= 6 ? "马铭辰" : `成员${i % 3}`,
      text: i % 2 === 0 ? "群呆唯又在折腾 NixOS 和 Rust" : "呆唯今天怎么没冒泡",
    });
  }

  const admin = await createAdminClient(app);

  // 1) Style distillation + manual PATCH + transient chat.styleHint injection.
  const genStyle = await admin.post<{
    ok: boolean;
    chat: { stylePrompt: string };
  }>("/api/admin/chats/group%3A7777/style/generate");

  assert.equal(genStyle.ok, true);
  assert.match(genStyle.chat.stylePrompt, /轻松技术吹水/);

  const patched = await admin.patch<{ stylePrompt: string }>(
    "/api/admin/chats/group%3A7777",
    { stylePrompt: "本群偏技术吹水，回复短句直给，少发长段。" },
  );

  assert.equal(patched.stylePrompt, "本群偏技术吹水，回复短句直给，少发长段。");

  // 2) Jargon distillation (excludes bot name) -> pending not injected -> approve -> matches alias across groups.
  const distill = await admin.post<{ ok: boolean; inserted: number }>(
    "/api/admin/jargon/distill",
    { chatKey: "group:7777" },
  );

  assert.equal(distill.ok, true);
  assert.equal(distill.inserted, 3);

  const jargonList = await admin.get<{
    items: { id: number; term: string; status: string }[];
  }>("/api/admin/jargon");

  assert.ok(jargonList.items.every((item) => item.status === "pending"));
  assert.deepEqual(
    jargonList.items.map((item) => item.term).sort(),
    ["光速跑路", "群呆唯", "诊所"].sort(),
  );

  // 3) Impression refresh + manual lock resists background overwrite.
  const refreshed = await admin.post<{
    ok: boolean;
    item: { impression: string; locked: boolean };
  }>("/api/admin/impressions/50505/refresh");

  assert.equal(refreshed.ok, true);
  assert.match(refreshed.item.impression, /爱开玩笑测试我/);

  const locked = await admin.put<{ locked: boolean }>(
    "/api/admin/impressions/50505",
    {
      displayName: "马铭辰",
      impression: "群串子，爱整活测试但人挺好",
      locked: true,
    },
  );

  assert.equal(locked.locked, true);
  assert.equal(
    (await app.social.refreshMemberImpression("50505"))?.impression,
    "群串子，爱整活测试但人挺好",
  );

  // Turn 1 in group:7777: receives styleHint & speaker.impression, NOT pending jargon.
  const msg1 = await captureText(app, {
    kind: "group",
    chatId: "7777",
    id: "social-q-1",
    userId: "50505",
    senderName: "马铭辰",
    text: "@树莓娘 呆唯呢",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:7777",
    kind: "group",
    chatId: "7777",
    triggerMessageIds: [msg1.message.id],
    senderId: "50505",
    senderName: "马铭辰",
  });
  assert.doesNotMatch(lastDialogSys, /少发长段/);
  assert.match(
    dialogUsers[0] ?? "",
    /"styleHint":"本群偏技术吹水，回复短句直给，少发长段。"/,
  );
  assert.match(
    dialogUsers[0] ?? "",
    /"impression":"群串子，爱整活测试但人挺好"/,
  );
  assert.doesNotMatch(dialogUsers[0] ?? "", /jargonHints/);

  // Approve jargon -> another group mentioning alias "呆唯" injects global "群呆唯" only.
  for (const item of jargonList.items) {
    await admin.patch(`/api/admin/jargon/${item.id}`, { status: "approved" });
  }

  const msg2 = await captureText(app, {
    kind: "group",
    chatId: "9900",
    id: "social-q-2",
    userId: "4001",
    senderName: "成员1",
    text: "@树莓娘 找一下呆唯",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:9900",
    kind: "group",
    chatId: "9900",
    triggerMessageIds: [msg2.message.id],
    senderId: "4001",
    senderName: "成员1",
  });
  assert.doesNotMatch(lastDialogSys, /郭逸戈/);
  assert.match(dialogUsers[1] ?? "", /"term":"群呆唯"/);
  assert.doesNotMatch(dialogUsers[1] ?? "", /"term":"光速跑路"/);

  // 4) Impressions API resolves Keycloak real name first, falls back to QQ nickname, then local name.
  await app.store.impressions.upsert({
    userId: "1971565258",
    displayName: "技术-22-某群名片",
    impression: "熟悉集群运维",
    source: "auto",
    locked: false,
  });
  await app.store.impressions.upsert({
    userId: "2681142127",
    displayName: "技术-24-某群名片",
    impression: "常在群里讨论架构",
    source: "auto",
    locked: false,
  });
  await app.store.impressions.upsert({
    userId: "99990001",
    displayName: "本地留存名",
    impression: "外部访客",
    source: "manual",
    locked: true,
  });

  const impList = await admin.get<{
    items: { userId: string; displayName: string }[];
  }>("/api/admin/impressions");
  const byId = new Map(impList.items.map((i) => [i.userId, i.displayName]));

  assert.equal(byId.get("1971565258"), "朱明浩");
  assert.equal(byId.get("2681142127"), "IDA*");
  assert.equal(byId.get("99990001"), "本地留存名");

  const searchReal = await admin.get<{ items: { userId: string }[] }>(
    `/api/admin/impressions?search=${encodeURIComponent("朱明浩")}`,
  );
  const searchNick = await admin.get<{ items: { userId: string }[] }>(
    `/api/admin/impressions?search=${encodeURIComponent("IDA*")}`,
  );

  assert.deepEqual(
    searchReal.items.map((i) => i.userId),
    ["1971565258"],
  );
  assert.deepEqual(
    searchNick.items.map((i) => i.userId),
    ["2681142127"],
  );
});
