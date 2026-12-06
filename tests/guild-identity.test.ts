import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import test from "node:test";

import { ModelIds } from "../src/agent/model-ids.ts";
import { guildReadTool } from "../src/tools/guild.ts";
import {
  captureText,
  chatReply,
  chatToolCalls,
  createAdminClient,
  createTestBerryApp,
  makeToolContext,
  sendJson,
  startBunkoStub,
  startGatewayStub,
  startGuildStub,
  startKeycloakStub,
  startLlmStub,
  waitUntil,
} from "./helpers.ts";

const startDefaultKeycloak = (t: TestContext) =>
  startKeycloakStub(
    [
      {
        id: "sub-wrz",
        username: "wrz",
        firstName: "王润哲",
        qq: "11111",
        roles: [
          "permission-management-access",
          "permission-techdept-admin",
          "permission-techdept-access",
          "position-techdept-head",
        ],
      },
      {
        id: "sub-guicao",
        username: "guicao",
        firstName: "硅草",
        qq: "22222",
        roles: ["permission-techdept-access"],
      },
      {
        id: "sub-wrz-old",
        username: "wrz_old",
        firstName: "旧账号",
        enabled: false,
        qq: "11111",
      },
      {
        id: "sub-dup-1",
        username: "dup1",
        firstName: "重号甲",
        qq: "33333",
        roles: ["permission-techdept-access"],
      },
      {
        id: "sub-dup-2",
        username: "dup2",
        firstName: "重号乙",
        qq: "33333",
        roles: ["permission-techdept-access"],
      },
    ],
    t,
  );

test("Keycloak QQ lookup, unbound rejection, and natural-language guild_write(create_node) via direct main tools", async (t) => {
  const kc = await startDefaultKeycloak(t);
  const guildStub = await startGuildStub(({ url, method, res, body }) => {
    if (url.pathname === "/api/internal/nodes" && method === "GET") {
      return [
        {
          id: 10,
          parentId: null,
          title: "树莓娘 Agent",
          dueAt: null,
          completedAt: null,
          tags: ["AI Native"],
          sortOrder: 0,
          childCount: 1,
          commentCount: 0,
          myRelation: "leader",
          updatedAt: "2026-11-18T00:00:00Z",
        },
      ];
    }

    if (url.pathname === "/api/internal/nodes" && method === "POST") {
      const p = body as { parentId: number | null; title: string };

      sendJson(
        res,
        {
          id: 42,
          parentId: p.parentId,
          title: p.title,
          description: "",
          dueAt: null,
          completedAt: null,
          tags: [],
          sortOrder: 0,
          createdBySubject: "sub-wrz",
          breadcrumb: [{ id: 10, title: "树莓娘 Agent" }],
          directLeaders: [{ subject: "sub-guicao", userName: "硅草" }],
          directMembers: [],
          children: [],
        },
        201,
      );

      return;
    }

    return undefined;
  }, t);

  const llm = await startLlmStub((req) => {
    const lastUserIdx = req.messages.findLastIndex((m) => m.role === "user");
    const turnToolMsgs = req.messages
      .slice(lastUserIdx + 1)
      .filter((m) => m.role === "tool");
    const last = req.messages.at(-1);

    if (last?.role === "user") {
      const raw = String(last.content ?? "");
      const payload = JSON.parse(raw.slice(raw.indexOf("{"))) as {
        speaker?: { displayName?: string };
      };

      if (payload.speaker?.displayName === "路人") {
        return chatToolCalls([
          {
            id: "call-unbound",
            name: "guild_write",
            args: { action: "create_node", title: "非法节点" },
          },
        ]);
      }

      return chatToolCalls([
        {
          id: "call-1",
          name: "guild_read",
          args: { action: "search", query: "树莓娘" },
        },
        {
          id: "call-2",
          name: "guild_read",
          args: { action: "resolve_member", query: "硅草" },
        },
      ]);
    }

    if (turnToolMsgs.length === 1) {
      const out = String(turnToolMsgs[0]?.content ?? "");

      return chatReply({
        units: [
          {
            kind: "qq_reply",
            text: out.includes("尚未在网协通行证绑定") ? "请先绑定 QQ" : "ok",
          },
        ],
      });
    }

    if (turnToolMsgs.length === 2) {
      return chatToolCalls([
        {
          id: "call-3",
          name: "guild_write",
          args: {
            action: "create_node",
            parentId: 10,
            title: "接入监控告警",
            leaderSubjects: ["sub-guicao"],
          },
        },
      ]);
    }

    return chatReply({
      units: [
        {
          kind: "qq_reply",
          text: "已创建节点「接入监控告警」：https://guild.bitnp.net/nodes/42",
        },
      ],
    });
  }, t);

  const { app } = await createTestBerryApp(
    {
      ...kc.env,
      guildApiUrl: guildStub.url,
      guildInternalToken: "guild-internal-sec",
      guildPublicUrl: "https://guild.bitnp.net",
      mainBaseUrl: llm.v1Url,
    },
    {},
    t,
  );

  // Unbound QQ 88888 cannot hit Guild internal API.
  const unboundMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "m-unbound",
    userId: "88888",
    senderName: "路人",
    text: "帮我建个节点",
    mentionedBot: true,
  });
  const resUnbound = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [unboundMsg.message.id],
    senderId: "88888",
    senderName: "路人",
  });

  assert.deepEqual(resUnbound.units, [
    { kind: "qq_reply", text: "请先绑定 QQ" },
  ]);
  assert.equal(guildStub.requests.length, 0);

  // Bound QQ 11111 creates node impersonating sub-wrz with audit log.
  const boundMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "m-bound",
    userId: "11111",
    senderName: "王润哲",
    text: "在树莓娘下面建个接入监控告警，给硅草负责",
    mentionedBot: true,
  });
  const resBound = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [boundMsg.message.id],
    senderId: "11111",
    senderName: "王润哲",
  });

  assert.equal(resBound.units.length, 1);
  assert.equal(guildStub.requests.length, 2);
  assert.equal(guildStub.requests[1]!.method, "POST");
  assert.equal(guildStub.requests[1]!.auth, "Bearer guild-internal-sec");
  assert.equal(guildStub.requests[1]!.actor, "sub-wrz");
  assert.deepEqual(guildStub.requests[1]!.body, {
    parentId: 10,
    title: "接入监控告警",
    description: "",
    dueAt: null,
    tags: [],
    leaderSubjects: ["sub-guicao"],
    memberSubjects: [],
  });

  const audits = await app.store.guildAudit.list();

  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.actorSubject, "sub-wrz");
  assert.equal(audits[0]!.nodeId, 42);
  assert.equal(audits[0]!.error, null);
});

test("GuildAutomationRunner consumes SSE events, due-nodes, activity-summary, and idempotent Bunko weekly report", async (t) => {
  interface StubGuildEvent {
    id: number;
    kind: string;
    nodeId: number | null;
    actorSubject: string;
    payload: Record<string, unknown>;
    createdAt: string;
  }

  const eventsList: StubGuildEvent[] = [
    {
      id: 1,
      kind: "node.created",
      nodeId: 10,
      actorSubject: "sub-wrz",
      payload: { title: "Historical Seed Node" },
      createdAt: "2026-11-18T09:00:00Z",
    },
  ];
  const sseClients = new Set<ServerResponse>();
  const sentDms: { userId: number; text: string }[] = [];

  t.after(() => {
    for (const c of sseClients) {
      c.end();
    }

    sseClients.clear();
  });

  function pushSseEvent(ev: StubGuildEvent) {
    eventsList.push(ev);
    const frame = `id: ${ev.id}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`;

    for (const c of sseClients) {
      c.write(frame);
    }
  }

  const kc = await startDefaultKeycloak(t);
  const gw = await startGatewayStub(
    {
      send_private_msg_async: (body) => {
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
  const llm = await startLlmStub(
    () => chatReply("## 核心进展\n\n- 完成接口鉴权改造与告警联调。"),
    t,
  );

  const guildStub = await startGuildStub(({ req, res, url }) => {
    assert.equal(req.headers.authorization, "Bearer guild-internal-sec");
    assert.equal(req.headers["x-act-as-subject"], undefined);

    if (url.pathname === "/api/internal/events") {
      const after = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
      const filtered = eventsList.filter((e) => e.id > after);
      const items = filtered.slice(0, limit);

      return {
        items,
        hasMore: filtered.length > limit,
        nextAfter: items.at(-1)?.id ?? after,
        latestId: eventsList.at(-1)?.id ?? 0,
        serverTime: "2026-11-18T10:00:00Z",
      };
    }

    if (url.pathname === "/api/internal/events/stream") {
      const after =
        Number.parseInt(
          url.searchParams.get("after") ??
            String(req.headers["last-event-id"] ?? "0"),
          10,
        ) || 0;

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      });
      res.write(": connected\n\n");
      for (const ev of eventsList) {
        if (ev.id > after) {
          res.write(
            `id: ${ev.id}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`,
          );
        }
      }

      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));

      return;
    }

    if (url.pathname === "/api/internal/due-nodes") {
      const since = url.searchParams.get("since");

      if (!since) {
        return { items: [], serverTime: "2026-11-18T10:00:00Z" };
      }

      assert.equal(since, "2026-11-18T10:00:00Z");
      assert.equal(url.searchParams.get("advanceHours"), "24");

      return {
        items: [
          {
            id: 88,
            parentId: null,
            title: "完善告警规则",
            dueAt: "2026-11-19T08:00:00Z",
            leaders: ["sub-guicao"],
            members: [],
            overdue: false,
          },
        ],
        serverTime: "2026-11-18T10:15:00Z",
      };
    }

    if (url.pathname === "/api/internal/activity-summary") {
      const start = url.searchParams.get("start") ?? "";

      return {
        start,
        end: url.searchParams.get("end") ?? "",
        snapshotAt: "2026-11-18T10:20:00Z",
        createdCount: 2,
        completedCount: 1,
        commentCount: 1,
        openCount: 3,
        overdueCount: 1,
        createdNodes: [
          {
            id: 88,
            parentId: null,
            title: "完善告警规则",
            dueAt: "2026-11-19T08:00:00Z",
            completedAt: null,
            createdAt: start,
          },
        ],
        completedNodes: [],
        recentComments: [],
        overdueNodes: [],
      };
    }

    return undefined;
  }, t);

  const bunkoCreates: {
    title: string;
    folderId?: string;
    markdown?: string;
    auth?: string;
  }[] = [];
  const bunkoAppends: { docId: string; idempotencyKey?: string }[] = [];
  let createdWeeklyId = "";
  let createdWeeklyTitle = "";

  const bunkoStub = await startBunkoStub(({ url, method, req, res, body }) => {
    if (url.pathname === "/api/v1/documents" && method === "POST") {
      const p = body as { title: string; folderId?: string; markdown?: string };

      bunkoCreates.push({ ...p, auth: req.headers.authorization });
      if (createdWeeklyId && p.title === createdWeeklyTitle) {
        sendJson(res, { code: "name_taken", message: "文档已存在" }, 409);

        return;
      }

      createdWeeklyId = "01950000-0000-7000-8000-000000000001";
      createdWeeklyTitle = p.title;
      sendJson(
        res,
        {
          document: {
            id: createdWeeklyId,
            title: p.title,
            folderId: p.folderId ?? null,
            isPublic: false,
            isPrivate: false,
            version: 1,
            updatedAt: "2026-11-21T00:00:00Z",
          },
        },
        201,
      );

      return;
    }

    if (url.pathname === "/api/v1/tree" && method === "GET") {
      return {
        folder: {
          id: "01950000-0000-7000-8000-000000000099",
          name: "公会周报",
          isPrivate: false,
        },
        breadcrumb: [],
        folders: [],
        documents: createdWeeklyId
          ? [
              {
                id: createdWeeklyId,
                title: createdWeeklyTitle,
                folderId: "01950000-0000-7000-8000-000000000099",
                isPublic: false,
                isPrivate: false,
                version: 1,
                updatedAt: "2026-11-21T00:00:00Z",
              },
            ]
          : [],
        aliases: [],
      };
    }

    if (
      url.pathname === `/api/v1/documents/${createdWeeklyId}/content/append` &&
      method === "POST"
    ) {
      bunkoAppends.push({
        docId: createdWeeklyId,
        idempotencyKey: req.headers["idempotency-key"] as string | undefined,
      });

      return { version: 2 };
    }

    return undefined;
  }, t);

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      ...kc.env,
      guildApiUrl: guildStub.url,
      guildInternalToken: "guild-internal-sec",
      guildPublicUrl: "https://guild.bitnp.net",
      bunkoApiUrl: bunkoStub.url,
      bunkoApiKey: "bunko_app_test_secret_key",
      bunkoPublicUrl: "https://docs.bitnp.net",
      bunkoWorkspaceSlug: "bitnp",
      mainBaseUrl: llm.v1Url,
    },
    {},
    t,
  );

  app.guildAutomation.start();
  assert.equal(app.guildAutomation.streamConnected, false);

  await app.updateSettings({
    ...app.settings,
    guildAutomation: {
      enabled: true,
      pollSeconds: 60,
      dueReminderEnabled: true,
      dueAdvanceHours: 24,
      assignmentsEnabled: true,
      weeklyReportEnabled: true,
      weeklySchedule: { kind: "weekly", weekdays: ["mon"], time: "09:00" },
      weeklyFolderId: "01950000-0000-7000-8000-000000000099",
    },
  });

  await waitUntil(async () => {
    const cursor = await app.store.cursors.get("guild_event_cursor");

    return app.guildAutomation.streamConnected && cursor === "1";
  });

  // Self-assignment advances cursor without DM; assigning another member sends DM.
  pushSseEvent({
    id: 2,
    kind: "member.assigned",
    nodeId: 90,
    actorSubject: "sub-wrz",
    payload: {
      subject: "sub-wrz",
      role: "leader",
      nodeTitle: "部署流水线",
      onCreate: true,
    },
    createdAt: "2026-11-18T10:01:00Z",
  });
  await waitUntil(
    async () => (await app.store.cursors.get("guild_event_cursor")) === "2",
  );
  assert.equal(sentDms.length, 0);

  pushSseEvent({
    id: 3,
    kind: "member.assigned",
    nodeId: 90,
    actorSubject: "sub-wrz",
    payload: {
      subject: "sub-guicao",
      role: "leader",
      nodeTitle: "部署流水线",
      onCreate: true,
    },
    createdAt: "2026-11-18T10:02:00Z",
  });
  await waitUntil(
    async () =>
      (await app.store.cursors.get("guild_event_cursor")) === "3" &&
      sentDms.length === 1,
  );
  assert.equal(sentDms[0]!.userId, 22_222);
  assert.match(
    sentDms[0]!.text,
    /王润哲 已将你指定为公会任务的负责人：部署流水线/,
  );
  assert.match(sentDms[0]!.text, /https:\/\/guild\.bitnp\.net\/nodes\/90/);

  // Catch-up polling does not replay streamed events.
  assert.equal((await app.guildAutomation.runAssignments()).notified, 0);

  // Due reminders seed on first run and notify leaders on subsequent run.
  assert.equal((await app.guildAutomation.runDueReminders()).notified, 0);
  assert.equal((await app.guildAutomation.runDueReminders()).notified, 1);
  assert.equal(sentDms[1]!.userId, 22_222);
  assert.match(sentDms[1]!.text, /完善告警规则/);

  // Weekly report publishes to Bunko and appends idempotently on 409 re-run.
  const report = await app.guildAutomation.runWeeklyReport();

  assert.equal(report.created, true);
  assert.equal(
    report.url,
    `https://docs.bitnp.net/bitnp/doc/${createdWeeklyId}`,
  );
  assert.equal(bunkoCreates[0]?.auth, "Bearer bunko_app_test_secret_key");
  assert.match(bunkoCreates[0]?.markdown ?? "", /周内新增：2/);
  assert.match(bunkoCreates[0]?.markdown ?? "", /完成接口鉴权改造与告警联调/);

  const rerun = await app.guildAutomation.runWeeklyReport();

  assert.equal(rerun.created, false);
  assert.equal(bunkoAppends.length, 1);
  assert.ok(bunkoAppends[0]?.idempotencyKey?.startsWith("guild-weekly:"));
});

test("Duplicate QQ bindings are rejected and guild_write(replace_members) updates node members with audit", async (t) => {
  const kc = await startDefaultKeycloak(t);
  const guildStub = await startGuildStub(({ url, method, body }) => {
    if (url.pathname === "/api/internal/nodes/42/members" && method === "PUT") {
      const p = body as { leaders: string[]; members: string[] };

      return {
        id: 42,
        parentId: 10,
        title: "接入监控告警",
        description: "",
        dueAt: null,
        completedAt: null,
        tags: [],
        sortOrder: 0,
        childCount: 0,
        commentCount: 0,
        myRelation: "leader",
        updatedAt: "2026-11-21T00:00:00Z",
        createdBySubject: "sub-wrz",
        breadcrumb: [{ id: 10, title: "树莓娘 Agent" }],
        directLeaders: p.leaders.map((s) => ({ subject: s, userName: s })),
        directMembers: p.members.map((s) => ({ subject: s, userName: s })),
        permissions: {
          canEdit: true,
          canDelete: true,
          canComment: true,
          canManageMembers: true,
          canAddChild: true,
        },
        children: [],
      };
    }

    return undefined;
  }, t);

  const llm = await startLlmStub((req) => {
    const last = req.messages.at(-1);

    if (last?.role === "tool") {
      const out = String(last.content ?? "");

      return chatReply({
        units: [
          {
            kind: "qq_reply",
            text: out.includes("尚未在网协通行证绑定")
              ? "账号映射异常，请先检查绑定"
              : "已调整节点 #42 人员：https://guild.bitnp.net/nodes/42",
          },
        ],
      });
    }

    return chatToolCalls([
      {
        id: "call-replace-members",
        name: "guild_write",
        args: {
          action: "replace_members",
          nodeId: 42,
          leaderSubjects: ["sub-wrz"],
          memberSubjects: ["sub-guicao"],
        },
      },
    ]);
  }, t);

  const { app } = await createTestBerryApp(
    {
      ...kc.env,
      guildApiUrl: guildStub.url,
      guildInternalToken: "guild-internal-sec",
      guildPublicUrl: "https://guild.bitnp.net",
      mainBaseUrl: llm.v1Url,
    },
    {},
    t,
  );

  // Disabled account sharing QQ 11111 must not block active sub-wrz.
  assert.equal((await app.directory.byQQ("11111"))?.subject, "sub-wrz");

  // Warming bySubject for one duplicate owner must not poison byQQ for 33333.
  assert.equal(
    (await app.directory.bySubject("sub-dup-1"))?.subject,
    "sub-dup-1",
  );
  assert.equal(await app.directory.byQQ("33333"), null);

  // Two enabled accounts sharing QQ 33333 are refused on Guild proxy operations.
  const dupMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "m-dup",
    userId: "33333",
    senderName: "重号成员",
    text: "帮我改节点人员",
    mentionedBot: true,
  });
  const resDup = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [dupMsg.message.id],
    senderId: "33333",
    senderName: "重号成员",
  });

  assert.deepEqual(resDup.units, [
    { kind: "qq_reply", text: "账号映射异常，请先检查绑定" },
  ]);
  assert.equal(guildStub.requests.length, 0);

  // Valid unique account invokes PUT /api/internal/nodes/42/members with audit.
  const validMsg = await captureText(app, {
    kind: "group",
    chatId: "100",
    id: "m-replace-members",
    userId: "11111",
    senderName: "王润哲",
    text: "把节点 42 改成我负责、硅草参与",
    mentionedBot: true,
  });
  const resValid = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:100",
    kind: "group",
    chatId: "100",
    triggerMessageIds: [validMsg.message.id],
    senderId: "11111",
    senderName: "王润哲",
  });

  assert.deepEqual(resValid.units, [
    {
      kind: "qq_reply",
      text: "已调整节点 #42 人员：https://guild.bitnp.net/nodes/42",
    },
  ]);
  assert.equal(guildStub.requests.length, 1);
  assert.equal(guildStub.requests[0]!.method, "PUT");
  assert.equal(guildStub.requests[0]!.path, "/api/internal/nodes/42/members");
  assert.equal(guildStub.requests[0]!.actor, "sub-wrz");
  assert.deepEqual(guildStub.requests[0]!.body, {
    leaders: ["sub-wrz"],
    members: ["sub-guicao"],
  });

  const audits = await app.store.guildAudit.list();

  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.action, "replace_members");
  assert.equal(audits[0]!.nodeId, 42);
  assert.equal(audits[0]!.targetTitle, "接入监控告警");
});

test("GuildInternalClient.listNodeTree (>30 nodes), /api/admin/guild/trigger dedupe, and guild_read(resolve_member) fresh cache bypass", async (t) => {
  const flatNodes = [
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      parentId: null,
      title: `根项目 ${idx + 1}`,
      dueAt: null,
      completedAt: idx === 1 ? "2026-11-10T00:00:00Z" : null,
      tags: ["项目"],
      sortOrder: idx,
      childCount: idx < 5 ? 6 : 0,
      commentCount: 0,
      myRelation: null,
      updatedAt: "2026-11-20T00:00:00Z",
    })),
    ...Array.from({ length: 30 }, (_, idx) => ({
      id: 100 + idx,
      parentId: (idx % 5) + 1,
      title: `子任务 ${idx + 1}`,
      dueAt: null,
      completedAt: null,
      tags: [],
      sortOrder: idx,
      childCount: 0,
      commentCount: 0,
      myRelation: null,
      updatedAt: "2026-11-20T00:00:00Z",
    })),
  ];

  let admittedInKeycloak = false;
  let failRoleLookup = false;
  const kc = await startKeycloakStub(
    () => [
      {
        id: "sub-lax",
        username: "jkl857",
        firstName: "刘安轩",
        qq: "88888",
        roles: admittedInKeycloak
          ? ["permission-techdept-access", "position-techdept-member"]
          : [],
        groups: admittedInKeycloak
          ? [{ id: "grp-1", name: "2026 技术部", path: "/2026 技术部" }]
          : [],
      },
    ],
    t,
    {
      onRoleLookup: (_u, res) => {
        if (failRoleLookup) {
          sendJson(res, { error: "boom" }, 500);
        }

        return undefined;
      },
    },
  );
  const guildStub = await startGuildStub(
    ({ url }) =>
      url.pathname === "/api/internal/nodes" ? flatNodes : undefined,
    t,
  );

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      guildApiUrl: guildStub.url,
      guildInternalToken: "guild-sec",
      guildPublicUrl: "https://home.bitnp.net",
      ...kc.env,
    },
    {},
    t,
  );

  // 1) listNodeTree + searchNodes return all 40 nodes.
  const tree = await app.guild.listNodeTree("sub-admin");

  assert.equal(tree.totalNodes, 40);
  assert.equal(tree.rootCount, 10);
  assert.equal(tree.roots[0]!.children.length, 6);
  assert.equal(tree.roots[1]!.completed, true);
  assert.equal((await app.guild.searchNodes("sub-admin", "")).length, 40);

  // 2) Admin trigger enqueues deduplicated background job immediately.
  const admin = await createAdminClient(app);
  const firstTrigger = await admin.post<{
    queued: boolean;
    alreadyActive: boolean;
    jobId: number;
    state: string;
  }>("/api/admin/guild/trigger/weekly");

  assert.equal(firstTrigger.queued, true);
  assert.equal(firstTrigger.alreadyActive, false);
  assert.equal(firstTrigger.state, "pending");

  const dupTrigger = await admin.post<{
    alreadyActive: boolean;
    jobId: number;
  }>("/api/admin/guild/trigger/weekly");

  assert.equal(dupTrigger.alreadyActive, true);
  assert.equal(dupTrigger.jobId, firstTrigger.jobId);

  // 3) guild_read(resolve_member, fresh: true) bypasses stale Keycloak cache and rejects role API 500s.
  const before = await app.directory.byQQ("88888");

  assert.equal(before?.permissions.admitted, false);
  admittedInKeycloak = true;

  const ids = new ModelIds();
  const userRef = ids.userRef("88888");
  const resolved = (await guildReadTool
    .bind(
      makeToolContext(
        app,
        {
          chatKey: "private:11111",
          role: "admin",
          actorSubject: "sub-admin",
          multiSpeaker: false,
        },
        ids,
      ),
    )
    .execute({ action: "resolve_member", userRef, fresh: true })) as {
    matches: {
      admitted: boolean;
      departments: string[];
      groups?: string[];
      positions: string[];
    }[];
  };

  assert.equal(resolved.matches[0]?.admitted, true);
  assert.deepEqual(resolved.matches[0]?.departments, ["技术部"]);
  assert.deepEqual(resolved.matches[0]?.groups, ["2026 技术部"]);
  assert.deepEqual(resolved.matches[0]?.positions, ["技术部成员"]);
  assert.equal((await app.directory.byQQ("88888"))?.permissions.admitted, true);

  failRoleLookup = true;
  await assert.rejects(
    () => app.directory.byQQ("88888", { fresh: true }),
    /Keycloak role lookup failed.*HTTP 500/,
  );
});
