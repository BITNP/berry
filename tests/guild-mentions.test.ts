import assert from "node:assert/strict";
import test from "node:test";

import {
  createTestBerryApp,
  sendJson,
  startGatewayStub,
  startGuildStub,
  startKeycloakStub,
  waitUntil,
} from "./helpers.ts";

test("Guild mentions resume independently and recheck source access before QQ delivery", async (t) => {
  const gateway = await startGatewayStub({}, t);
  const keycloak = await startKeycloakStub(
    [
      { id: "bound", username: "bound", qq: "22222" },
      { id: "unbound", username: "unbound" },
    ],
    t,
  );
  const subscriptions: number[] = [];
  const lookups: [number, string | undefined][] = [];
  let transientFailure = true;
  const guild = await startGuildStub(({ req, url, res }) => {
    assert.equal(req.headers.authorization, "Bearer guild-mention-test");
    if (url.pathname === "/api/internal/events/stream") {
      const after = Number(url.searchParams.get("after"));

      subscriptions.push(after);
      assert.equal(req.headers["last-event-id"], String(after));
      assert.equal(req.headers["x-act-as-subject"], undefined);

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const recipients = [
        "",
        "",
        "bound",
        "deleted",
        "revoked",
        "unbound",
        "bound",
      ];

      for (let id = after + 1; id < recipients.length; id++) {
        const kind = id === 1 ? "member.assigned" : "mention.requested";
        const event = {
          id,
          kind,
          nodeId: 7,
          actorSubject: "author",
          payload: { commentId: id * 10, recipientSubject: recipients[id] },
        };

        res.write(
          `id: ${id}\nevent: ${kind}\ndata: ${JSON.stringify(event)}\n\n`,
        );
      }

      res.end();

      return;
    }

    const match = /^\/api\/internal\/nodes\/7\/comments\/(\d+)\/mention$/.exec(
      url.pathname,
    );

    if (!match) {
      return undefined;
    }

    const id = Number(match[1]);
    const recipient = req.headers["x-act-as-subject"];

    assert.ok(typeof recipient === "string");
    lookups.push([id, recipient]);
    if (id === 30) {
      if (transientFailure) {
        transientFailure = false;
        sendJson(res, { error: "INTERNAL" }, 503);
      } else {
        sendJson(res, { error: "MENTION_SOURCE_NOT_FOUND" }, 404);
      }
    } else if (id === 40) {
      sendJson(res, { error: "FORBIDDEN" }, 403);
    } else {
      return { nodeTitle: "进展测试", senderName: "发送者" };
    }
  }, t);
  const { app } = await createTestBerryApp(
    {
      ...keycloak.env,
      gatewayUrl: gateway.url,
      gatewayToken: "gateway-test",
      guildApiUrl: guild.url,
      guildInternalToken: "guild-mention-test",
      guildPublicUrl: "https://guild.example",
    },
    { guildAutomation: { enabled: false, assignmentsEnabled: false } },
    t,
  );

  app.guildMentions.start();
  await waitUntil(
    async () =>
      (await app.store.cursors.get("guild_mention_event_cursor")) === "6",
    8000,
  );
  await app.guildMentions.stop();
  assert.deepEqual(subscriptions.slice(0, 2), [0, 2]);
  assert.equal(await app.store.cursors.get("guild_event_cursor"), null);
  assert.deepEqual(lookups, [
    [20, "bound"],
    [30, "deleted"],
    [30, "deleted"],
    [40, "revoked"],
    [50, "unbound"],
    [60, "bound"],
  ]);
  const delivered = gateway.calls.filter(
    (call) => call.action === "send_private_msg_async",
  );

  assert.equal(delivered.length, 2);
  for (const call of delivered) {
    assert.equal(call.body.user_id, 22_222);
    assert.deepEqual(call.body.message, [
      {
        type: "text",
        data: {
          text: "发送者 在《进展测试》的进展中提及了你。\nhttps://guild.example/nodes/7",
        },
      },
    ]);
  }
});
