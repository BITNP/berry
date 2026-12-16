import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { WebSocketServer } from "ws";

import { ModelIds } from "../src/agent/model-ids.ts";
import { MessageGatewayClient } from "../src/gateway/client.ts";
import {
  qfaceName,
  resolveReactionEmojiId,
  searchQFaceCatalog,
} from "../src/gateway/qface.ts";
import {
  parseOneBotSegments,
  renderMessageTextForModel,
} from "../src/gateway/segments.ts";
import { chatHistoryTool } from "../src/tools/chat.ts";
import { recallMessageTool } from "../src/tools/qq.ts";
import {
  captureText,
  chatReply,
  createAdminClient,
  createTestBerryApp,
  makeToolContext,
  sendJson,
  startGatewayStub,
  startLlmStub,
  waitUntil,
} from "./helpers.ts";

test("GatewayEventSubscriber connects to /ws/event with Bearer auth, ingests events, and reconnects after 503 and disconnect", async (t) => {
  const authHeaders: (string | undefined)[] = [];
  let attempts = 0;

  const wss = new WebSocketServer({ noServer: true });
  const gwServer = createServer((req, res) => {
    if (req.url === "/healthz") {
      sendJson(res, { status: "ok" });

      return;
    }

    res.statusCode = 404;
    res.end();
  });

  gwServer.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (reqUrl.pathname !== "/api/v1/accounts/qq/ws/event") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();

      return;
    }

    authHeaders.push(req.headers.authorization);
    if (req.headers.authorization !== "Bearer gw-ws-secret") {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();

      return;
    }

    attempts++;
    if (attempts === 1) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
      );
      socket.destroy();

      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(
        JSON.stringify({
          time: 1_700_000_000,
          self_id: 999_999,
          post_type: "meta_event",
          meta_event_type: "lifecycle",
          sub_type: "connect",
        }),
      );

      if (attempts === 2) {
        ws.send(
          JSON.stringify({
            post_type: "message",
            message_type: "group",
            group_id: 777,
            user_id: 888,
            self_id: 999_999,
            message_id: "ob-ws-1",
            time: 1_700_000_001,
            message: "[CQ:at,qq=999999] 你好",
            sender: { card: "群成员" },
          }),
        );
        ws.send(
          JSON.stringify({
            post_type: "notice",
            notice_type: "group_recall",
            group_id: 777,
            user_id: 888,
            message_id: "ob-ws-1",
            time: 1_700_000_010,
          }),
        );
        setTimeout(() => ws.close(1012, "upstream restart"), 50);

        return;
      }

      ws.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          user_id: 30_001,
          self_id: 999_999,
          message_id: "ob-ws-dm-1",
          time: 1_700_000_020,
          message: "断线重连后的私聊",
          sender: { nickname: "私聊同学" },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    gwServer.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    for (const client of wss.clients) {
      client.terminate();
    }

    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => gwServer.close(() => resolve()));
  });

  const addr = gwServer.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;

  const { app } = await createTestBerryApp(
    {
      gatewayUrl: `http://127.0.0.1:${port}`,
      gatewayAccount: "qq",
      gatewayToken: "gw-ws-secret",
    },
    {},
    t,
  );
  const { url } = await app.listen();

  app.gatewayEvents.start();
  await waitUntil(async () => {
    if (attempts < 3 || !app.gatewayEvents.connected) {
      return false;
    }

    const groupMsg = await app.store.messages.findByOnebotId(
      "group:777",
      "ob-ws-1",
    );
    const dmMsg = await app.store.messages.findByOnebotId(
      "private:30001",
      "ob-ws-dm-1",
    );

    return Boolean(
      groupMsg?.mentionedBot &&
      groupMsg.recalledAt !== null &&
      dmMsg?.text === "断线重连后的私聊",
    );
  }, 6000);

  assert.ok(authHeaders.length >= 3);
  assert.ok(authHeaders.every((h) => h === "Bearer gw-ws-secret"));
  assert.equal(
    (
      (await (await fetch(`${url}/api/healthz`)).json()) as {
        gatewayStreamConnected: boolean;
      }
    ).gatewayStreamConnected,
    true,
  );

  await app.gatewayEvents.stop();
  assert.equal(app.gatewayEvents.connected, false);
  assert.equal(
    (
      (await (await fetch(`${url}/api/healthz`)).json()) as {
        gatewayStreamConnected: boolean;
      }
    ).gatewayStreamConnected,
    false,
  );
});

test("MessageGatewayClient rejects HTTP-200 status:failed, polls async retcode:1 delivery_id until terminal state, times out safely, and aborts on close", async (t) => {
  let slowPolls = 0;

  const gw = await startGatewayStub(
    {
      "send_group_msg_async": (body, _req, res) => {
        const segs = (body.message ?? []) as { data?: { text?: string } }[];
        const text = segs[0]?.data?.text ?? "";

        // REGRESSION (Codex #13): HTTP 200 with OneBot app-level status: "failed" must fail delivery.
        if (text.includes("应用层失败")) {
          return {
            status: "failed",
            retcode: 1200,
            message: "group muted by admin",
            data: null,
          };
        }

        const deliveryId = text.includes("慢速")
          ? "del-slow"
          : text.includes("卡住")
            ? "del-stuck"
            : "del-shutdown";

        sendJson(
          res,
          { status: "async", retcode: 1, data: { delivery_id: deliveryId } },
          202,
        );

        return undefined;
      },
      "message-status/del-slow": (_body, _req, res) => {
        slowPolls++;
        if (slowPolls <= 2) {
          return { id: "del-slow", status: "queued" };
        }

        if (slowPolls === 3) {
          sendJson(res, { error: "temporary unavailable" }, 503);

          return undefined;
        }

        if (slowPolls === 4) {
          return {
            id: "del-slow",
            status: "retrying",
            attempts: 2,
            error: "rate limited",
          };
        }

        return {
          id: "del-slow",
          status: "sent",
          receipt: { message_id: "ob-slow-555" },
        };
      },
      "message-status/del-stuck": () => ({ id: "del-stuck", status: "queued" }),
    },
    t,
  );

  const { app } = await createTestBerryApp({}, {}, t);
  const client = new MessageGatewayClient(
    { gatewayUrl: gw.url, gatewayAccount: "qq", gatewayToken: "gw-tok" },
    app.store,
    { pollDelaysMs: [10, 20], maxTrackMs: 5000 },
  );

  t.after(() => client.close());

  // 1) REGRESSION: HTTP 200 status:"failed" fails delivery instead of synthesizing sent-*.
  const appFailed = await client.dispatchUnit(
    "group:100",
    { kind: "qq_reply", text: "应用层失败测试" },
    "999999",
  );

  assert.equal(appFailed.status, "failed");
  assert.match(appFailed.error ?? "", /group muted by admin|failed/);
  assert.equal(appFailed.onebotMessageId, null);

  // 2) Valid async retcode:1 + delivery_id polls past backoff ramp and recovers from HTTP 503.
  const slowDelivery = await client.dispatchUnit(
    "group:100",
    { kind: "qq_reply", text: "慢速队列回复" },
    "999999",
  );

  await client.waitForPendingTracks();
  const slowRecord = (await app.store.deliveries.list()).find(
    (d) => d.id === slowDelivery.id,
  );

  assert.equal(slowPolls, 5);
  assert.equal(slowRecord?.status, "sent");
  assert.equal(slowRecord?.onebotMessageId, "ob-slow-555");
  const capturedReply = await app.store.messages.findByOnebotId(
    "group:100",
    "ob-slow-555",
  );

  assert.equal(capturedReply?.isBot, true);
  assert.equal(capturedReply?.text, "慢速队列回复");

  // 3) Marks failed when maxTrackMs deadline expires.
  const timeoutClient = new MessageGatewayClient(
    { gatewayUrl: gw.url, gatewayAccount: "qq", gatewayToken: "gw-tok" },
    app.store,
    { pollDelaysMs: [15], maxTrackMs: 65 },
  );

  t.after(() => timeoutClient.close());
  const stuck = await timeoutClient.dispatchUnit(
    "group:100",
    { kind: "qq_reply", text: "卡住的消息" },
    "999999",
  );

  await timeoutClient.waitForPendingTracks();
  const stuckRec = (await app.store.deliveries.list()).find(
    (d) => d.id === stuck.id,
  );

  assert.equal(stuckRec?.status, "failed");
  assert.match(stuckRec?.error ?? "", /timed out/);

  // 4) close() aborts active backoff sleep immediately.
  const shutdownClient = new MessageGatewayClient(
    { gatewayUrl: gw.url, gatewayAccount: "qq", gatewayToken: "gw-tok" },
    app.store,
    { pollDelaysMs: [10_000], maxTrackMs: 60_000 },
  );
  const shutdownDelivery = await shutdownClient.dispatchUnit(
    "group:100",
    { kind: "qq_reply", text: "关闭中断消息" },
    "999999",
  );
  const startedAt = Date.now();

  await shutdownClient.close();
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(
    (await app.store.deliveries.list()).find(
      (d) => d.id === shutdownDelivery.id,
    )?.status,
    "queued",
  );
});

test("MessageGatewayClient caches login info with failure cooldown and resolves chat titles, temp sessions, and @mentions", async (t) => {
  let loginCalls = 0;
  let failLogin = true;
  let nickname = "旧树莓娘";
  let groupInfoCalls = 0;
  let strangerInfoCalls = 0;
  let memberListCalls = 0;

  const gw = await startGatewayStub(
    {
      get_login_info: (_body, _req, res) => {
        loginCalls++;
        if (failLogin) {
          sendJson(res, { message: "gateway starting" }, 502);

          return undefined;
        }

        return { status: "ok", data: { user_id: 3_173_748_222, nickname } };
      },
      get_group_info: (body) => {
        groupInfoCalls++;

        return {
          status: "ok",
          retcode: 0,
          data: {
            group_id: body.group_id,
            group_name:
              body.group_id === 1_054_204_419 ? "技术保障中心⚠️" : "其他测试群",
          },
        };
      },
      get_stranger_info: (body) => {
        strangerInfoCalls++;
        const n = body.user_id === 1_215_926_530 ? "Kat" : "路人甲";

        return {
          status: "ok",
          retcode: 0,
          data: { user_id: body.user_id, nick: n, nickname: n, remark: "" },
        };
      },
      get_group_list: () => ({
        status: "ok",
        retcode: 0,
        data: [{ group_id: 341_792_987, group_name: "网协大群" }],
      }),
      get_friend_list: () => ({
        status: "ok",
        retcode: 0,
        data: [{ user_id: 55_555, nickname: "原昵称", remark: "好友备注" }],
      }),
      get_friend_msg_history: () => ({
        status: "ok",
        retcode: 0,
        data: {
          messages: [
            {
              self_id: 3_173_748_223,
              user_id: 3_173_748_223,
              time: 1_700_000_001,
              message_id: "hist-bot-1",
              message_type: "private",
              sub_type: "group",
              sender: { user_id: 3_173_748_223, nickname: "临时会话" },
              message: "树莓娘的临时会话消息",
            },
            {
              self_id: 3_173_748_223,
              user_id: 1_215_926_530,
              time: 1_700_000_002,
              message_id: "hist-user-1",
              message_type: "private",
              sub_type: "group",
              sender: { user_id: 1_215_926_530, nickname: "临时会话" },
              message: "用户的临时会话消息",
            },
          ],
        },
      }),
      get_group_member_list: () => {
        memberListCalls++;

        return {
          status: "ok",
          retcode: 0,
          data: [
            { user_id: 1_215_926_530, nickname: "Kat", card: "Kat" },
            {
              user_id: 2_832_265_139,
              nickname: "郭逸戈",
              card: "郭逸戈-群呆唯",
            },
          ],
        };
      },
    },
    t,
  );

  const { app } = await createTestBerryApp(
    { gatewayUrl: gw.url, gatewayAccount: "qq", gatewayToken: "gw-tok" },
    { bot: { botQQ: "3173748223", names: ["树莓娘"] } },
    t,
  );

  // 1) Login info failure cooldown + cache until reconnect clear.
  assert.equal(await app.gateway.getLoginInfo(), null);
  assert.equal(await app.gateway.getLoginInfo(), null);
  assert.equal(loginCalls, 1);

  failLogin = false;
  app.gateway.clearLoginInfoCache();
  assert.deepEqual(await app.gateway.getLoginInfo(), {
    user_id: 3_173_748_222,
    nickname: "旧树莓娘",
  });
  nickname = "新树莓娘";
  assert.equal((await app.gateway.getLoginInfo())?.nickname, "旧树莓娘");
  assert.equal(loginCalls, 2);
  app.gateway.clearLoginInfoCache();
  assert.equal((await app.gateway.getLoginInfo())?.nickname, "新树莓娘");
  assert.equal(loginCalls, 3);

  // 2) Live group event resolves group title + @mention names once and caches both.
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 1_054_204_419,
    user_id: 2_022_265_139,
    self_id: 3_173_748_223,
    message_id: "live-g-1",
    time: 1_700_000_010,
    message: [
      { type: "at", data: { qq: "1215926530" } },
      { type: "text", data: { text: " 现在间隔多少？" } },
    ],
    sender: { card: "胡皓宇" },
  });
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 1_054_204_419,
    user_id: 1_215_926_530,
    self_id: 3_173_748_223,
    message_id: "live-g-2",
    time: 1_700_000_011,
    message: [
      { type: "at", data: { qq: "2832265139" } },
      { type: "text", data: { text: " 看看这个" } },
    ],
    sender: { card: "Kat" },
  });

  assert.equal(
    (await app.store.chats.get("group:1054204419"))?.title,
    "技术保障中心⚠️",
  );
  assert.equal(
    (await app.store.messages.findByOnebotId("group:1054204419", "live-g-1"))
      ?.text,
    "@Kat 现在间隔多少？",
  );
  assert.equal(
    (await app.store.messages.findByOnebotId("group:1054204419", "live-g-2"))
      ?.text,
    "@郭逸戈-群呆唯 看看这个",
  );
  assert.equal(groupInfoCalls, 1);
  assert.equal(memberListCalls, 1);

  // 3) Temp-session placeholder replaced for live & historical messages.
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "private",
    sub_type: "group",
    user_id: 1_215_926_530,
    self_id: 3_173_748_223,
    message_id: "live-dm-1",
    time: 1_700_000_012,
    message: "实时临时会话",
    sender: { nickname: "临时会话" },
  });
  await app.gateway.syncChatHistory("private", "1215926530", { count: 10 });

  assert.equal((await app.store.chats.get("private:1215926530"))?.title, "Kat");
  assert.equal(
    (await app.store.messages.findByOnebotId("private:1215926530", "live-dm-1"))
      ?.senderName,
    "Kat",
  );
  assert.equal(
    (
      await app.store.messages.findByOnebotId(
        "private:1215926530",
        "hist-bot-1",
      )
    )?.senderName,
    "树莓娘",
  );
  assert.equal(strangerInfoCalls, 1);

  // 4) Backfill fills empty titles without overwriting manual titles.
  await app.store.chats.ensure("group", "341792987", {
    enabled: true,
    triggerMode: "mention_only",
  });
  await app.store.chats.ensure("private", "55555", {
    enabled: true,
    triggerMode: "smart_observe",
  });
  await app.store.chats.ensure("group", "99999", {
    title: "手动命名群",
    enabled: true,
    triggerMode: "mention_only",
  });

  assert.equal(await app.gateway.backfillEmptyChatTitles(), 2);
  assert.equal(
    (await app.store.chats.get("group:341792987"))?.title,
    "网协大群",
  );
  assert.equal((await app.store.chats.get("private:55555"))?.title, "好友备注");
  assert.equal((await app.store.chats.get("group:99999"))?.title, "手动命名群");
});

test("QFace catalog, JSON cards & contact desensitization, reactions, bot pause, backfill, and chat_history(window)", async (t) => {
  const gw = await startGatewayStub(
    {
      get_group_msg_history: () => ({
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
    },
    t,
  );
  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      gatewayUrl: gw.url,
      gatewayAccount: "qq-bot",
      gatewayToken: "gw-token",
    },
    {},
    t,
  );

  // 1) Segment parsing & JSON card desensitization.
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
  assert.ok(
    parsed.text.includes("@树莓娘") && !parsed.text.includes("@999999"),
  );
  assert.ok(parsed.text.includes("[表情: 赞]"));
  assert.ok(parsed.text.includes("BITNP 纳新公告"));

  const friendCardJson = JSON.stringify({
    app: "com.tencent.contact.lua",
    view: "contact",
    meta: {
      contact: {
        nickname: "Kat",
        contact: "账号：1215926530",
        tag: "推荐好友",
        jumpUrl: "mqqapi://card/show_pslcard?uin=1215926530",
      },
    },
  });
  const groupCardJson = JSON.stringify({
    app: "com.tencent.troopsharecard",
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
    meta: {
      news: {
        title: "活动卡片",
        jumpUrl: "mqqapi://internal/action?uin=987654321",
      },
    },
  });

  const storedFriend = parseOneBotSegments(
    [{ type: "json", data: { data: friendCardJson } }],
    "999999",
  );

  assert.equal(storedFriend.text, "[推荐好友: Kat]");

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

  assert.ok(
    modelText.includes(`[推荐好友: Kat (${ids.userRef("1215926530")})]`),
  );
  assert.ok(
    modelText.includes(`[推荐群聊: 技术群 (${ids.groupRef("88776655")})]`),
  );
  assert.ok(modelText.includes(`[推荐好友: ${ids.userRef("555666777")}]`));
  assert.ok(modelText.includes(`@${ids.userRef("12345")}`));
  assert.ok(modelText.includes("[分享: 活动卡片]"));
  for (const leak of [
    "1215926530",
    "88776655",
    "555666777",
    "12345",
    "987654321",
    "mqqapi://",
  ]) {
    assert.equal(modelText.includes(leak), false);
  }

  // Legacy unsanitized text desensitized via segments on enrichMessagesText.
  const { message: legacyCard } = await captureText(app, {
    kind: "private",
    chatId: "20001",
    id: "ob-card-legacy-1",
    userId: "20001",
    senderName: "主席",
    text: "[分享: mqqapi://card/show_pslcard?uin=1215926530]",
    segments: [{ type: "json", data: { data: friendCardJson } }],
  });
  const enrichIds = new ModelIds();
  const enrichedCard = (
    await app.media.enrichMessagesText("private:20001", [legacyCard], enrichIds)
  ).get(legacyCard.id)!;

  assert.equal(
    enrichedCard,
    `[推荐好友: Kat (${enrichIds.userRef("1215926530")})]`,
  );

  // 2) Emoji-like notice, qq_reaction dispatch + remove, private rejection, and QFace catalog.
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
  const addDel = await app.gateway.dispatchUnit(
    "group:555666",
    { kind: "qq_reaction", messageId: "ob-react-1", emojiId: "㊗️" },
    "999999",
  );

  assert.equal(addDel.status, "sent");
  const reactIds = new ModelIds();
  const enrichedReact =
    (
      await app.media.enrichMessagesText(
        "group:555666",
        [reactMsg.message],
        reactIds,
      )
    ).get(reactMsg.message.id) ?? "";

  assert.match(
    enrichedReact,
    new RegExp(`赞×1\\(李哲\\(${reactIds.userRef("20001")}\\)\\)`),
  );
  assert.match(enrichedReact, /㊗️×1\(树莓娘\)/);
  assert.equal(enrichedReact.includes("20001"), false);

  const remDel = await app.gateway.dispatchUnit(
    "group:555666",
    {
      kind: "qq_reaction",
      messageId: "ob-react-1",
      emojiId: "㊗️",
      remove: true,
    },
    "999999",
  );

  assert.equal(remDel.status, "sent");
  assert.equal(
    gw.calls.findLast((c) => c.action === "set_msg_emoji_like")?.body.set,
    false,
  );
  assert.deepEqual(
    (
      (
        await app.store.reactions.aggregateForMessages("group:555666", [
          "ob-react-1",
        ])
      ).get("ob-react-1") ?? []
    ).map((r) => r.emojiName),
    ["赞"],
  );

  const privReact = await app.gateway.dispatchUnit(
    "private:12345",
    { kind: "qq_reaction", messageId: "ob-priv-1", emojiId: "👍" },
    "999999",
  );

  assert.equal(privReact.status, "failed");
  assert.match(privReact.error ?? "", /仅支持群聊消息/);

  // QFace & Unicode reaction catalog.
  assert.equal(qfaceName("12951"), "㊗️");
  assert.equal(qfaceName("478"), "对的对的");
  assert.equal(resolveReactionEmojiId("㊗️"), "12951");
  assert.equal(resolveReactionEmojiId("👍"), "128077");
  assert.equal(resolveReactionEmojiId("狗头"), "277");
  assert.equal(resolveReactionEmojiId("面包"), "127838");
  assert.equal(resolveReactionEmojiId("🎉"), "127881");
  assert.equal(resolveReactionEmojiId("庆祝"), "320");
  assert.equal(searchQFaceCatalog("🍞").resolvedUnicodeId, "127838");
  assert.ok(searchQFaceCatalog("西格玛").items.some((i) => i.id === "469"));
  assert.throws(() => resolveReactionEmojiId("🥵"), /不支持的表情回应/);
  assert.throws(() => resolveReactionEmojiId("99999"), /不支持的表情数字 ID/);
  assert.equal(resolveReactionEmojiId("526"), "526");
  assert.equal(resolveReactionEmojiId("#526"), "526");
  assert.equal(resolveReactionEmojiId("[表情: #526]"), "526");
  assert.equal(searchQFaceCatalog("#526").items[0]?.id, "526");
  assert.equal(
    searchQFaceCatalog("🥵", 10, { allowedIds: new Set(["129397"]) })
      .resolvedUnicodeId,
    "129397",
  );
  assert.equal(
    resolveReactionEmojiId("🥵", { allowedIds: new Set(["129397"]) }),
    "129397",
  );
  assert.equal(
    resolveReactionEmojiId("#129397", { allowedIds: new Set(["129397"]) }),
    "129397",
  );

  // Dynamic 1-3 digit QFace (#526) and chat-observed Unicode reaction IDs dispatch cleanly.
  const dynReact = await app.gateway.dispatchUnit(
    "group:555666",
    { kind: "qq_reaction", messageId: "ob-react-2", emojiId: "#526" },
    "999999",
  );

  assert.equal(dynReact.status, "sent");
  await app.store.reactions.apply({
    chatKey: "group:555666",
    onebotMessageId: "ob-react-2",
    emojiId: "129397",
    emojiName: "🥵",
    userId: "10001",
    set: true,
  });
  const observedReact = await app.gateway.dispatchUnit(
    "group:555666",
    { kind: "qq_reaction", messageId: "ob-react-2", emojiId: "🥵" },
    "999999",
  );

  assert.equal(observedReact.status, "sent");

  // 3) Pause bot, backfill idempotency, and chat_history(window) reactions.
  const admin = await createAdminClient(app);

  assert.equal(
    (await admin.raw("POST", "/api/admin/bot/state", { paused: true })).status,
    200,
  );
  assert.equal(app.settings.bot.paused, true);
  await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 555_666,
    user_id: 10_002,
    message_id: "ob-paused-1",
    time: 1_700_000_200,
    message: "[CQ:at,qq=999999] 在吗？",
    sender: { card: "小王" },
  });
  assert.ok(
    await app.store.messages.findByOnebotId("group:555666", "ob-paused-1"),
  );
  assert.equal((await app.store.jobs.counts()).pending, 0);

  const backfill = await admin.post<{ total: number; imported: number }>(
    "/api/admin/chats/group%3A555666/backfill",
    { count: 20 },
  );
  const repeat = await admin.post<{ imported: number }>(
    "/api/admin/chats/group%3A555666/backfill",
    { count: 20 },
  );

  assert.equal(backfill.imported, 1);
  assert.equal(repeat.imported, 0);

  const winRes = (await chatHistoryTool
    .bind(
      makeToolContext(
        app,
        { chatKey: "group:555666", role: "member" },
        reactIds,
      ),
    )
    .execute({ action: "window", limit: 10 })) as {
    messages: {
      text: string;
      reactions: {
        emojiName: string;
        users: { userRef: string | null; name: string | null }[];
      }[];
    }[];
  };
  const winMsg = winRes.messages.find((m) => m.text.includes("好耶"));

  assert.deepEqual(
    winMsg?.reactions.map((r) => [r.emojiName, r.users]),
    [["赞", [{ userRef: reactIds.userRef("20001"), name: "李哲" }]]],
  );
});

test("history warm-up, backward pagination, synthetic poke skip, stale NapCat cursor re-anchor, and real gateway errors", async (t) => {
  const tNov18 = Date.parse("2026-11-18T10:00:00.000Z");
  const tNov19 = Date.parse("2026-11-19T10:00:00.000Z");
  const tNov20 = Date.parse("2026-11-20T04:33:25.000Z");
  const tNov25 = Date.parse("2026-11-25T10:00:00.000Z");
  const tDec06 = Date.parse("2026-12-06T06:00:00.000Z");

  const mkHist = (
    id: number,
    uid: number,
    ts: number,
    text: string,
    card: string,
  ) => ({
    message_id: id,
    message_seq: id,
    user_id: uid,
    time: Math.floor(ts / 1000),
    message: [{ type: "text", data: { text } }],
    sender: { card },
  });

  const warmIds = new Set<number>([3001]);
  const calls: Record<string, unknown>[] = [];
  let failAll = false;
  let omitAnchorInBridge = false;

  const gw = await startGatewayStub(
    {
      get_group_msg_history: (body) => {
        calls.push(body);
        if (failAll) {
          return {
            status: "failed",
            retcode: 1200,
            data: null,
            message: "群不存在",
          };
        }

        // Group 777: basic warm-up + step-back + older pagination.
        if (body.group_id === 777) {
          const seq = body.message_seq;

          if (seq === undefined) {
            return {
              status: "ok",
              retcode: 0,
              data: {
                messages: [mkHist(2001, 201, tNov25, "网关限流讨论", "同学A")],
              },
            };
          }

          if (Number(seq) === 2001 && body.reverseOrder === true) {
            return {
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  mkHist(1001, 202, tNov19, "云文档压测安排", "同学B"),
                  mkHist(2001, 201, tNov25, "网关限流讨论", "同学A"),
                ],
              },
            };
          }

          if (Number(seq) === 1001 && body.reverseOrder === true) {
            return {
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  mkHist(900, 203, tNov18, "字体吐槽思源黑体", "同学C"),
                ],
              },
            };
          }

          return { status: "ok", retcode: 0, data: { messages: [] } };
        }

        // Groups 888 / 889: expired cursor re-anchoring.
        const seq = body.message_seq;

        if (seq === undefined) {
          warmIds.add(3001);
          warmIds.add(2001);

          return {
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                mkHist(2001, 201, tNov25, "11月25日消息", "同学A"),
                mkHist(3001, 202, tDec06, "12月6日最新消息", "同学B"),
              ],
            },
          };
        }

        const n = Number(seq);

        if (!warmIds.has(n)) {
          return {
            status: "failed",
            retcode: 1200,
            data: null,
            message: `消息${String(seq)}不存在`,
          };
        }

        if (n === 2001) {
          if (omitAnchorInBridge) {
            warmIds.add(1500);

            return {
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  mkHist(1500, 203, tNov19, "镜像站11月19日讨论", "同学C"),
                  mkHist(2001, 201, tNov25, "11月25日消息", "同学A"),
                ],
              },
            };
          }

          warmIds.add(1_718_767_016);

          return {
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                mkHist(1_718_767_016, 201, tNov20, "11月20日锚点", "同学A"),
                mkHist(2001, 201, tNov25, "11月25日消息", "同学A"),
              ],
            },
          };
        }

        if (n === 1_718_767_016) {
          warmIds.add(1500);

          return {
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                mkHist(1500, 203, tNov19, "镜像站11月19日讨论", "同学C"),
                mkHist(1_718_767_016, 201, tNov20, "11月20日锚点", "同学A"),
              ],
            },
          };
        }

        if (n === 1500) {
          warmIds.add(1400);

          return {
            status: "ok",
            retcode: 0,
            data: {
              messages: [
                mkHist(1400, 204, tNov18, "镜像站11月18日讨论", "同学D"),
                mkHist(1500, 203, tNov19, "镜像站11月19日讨论", "同学C"),
              ],
            },
          };
        }

        return {
          status: "ok",
          retcode: 0,
          data: {
            messages: [
              mkHist(1400, 204, tNov18, "镜像站11月18日讨论", "同学D"),
            ],
          },
        };
      },
    },
    t,
  );

  const { app } = await createTestBerryApp(
    { gatewayUrl: gw.url, gatewayAccount: "qq", gatewayToken: "gw-tok" },
    {},
    t,
  );

  // 1) Warm-up dedupe, chronological ordering, and backward pagination.
  const live = await captureText(app, {
    kind: "group",
    chatId: "777",
    id: "3001",
    userId: "301",
    senderName: "Kat",
    text: "这几天聊了啥",
    sentAt: tDec06,
  });

  await Promise.all([
    app.gateway.warmChatHistory("group", "777", 100),
    app.gateway.warmChatHistory("group", "777", 100),
  ]);
  await app.gateway.warmChatHistory("group", "777", 100);
  assert.equal(calls.length, 1);

  assert.deepEqual(
    (
      await app.store.messages.recent("group:777", 10, {
        beforeId: live.message.id,
      })
    ).map((m) => m.text),
    ["网关限流讨论"],
  );
  assert.equal(
    (
      await app.gateway.syncChatHistory("group", "777", {
        count: 200,
        mode: "latest",
        maxPages: 1,
        stepBackIfLatestCached: true,
      })
    ).imported,
    1,
  );
  const older777 = await app.gateway.syncChatHistory("group", "777", {
    count: 200,
    mode: "older",
    maxPages: 3,
    targetStartTimeMs: tNov18,
  });

  assert.equal(older777.imported, 1);
  assert.deepEqual(
    (await app.store.messages.recent("group:777", 10)).map((m) => m.text),
    ["字体吐槽思源黑体", "云文档压测安排", "网关限流讨论", "这几天聊了啥"],
  );

  // 2) Expired cursor skips synthetic poke, runs lightweight bridge, and exact-anchors.
  calls.length = 0;
  for (const [id, text, sentAt] of [
    ["poke:group:888:201:1700000000", "[戳一戳]", tNov20 - 10_000],
    ["1718767016", "11月20日锚点", tNov20],
    ["2001", "11月25日消息", tNov25],
    ["3001", "12月6日最新消息", tDec06],
  ] as const) {
    await captureText(app, {
      kind: "group",
      chatId: "888",
      id,
      userId: "201",
      senderName: "同学A",
      text,
      sentAt,
    });
  }

  const older888 = await app.gateway.syncChatHistory("group", "888", {
    mode: "older",
    count: 200,
    maxPages: 2,
  });

  assert.equal(older888.imported, 2);
  assert.equal(older888.oldestSentAt, tNov18);
  assert.equal(calls[0]?.message_seq, 1_718_767_016);
  assert.equal(calls[1]?.disable_get_url, true);
  assert.equal(calls[1]?.parse_mult_msg, false);
  assert.equal(calls[3]?.disable_get_url, undefined);

  // 3) Timestamp fallback when exact anchor is gone, plus real gateway error propagation.
  for (const [id, text, sentAt] of [
    ["1718767016", "已删除锚点", tNov20],
    ["2001", "11月25日消息", tNov25],
    ["3001", "12月6日最新消息", tDec06],
  ] as const) {
    await captureText(app, {
      kind: "group",
      chatId: "889",
      id,
      userId: "201",
      senderName: "同学A",
      text,
      sentAt,
    });
  }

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

test("QQ poke notice, recall_message boundaries, and inbound/outbound QQ @ mentions", async (t) => {
  const deletedIds: unknown[] = [];
  let failNextDelete = false;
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
  let llmMode: "poke" | "group_at" | "private_at" = "poke";

  const gw = await startGatewayStub(
    {
      get_group_member_list: () => ({
        status: "ok",
        retcode: 0,
        data: [
          { user_id: 20_001, card: "小甲", nickname: "甲" },
          { user_id: 50_002, nickname: "逸戈", card: "24-静B-郭逸戈" },
          { user_id: 50_003, nickname: "小李", card: "" },
        ],
      }),
      get_stranger_info: () => ({
        status: "ok",
        retcode: 0,
        data: { user_id: 20_002, nickname: "私聊乙" },
      }),
      delete_msg: (body) => {
        if (failNextDelete) {
          failNextDelete = false;

          return {
            status: "failed",
            retcode: 100,
            message: "recall window expired",
          };
        }

        deletedIds.push(body.message_id);

        return { status: "ok", retcode: 0, data: null };
      },
      send_group_msg_async: (body) => {
        sentGroupMessages.push(body as (typeof sentGroupMessages)[number]);

        return {
          status: "ok",
          retcode: 0,
          data: { message_id: `grp-${sentGroupMessages.length}` },
        };
      },
      send_private_msg_async: (body) => {
        sentPrivateMessages.push(body as (typeof sentPrivateMessages)[number]);

        return {
          status: "ok",
          retcode: 0,
          data: { message_id: `dm-${sentPrivateMessages.length}` },
        };
      },
    },
    t,
  );

  const llm = await startLlmStub((req) => {
    const rawUser = String(
      req.messages.findLast((m) => m.role === "user")?.content ?? "{}",
    );

    if (rawUser.includes('"candidates"')) {
      const parsed = JSON.parse(rawUser) as {
        candidates: { messageId: number }[];
      };

      return chatReply({
        decisions: parsed.candidates.map((c) => ({
          messageId: c.messageId,
          action: "reply",
          confidence: 0.95,
          reason: "戳了戳树莓娘",
        })),
      });
    }

    if (llmMode === "poke") {
      return chatReply({
        units: [{ kind: "qq_poke" }, { kind: "qq_reply", text: "戳回去～" }],
      });
    }

    const payload = JSON.parse(rawUser.slice(rawUser.indexOf("{"))) as {
      requestMessages?: (typeof capturedReqMsgs)[number][];
    };
    const reqMsg = payload.requestMessages?.[0];

    if (reqMsg) {
      capturedReqMsgs.push(reqMsg);
    }

    const targetRef = reqMsg?.mentionedUsers?.[0]?.userRef ?? "";
    const secondRef = reqMsg?.mentionedUsers?.[1]?.userRef ?? "";

    return chatReply({
      units:
        llmMode === "group_at"
          ? [
              {
                kind: "qq_reply",
                text: "@24-静B-郭逸戈 这边修好了",
                mentionUserRefs: [targetRef],
              },
              {
                kind: "qq_reply",
                text: `顺便问问 @小李 (${secondRef}) 和 @${targetRef} 意见`,
              },
            ]
          : [
              {
                kind: "qq_reply",
                text: `私聊提一下 @24-静B-郭逸戈 (${targetRef}) 不发 at`,
                mentionUserRefs: [targetRef],
              },
            ],
    });
  }, t);

  const { app } = await createTestBerryApp(
    {
      botQQ: "999999",
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
      gateBaseUrl: llm.v1Url,
    },
    { policy: { groupDefaultMode: "mention_only", adminQQs: ["20001"] } },
    t,
  );

  // 1) Poke notice filtering + group/private qq_poke dispatch.
  assert.equal(
    (
      await app.gatewayEvents.handleEvent({
        post_type: "notice",
        notice_type: "notify",
        sub_type: "poke",
        group_id: 777,
        user_id: 20_001,
        target_id: 20_002,
        self_id: 999_999,
        time: 1_700_000_001,
      })
    ).reason,
    "poke_other_target",
  );
  assert.equal(
    (
      await app.gatewayEvents.handleEvent({
        post_type: "notice",
        notice_type: "notify",
        sub_type: "poke",
        group_id: 777,
        user_id: 999_999,
        target_id: 20_001,
        self_id: 999_999,
        time: 1_700_000_002,
      })
    ).reason,
    "poke_ignored_self",
  );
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
  const capPoke = await app.store.messages.get(groupPoke.messageId!);

  assert.equal(capPoke?.text, "[戳了戳树莓娘]");
  assert.equal(capPoke?.senderName, "小甲");
  await app.worker.drainOnce();
  assert.deepEqual(gw.calls.find((c) => c.action === "send_poke")?.body, {
    user_id: 20_001,
    group_id: 777,
  });

  assert.equal(
    (
      await app.gateway.dispatchUnit(
        "private:20002",
        { kind: "qq_poke", userId: "20002" },
        "999999",
      )
    ).status,
    "sent",
  );
  assert.deepEqual(gw.calls.filter((c) => c.action === "send_poke")[1]?.body, {
    user_id: 20_002,
  });

  // 2) recall_message role/chat boundaries & error handling.
  await app.store.chats.upsert({
    kind: "group",
    chatId: "88001",
    title: "撤回测试群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const { message: userMsg } = await captureText(app, {
    kind: "group",
    chatId: "88001",
    id: "90001",
    userId: "30001",
    senderName: "群友甲",
    text: "群友发的一条消息",
  });
  const { message: botMsg1 } = await captureText(app, {
    kind: "group",
    chatId: "88001",
    id: "90002",
    userId: "999999",
    senderName: "树莓娘",
    text: "说错的第一句",
    isBot: true,
    sentAt: Date.now() + 100,
  });
  const { message: botMsg2 } = await captureText(app, {
    kind: "group",
    chatId: "88001",
    id: "90003",
    userId: "999999",
    senderName: "树莓娘",
    text: "说错的第二句",
    isBot: true,
    sentAt: Date.now() + 200,
  });

  const memberIds = new ModelIds();
  const memberRecall = recallMessageTool.bind(
    makeToolContext(
      app,
      { chatKey: "group:88001", role: "member", senderQQ: "30001" },
      memberIds,
    ),
  );

  assert.equal(
    ((await memberRecall.execute({})) as { recalled: boolean }).recalled,
    true,
  );
  assert.deepEqual(deletedIds, [90_003]);
  assert.notEqual((await app.store.messages.get(botMsg2.id))?.recalledAt, null);
  await assert.rejects(
    () =>
      memberRecall.execute({
        messageRef: memberIds.messageRef(
          userMsg.onebotMessageId,
          userMsg.chatKey,
        ),
      }),
    /仅管理员/,
  );

  const adminIds = new ModelIds();
  const adminRecall = recallMessageTool.bind(
    makeToolContext(
      app,
      { chatKey: "private:10001", role: "admin", senderQQ: "10001" },
      adminIds,
    ),
  );

  await adminRecall.execute({
    messageRef: adminIds.messageRef(userMsg.onebotMessageId, userMsg.chatKey),
  });
  assert.notEqual((await app.store.messages.get(userMsg.id))?.recalledAt, null);

  const gRef = adminIds.groupRef("88001");

  failNextDelete = true;
  await assert.rejects(
    () => adminRecall.execute({ targetRef: gRef }),
    /撤回失败.*recall window expired/,
  );
  assert.equal((await app.store.messages.get(botMsg1.id))?.recalledAt, null);
  await adminRecall.execute({ targetRef: gRef });
  assert.deepEqual(deletedIds, [90_003, 90_001, 90_002]);

  // 3) Inbound & outbound QQ @ mentions (group at segments vs private strip).
  await app.store.chats.upsert({
    kind: "group",
    chatId: "81001",
    title: "测试@群",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const inboundSegs = [
    { type: "at", data: { qq: "999999" } },
    { type: "text", data: { text: " 帮我叫下 " } },
    { type: "at", data: { qq: "50002", name: "@24-静B-郭逸戈" } },
    { type: "text", data: { text: " 和 " } },
    { type: "at", data: { qq: "50003", name: "50003" } },
    { type: "text", data: { text: " " } },
    { type: "at", data: { qq: "all" } },
  ];

  await app.gateway.enrichMentionNames("group", "81001", inboundSegs, "999999");
  assert.equal(inboundSegs[2]?.data.name, "24-静B-郭逸戈");
  assert.equal(inboundSegs[4]?.data.name, "小李");

  llmMode = "group_at";
  sentGroupMessages.length = 0;
  const atIn = await captureText(app, {
    kind: "group",
    chatId: "81001",
    id: "ob-at-in-1",
    userId: "50001",
    senderName: "Kat",
    text: "@树莓娘 帮我叫下 @24-静B-郭逸戈 和 @小李 @全体成员",
    segments: inboundSegs,
    mentionedBot: true,
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "group:81001",
    kind: "group",
    chatId: "81001",
    triggerMessageIds: [atIn.message.id],
    senderId: "50001",
    senderName: "Kat",
  });
  assert.equal(capturedReqMsgs[0]?.mentionedBot, true);
  assert.equal(capturedReqMsgs[0]?.mentionedAll, true);
  assert.equal(capturedReqMsgs[0]?.mentionedUsers?.length, 2);
  assert.equal(capturedReqMsgs[0]?.text?.includes("@@"), false);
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

  llmMode = "private_at";
  await app.store.chats.upsert({
    kind: "private",
    chatId: "50001",
    title: "Kat",
    enabled: true,
    triggerMode: "smart_observe",
  });
  const dmAt = await captureText(app, {
    kind: "private",
    chatId: "50001",
    id: "ob-dm-at-1",
    userId: "50001",
    senderName: "Kat",
    text: "提一下他",
    segments: [
      { type: "text", data: { text: "提一下 " } },
      { type: "at", data: { qq: "50002", name: "24-静B-郭逸戈" } },
    ],
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:50001",
    kind: "private",
    chatId: "50001",
    triggerMessageIds: [dmAt.message.id],
    senderId: "50001",
    senderName: "Kat",
  });
  assert.deepEqual(sentPrivateMessages[0]?.message, [
    { type: "text", data: { text: "私聊提一下 @24-静B-郭逸戈 不发 at" } },
  ]);
});
