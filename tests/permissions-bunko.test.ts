import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ModelIds } from "../src/agent/model-ids.ts";
import { bunkoReadTool, bunkoWriteTool } from "../src/tools/bunko.ts";
import { chatHistoryTool } from "../src/tools/chat.ts";
import { guildReadTool, guildWriteTool } from "../src/tools/guild.ts";
import { memoryManageTool } from "../src/tools/memory.ts";
import { qqDirectoryTool, shortenUrlTool } from "../src/tools/qq.ts";
import { resolveTools } from "../src/tools/registry.ts";
import { scheduleManageTool } from "../src/tools/schedule.ts";
import type { ToolActor } from "../src/tools/types.ts";
import {
  captureText,
  chatReply,
  createTestBerryApp,
  makeToolContext,
  sendJson,
  startBunkoStub,
  startGatewayStub,
  startGuildStub,
  startKeycloakStub,
  startLlmStub,
  startStubServer,
  waitUntil,
} from "./helpers.ts";

test("three-tier access roles enforce boundaries across chat_history, MCP, memory, schedule, guild pass-through, and qq_directory", async (t) => {
  const guildCreateSubjects: string[] = [];
  const guildStub = await startGuildStub(({ url, method, req, res }) => {
    if (url.pathname === "/api/internal/nodes" && method === "GET") {
      return [
        {
          id: 1,
          parentId: null,
          title: "总项目",
          description: "",
          dueAt: null,
          completedAt: null,
          tags: [],
          sortOrder: 0,
          childCount: 0,
          commentCount: 0,
          myRelation: "member",
          updatedAt: "2026-11-21T00:00:00Z",
        },
      ];
    }

    if (url.pathname === "/api/internal/nodes" && method === "POST") {
      const actAs = String(req.headers["x-act-as-subject"] ?? "");

      guildCreateSubjects.push(actAs);
      sendJson(
        res,
        {
          id: 9,
          parentId: null,
          title: "公会节点",
          description: "",
          dueAt: null,
          completedAt: null,
          tags: [],
          sortOrder: 0,
          createdBySubject: actAs,
          breadcrumb: [],
          directLeaders: [],
          directMembers: [],
          children: [],
        },
        201,
      );

      return;
    }

    return undefined;
  }, t);

  const kc = await startKeycloakStub(
    [
      {
        id: "sub-member",
        username: "member",
        firstName: "普通部员",
        qq: "6001",
        roles: ["permission-techdept-access", "position-techdept-member"],
      },
    ],
    t,
  );
  const gw = await startGatewayStub(
    {
      get_group_member_list: () => ({
        status: "ok",
        retcode: 0,
        data: [
          { user_id: 6001, nickname: "小部员", role: "admin" },
          { user_id: 5001, nickname: "路人", role: "member" },
        ],
      }),
    },
    t,
  );

  const { app } = await createTestBerryApp(
    {
      guildApiUrl: guildStub.url,
      guildInternalToken: "guild-secret",
      gatewayUrl: gw.url,
      gatewayToken: "tok",
      ...kc.env,
    },
    {},
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "1001",
    title: "公开交流群",
    enabled: true,
    triggerMode: "mention_only",
  });
  await app.store.chats.upsert({
    kind: "group",
    chatId: "2002",
    title: "技术工作群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await app.store.chats.upsert({
    kind: "private",
    chatId: "5001",
    title: "外部人员",
    enabled: true,
    triggerMode: "smart_observe",
  });

  await captureText(app, {
    kind: "group",
    chatId: "2002",
    id: "ob-other-1",
    userId: "9001",
    senderName: "部长",
    text: "工作群排班讨论",
  });

  const ids = new ModelIds();
  const group1001Ref = ids.groupRef("1001");
  const group2002Ref = ids.groupRef("2002");
  const memberUserRef = ids.userRef("6001");
  const guestUserRef = ids.userRef("5001");
  const adminUserRef = ids.userRef("7001");

  const guestActor: ToolActor = {
    chatKey: "group:1001",
    senderQQ: "5001",
    actorSubject: null,
    actorName: "路人",
    role: "guest",
  };
  const memberActor: ToolActor = {
    chatKey: "group:1001",
    senderQQ: "6001",
    actorSubject: "sub-member",
    actorName: "普通部员",
    role: "member",
  };
  const adminActor: ToolActor = {
    chatKey: "group:1001",
    senderQQ: "7001",
    actorSubject: "sub-admin",
    actorName: "管理员",
    role: "admin",
  };
  const ctx = (actor: ToolActor) => makeToolContext(app, actor, ids);

  // 1) Chat visibility & cross-group read via consolidated chat_history.
  for (const nonAdmin of [guestActor, memberActor]) {
    const visible = (await chatHistoryTool
      .bind(ctx(nonAdmin))
      .execute({ action: "list" })) as { chats: { targetRef: string }[] };

    assert.equal(
      visible.chats.some((c) => c.targetRef === group2002Ref),
      false,
    );
    assert.equal(
      visible.chats.some((c) => c.targetRef === group1001Ref),
      true,
    );
    await assert.rejects(
      () =>
        chatHistoryTool
          .bind(ctx(nonAdmin))
          .execute({ action: "window", targetRef: group2002Ref }),
      /仅管理员或网协管理层可跨群/,
    );
  }

  const sameGroupRead = (await chatHistoryTool
    .bind(ctx({ ...memberActor, chatKey: "group:2002" }))
    .execute({ action: "window" })) as { count: number };

  assert.equal(sameGroupRead.count, 1);

  const adminCrossRead = (await chatHistoryTool
    .bind(ctx(adminActor))
    .execute({ action: "window", targetRef: group2002Ref })) as {
    count: number;
  };

  assert.equal(adminCrossRead.count, 1);

  // qq_directory blocks non-admins on groups/friends, supports role filter + includeIdentity batch join.
  await assert.rejects(
    () => qqDirectoryTool.bind(ctx(memberActor)).execute({ scope: "groups" }),
    /仅管理员或网协管理层可查询/,
  );
  await assert.rejects(
    () => qqDirectoryTool.bind(ctx(memberActor)).execute({ scope: "friends" }),
    /仅管理员或网协管理层可查询/,
  );
  const membersWithId = (await qqDirectoryTool.bind(ctx(memberActor)).execute({
    scope: "members",
    role: "admin",
    includeIdentity: true,
  })) as {
    total: number;
    items: { name: string; role: string; keycloak?: { name: string } }[];
  };

  assert.equal(membersWithId.total, 1);
  assert.equal(membersWithId.items[0]?.role, "admin");
  assert.equal(membersWithId.items[0]?.keycloak?.name, "普通部员");

  // 2) Memory guards: guest read-only; member owns self user scope (<=5 items, <=300 chars); admin full control.
  for (const scope of ["global", "chat", "user"] as const) {
    await assert.rejects(
      () =>
        memoryManageTool.bind(ctx(guestActor)).execute({
          action: "upsert",
          scope,
          ...(scope === "user" ? { userRef: guestUserRef } : {}),
          key: `guest-${scope}`,
          content: "should-block",
        }),
      /仅管理员或已绑定通行证的网协成员/,
    );
  }

  for (const scope of ["global", "chat"] as const) {
    await assert.rejects(
      () =>
        memoryManageTool.bind(ctx(memberActor)).execute({
          action: "upsert",
          scope,
          key: `k-${scope}`,
          content: "should-block",
        }),
      /仅管理员或网协管理层/,
    );
  }

  await assert.rejects(
    () =>
      memoryManageTool.bind(ctx(memberActor)).execute({
        action: "upsert",
        scope: "user",
        userRef: adminUserRef,
        key: "other-user",
        content: "should-block",
      }),
    /仅可修改或删除本人的个人记忆/,
  );
  await assert.rejects(
    () =>
      memoryManageTool
        .bind(ctx({ ...memberActor, multiSpeaker: true }))
        .execute({
          action: "upsert",
          scope: "user",
          userRef: memberUserRef,
          key: "multi-speaker",
          content: "should-block",
        }),
    /仅可修改或删除本人的个人记忆/,
  );
  await assert.rejects(
    () =>
      memoryManageTool.bind(ctx(memberActor)).execute({
        action: "upsert",
        scope: "user",
        key: "too-long",
        summary: "测试超长",
        content: "a".repeat(301),
      }),
    /不能超过 300 字/,
  );

  for (let i = 1; i <= 5; i += 1) {
    const saved = (await memoryManageTool.bind(ctx(memberActor)).execute({
      action: "upsert",
      scope: "user",
      key: `self-${i}`,
      summary: i === 1 ? "s".repeat(120) : `偏好 ${i}`,
      content: `我的个人偏好 ${i}`,
    })) as { mutated: boolean; memory: { summary: string } };

    assert.equal(saved.mutated, true);
    if (i === 1) {
      assert.equal(saved.memory.summary.length, 80);
    }
  }

  // Overwrite works at cap; 6th distinct key blocked until delete.
  const overwritten = (await memoryManageTool.bind(ctx(memberActor)).execute({
    action: "upsert",
    scope: "user",
    key: "self-1",
    summary: "新称呼",
    content: "叫我小王",
  })) as { memory: { content: string } };

  assert.equal(overwritten.memory.content, "叫我小王");
  await assert.rejects(
    () =>
      memoryManageTool.bind(ctx(memberActor)).execute({
        action: "upsert",
        scope: "user",
        key: "self-6",
        summary: "第六条",
        content: "超额",
      }),
    /最多保留 5 条/,
  );

  for (let i = 1; i <= 5; i += 1) {
    await memoryManageTool.bind(ctx(memberActor)).execute({
      action: "delete",
      scope: "user",
      key: `self-${i}`,
    });
  }

  await memoryManageTool.bind(ctx(adminActor)).execute({
    action: "upsert",
    scope: "global",
    key: "k1",
    summary: "共识",
    content: "有效全局记忆",
  });
  await memoryManageTool.bind(ctx(adminActor)).execute({
    action: "upsert",
    scope: "chat",
    targetRef: group2002Ref,
    key: "c1",
    summary: "跨群约定",
    content: "周五例会",
  });
  await memoryManageTool.bind(ctx(adminActor)).execute({
    action: "upsert",
    scope: "user",
    userRef: memberUserRef,
    key: "u1",
    summary: "偏好",
    content: "喜欢简短回复",
  });

  const memberReadGlobal = (await memoryManageTool
    .bind(ctx(memberActor))
    .execute({ action: "read", scope: "global", key: "k1" })) as {
    memory: { content: string } | null;
  };

  assert.equal(memberReadGlobal.memory?.content, "有效全局记忆");
  await assert.rejects(
    () =>
      memoryManageTool.bind(ctx(guestActor)).execute({
        action: "read",
        scope: "user",
        userRef: memberUserRef,
        key: "u1",
      }),
    /无权读取其他用户/,
  );

  // 3) Schedule guards.
  await assert.rejects(
    () =>
      scheduleManageTool.bind(ctx(memberActor)).execute({
        action: "create",
        title: "普通用户定时",
        content: "ping",
        schedule: { kind: "interval", everyMinutes: 30 },
      }),
    /仅管理员或网协管理层/,
  );
  const currentTask = (await scheduleManageTool.bind(ctx(adminActor)).execute({
    action: "create",
    title: "本群提醒",
    content: "开会",
    schedule: { kind: "interval", everyMinutes: 30 },
  })) as { task: { id: string } };
  const otherTask = (await scheduleManageTool.bind(ctx(adminActor)).execute({
    action: "create",
    title: "工作群提醒",
    content: "值班",
    targetRef: group2002Ref,
    schedule: { kind: "interval", everySeconds: 10 },
  })) as { task: { id: string } };

  const memberTasks = (await scheduleManageTool
    .bind(ctx(memberActor))
    .execute({ action: "list" })) as { tasks: { id: string }[] };

  assert.deepEqual(
    memberTasks.tasks.map((task) => task.id),
    [currentTask.task.id],
  );
  assert.equal(
    (
      (await scheduleManageTool
        .bind(ctx(adminActor))
        .execute({ action: "list" })) as { tasks: unknown[] }
    ).tasks.length,
    2,
  );
  await assert.rejects(
    () =>
      scheduleManageTool
        .bind(ctx(memberActor))
        .execute({ action: "delete", id: otherTask.task.id }),
    /仅管理员或网协管理层/,
  );
  assert.equal(
    (
      (await scheduleManageTool
        .bind(ctx(adminActor))
        .execute({ action: "delete", id: otherTask.task.id })) as {
        mutated: boolean;
      }
    ).mutated,
    true,
  );

  // 4) Main tool registry hides admin-only tools (save_sticker, bunko_write, MCP) from non-admins.
  const memberMainNames = app.mainTools
    .resolve(ctx(memberActor))
    .map((tool) => tool.name);

  assert.equal(memberMainNames.includes("save_sticker"), false);
  assert.equal(memberMainNames.includes("bunko_write"), false);

  // 5) Guild pass-through delegates authorization via X-Act-As-Subject for bound members.
  assert.equal(
    resolveTools([guildReadTool, guildWriteTool], ctx(memberActor)).length,
    2,
  );
  const memberTree = (await guildReadTool
    .bind(ctx(memberActor))
    .execute({ action: "list_tree" })) as { totalNodes: number };

  assert.equal(memberTree.totalNodes, 1);

  const memberNode = (await guildWriteTool
    .bind(ctx(memberActor))
    .execute({ action: "create_node", title: "部员创建的节点" })) as {
    id: number;
  };

  assert.equal(memberNode.id, 9);
  assert.deepEqual(guildCreateSubjects, ["sub-member"]);
});

test("gate admin bypass, classifier role tags, qq_reaction dispatch, knownGroups, and privateAccessMode", async (t) => {
  const capturedMainPayloads: string[] = [];
  const capturedGateCandidates: { userId: string; role?: string }[] = [];

  const llm = await startLlmStub((req) => {
    if (req.model === "gpt-test-gate") {
      const payload = JSON.parse(String(req.messages[1]?.content ?? "{}")) as {
        candidates: {
          messageId: number;
          userId: string;
          role?: string;
          text: string;
        }[];
      };

      for (const item of payload.candidates) {
        capturedGateCandidates.push({ userId: item.userId, role: item.role });
      }

      return chatReply({
        decisions: payload.candidates.map((c) => ({
          messageId: c.messageId,
          action: c.text.includes("静默记忆") ? "memory" : "ignore",
          confidence: 0.9,
          reason: "测试分流",
        })),
      });
    }

    const content = String(req.messages.at(-1)?.content ?? "");

    capturedMainPayloads.push(content);
    if (content.includes("打个表情测试")) {
      const match = /"quoteRef":"(m_[^"]+)"/.exec(content);

      return chatReply({
        units: match
          ? [{ kind: "qq_reaction", messageId: match[1]!, emojiId: "㊗️" }]
          : [],
      });
    }

    return chatReply({ units: [] });
  }, t);

  const gw = await startGatewayStub({}, t);
  const kc = await startKeycloakStub(
    [
      {
        id: "sub-member-1",
        username: "member1",
        firstName: "网协成员",
        qq: "30001",
        roles: ["permission-techdept-access"],
      },
      {
        id: "sub-mgmt-1",
        username: "mgmt1",
        firstName: "网协部长",
        qq: "40001",
        roles: ["permission-management-access", "permission-techdept-access"],
      },
    ],
    t,
  );

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
      ...kc.env,
    },
    {
      gateModel: { batchWindowMs: 100 },
      policy: {
        adminQQs: ["10001"],
        adminBypassGate: true,
        privateDefaultEnabled: true,
        privateAccessMode: "members_and_admins",
      },
    },
    t,
  );

  for (const [chatId, title] of [
    ["100", "交流群"],
    ["200", "其他工作群"],
  ] as const) {
    await app.store.chats.upsert({
      kind: "group",
      chatId,
      title,
      enabled: true,
      triggerMode: "smart_observe",
    });
  }

  // 1) Member vs management invoke: knownGroups isolation, speaker role, and qq_reaction dispatch.
  const memberMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-member-react",
    userId: "30001",
    senderName: "普通部员",
    text: "打个表情测试",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [memberMsg.message.id],
    senderId: "30001",
    senderName: "普通部员",
  });
  assert.doesNotMatch(capturedMainPayloads[0] ?? "", /其他工作群/);
  assert.match(capturedMainPayloads[0] ?? "", /"role":"member"/);

  const mgmtMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-mgmt-react",
    userId: "40001",
    senderName: "网协部长",
    text: "打个表情测试",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [mgmtMsg.message.id],
    senderId: "40001",
    senderName: "网协部长",
  });
  assert.match(capturedMainPayloads[1] ?? "", /其他工作群/);
  assert.match(capturedMainPayloads[1] ?? "", /"role":"admin"/);
  assert.equal(
    gw.calls.filter((c) => c.action === "set_msg_emoji_like").length,
    2,
  );

  // 2) Direct @ by management user bypasses gate at L0.
  const mgmtDirect = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-mgmt-direct",
    userId: "40001",
    senderName: "网协部长",
    text: "@树莓娘 😡",
    mentionedBot: true,
  });

  await app.gate.ingest(mgmtDirect.message);
  const mgmtGate = (
    await app.store.gate.list({ chatKey: "group:100", limit: 5 })
  ).items[0];

  assert.equal(mgmtGate?.stage, "l0_rule");
  assert.equal(mgmtGate?.action, "reply");

  // 3) Non-@ smart_observe passes role tags; non-admin "memory" downgraded to ignore.
  const nonAtMgmt = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-mgmt-nonat",
    userId: "40001",
    senderName: "网协部长",
    text: "给这条消息打个㊗️",
  });
  const nonAtMember = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "ob-member-mem",
    userId: "30001",
    senderName: "普通部员",
    text: "静默记忆测试",
  });

  await app.gate.ingest(nonAtMgmt.message);
  await app.gate.ingest(nonAtMember.message);
  await delay(140);
  await app.worker.drainOnce();

  assert.equal(
    capturedGateCandidates.find((c) => c.userId === "40001")?.role,
    "admin",
  );
  assert.equal(
    capturedGateCandidates.find((c) => c.userId === "30001")?.role,
    "member",
  );
  assert.equal(
    (await app.store.jobs.list({ chatKey: "group:100" })).filter(
      (j) => j.kind === "memory_update",
    ).length,
    0,
  );

  // 4) privateAccessMode: members_and_admins vs admins_only.
  const strangerDm = await captureText(app, {
    kind: "private",
    chatId: "50005",
    id: "ob-stranger-dm",
    userId: "50005",
    senderName: "陌生人",
    text: "套话测试",
  });

  await app.gate.ingest(strangerDm.message);
  assert.equal(
    (await app.store.jobs.list({ chatKey: "private:50005" })).length,
    0,
  );

  const memberDm = await captureText(app, {
    kind: "private",
    chatId: "30001",
    id: "ob-member-dm",
    userId: "30001",
    senderName: "网协成员",
    text: "帮我查一下排班",
  });

  await app.gate.ingest(memberDm.message);
  assert.equal(
    (await app.store.jobs.list({ chatKey: "private:30001" })).length,
    1,
  );

  await app.updateSettings({
    ...app.settings,
    policy: { ...app.settings.policy, privateAccessMode: "admins_only" },
  });
  const memberDm2 = await captureText(app, {
    kind: "private",
    chatId: "30001",
    id: "ob-member-dm-2",
    userId: "30001",
    senderName: "网协成员",
    text: "再次私聊",
  });

  await app.gate.ingest(memberDm2.message);
  assert.equal(
    (await app.store.gate.list({ chatKey: "private:30001", limit: 5 })).items[0]
      ?.action,
    "ignore",
  );

  const mgmtDm = await captureText(app, {
    kind: "private",
    chatId: "40001",
    id: "ob-mgmt-dm",
    userId: "40001",
    senderName: "网协部长",
    text: "检查状态",
  });

  await app.gate.ingest(mgmtDm.message);
  assert.equal(
    (await app.store.jobs.list({ chatKey: "private:40001" })).length,
    1,
  );
});

test("Bunko tools enforce standard-user ACL visibility, privileged writes/appends/soft-delete, and groupDigest publishing", async (t) => {
  const folderPublicId = "01950000-0000-7000-8000-000000000010";
  const folderPrivateId = "01950000-0000-7000-8000-000000000020";
  const docPublicId = "01950000-0000-7000-8000-000000000101";
  const docMemberId = "01950000-0000-7000-8000-000000000102";
  const docPrivateId = "01950000-0000-7000-8000-000000000103";
  const docDeptOnlyId = "01950000-0000-7000-8000-000000000104";
  const docInPrivateFolderId = "01950000-0000-7000-8000-000000000105";
  const createdDocs: { title: string; folderId?: string; markdown?: string }[] =
    [];
  const appendedCalls: { docId: string; key: string }[] = [];
  const deletedDocs: string[] = [];
  const mkDoc = (
    id: string,
    title: string,
    opts: {
      folderId?: string | null;
      isPublic?: boolean;
      isPrivate?: boolean;
    } = {},
  ) => ({
    id,
    title,
    folderId: opts.folderId ?? null,
    isPublic: opts.isPublic ?? false,
    isPrivate: opts.isPrivate ?? false,
    version: 1,
    updatedAt: "2026-11-21T00:00:00Z",
  });

  const bunkoStub = await startBunkoStub(({ url, method, req, res, body }) => {
    if (url.pathname === "/api/v1/tree" && method === "GET") {
      const fid = url.searchParams.get("folderId");

      if (!fid) {
        return {
          folder: null,
          breadcrumb: [],
          folders: [
            { id: folderPublicId, name: "公开区", isPrivate: false },
            { id: folderPrivateId, name: "管理层私密", isPrivate: true },
          ],
          documents: [
            mkDoc(docPublicId, "网协简介", { isPublic: true }),
            mkDoc(docMemberId, "全员手册"),
            mkDoc(docPrivateId, "主席团密件", { isPrivate: true }),
            mkDoc(docDeptOnlyId, "技术部内部"),
          ],
          aliases: [],
        };
      }

      if (fid === folderPrivateId) {
        return {
          folder: { id: folderPrivateId, name: "管理层私密", isPrivate: true },
          breadcrumb: [{ id: folderPrivateId, name: "管理层私密" }],
          folders: [],
          documents: [
            mkDoc(docInPrivateFolderId, "私密目录文档", {
              folderId: folderPrivateId,
            }),
          ],
          aliases: [],
        };
      }

      return {
        folder: { id: folderPublicId, name: "公开区", isPrivate: false },
        breadcrumb: [{ id: folderPublicId, name: "公开区" }],
        folders: [],
        documents: [],
        aliases: [],
      };
    }

    if (url.pathname === "/api/v1/tree/path") {
      return {
        breadcrumb:
          url.searchParams.get("documentId") === docInPrivateFolderId
            ? [{ id: folderPrivateId, name: "管理层私密" }]
            : [],
      };
    }

    if (url.pathname.endsWith("/access")) {
      const docId = url.pathname.split("/")[4] ?? "";
      const accessMap: Record<string, unknown> = {
        [docPublicId]: {
          custom: false,
          rules: [],
          isPublic: true,
          isPrivate: false,
          folderId: null,
        },
        [docMemberId]: {
          custom: false,
          rules: [],
          isPublic: false,
          isPrivate: false,
          folderId: null,
        },
        [docPrivateId]: {
          custom: false,
          rules: [],
          isPublic: false,
          isPrivate: true,
          folderId: null,
        },
        [docDeptOnlyId]: {
          custom: true,
          rules: [
            {
              principalType: "department",
              principalId: "techdept",
              permission: "read",
            },
          ],
          isPublic: false,
          isPrivate: false,
          folderId: null,
        },
        [docInPrivateFolderId]: {
          custom: false,
          rules: [],
          isPublic: false,
          isPrivate: false,
          folderId: folderPrivateId,
        },
      };

      return accessMap[docId] ?? accessMap[docPrivateId];
    }

    if (url.pathname.endsWith("/content") && method === "GET") {
      return {
        markdown: "# 正文\n测试内容",
        materialized: true,
        version: 1,
        headVersion: 1,
        stale: false,
      };
    }

    if (url.pathname.endsWith("/content/append") && method === "POST") {
      appendedCalls.push({
        docId: url.pathname.split("/")[4] ?? "",
        key: String(req.headers["idempotency-key"] ?? ""),
      });

      return { version: 2 };
    }

    if (url.pathname === "/api/v1/documents" && method === "POST") {
      const p = body as { title: string; folderId?: string; markdown?: string };

      createdDocs.push(p);
      sendJson(
        res,
        {
          document: mkDoc("01950000-0000-7000-8000-000000000999", p.title, {
            folderId: p.folderId ?? null,
          }),
        },
        201,
      );

      return;
    }

    if (url.pathname.startsWith("/api/v1/documents/") && method === "GET") {
      const docId = url.pathname.split("/")[4] ?? "";

      return {
        document: mkDoc(docId, "测试文档", {
          isPublic: docId === docPublicId,
          isPrivate: docId === docPrivateId,
        }),
      };
    }

    if (url.pathname.startsWith("/api/v1/documents/") && method === "DELETE") {
      deletedDocs.push(url.pathname.split("/")[4] ?? "");

      return { deleted: true, hard: false };
    }

    return undefined;
  }, t);

  const llm = await startLlmStub(
    () => chatReply({ brief: "- 讨论了 Bunko 迁移方案" }),
    t,
  );
  const { app } = await createTestBerryApp(
    {
      bunkoApiUrl: bunkoStub.url,
      bunkoApiKey: "bunko_app_test_token",
      bunkoPublicUrl: "https://docs.bitnp.net",
      bunkoWorkspaceSlug: "bitnp",
      mainBaseUrl: llm.v1Url,
    },
    {
      bunko: { autoRecordFolderId: "01950000-0000-7000-8000-000000000777" },
      groupDigest: { minMessages: 1, folderId: folderPublicId },
    },
    t,
  );
  const ids = new ModelIds();
  const guestCtx = makeToolContext(
    app,
    { chatKey: "group:1001", role: "guest", senderQQ: "5001" },
    ids,
  );
  const memberCtx = makeToolContext(
    app,
    {
      chatKey: "group:1001",
      role: "member",
      senderQQ: "6001",
      actorSubject: "sub-member",
    },
    ids,
  );
  const adminCtx = makeToolContext(
    app,
    {
      chatKey: "group:1001",
      role: "admin",
      senderQQ: "7001",
      actorSubject: "sub-admin",
    },
    ids,
  );

  // Non-admins only get bunko_read; admins get bunko_read + bunko_write.
  assert.deepEqual(
    resolveTools([bunkoReadTool, bunkoWriteTool], memberCtx).map((x) => x.name),
    ["bunko_read"],
  );
  assert.deepEqual(
    resolveTools([bunkoReadTool, bunkoWriteTool], adminCtx).map((x) => x.name),
    ["bunko_read", "bunko_write"],
  );

  // Guest sees only public docs & non-private folders.
  const extTree = (await bunkoReadTool
    .bind(guestCtx)
    .execute({ action: "list" })) as {
    folders: { id: string }[];
    documents: { id: string }[];
  };

  assert.deepEqual(
    extTree.folders.map((f) => f.id),
    [folderPublicId],
  );
  assert.deepEqual(
    extTree.documents.map((d) => d.id),
    [docPublicId],
  );
  await assert.rejects(
    () =>
      bunkoReadTool
        .bind(guestCtx)
        .execute({ action: "read", documentId: docMemberId }),
    /私密或受限文档/,
  );

  // Member sees public + all-member non-private doc; blocked from private, dept-only, private-folder, and writes.
  const memberTree = (await bunkoReadTool
    .bind(memberCtx)
    .execute({ action: "list" })) as { documents: { id: string }[] };

  assert.deepEqual(
    memberTree.documents.map((d) => d.id),
    [docPublicId, docMemberId],
  );
  for (const docId of [docPrivateId, docDeptOnlyId, docInPrivateFolderId]) {
    await assert.rejects(
      () =>
        bunkoReadTool
          .bind(memberCtx)
          .execute({ action: "read", documentId: docId }),
      /私密或受限文档/,
    );
  }

  await assert.rejects(
    () =>
      bunkoWriteTool
        .bind(memberCtx)
        .execute({ action: "create", title: "禁止新建" }),
    /仅管理员或网协管理层/,
  );

  // Admin can read private docs and create/append/soft-delete.
  const privRead = (await bunkoReadTool
    .bind(adminCtx)
    .execute({ action: "read", documentId: docPrivateId })) as {
    content: string;
    url: string;
  };

  assert.match(privRead.content, /测试内容/);
  assert.equal(
    privRead.url,
    `https://docs.bitnp.net/bitnp/doc/${docPrivateId}`,
  );

  await bunkoWriteTool.bind(adminCtx).execute({
    action: "create",
    title: "会议纪要",
    folderId: folderPublicId,
    markdown: "## 要点\n\n- 已迁移",
  });
  await bunkoWriteTool.bind(adminCtx).execute({
    action: "append",
    documentId: docMemberId,
    markdown: "- 补充一条",
  });
  await bunkoWriteTool
    .bind(adminCtx)
    .execute({ action: "delete", documentId: docMemberId });

  assert.equal(createdDocs[0]?.title, "会议纪要");
  assert.ok(appendedCalls[0]?.key.startsWith("berry:"));
  assert.deepEqual(deletedDocs, [docMemberId]);

  // Group digest publishes directly to Bunko folderId.
  await app.store.chats.upsert({
    kind: "group",
    chatId: "8888",
    title: "核心技术群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await captureText(app, {
    kind: "group",
    chatId: "8888",
    id: "m-digest-1",
    userId: "7001",
    senderName: "管理层",
    text: "周报和群聊摘要都迁到 Bunko 了",
    sentAt: Date.now() - 10_000,
  });

  await app.scheduler.enqueueDigestNow("8888", 24);
  await app.worker.drainOnce();
  await waitUntil(() =>
    createdDocs.some(
      (d) =>
        d.folderId === folderPublicId &&
        d.title.includes("核心技术群 讨论摘要") &&
        (d.markdown ?? "").includes("Bunko 迁移方案"),
    ),
  );
});

test("ShortLinkClient, proactive DM userRef resolution, and qqGroupRole vs Keycloak role separation", async (t) => {
  // 1) ShortLinkClient protocol, cache, validation, and guest access.
  let shortRequests = 0;
  let shortMode: "ok" | "bad_origin" | "error" = "ok";
  const shortStub = await startStubServer((req, res, bodyText) => {
    shortRequests++;
    if (shortMode === "error") {
      res.statusCode = 503;
      res.end("down");

      return;
    }

    assert.equal(req.method, "POST");
    assert.equal(req.url, "/create");
    assert.equal(req.headers.origin, shortStub.url);
    assert.ok(new URLSearchParams(bodyText).get("url")?.startsWith("https://"));
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      shortMode === "bad_origin"
        ? `<input id="short-url" value="https://evil.example/abc123" readonly />`
        : `<input value='${shortStub.url}/b1tnp9' id='short-url' readonly />`,
    );
  }, t);

  const targetUserId = "888777666";
  const expectedRef = new ModelIds().userRef(targetUserId);
  const sentPrivateTargets: number[] = [];
  let memberListCalls = 0;
  const capturedPayloads: {
    chat?: { botQqGroupRole?: string };
    speaker?: { role?: string; qqGroupRole?: string; qqGroupTitle?: string };
  }[] = [];

  const kc = await startKeycloakStub(
    [
      {
        id: "sub-kat",
        username: "kat",
        firstName: "王凯诺",
        qq: targetUserId,
        roles: ["permission-techsvc-access"],
      },
    ],
    t,
  );
  const gw = await startGatewayStub(
    {
      get_friend_list: () => ({ status: "ok", retcode: 0, data: [] }),
      get_group_list: () => ({
        status: "ok",
        retcode: 0,
        data: [{ group_id: 90_001, group_name: "网协大群" }],
      }),
      get_group_member_list: (body) => {
        if (body.group_id === 88_888) {
          memberListCalls++;

          return {
            status: "ok",
            retcode: 0,
            data: [
              { user_id: 999_999, nickname: "树莓娘", role: "admin" },
              {
                user_id: 40_001,
                nickname: "李周任",
                card: "22-记联-李周任",
                role: "member",
                title: "老前辈",
              },
              { user_id: 30_001, nickname: "群主大人", role: "owner" },
            ],
          };
        }

        return {
          status: "ok",
          retcode: 0,
          data: [{ user_id: 555_444_333, nickname: "只加群不加好友的同学" }],
        };
      },
      send_private_msg_async: (body) => {
        sentPrivateTargets.push(Number(body.user_id));

        return { status: "ok", retcode: 0, data: { message_id: "dm-ok-1" } };
      },
    },
    t,
  );
  const llm = await startLlmStub((req) => {
    const lastUser = String(
      req.messages.findLast((m) => m.role === "user")?.content ?? "",
    );
    const jsonStart = lastUser.indexOf("{");

    if (jsonStart !== -1) {
      const parsed = JSON.parse(lastUser.slice(jsonStart)) as {
        chat?: { kind?: string; botQqGroupRole?: string };
        speaker?: {
          role?: string;
          qqGroupRole?: string;
          qqGroupTitle?: string;
        };
      };

      if (parsed.chat?.kind === "private") {
        return chatReply({
          units: [
            {
              kind: "qq_reply",
              text: "主动私聊测试",
              targetRef: expectedRef,
            },
          ],
        });
      }

      capturedPayloads.push(parsed);
    }

    return chatReply({ units: [] });
  }, t);

  const { app } = await createTestBerryApp(
    {
      shortlinkOrigin: shortStub.url,
      gatewayUrl: gw.url,
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      ...kc.env,
    },
    { bot: { botQQ: "999999" }, policy: { adminQQs: ["10001", "40001"] } },
    t,
  );
  const ids = new ModelIds();
  const guestCtx = makeToolContext(
    app,
    { chatKey: "group:1001", role: "guest", senderQQ: "5001" },
    ids,
  );
  const memberCtx = makeToolContext(
    app,
    {
      chatKey: "group:90001",
      role: "member",
      senderQQ: "20002",
      actorSubject: "sub-member",
    },
    ids,
  );
  const adminCtx = makeToolContext(
    app,
    {
      chatKey: "private:10001",
      role: "admin",
      senderQQ: "10001",
      actorSubject: "sub-admin",
    },
    ids,
  );

  // Shortlink checks.
  assert.deepEqual(
    resolveTools([shortenUrlTool], guestCtx).map((x) => x.name),
    ["shorten_url"],
  );
  const longUrl =
    "https://docs.bit-staging.bitnp.net/bitnp/doc/01a1fd0b-4ba6-727a-a903-37abe65ec987";
  const firstShort = (await shortenUrlTool
    .bind(guestCtx)
    .execute({ url: longUrl })) as { shortUrl: string };

  assert.equal(firstShort.shortUrl, `${shortStub.url}/b1tnp9`);
  assert.equal(
    await app.shortlink.shortenOrFallback(longUrl),
    `${shortStub.url}/b1tnp9`,
  );
  assert.equal(
    await app.shortlink.shortenOrFallback(`${shortStub.url}/b1tnp9`),
    `${shortStub.url}/b1tnp9`,
  );
  assert.equal(shortRequests, 1);

  shortMode = "bad_origin";
  const otherUrl = `${longUrl}x`;

  await assert.rejects(
    () => app.shortlink.shorten(otherUrl),
    /未返回有效的短链接/,
  );
  shortMode = "error";
  assert.equal(await app.shortlink.shortenOrFallback(otherUrl), otherUrl);

  // 2) Proactive DM lookup across Keycloak + groups & pre-registered recent senders.
  await assert.rejects(
    () =>
      qqDirectoryTool
        .bind(memberCtx)
        .execute({ scope: "users", query: "王凯诺" }),
    /仅管理员或网协管理层可跨来源检索联系人/,
  );
  const kcRes = (await qqDirectoryTool
    .bind(adminCtx)
    .execute({ scope: "users", query: "王凯诺" })) as {
    items: { userRef: string; sources: string[] }[];
  };

  assert.equal(kcRes.items[0]?.userRef, expectedRef);
  assert.deepEqual(kcRes.items[0]?.sources, ["keycloak"]);

  const gmRes = (await qqDirectoryTool
    .bind(adminCtx)
    .execute({ scope: "users", query: "只加群不加好友" })) as {
    items: { userRef: string; sharedGroups?: string[] }[];
  };

  assert.equal(
    ids.resolveTargetChatKey(gmRes.items[0]!.userRef),
    "private:555444333",
  );
  assert.deepEqual(gmRes.items[0]?.sharedGroups, ["网协大群"]);

  const guildMatch = (await guildReadTool
    .bind(adminCtx)
    .execute({ action: "resolve_member", query: "王凯诺" })) as {
    matches: { userRef: string | null }[];
  };

  assert.equal(guildMatch.matches[0]?.userRef, expectedRef);

  await app.store.chats.upsert({
    kind: "group",
    chatId: "90001",
    title: "网协大群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  await captureText(app, {
    kind: "group",
    chatId: "90001",
    id: "m-group-only-sender",
    userId: targetUserId,
    senderName: "Kat",
    text: "群里发过言",
  });
  const dmReq = await captureText(app, {
    kind: "private",
    chatId: "10001",
    id: "m-admin-dm-req",
    userId: "10001",
    senderName: "管理员",
    text: "给 Kat 主动发个私聊",
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:10001",
    kind: "private",
    chatId: "10001",
    triggerMessageIds: [dmReq.message.id],
    senderId: "10001",
    senderName: "管理员",
  });
  assert.deepEqual(sentPrivateTargets, [Number(targetUserId)]);

  // 3) qqGroupRole vs Keycloak role separation + member cache reuse.
  await app.store.chats.upsert({
    kind: "group",
    chatId: "88888",
    title: "网协大群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const roleMsg1 = await captureText(app, {
    kind: "group",
    chatId: "88888",
    id: "m-qq-role-1",
    userId: "40001",
    senderName: "22-记联-李周任",
    text: "我是不是群管理？",
    mentionedBot: true,
  });
  const roleMsg2 = await captureText(app, {
    kind: "group",
    chatId: "88888",
    id: "m-qq-role-2",
    userId: "30001",
    senderName: "群主大人",
    text: "那我呢？",
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:88888",
    kind: "group",
    chatId: "88888",
    triggerMessageIds: [roleMsg1.message.id],
    senderId: "40001",
    senderName: "22-记联-李周任",
  });
  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:88888",
    kind: "group",
    chatId: "88888",
    triggerMessageIds: [roleMsg2.message.id],
    senderId: "30001",
    senderName: "群主大人",
  });

  assert.equal(memberListCalls, 1);
  assert.equal(capturedPayloads[0]?.chat?.botQqGroupRole, "admin");
  assert.equal(capturedPayloads[0]?.speaker?.role, "admin");
  assert.equal(capturedPayloads[0]?.speaker?.qqGroupRole, "member");
  assert.equal(capturedPayloads[0]?.speaker?.qqGroupTitle, "老前辈");
  assert.equal(capturedPayloads[1]?.speaker?.role, "guest");
  assert.equal(capturedPayloads[1]?.speaker?.qqGroupRole, "owner");
});

test("Bunko mention notifications resume from cursor, ignore malformed/duplicate events, and do NOT advance cursor on delivery failure", async (t) => {
  const cursorKey = "bunko_mention_event_cursor";
  const requests: { url: string; auth: string; lastEventId: string }[] = [];
  const sentDms: { userId: number; text: string }[] = [];
  let failDelivery = true;

  const kc = await startKeycloakStub(
    [
      {
        id: "keycloak-member",
        username: "member",
        firstName: "成员",
        qq: "123456",
      },
    ],
    t,
  );
  const gw = await startGatewayStub(
    {
      send_private_msg_async: (body) => {
        if (failDelivery) {
          return {
            status: "failed",
            retcode: 1200,
            message: "temporary gateway error",
          };
        }

        const segs = (body.message ?? []) as { data?: { text?: string } }[];

        sentDms.push({
          userId: Number(body.user_id),
          text: segs
            .map((s) => s.data?.text ?? "")
            .join("")
            .trim(),
        });

        return {
          status: "ok",
          retcode: 0,
          data: { message_id: `dm-${sentDms.length}` },
        };
      },
    },
    t,
  );

  const frame = (
    id: number,
    notificationId: string,
    recipientSubject = "keycloak-member",
  ) =>
    `id: ${id}\nevent: mention.requested\ndata: ${JSON.stringify({
      id,
      notificationId,
      recipientSubject,
      documentId: "doc-id",
      documentTitle: "值班表",
      senderName: "编辑者",
    })}\n\n`;

  const streamStub = await startStubServer((req, res) => {
    requests.push({
      url: req.url ?? "",
      auth: req.headers.authorization ?? "",
      lastEventId: String(req.headers["last-event-id"] ?? ""),
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("event: heartbeat\ndata: {}\n\n");
    res.write("event: mention.requested\ndata: {invalid-json\n\n");
    res.write(frame(41, "old-event"));
    res.write(frame(42, "unbound-event", "unbound-member"));
    res.write(frame(43, "new-event"));
    res.end(frame(43, "new-event"));
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      ...kc.env,
      bunkoApiUrl: streamStub.url,
      bunkoPublicUrl: "https://docs.example.com",
      bunkoWorkspaceSlug: "bitnp",
      bunkoNotificationToken: "bunko_notify_test",
    },
    {},
    t,
  );

  await app.store.cursors.set(cursorKey, "41");
  app.bunkoMentions.start();

  // REGRESSION (Codex #13): Event #42 (unbound) advances cursor to 42,
  // while event #43 fails delivery -> cursor MUST remain at 42 (NOT 43!).
  await waitUntil(async () => {
    const failedDeliveries = (await app.store.deliveries.list()).filter(
      (d) => d.status === "failed",
    );

    return failedDeliveries.length > 0;
  }, 3000);
  assert.equal(await app.store.cursors.get(cursorKey), "42");
  assert.equal(sentDms.length, 0);

  // Once gateway recovers, SSE reconnect replays from after=42 and advances cursor to 43.
  failDelivery = false;
  await waitUntil(
    async () => (await app.store.cursors.get(cursorKey)) === "43",
    5000,
  );
  await app.bunkoMentions.stop();

  assert.deepEqual(requests[0], {
    url: "/api/v1/internal/mention-notifications/stream?after=41",
    auth: "Bearer bunko_notify_test",
    lastEventId: "41",
  });
  assert.ok(requests.some((r) => r.lastEventId === "42"));
  assert.deepEqual(sentDms, [
    {
      userId: 123_456,
      text: "编辑者 在《值班表》中提及了你。\nhttps://docs.example.com/bitnp/doc/doc-id",
    },
  ]);
});
