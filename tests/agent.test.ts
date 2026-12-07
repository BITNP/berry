import assert from "node:assert/strict";
import test from "node:test";

import { computeReplyPaceDelayMs } from "../src/agent/dispatch.ts";
import { parseModelJson } from "../src/agent/llm.ts";
import { ModelIds } from "../src/agent/model-ids.ts";
import { parseJargonResponse } from "../src/agent/social-distiller.ts";
import {
  parseSettings,
  resolveMaxOutputTokens,
  resolveThinkingEffort,
} from "../src/config/settings.ts";
import {
  captureText,
  chatReply,
  chatToolCalls,
  createAdminClient,
  createTestBerryApp,
  startGatewayStub,
  startLlmStub,
  waitUntil,
} from "./helpers.ts";

test("agent loop: ModelIds isolation, async dual-threshold compaction, and token accounting", async (t) => {
  let compactionCalled = false;
  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");

    if (sys.includes("会话历史压缩器")) {
      compactionCalled = true;

      return chatReply({ summary: "压缩后的核心结论摘要" });
    }

    return chatReply(
      { units: [{ kind: "qq_reply", text: "好的" }] },
      {
        prompt_tokens: req.messages.length > 20 ? 3200 : 180,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 120 },
      },
    );
  }, t);

  const { app } = await createTestBerryApp(
    { mainBaseUrl: llm.v1Url, gateBaseUrl: llm.v1Url },
    { mainModel: { contextTokens: 9000, maxOutputTokens: 1000 } },
    t,
  );

  // ModelIds rejects unknown and cross-kind handles.
  const ids = new ModelIds();
  const uRef = ids.userRef("12345");
  const gRef = ids.groupRef("67890");

  assert.equal(ids.resolveUser(uRef), "12345");
  assert.throws(() => ids.resolveUser(gRef), /kind group/);
  assert.throws(() => ids.resolveTargetChatKey("m_999"), /Unknown/);

  // Retired global pending_results_json feed stays inert.
  await app.store.conversations.pushOutputResult({
    module: "qq_gateway",
    status: "ok",
    detail: "sent",
    createdAt: Date.now(),
  });
  assert.deepEqual(await app.store.conversations.drainPendingResults(), []);

  await app.agent.invoke({
    source: "admin_inject",
    chatKey: "private:555",
    kind: "private",
    chatId: "555",
    triggerMessageIds: [],
    content: "第一轮问题",
  });

  // Dual-threshold compaction shrinks oversized history asynchronously and records usage.
  const bigTurns = Array.from({ length: 12 }, (_, idx) => [
    { role: "user" as const, content: `问题 ${idx} ${"长内容".repeat(200)}` },
    {
      role: "assistant" as const,
      content: `回答 ${idx} ${"详情".repeat(200)}`,
    },
  ]).flat();
  const conv = await app.store.conversations.open();

  await app.store.conversations.appendTurn(conv.sessionId, bigTurns);
  await app.agent.invoke({
    source: "admin_inject",
    chatKey: "private:555",
    kind: "private",
    chatId: "555",
    triggerMessageIds: [],
    content: "触发压缩",
  });

  await waitUntil(async () => {
    const c = await app.store.conversations.get();

    return compactionCalled && c?.summary === "压缩后的核心结论摘要";
  });

  const compacted = await app.store.conversations.get();

  assert.ok((compacted?.messages.length ?? 999) < bigTurns.length);

  await waitUntil(async () => {
    const s = await app.store.usage.todaySummary(app.settings.bot.timezone);

    return s.calls >= 3 && s.totalTokens > 0 && s.cachedInputTokens > 0;
  });
});

test("per-task thinkingEffort and maxOutputTokens precedence, parseJargonResponse, and /api/admin/settings end-to-end", async (t) => {
  const baseNone = parseSettings({ mainModel: { thinkingEffort: "none" } });

  assert.equal(resolveThinkingEffort(baseNone, "dialog"), "none");
  assert.equal(
    resolveThinkingEffort(baseNone, "subagent:chat_analyst"),
    "none",
  );
  assert.equal(resolveThinkingEffort(baseNone, "memory_update"), "none");
  assert.equal(resolveThinkingEffort(baseNone, "compaction"), "none");
  assert.equal(resolveMaxOutputTokens(baseNone, "dialog"), 4096);
  assert.equal(resolveMaxOutputTokens(baseNone, "impression_update"), 4096);
  assert.equal(resolveMaxOutputTokens(baseNone, "jargon_distill"), 4096);
  assert.equal(resolveMaxOutputTokens(baseNone, "style_distill"), 4096);
  assert.equal(resolveMaxOutputTokens(baseNone, "gate"), 2048);
  assert.equal(resolveMaxOutputTokens(baseNone, "vision"), 2048);

  const baseMedium = parseSettings({
    mainModel: {
      thinkingEffort: "medium",
      maxOutputTokens: 4096,
      taskThinkingEffort: {
        "subagent": "high",
        "subagent:chat_analyst": "none",
        "compaction": "low",
      },
      taskMaxOutputTokens: {
        "subagent": 3072,
        "subagent:chat_analyst": 6144,
        "impression_update": 1024,
      },
    },
  });

  assert.equal(resolveMaxOutputTokens(baseMedium, "impression_update"), 1024);
  assert.equal(resolveMaxOutputTokens(baseMedium, "subagent:other"), 3072);
  assert.equal(
    resolveMaxOutputTokens(baseMedium, "subagent:chat_analyst"),
    6144,
  );
  assert.equal(resolveThinkingEffort(baseMedium, "dialog"), "medium");
  assert.equal(resolveThinkingEffort(baseMedium, "report"), "medium");
  assert.equal(resolveThinkingEffort(baseMedium, "memory_update"), "none");
  assert.equal(resolveThinkingEffort(baseMedium, "compaction"), "low");
  assert.equal(resolveThinkingEffort(baseMedium, "subagent:other"), "high");
  assert.equal(
    resolveThinkingEffort(baseMedium, "subagent:chat_analyst"),
    "none",
  );
  assert.equal(
    resolveThinkingEffort(
      parseSettings({ mainModel: { thinkingEffort: "medium" } }),
      "subagent:custom",
      "high",
    ),
    "high",
  );

  // parseJargonResponse tolerates extra keys, null/string aliases, skips 1-char terms & excluded bot names.
  const extracted = parseJargonResponse(
    JSON.stringify({
      entries: [
        { term: "树莓娘", aliases: ["树莓"], meaning: "树莓派的拟人化称呼" },
        { term: "寄", aliases: null, meaning: "完蛋了" },
        {
          term: "群串子",
          aliases: "串子",
          meaning: "指群里爱带节奏整活的成员",
          extraNote: "ignored",
        },
        { term: "炼丹", aliases: ["调参", "树莓", null], meaning: "训练模型" },
      ],
    }),
    {
      finishReason: "stop",
      maxTokens: 4096,
      excludedTerms: ["树莓娘", "树莓"],
    },
  );

  assert.deepEqual(extracted, [
    {
      term: "群串子",
      aliases: ["串子"],
      meaning: "指群里爱带节奏整活的成员",
    },
    { term: "炼丹", aliases: ["调参"], meaning: "训练模型" },
  ]);
  assert.throws(
    () => parseJargonResponse("", { finishReason: "length", maxTokens: 4096 }),
    /max_tokens=4096/,
  );

  // End-to-end verification via /api/admin/settings and live LLM calls.
  const observed: Record<string, string | undefined> = {};
  const observedMaxTokens: Record<string, number | undefined> = {};
  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");
    const toolMsgs = req.messages.filter((m) => m.role === "tool");

    if (sys.includes("聊天记录检索与摘要助手")) {
      observed.subagent = req.reasoning_effort;
      observedMaxTokens.subagent = req.max_tokens;

      return chatReply({ brief: "排查完成", references: [] });
    }

    observed.dialog = req.reasoning_effort;
    observedMaxTokens.dialog = req.max_tokens;

    if (toolMsgs.length === 0) {
      return chatToolCalls([
        {
          id: "call-chat-check",
          name: "delegate_subagent",
          args: { kind: "chat_analyst", task: "做一次深度排查" },
        },
      ]);
    }

    return chatReply({ units: [{ kind: "qq_reply", text: "已处理" }] });
  }, t);

  const { app } = await createTestBerryApp(
    { devAuthBypass: true, mainBaseUrl: llm.v1Url, gateBaseUrl: llm.v1Url },
    { mainModel: { thinkingEffort: "low" } },
    t,
  );
  const admin = await createAdminClient(app);

  const initialRes = await admin.get<{
    settings: Record<string, unknown> & { mainModel: Record<string, unknown> };
    thinkingTasks: { key: string; label: string }[];
  }>("/api/admin/settings");

  for (const key of [
    "dialog",
    "impression_update",
    "jargon_distill",
    "style_distill",
    "gate",
    "vision",
    "subagent:chat_analyst",
  ]) {
    assert.ok(initialRes.thinkingTasks.some((item) => item.key === key));
  }

  const putRes = await admin.raw("PUT", "/api/admin/settings", {
    ...initialRes.settings,
    mainModel: {
      ...initialRes.settings.mainModel,
      thinkingEffort: "low",
      taskThinkingEffort: {
        "dialog": "none",
        "subagent:chat_analyst": "high",
      },
      taskMaxOutputTokens: {
        "dialog": 3200,
        "subagent:chat_analyst": 5120,
      },
    },
  });

  assert.equal(putRes.status, 200);

  await app.agent.invoke({
    source: "admin_inject",
    chatKey: "private:888",
    kind: "private",
    chatId: "888",
    triggerMessageIds: [],
    content: "测试按任务覆盖思考强度",
  });

  assert.equal(observed.dialog, undefined);
  assert.equal(observed.subagent, "high");
  assert.equal(observedMaxTokens.dialog, 3200);
  assert.equal(observedMaxTokens.subagent, 5120);

  // Built-in chat_analyst exposes consolidated chat_history + inspect_media tools.
  const chatAnalyst = app.subagents.get("chat_analyst");

  assert.deepEqual(
    (chatAnalyst?.tools ?? []).map((e) => (e.kind === "tool" ? e.name : e.id)),
    ["chat_history", "inspect_media"],
  );

  // excludePurpose=gate separates core LLM calls from gate classifier calls.
  await app.store.usage.record({
    purpose: "gate",
    model: "qwen3.8-flash-next",
    chatKey: "group:123",
    inputTokens: 100,
    cachedInputTokens: 0,
    outputTokens: 12,
    durationMs: 80,
  });
  const coreCalls = await admin.get<{ items: { purpose: string }[] }>(
    "/api/admin/llm-calls?excludePurpose=gate",
  );

  assert.ok(coreCalls.items.length > 0);
  assert.ok(coreCalls.items.every((item) => item.purpose !== "gate"));
});

test("append-only Tape anchors, structured handoff, permission-filtered Views, and non-admin tool transcript stripping", async (t) => {
  const seenByTag: Record<
    string,
    { history: (typeof llm.requests)[number]["messages"]; serialized: string }
  > = {};

  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");

    if (sys.includes("会话历史压缩器")) {
      return chatReply({
        summary: "已完成 Tape 架构方案对齐",
        confirmedFacts: ["采用只追加 Tape 与 Anchor 检查点"],
        openTasks: ["上线运维巡检"],
        pendingFollowups: ["回归验证权限过滤视图"],
      });
    }

    const lastMsg = req.messages.at(-1);
    const lastText = String(lastMsg?.content ?? "");
    const history = req.messages.slice(1, -1);

    if (lastMsg?.role === "user") {
      const jsonStart = lastText.indexOf("{");
      const reqTexts =
        jsonStart === -1
          ? lastText
          : (
              (
                JSON.parse(lastText.slice(jsonStart)) as {
                  requestMessages?: { text?: string }[];
                }
              ).requestMessages ?? []
            )
              .map((m) => m.text ?? "")
              .join("\n");

      if (reqTexts.includes("ADMIN_TOOL_SECRET")) {
        return chatToolCalls([
          {
            id: "call-priv-mem",
            name: "memory_manage",
            args: { action: "read", scope: "global", key: "admin_secret_key" },
          },
        ]);
      }

      for (const tag of [
        "GROUP_A_NON_ADMIN",
        "GROUP_B_NON_ADMIN",
        "GROUP_B_ADMIN",
      ]) {
        if (reqTexts.includes(tag)) {
          seenByTag[tag] = { history, serialized: JSON.stringify(history) };
        }
      }
    }

    return chatReply(
      { units: [{ kind: "qq_reply", text: "收到，已记录。" }] },
      {
        prompt_tokens: req.messages.length > 10 ? 3500 : 200,
        completion_tokens: 20,
      },
    );
  }, t);

  const { app } = await createTestBerryApp(
    { devAuthBypass: true, mainBaseUrl: llm.v1Url },
    {
      mainModel: { contextTokens: 9000, maxOutputTokens: 1000 },
      policy: { adminQQs: ["10001"] },
    },
    t,
  );

  for (const [chatId, title] of [
    ["1001", "技术保障群"],
    ["2002", "外部交流群"],
  ] as const) {
    await app.store.chats.upsert({
      kind: "group",
      chatId,
      title,
      enabled: true,
      triggerMode: "smart_observe",
    });
  }

  await app.store.memories.upsert({
    scope: "global",
    ownerId: "global",
    key: "admin_secret_key",
    summary: "内部凭据",
    content: "PRIVILEGED_TOOL_PAYLOAD_XYZ",
  });

  // 1) Admin speaks in group:1001 and invokes a privileged tool whose result is stored in Tape.
  const secretMsg = await captureText(app, {
    kind: "group",
    chatId: "1001",
    id: "m-sec-1",
    userId: "10001",
    senderName: "管理员",
    text: "ADMIN_TOOL_SECRET 核心机密代号 ALPHA_OMEGA_99",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:1001",
    kind: "group",
    chatId: "1001",
    triggerMessageIds: [secretMsg.message.id],
    senderId: "10001",
    senderName: "管理员",
  });

  // 2) REGRESSION (Codex #13): Non-admin Tape projection in the SAME chat strips role:"tool" & assistant.tool_calls.
  const nonAdminSameChatView = await app.store.conversations.buildView({
    role: "member",
    chatKey: "group:1001",
  });

  assert.equal(
    nonAdminSameChatView.messages.some((m) => m.role === "tool"),
    false,
  );
  assert.equal(
    nonAdminSameChatView.messages.some(
      (m) => m.role === "assistant" && Boolean(m.tool_calls?.length),
    ),
    false,
  );
  assert.doesNotMatch(
    JSON.stringify(nonAdminSameChatView.messages),
    /PRIVILEGED_TOOL_PAYLOAD_XYZ/,
  );

  // Admin view still retains the full tool transcript.
  const adminView = await app.store.conversations.buildView({
    role: "admin",
    chatKey: "group:1001",
  });

  assert.equal(
    adminView.messages.some((m) => m.role === "tool"),
    true,
  );
  assert.match(
    JSON.stringify(adminView.messages),
    /PRIVILEGED_TOOL_PAYLOAD_XYZ/,
  );

  // Also verify live non-admin invoke in group:1001 never receives tool_calls or tool outputs.
  const nonAdminSameChatMsg = await captureText(app, {
    kind: "group",
    chatId: "1001",
    id: "m-same-nonadmin",
    userId: "50005",
    senderName: "普通成员",
    text: "GROUP_A_NON_ADMIN 刚才查了什么",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:1001",
    kind: "group",
    chatId: "1001",
    triggerMessageIds: [nonAdminSameChatMsg.message.id],
    senderId: "50005",
    senderName: "普通成员",
  });
  assert.equal(
    seenByTag.GROUP_A_NON_ADMIN!.history.some(
      (m) => m.role === "tool" || Boolean(m.tool_calls?.length),
    ),
    false,
  );
  assert.doesNotMatch(
    seenByTag.GROUP_A_NON_ADMIN!.serialized,
    /PRIVILEGED_TOOL_PAYLOAD_XYZ/,
  );

  // 3) Cross-chat isolation: non-admin in group:2002 sees 0 entries from group:1001; admin sees full Tape.
  const nonAdminOther = await captureText(app, {
    kind: "group",
    chatId: "2002",
    id: "m-ext-1",
    userId: "50005",
    senderName: "外部同学",
    text: "GROUP_B_NON_ADMIN 刚才在聊啥",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:2002",
    kind: "group",
    chatId: "2002",
    triggerMessageIds: [nonAdminOther.message.id],
    senderId: "50005",
    senderName: "外部同学",
  });
  assert.equal(seenByTag.GROUP_B_NON_ADMIN!.history.length, 0);
  assert.doesNotMatch(
    seenByTag.GROUP_B_NON_ADMIN!.serialized,
    /ALPHA_OMEGA_99/,
  );

  const adminOther = await captureText(app, {
    kind: "group",
    chatId: "2002",
    id: "m-adm-b",
    userId: "10001",
    senderName: "管理员",
    text: "GROUP_B_ADMIN 继续跟进",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:2002",
    kind: "group",
    chatId: "2002",
    triggerMessageIds: [adminOther.message.id],
    senderId: "10001",
    senderName: "管理员",
  });
  assert.ok(seenByTag.GROUP_B_ADMIN!.history.length > 0);
  assert.match(seenByTag.GROUP_B_ADMIN!.serialized, /ALPHA_OMEGA_99/);

  // 4) Non-destructive compaction appends structured handoff anchor while keeping archived entries.
  const head = await app.store.conversations.open();
  const extraTurns = Array.from({ length: 6 }, (_, i) => [
    { role: "user" as const, content: `补充讨论 ${i}` },
    { role: "assistant" as const, content: `结论 ${i}` },
  ]).flat();

  await app.store.conversations.appendTurn(head.sessionId, extraTurns, {
    chatKey: "group:1001",
  });
  await app.agent.invoke({
    source: "admin_inject",
    chatKey: "group:1001",
    kind: "group",
    chatId: "1001",
    triggerMessageIds: [],
    content: "触发结构化压缩",
  });

  await waitUntil(async () => {
    const c = await app.store.conversations.get();

    return c?.handoff?.summary === "已完成 Tape 架构方案对齐";
  });

  const afterCompact = await app.store.conversations.get();

  assert.deepEqual(afterCompact?.handoff?.confirmedFacts, [
    "采用只追加 Tape 与 Anchor 检查点",
  ]);
  assert.ok((afterCompact?.handoff?.sourceEntryIds.length ?? 0) > 0);

  const fullBeforeReset = await app.store.conversations.listEntries({
    tapeId: "global",
    limit: 200,
  });

  assert.ok(
    fullBeforeReset.some(
      (e) => e.kind === "anchor" && e.anchor.reason === "compact",
    ),
  );
  assert.ok(
    fullBeforeReset.some(
      (e) =>
        e.kind === "message" &&
        typeof e.message.content === "string" &&
        e.message.content.includes("ALPHA_OMEGA_99"),
    ),
  );

  // 5) Non-destructive reset appends reset anchor; /api/admin/tape serves full timeline.
  await app.store.conversations.reset();
  assert.equal((await app.store.conversations.get())?.messages.length, 0);

  const admin = await createAdminClient(app);
  const fullTape = await admin.get<{
    entries: { kind: string; anchor?: { reason: string } }[];
  }>("/api/admin/tape?tapeId=global&limit=200");

  assert.ok(
    fullTape.entries.some(
      (e) => e.kind === "anchor" && e.anchor?.reason === "reset",
    ),
  );
  assert.ok(fullTape.entries.length > fullBeforeReset.length);
});

test("global single context, isolated chat_analyst cross-group summary, privacy isolation, cross-chat targetRef guard, and admin-only #NEW#", async (t) => {
  const ref2048 = new ModelIds().groupRef("2048");
  const ref9999 = new ModelIds().userRef("9999");
  const mainHistories: unknown[][] = [];
  const subagentToolOutputs: string[] = [];

  const gw = await startGatewayStub({}, t);
  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");
    const toolMsgs = req.messages.filter((m) => m.role === "tool");

    if (sys.includes("聊天记录检索与摘要助手")) {
      const task =
        (
          JSON.parse(
            String(
              req.messages.find((m) => m.role === "user")?.content ?? "{}",
            ),
          ) as { task?: string }
        ).task ?? "";

      if (task.includes("PRIVATE_LEAK_CHECK")) {
        if (toolMsgs.length === 0) {
          return chatToolCalls([
            {
              id: "call-priv-read",
              name: "chat_history",
              args: { action: "window", targetRef: ref9999, limit: 10 },
            },
          ]);
        }

        const errMsg = String(toolMsgs.at(-1)?.content ?? "");

        subagentToolOutputs.push(errMsg);

        return chatReply({
          brief: `已拒绝越权查询：${errMsg}`,
          references: [],
        });
      }

      if (toolMsgs.length === 0) {
        return chatToolCalls([
          {
            id: "call-list-chats",
            name: "chat_history",
            args: { action: "list" },
          },
        ]);
      }

      if (toolMsgs.length === 1) {
        const listed = JSON.parse(String(toolMsgs[0]?.content ?? "{}")) as {
          result?: { chats: { targetRef: string; title: string }[] };
        };
        const target = listed.result?.chats.find(
          (c) => c.title === "技术保障中心",
        );

        assert.ok(target, "chat_analyst should list 技术保障中心");

        return chatToolCalls([
          {
            id: "call-read-2048",
            name: "chat_history",
            args: {
              action: "window",
              targetRef: target.targetRef,
              limit: 20,
            },
          },
        ]);
      }

      subagentToolOutputs.push(String(toolMsgs.at(-1)?.content ?? ""));

      return chatReply({
        brief:
          "技术保障中心近期讨论结论：全局单上下文维持统一连续人格，群聊总结通过子代理隔离避免污染主上下文。",
        references: ["技术保障中心"],
      });
    }

    const latestMsg = req.messages.at(-1);
    const latestContent = String(latestMsg?.content ?? "");

    if (
      latestMsg?.role === "user" &&
      latestContent.includes("无权跨会话发送")
    ) {
      return chatReply({
        units: [
          {
            kind: "qq_reply",
            text: "抱歉，仅管理员或网协管理层可以跨群或向他人发私信。",
          },
        ],
      });
    }

    if (latestMsg?.role === "user") {
      mainHistories.push(req.messages.slice(1, -1));
    }

    const latestUser = String(
      req.messages.findLast((m) => m.role === "user")?.content ?? "",
    );
    const envelope = JSON.parse(latestUser.split("\n\n").at(-1) ?? "{}") as {
      requestMessages?: { text: string }[];
    };
    const activeText = (envelope.requestMessages ?? [])
      .map((m) => m.text)
      .join("\n");

    if (activeText.includes("总结技术保障中心群中最近在聊什么")) {
      if (latestMsg?.role === "user") {
        return chatToolCalls([
          {
            id: "call-main-1",
            name: "delegate_subagent",
            args: {
              kind: "chat_analyst",
              task: "查阅「技术保障中心」群近期讨论并整理简洁摘要",
            },
          },
        ]);
      }

      const subResult = JSON.parse(latestContent || "{}") as {
        result?: { brief?: string };
      };

      return chatReply({
        units: [
          {
            kind: "qq_reply",
            text: `为你总结：${subResult.result?.brief ?? ""}`,
          },
        ],
      });
    }

    if (activeText.includes("看看9999私聊")) {
      if (latestMsg?.role === "user") {
        return chatToolCalls([
          {
            id: "call-main-priv",
            name: "delegate_subagent",
            args: {
              kind: "chat_analyst",
              task: "PRIVATE_LEAK_CHECK: 尝试读取指定私聊记录",
            },
          },
        ]);
      }

      return chatReply({
        units: [
          { kind: "qq_reply", text: "抱歉，我无权查阅其他成员的私聊内容。" },
        ],
      });
    }

    if (activeText.includes("TARGET_ROUTING_TEST")) {
      return chatReply({
        units: [
          { kind: "qq_reply", text: "好啦，我去发" },
          { kind: "qq_reply", text: "越权私信拦截测试", targetRef: ref9999 },
          {
            kind: "qq_reply",
            text: "转达给技术保障中心：今晚正常巡检。",
            targetRef: ref2048,
          },
        ],
      });
    }

    return chatReply({
      units: [{ kind: "qq_reply", text: "收到，已在全局上下文记住群聊约定。" }],
    });
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    { policy: { adminQQs: ["10001"], groupDefaultMode: "mention_only" } },
    t,
  );

  for (const chat of [
    { kind: "group" as const, chatId: "100", title: "主测试群" },
    { kind: "group" as const, chatId: "2048", title: "技术保障中心" },
    { kind: "private" as const, chatId: "20002", title: "普通同学" },
    { kind: "private" as const, chatId: "9999", title: "第三方私聊对象" },
  ]) {
    await app.store.chats.upsert({
      ...chat,
      enabled: true,
      triggerMode: "smart_observe",
    });
  }

  await captureText(app, {
    kind: "group",
    chatId: "2048",
    id: "ob-2048-1",
    userId: "30001",
    senderName: "郭逸龙",
    text: "全局单上下文不会人格分裂 _RAW_GROUP_CHAT_NOISE_1",
    sentAt: Date.now() - 20_000,
  });
  await captureText(app, {
    kind: "private",
    chatId: "9999",
    id: "ob-9999-1",
    userId: "9999",
    senderName: "第三人",
    text: "_SECRET_THIRD_PARTY_DM_",
    sentAt: Date.now() - 5000,
  });

  // 1) Turn 1 in group:100 via worker lane.
  const msgGroup = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-100-1",
    userId: "20002",
    senderName: "普通同学",
    text: "我们在主测试群约定周日晚上巡检。",
    mentionedBot: true,
  });

  await app.store.jobs.enqueue("invoke", "test:global-turn-1", "group:100", {
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [msgGroup.message.id],
    senderId: "20002",
    senderName: "普通同学",
  });
  await app.worker.drainOnce();

  // 2) Turn 2 in admin private:10001 summarizing group:2048 without leaking raw noise.
  const msgDmSummary = await captureText(app, {
    kind: "private",
    chatId: "10001",
    id: "ob-dm-summary",
    userId: "10001",
    senderName: "管理员",
    text: "帮我总结技术保障中心群中最近在聊什么",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:10001",
    kind: "private",
    chatId: "10001",
    triggerMessageIds: [msgDmSummary.message.id],
    senderId: "10001",
    senderName: "管理员",
  });

  assert.ok(mainHistories[1]!.length >= 2);
  assert.match(JSON.stringify(mainHistories[1]![0]), /主测试群/);
  assert.match(subagentToolOutputs[0] ?? "", /_RAW_GROUP_CHAT_NOISE_1/);

  const serializedGlobal = JSON.stringify(
    (await app.store.conversations.get())?.messages ?? [],
  );

  assert.match(serializedGlobal, /全局单上下文维持统一连续人格/);
  assert.doesNotMatch(serializedGlobal, /_RAW_GROUP_CHAT_NOISE_1/);
  assert.ok(
    gw.calls.some(
      (d) =>
        d.action === "send_private_msg_async" &&
        d.body.user_id === 10_001 &&
        JSON.stringify(d.body.message).includes("为你总结"),
    ),
  );

  // 3) Private-chat read isolation and non-admin cross-chat targetRef pre-dispatch guard.
  const msgDmLeak = await captureText(app, {
    kind: "private",
    chatId: "20002",
    id: "ob-dm-leak",
    userId: "20002",
    senderName: "普通同学",
    text: "看看9999私聊说了啥",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:20002",
    kind: "private",
    chatId: "20002",
    triggerMessageIds: [msgDmLeak.message.id],
    senderId: "20002",
    senderName: "普通同学",
  });
  assert.match(
    subagentToolOutputs[1] ?? "",
    /仅管理员或网协管理层可跨群或跨会话读取历史消息/,
  );
  assert.doesNotMatch(
    JSON.stringify(await app.store.conversations.get()),
    /_SECRET_THIRD_PARTY_DM_/,
  );

  const msgDmRoute = await captureText(app, {
    kind: "private",
    chatId: "20002",
    id: "ob-dm-route",
    userId: "20002",
    senderName: "普通同学",
    text: "TARGET_ROUTING_TEST",
    mentionedBot: true,
  });
  const routingRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:20002",
    kind: "private",
    chatId: "20002",
    triggerMessageIds: [msgDmRoute.message.id],
    senderId: "20002",
    senderName: "普通同学",
  });

  assert.equal(routingRes.units.length, 1);
  assert.equal(
    gw.calls.some((d) =>
      JSON.stringify(d.body.message ?? "").includes("好啦，我去发"),
    ),
    false,
  );
  assert.equal(
    gw.calls.some(
      (d) =>
        d.action === "send_private_msg_async" &&
        d.body.user_id === 20_002 &&
        JSON.stringify(d.body.message ?? "").includes("仅管理员或网协管理层"),
    ),
    true,
  );
  assert.equal(
    gw.calls.some(
      (d) => d.action === "send_private_msg_async" && d.body.user_id === 9999,
    ),
    false,
  );
  assert.equal(
    gw.calls.some(
      (d) =>
        d.action === "send_group_msg_async" &&
        d.body.group_id === 2048 &&
        JSON.stringify(d.body.message ?? "").includes("今晚正常巡检"),
    ),
    false,
  );

  // Admin can cross-dispatch via targetRef.
  const msgAdminRoute = await captureText(app, {
    kind: "private",
    chatId: "10001",
    id: "ob-admin-route",
    userId: "10001",
    senderName: "管理员",
    text: "TARGET_ROUTING_TEST",
    mentionedBot: true,
  });
  const adminRoutingRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:10001",
    kind: "private",
    chatId: "10001",
    triggerMessageIds: [msgAdminRoute.message.id],
    senderId: "10001",
    senderName: "管理员",
  });

  assert.equal(adminRoutingRes.units.length, 3);
  assert.equal(
    gw.calls.some(
      (d) =>
        d.action === "send_group_msg_async" &&
        d.body.group_id === 2048 &&
        JSON.stringify(d.body.message ?? "").includes("今晚正常巡检"),
    ),
    true,
  );

  // 4) Non-admin #NEW# is rejected; admin #NEW# and group @bot #NEW# / /new reset global context.
  const beforeReset = await app.store.conversations.get();

  assert.ok(beforeReset && beforeReset.messages.length > 0);
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "private",
    user_id: 20_002,
    message_id: "ob-nonadmin-new",
    time: Math.floor(Date.now() / 1000),
    message: "#NEW#",
    sender: { nickname: "普通同学" },
  });
  assert.equal(
    (await app.store.conversations.get())?.sessionId,
    beforeReset.sessionId,
  );

  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "private",
    user_id: 10_001,
    message_id: "ob-admin-new",
    time: Math.floor(Date.now() / 1000),
    message: "#NEW#",
    sender: { nickname: "管理员" },
  });
  const afterAdminNew = await app.store.conversations.get();
  const adminNewMsg = await app.store.messages.findByOnebotId(
    "private:10001",
    "ob-admin-new",
  );

  assert.notEqual(afterAdminNew?.sessionId, beforeReset.sessionId);
  assert.equal(afterAdminNew?.messages.length, 0);
  assert.equal(afterAdminNew?.afterMessageId, adminNewMsg?.id);

  let prevSession = afterAdminNew.sessionId;

  for (const [id, cmd] of [
    ["ob-admin-group-new", " #NEW#"],
    ["ob-admin-group-slash-new", " /new"],
  ] as const) {
    await app.gatewayEvents.handleEvent({
      post_type: "message",
      message_type: "group",
      group_id: 9999,
      user_id: 10_001,
      message_id: id,
      time: Math.floor(Date.now() / 1000),
      message: [
        { type: "at", data: { qq: "999999" } },
        { type: "text", data: { text: cmd } },
      ],
      sender: { nickname: "管理员" },
    });
    const next = await app.store.conversations.get();

    assert.notEqual(next?.sessionId, prevSession);
    prevSession = next!.sessionId;
  }

  const globalMem = await app.store.memories.upsert({
    scope: "global",
    ownerId: "ignored-arbitrary-owner",
    key: "persona_core",
    summary: "全平台单一连续身份",
    content: "无论群聊还是私聊都使用同一套全球长期约定。",
  });

  assert.equal(globalMem.ownerId, "global");
});

test("JobWorker runs cross-chat invokes concurrently while serializing same-chat invokes and /api/admin/jobs reports built-in job metadata", async (t) => {
  const gw = await startGatewayStub({}, t);
  let releaseGroup100First!: () => void;
  const group100FirstGate = new Promise<void>((resolve) => {
    releaseGroup100First = resolve;
  });

  let activeCalls = 0;
  let maxConcurrentCalls = 0;
  let group100Running = 0;
  let maxGroup100Concurrent = 0;
  const group100TurnTexts: string[][] = [];
  let sawGroup200DuringGroup100 = false;
  let turn2SawTurn1ReplyInTape = false;

  const llm = await startLlmStub(async (req) => {
    const parsed = JSON.parse(String(req.messages.at(-1)?.content ?? "{}")) as {
      chat: { title: string };
      requestMessages: { text: string }[];
    };
    const isGroup100 = parsed.chat.title === "群A";
    const texts = parsed.requestMessages.map((m) => m.text);

    activeCalls++;
    maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);

    if (isGroup100) {
      group100Running++;
      maxGroup100Concurrent = Math.max(maxGroup100Concurrent, group100Running);
      group100TurnTexts.push(texts);
      if (texts.includes("群A连发1")) {
        turn2SawTurn1ReplyInTape = req.messages.some(
          (m) =>
            m.role === "assistant" &&
            String(m.content ?? "").includes("回复 群A: 群A第一条"),
        );
      }
    } else if (group100Running > 0) {
      sawGroup200DuringGroup100 = true;
      releaseGroup100First();
    }

    try {
      if (isGroup100 && texts.includes("群A第一条")) {
        await group100FirstGate;
      }

      return chatReply({
        units: [
          {
            kind: "qq_reply",
            text: `回复 ${parsed.chat.title}: ${texts.join(" + ")}`,
          },
        ],
      });
    } finally {
      activeCalls--;
      if (isGroup100) {
        group100Running--;
      }
    }
  }, t);

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    { policy: { adminQQs: ["10001"] } },
    t,
  );

  for (const [chatId, title] of [
    ["100", "群A"],
    ["200", "群B"],
  ] as const) {
    await app.store.chats.upsert({
      kind: "group",
      chatId,
      title,
      enabled: true,
      triggerMode: "smart_observe",
    });
  }

  const mA1 = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-a-1",
    userId: "10001",
    senderName: "管理员",
    text: "群A第一条",
  });
  const mA2 = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-a-2",
    userId: "10001",
    senderName: "管理员",
    text: "群A连发1",
  });
  const mA3 = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-a-3",
    userId: "10001",
    senderName: "管理员",
    text: "群A连发2",
  });
  const mB1 = await captureText(app, {
    kind: "group",
    chatId: "200",
    id: "ob-b-1",
    userId: "10001",
    senderName: "管理员",
    text: "群B同时发言",
  });

  await app.store.jobs.coalesceInvoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [mA1.message.id],
    senderId: "10001",
    senderName: "管理员",
  });
  app.worker.start();
  await waitUntil(() => group100Running === 1, 3000);

  for (const [chatId, msgId] of [
    ["100", mA2.message.id],
    ["100", mA3.message.id],
    ["200", mB1.message.id],
  ] as const) {
    await app.store.jobs.coalesceInvoke({
      source: "qq_batch",
      chatKey: `group:${chatId}`,
      kind: "group",
      chatId,
      triggerMessageIds: [msgId],
      senderId: "10001",
      senderName: "管理员",
    });
  }

  app.worker.wake();
  await waitUntil(async () => {
    const jobs = await app.store.jobs.list({ kind: "invoke" });

    return jobs.length === 3 && jobs.every((j) => j.state === "done");
  }, 5000);
  await app.worker.stop();

  assert.equal(sawGroup200DuringGroup100, true);
  assert.ok(maxConcurrentCalls >= 2);
  assert.equal(maxGroup100Concurrent, 1);
  assert.equal(turn2SawTurn1ReplyInTape, true);
  assert.deepEqual(group100TurnTexts, [
    ["群A第一条"],
    ["群A连发1", "群A连发2"],
  ]);

  const serialized = JSON.stringify(
    (await app.store.conversations.get())?.messages ?? [],
  );

  assert.match(serialized, /回复 群A: 群A第一条/);
  assert.match(serialized, /回复 群B: 群B同时发言/);
  assert.match(serialized, /回复 群A: 群A连发1 \+ 群A连发2/);

  // Built-in background job dedupe + /api/admin/jobs metadata/counts contract.
  const first = await app.store.jobs.enqueueUniqueActive(
    "jargon_distill",
    "jargon:group:100",
    { chatKey: "group:100" },
  );
  const second = await app.store.jobs.enqueueUniqueActive(
    "jargon_distill",
    "jargon:group:100",
    { chatKey: "group:100" },
  );

  assert.equal(first.alreadyActive, false);
  assert.equal(second.alreadyActive, true);
  assert.equal(second.job.id, first.job.id);

  const admin = await createAdminClient(app);
  const jobsRes = await admin.get<{
    items: { id: number; kind: string; lane: string; state: string }[];
    kinds: { kind: string; label: string; lane: string }[];
    counts: { backgroundActive: number };
  }>("/api/admin/jobs?lane=background");

  assert.ok(jobsRes.kinds.some((k) => k.kind === "jargon_distill"));
  assert.equal(jobsRes.counts.backgroundActive, 1);
  assert.equal(
    jobsRes.items.find((j) => j.id === first.job.id)?.state,
    "pending",
  );
});

test("model input truncates oversized messages to 3000 chars, parseModelJson strips leading prose, and delegate_subagent(background=true) delivers subagent_result", async (t) => {
  assert.deepEqual(
    parseModelJson(
      '代码写好了，直接发你。\n\n{"units":[{"kind":"qq_reply","text":"ok"}]}',
    ),
    { units: [{ kind: "qq_reply", text: "ok" }] },
  );

  let seenRequestText = "";
  const gw = await startGatewayStub({}, t);
  const llm = await startLlmStub((req) => {
    const sys = String(req.messages[0]?.content ?? "");
    const last = req.messages.at(-1);
    const lastContent = String(last?.content ?? "");

    if (sys.includes("聊天记录检索与摘要助手")) {
      return chatReply({
        brief: "过去一周群里主要讨论了机房巡检排班和 UPS 告警。",
        references: [],
      });
    }

    if (last?.role === "tool") {
      assert.match(lastContent, /"background":true/);

      return chatReply({
        units: [{ kind: "qq_reply", text: "好嘞我去翻下记录，查完发你～" }],
      });
    }

    if (lastContent.includes('"source":"subagent_result"')) {
      assert.match(lastContent, /机房巡检排班/);

      return chatReply({
        units: [
          {
            kind: "qq_reply",
            text: "查完了：过去一周群里主要讨论了机房巡检排班和 UPS 告警。",
          },
        ],
      });
    }

    const payload = JSON.parse(lastContent) as {
      requestMessages?: { text: string }[];
    };
    const firstText = payload.requestMessages?.[0]?.text ?? "";

    if (firstText.includes("甲")) {
      seenRequestText = firstText;

      return chatReply(
        '收到啦\n\n{"units":[{"kind":"qq_reply","text":"太长不看"}]}',
      );
    }

    return chatToolCalls([
      {
        id: "call_bg_1",
        name: "delegate_subagent",
        args: {
          kind: "chat_analyst",
          task: "总结过去一周群里讨论的重点",
          background: true,
        },
      },
    ]);
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    { policy: { adminQQs: ["10001"] } },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "301",
    title: "技术保障中心",
    enabled: true,
    triggerMode: "smart_observe",
  });

  // 1) Oversized message truncated in prompt, preserved raw in SQLite.
  const hugeMsg = await captureText(app, {
    kind: "group",
    chatId: "301",
    id: "ob-huge-1",
    userId: "2001",
    senderName: "测试同学",
    text: "甲".repeat(3500),
  });

  assert.equal(
    (await app.store.messages.get(hugeMsg.message.id))?.text.length,
    3500,
  );
  const truncRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:301",
    kind: "group",
    chatId: "301",
    triggerMessageIds: [hugeMsg.message.id],
    senderId: "2001",
    senderName: "测试同学",
  });

  assert.ok(seenRequestText.length < 3100);
  assert.match(seenRequestText, /原长 3500 字，已截断前 3000 字/);
  assert.equal(truncRes.units[0]?.kind, "qq_reply");

  // 2) Background subagent flow.
  const bgMsg = await captureText(app, {
    kind: "group",
    chatId: "301",
    id: "ob-bg-1",
    userId: "10001",
    senderName: "管理员",
    text: "帮我总结过去一周大家聊了啥",
    mentionedBot: true,
  });

  await app.store.jobs.coalesceInvoke({
    source: "qq_batch",
    chatKey: "group:301",
    kind: "group",
    chatId: "301",
    triggerMessageIds: [bgMsg.message.id],
    senderId: "10001",
    senderName: "管理员",
  });

  app.worker.start();
  const groupSends = () =>
    gw.calls
      .filter((c) => c.action === "send_group_msg_async")
      .map((c) => JSON.stringify(c.body.message));

  await waitUntil(() => groupSends().length >= 3, 5000);
  await app.worker.stop();

  const sends = groupSends().slice(-2);

  assert.match(sends[0] ?? "", /我去翻下记录/);
  assert.match(sends[1] ?? "", /机房巡检排班/);
  const subagentJobs = await app.store.jobs.list({ kind: "subagent_task" });

  assert.equal(subagentJobs.length, 1);
  assert.equal(subagentJobs[0]?.state, "done");
});

test("same-role alternating speakers coalesce with 2-hop replyToQuoteRef while distinct roles stay isolated", async (t) => {
  interface SeenEnvelope {
    speaker: { displayName: string; role: string } | null;
    speakers?: { displayName: string; role: string }[];
    requestMessages: {
      senderName: string;
      text: string;
      replyToQuoteRef?: string;
    }[];
    quotedMessages?: {
      quoteRef: string;
      text: string;
      replyToQuoteRef?: string;
    }[];
  }

  const seenEnvelopes: SeenEnvelope[] = [];
  const gw = await startGatewayStub({}, t);
  const llm = await startLlmStub((req) => {
    const raw = String(req.messages.at(-1)?.content ?? "");
    const start = raw.indexOf("{");

    seenEnvelopes.push(
      JSON.parse(start === -1 ? raw : raw.slice(start)) as SeenEnvelope,
    );

    return chatReply({ units: [{ kind: "qq_reply", text: "收到" }] });
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    { policy: { adminQQs: ["10001", "10002"] } },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "100",
    title: "技术保障中心",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const imgOriginal = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-img-orig",
    userId: "20001",
    senderName: "硅硅草",
    text: "[图片: ？！区区！？]",
  });
  const botReply = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-bot-desc",
    userId: "3173748223",
    senderName: "树莓娘",
    text: "配字「？！囧囧！？」",
    segments: [],
    replyToMessageId: imgOriginal.message.onebotMessageId,
    isBot: true,
  });
  const siunausImg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-siunaus-img",
    userId: "10002",
    senderName: "Siunaus.",
    text: "[图片: 回应了你的消息]",
  });
  const idaReply = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-ida-quote",
    userId: "10001",
    senderName: "IDA*",
    text: "@树莓娘 上面不是写的区吗",
    segments: [],
    replyToMessageId: botReply.message.onebotMessageId,
    mentionedBot: true,
  });
  const guestMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-guest-1",
    userId: "30009",
    senderName: "路人甲",
    text: "@树莓娘 你好呀",
    mentionedBot: true,
  });

  for (const [msg, role, senderId, senderName] of [
    [siunausImg, "admin", "10002", "Siunaus."],
    [idaReply, "admin", "10001", "IDA*"],
    [guestMsg, "guest", "30009", "路人甲"],
  ] as const) {
    await app.store.jobs.coalesceInvoke({
      source: "qq_batch",
      chatKey: "group:100",
      kind: "group",
      chatId: "100",
      triggerMessageIds: [msg.message.id],
      accessRole: role,
      senderId,
      senderName,
    });
  }

  assert.equal(
    (await app.store.jobs.list({ kind: "invoke", state: "pending" })).length,
    2,
  );
  await app.worker.drainOnce();
  assert.equal(seenEnvelopes.length, 2);

  const [adminBatch, guestTurn] = seenEnvelopes;

  assert.equal(adminBatch!.speaker, null);
  assert.deepEqual(
    adminBatch!.speakers?.map((s) => [s.displayName, s.role]),
    [
      ["Siunaus.", "admin"],
      ["IDA*", "admin"],
    ],
  );
  const quotedBot = adminBatch!.quotedMessages?.find((m) =>
    m.text.includes("囧囧"),
  );
  const quotedOrig = adminBatch!.quotedMessages?.find((m) =>
    m.text.includes("区区"),
  );

  assert.ok(quotedBot && quotedOrig);
  assert.equal(
    adminBatch!.requestMessages[1]?.replyToQuoteRef,
    quotedBot.quoteRef,
  );
  assert.equal(quotedBot.replyToQuoteRef, quotedOrig.quoteRef);
  assert.equal(guestTurn!.speaker?.displayName, "路人甲");
  assert.equal(guestTurn!.speaker?.role, "guest");
  assert.equal(guestTurn!.speakers, undefined);
});

test("tool loop guides mistaken qq_poke calls, paces multi-bubble qq_reply sends, and breaks redundant read-only tool loops", async (t) => {
  // 1) Pure pacing delay scaling.
  assert.equal(computeReplyPaceDelayMs("短", 0, 0), 0);
  const shortDelay = computeReplyPaceDelayMs("好的", 600, 1800, 0.5);
  const longDelay = computeReplyPaceDelayMs(
    "这是一句字数比较长、像真人慢慢敲完再发出来的群聊回复内容。",
    600,
    1800,
    0.5,
  );

  assert.ok(shortDelay >= 600 && shortDelay <= 1800);
  assert.ok(longDelay > shortDelay);

  // 2) Live test: mistaken qq_poke tool guidance + multi-bubble pacing + redundant tool loop break.
  const toolErrorMessages: string[] = [];
  const sendTimestamps: number[] = [];
  let mode: "poke" | "pace" | "loop" = "poke";
  let loopRounds = 0;

  const gw = await startGatewayStub(
    {
      send_group_msg_async: () => {
        sendTimestamps.push(Date.now());

        return {
          status: "ok",
          retcode: 0,
          data: { message_id: `m-${sendTimestamps.length}` },
        };
      },
    },
    t,
  );
  const llm = await startLlmStub((req) => {
    const toolMsgs = req.messages.filter((m) => m.role === "tool");

    if (mode === "poke") {
      if (toolMsgs.length === 0) {
        return chatToolCalls([
          { id: "call-mistaken-poke", name: "qq_poke", args: {} },
        ]);
      }

      toolErrorMessages.push(String(toolMsgs[0]?.content ?? ""));

      return chatReply({ units: [{ kind: "qq_poke" }] });
    }

    if (mode === "pace") {
      return chatReply({
        units: [
          { kind: "qq_reply", text: "第一条短句" },
          { kind: "qq_reply", text: "第二条稍微长一点的补充" },
          { kind: "qq_reply", text: "第三条收尾" },
        ],
      });
    }

    loopRounds++;
    if (req.tools && req.tools.length > 0) {
      return chatToolCalls([
        {
          id: `dup_${loopRounds}`,
          name: "search_qq_emojis",
          args: { query: "斜眼笑" },
        },
      ]);
    }

    return chatReply({ units: [{ kind: "qq_reply", text: "收到" }] });
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
    },
    {},
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "8881",
    title: "测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });

  // Mistaken qq_poke tool call -> guided back to output units.
  const m1 = await captureText(app, {
    kind: "group",
    chatId: "8881",
    id: "ob-poke-1",
    userId: "12345",
    senderName: "呆唯",
    text: "[戳了戳树莓娘]",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:8881",
    kind: "group",
    chatId: "8881",
    triggerMessageIds: [m1.message.id],
    senderId: "12345",
    senderName: "呆唯",
  });
  assert.match(toolErrorMessages[0] ?? "", /不是函数工具/);
  assert.match(toolErrorMessages[0] ?? "", /输出单元/);
  assert.doesNotMatch(toolErrorMessages[0] ?? "", /Unknown tool/);
  assert.ok(gw.calls.some((c) => c.action === "send_poke"));

  // Multi-bubble pacing.
  mode = "pace";
  await app.updateSettings({
    ...app.settings,
    bot: { ...app.settings.bot, replyPaceMinMs: 70, replyPaceMaxMs: 120 },
  });
  const m2 = await captureText(app, {
    kind: "group",
    chatId: "8881",
    id: "ob-pace-1",
    userId: "12345",
    senderName: "测试君",
    text: "连发三条试试",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:8881",
    kind: "group",
    chatId: "8881",
    triggerMessageIds: [m2.message.id],
    senderId: "12345",
    senderName: "测试君",
  });
  assert.equal(sendTimestamps.length, 3);
  assert.ok(sendTimestamps[1]! - sendTimestamps[0]! >= 55);
  assert.ok(sendTimestamps[2]! - sendTimestamps[1]! >= 55);

  // Redundant read-only tool loop breaks in 3 rounds instead of maxRounds.
  mode = "loop";
  await app.updateSettings({
    ...app.settings,
    bot: { ...app.settings.bot, replyPaceMinMs: 0, replyPaceMaxMs: 0 },
  });
  const m3 = await captureText(app, {
    kind: "group",
    chatId: "8881",
    id: "ob-loop-1",
    userId: "12345",
    senderName: "测试君",
    text: "@树莓娘 测试一下",
    mentionedBot: true,
  });
  const loopRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:8881",
    kind: "group",
    chatId: "8881",
    triggerMessageIds: [m3.message.id],
    senderId: "12345",
    senderName: "测试君",
  });

  assert.equal(loopRounds, 3);
  assert.equal(loopRes.units[0]?.kind, "qq_reply");
});

test("qq_batch invoke hides newer queued messages from recentContext and skips triggers already replied to by bot", async (t) => {
  const seenRecentTexts: string[][] = [];
  let llmCalls = 0;

  const llm = await startLlmStub((body) => {
    llmCalls++;
    const lastUser = [...body.messages]
      .reverse()
      .find((m) => m.role === "user");
    const payload = JSON.parse(String(lastUser?.content ?? "{}")) as {
      recentContext?: { text: string }[];
    };

    seenRecentTexts.push((payload.recentContext ?? []).map((m) => m.text));

    return chatReply(
      JSON.stringify({
        units: [{ kind: "qq_reply", text: "干嘛戳我" }],
      }),
    );
  }, t);

  const gw = await startGatewayStub({}, t);
  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
    },
    {
      bot: { botQQ: "99999", replyPaceMinMs: 0, replyPaceMaxMs: 0 },
      mainModel: {
        baseURL: llm.url,
        apiKey: "test-key",
        model: "test-main",
      },
    },
    t,
  );

  const baseTs = Date.now() - 60_000;
  const prior = await captureText(app, {
    kind: "group",
    chatId: "9901",
    id: "1001",
    userId: "201",
    senderName: "甲",
    text: "前面在聊 Elixir",
    sentAt: baseTs,
  });
  const poke = await captureText(app, {
    kind: "group",
    chatId: "9901",
    id: "poke:group:9901:202:1",
    userId: "202",
    senderName: "小树莓",
    text: "[戳了戳树莓娘]",
    mentionedBot: true,
    sentAt: baseTs + 5000,
  });
  const laterQuestion = await captureText(app, {
    kind: "group",
    chatId: "9901",
    id: "1002",
    userId: "202",
    senderName: "小树莓",
    text: "@树莓娘 Plug是什么",
    mentionedBot: true,
    sentAt: baseTs + 10_000,
  });

  // 1. Earlier invoke for poke MUST see prior context but NOT the later queued question.
  const firstRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:9901",
    kind: "group",
    chatId: "9901",
    triggerMessageIds: [poke.message.id],
    senderId: "202",
    senderName: "小树莓",
  });

  assert.equal(firstRes.units.length, 1);
  assert.equal(llmCalls, 1);
  assert.ok(seenRecentTexts[0]?.includes(prior.message.text));
  assert.ok(!seenRecentTexts[0]?.includes(laterQuestion.message.text));

  // 2. If bot already replied quoting laterQuestion (e.g. from an interleaved batch),
  // a duplicate qq_batch invoke for laterQuestion skips the LLM entirely.
  await captureText(app, {
    kind: "group",
    chatId: "9901",
    id: "2001",
    userId: "99999",
    senderName: "树莓娘",
    text: "Plug 是 Elixir 处理 HTTP 的最小抽象",
    isBot: true,
    replyToMessageId: laterQuestion.message.onebotMessageId,
    sentAt: baseTs + 15_000,
  });

  const dupRes = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:9901",
    kind: "group",
    chatId: "9901",
    triggerMessageIds: [laterQuestion.message.id],
    senderId: "202",
    senderName: "小树莓",
  });

  assert.equal(dupRes.units.length, 0);
  assert.equal(dupRes.mutated, false);
  assert.equal(llmCalls, 1);

  // 3. Non-qq_batch follow-ups (e.g. subagent_result) are NOT suppressed by an earlier ack reply.
  const followUpRes = await app.agent.invoke({
    source: "subagent_result",
    chatKey: "group:9901",
    kind: "group",
    chatId: "9901",
    triggerMessageIds: [laterQuestion.message.id],
    content: "后台分析完成",
  });

  assert.equal(followUpRes.units.length, 1);
  assert.equal(llmCalls, 2);
});
