import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ModelIds } from "../src/agent/model-ids.ts";
import { previousNaturalWeek } from "../src/guild/automation.ts";
import { Store } from "../src/store/index.ts";
import { computeNextRunAt } from "../src/store/schedules.ts";
import { chatHistoryTool } from "../src/tools/chat.ts";
import { memoryManageTool } from "../src/tools/memory.ts";
import { EventBus } from "../src/utils/logger.ts";
import {
  captureText,
  createTestBerryApp,
  makeToolContext,
  startStubServer,
} from "./helpers.ts";

test("live migration upgrade 001..013 -> 014_performance_indexes preserves data and passes PRAGMA integrity_check", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "berry-mig-"));

  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const perfIndexes = [
    "idx_jobs_active",
    "idx_jobs_active_chat",
    "idx_messages_chat_sent_id",
    "idx_messages_user_id",
    "idx_messages_chat_user_id",
    "idx_messages_sent_at",
    "idx_messages_reply_to",
    "idx_gate_message_id",
    "idx_schedules_due",
    "idx_deliveries_failed",
    "idx_message_assets_failed",
    "idx_tape_entries_global_chat",
    "idx_tape_entries_created",
  ];

  // 1) Bootstrap a DB, seed representative v013 production rows, and roll back 014_performance_indexes.
  const store1 = await Store.open(dataDir, new EventBus());

  await store1.chats.upsert({
    kind: "group",
    chatId: "1234",
    title: "迁移测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const { message } = await store1.messages.capture({
    kind: "group",
    chatId: "1234",
    onebotMessageId: "ob-mig-1",
    userId: "1001",
    senderName: "测试君",
    text: "升级前消息",
    segments: [{ type: "text", data: { text: "升级前消息" } }],
    replyToMessageId: null,
    isBot: false,
    mentionedBot: false,
    sentAt: Date.now(),
  });

  for (const idx of perfIndexes) {
    store1.database.exec(`DROP INDEX IF EXISTS ${idx}`);
  }

  store1.database.run(
    "DELETE FROM kysely_migration WHERE name = ?",
    "014_performance_indexes",
  );
  const v13Migs = store1.database.all<{ name: string }>(
    "SELECT name FROM kysely_migration ORDER BY name ASC",
  );

  assert.equal(v13Migs.length, 13);
  assert.equal(v13Migs.at(-1)?.name, "013_sticker_reviewer");
  await store1.close();

  // 2) Re-open DB -> live upgrade applies 014_performance_indexes on top of existing v013 data.
  const store2 = await Store.open(dataDir, new EventBus());

  t.after(() => store2.close());

  const v14Migs = store2.database.all<{ name: string }>(
    "SELECT name FROM kysely_migration ORDER BY name ASC",
  );

  assert.equal(v14Migs.length, 14);
  assert.equal(v14Migs.at(-1)?.name, "014_performance_indexes");

  const existingIndexes = new Set(
    store2.database
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index'",
      )
      .map((r) => r.name),
  );

  for (const idx of perfIndexes) {
    assert.ok(existingIndexes.has(idx), `missing upgraded index ${idx}`);
  }

  const integrity = store2.database.get<{ integrity_check: string }>(
    "PRAGMA integrity_check",
  );

  assert.equal(integrity?.integrity_check, "ok");
  assert.equal((await store2.messages.get(message.id))?.text, "升级前消息");
});

test("MaintenanceStore.purgeOldData preserves memory-referenced messages and auto-purge trims traces without deleting chat messages", async (t) => {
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
  app.store.database.run("UPDATE llm_usage SET created_at = ?", oldTs);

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
  app.store.database.run(
    "UPDATE tape_entries SET created_at = ? WHERE tape_id = ?",
    oldTs,
    "sidecar:old-sidecar",
  );

  const beforeStorage = await app.store.maintenance.inspectStorage();

  assert.ok(beforeStorage.tableBytes.llmUsage > 0);
  assert.ok(beforeStorage.tables.tapeEntries >= 1);

  // 1) Auto-purge trims bulky LLM traces & old gate/sidecar rows, never deletes chat messages.
  assert.equal(await app.scheduler.runStorageAutoPurge(Date.now()), true);
  assert.ok(await app.store.messages.findByOnebotId("group:888", "old-keep"));
  assert.ok(await app.store.messages.findByOnebotId("group:888", "old-drop"));

  const { items: usageRows } = await app.store.usage.listRecent({ limit: 10 });

  assert.equal(usageRows[0]?.inputTokens, 1200);
  assert.equal(usageRows[0]?.requestPreview, null);
  assert.equal(usageRows[0]?.responseText, null);
  assert.deepEqual(usageRows[0]?.toolCalls, []);

  const afterAuto = await app.store.maintenance.inspectStorage();

  assert.equal(afterAuto.tables.gateDecisions, 0);
  assert.equal(afterAuto.tables.tapeEntries, 0);

  // 2) Manual message purge deletes unprotected old messages while keeping memory-referenced ones.
  const purged = await app.store.maintenance.purgeData({
    olderThanDays: 30,
    scopes: ["messages"],
  });

  assert.equal(purged.deletedMessages, 1);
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

test("chat_history(search) supports regex OR, userRef filter, and contextLines; memories support expiresAt and cleanup", async (t) => {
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
      ...item,
      sentAt: baseTs + idx * 1000,
    });
  }

  const ids = new ModelIds();
  const ctx = makeToolContext(
    app,
    {
      chatKey: "group:600",
      role: "admin",
      senderQQ: "101",
      actorSubject: "sub-admin",
      actorName: "甲",
    },
    ids,
  );

  // 1) Regex OR + contextLines=1.
  const rgRes = (await chatHistoryTool.bind(ctx).execute({
    action: "search",
    query: "断电|UPS|502",
    regex: true,
    contextLines: 1,
  })) as {
    matchCount: number;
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

  // 2) userRef filter + invalid regex error.
  const byUserRes = (await chatHistoryTool.bind(ctx).execute({
    action: "search",
    query: "UPS|502",
    regex: true,
    userRef: ids.userRef("102"),
  })) as { messages: { text: string }[] };

  assert.deepEqual(
    byUserRes.messages.map((m) => m.text),
    ["反代开始报 502 了"],
  );
  await assert.rejects(
    () =>
      chatHistoryTool
        .bind(ctx)
        .execute({ action: "search", query: "[unclosed", regex: true }),
    /无效的正则表达式/,
  );

  // 3) Memories expiration & purgeExpired.
  await memoryManageTool.bind(ctx).execute({
    action: "upsert",
    scope: "chat",
    key: "temp_event",
    summary: "已结束的临时排期",
    content: "昨晚值班",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  await memoryManageTool.bind(ctx).execute({
    action: "upsert",
    scope: "chat",
    key: "active_event",
    summary: "进行中的短期活动",
    content: "本周六招新",
    ttlDays: 7,
  });

  assert.deepEqual(
    (await app.store.memories.index("group:600")).chat.map((m) => m.key),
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
  assert.equal(await app.store.memories.purgeExpired(), 1);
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

test("startStubServer surfaces thrown handler assertions on close instead of swallowing them as HTTP 500", async () => {
  const stub = await startStubServer(() => {
    assert.equal("actual", "expected");
  });
  const res = await fetch(stub.url);

  assert.equal(res.status, 500);
  await assert.rejects(() => stub.close(), /AssertionError|actual/);
});
