import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

import { buildAiTraces } from "../src/server/traces.ts";
import {
  Logger,
  formatPrettyLogLine,
  printStartupBanner,
} from "../src/utils/logger.ts";
import {
  TINY_PNG,
  captureText,
  createAdminClient,
  createTestBerryApp,
  sendJson,
  startStubServer,
} from "./helpers.ts";

test("admin auth, CSRF, secret masking, TypeBox validation, /api/admin/status, /api/admin/llm-calls, and SSE clean shutdown", async (t) => {
  const { app } = await createTestBerryApp({ devAuthBypass: false }, {}, t);
  const { url } = await app.listen();

  assert.equal((await fetch(`${url}/api/admin/settings`)).status, 401);

  const session = await app.store.sessions.create({
    subject: "admin-1",
    name: "Admin",
    email: "",
    avatar: "",
    permissions: {
      admitted: true,
      systemAdmin: true,
      manager: true,
      accessDepartments: ["techdept"],
      managedDepartments: ["techdept"],
      positions: [],
    },
  });
  const admin = await createAdminClient(app, {
    url,
    cookie: `berry_session=${session.id}`,
    csrfToken: session.csrfToken,
  });

  const settingsJson = await admin.get<{
    settings: { mainModel: { apiKey: string } };
  }>("/api/admin/settings");

  assert.equal(settingsJson.settings.mainModel.apiKey, "test-main-key");

  // Missing CSRF rejected with 403; valid CSRF succeeds with 200.
  const badCsrf = await fetch(`${url}/api/admin/settings`, {
    method: "PUT",
    headers: { "Cookie": admin.cookie, "Content-Type": "application/json" },
    body: JSON.stringify(settingsJson.settings),
  });

  assert.equal(badCsrf.status, 403);
  assert.equal(
    (await admin.raw("PUT", "/api/admin/settings", settingsJson.settings))
      .status,
    200,
  );
  assert.equal(app.settings.mainModel.apiKey, "test-main-key");

  // Lightweight /api/admin/status returns live operational flags.
  const statusRes = await admin.get<{
    botPaused: boolean;
    workerRunning: boolean;
  }>("/api/admin/status");

  assert.equal(statusRes.botPaused, false);
  assert.equal(typeof statusRes.workerRunning, "boolean");

  // TypeBox query and body validation allow blank filter params and reject invalid inputs with 400.
  assert.equal(
    (await admin.raw("GET", "/api/admin/logs?level=&scope=&search=")).status,
    200,
  );
  assert.equal(
    (await admin.raw("GET", "/api/admin/logs?limit=abc")).status,
    400,
  );
  assert.equal(
    (await admin.raw("POST", "/api/admin/storage/purge", { olderThanDays: 0 }))
      .status,
    400,
  );

  // /api/admin/llm-calls filtering by purpose & status.
  await app.store.usage.record({
    purpose: "subagent:chat_analyst",
    model: "deepseek-v4-flash",
    chatKey: "group:1054204419",
    status: "ok",
    inputTokens: 1200,
    cachedInputTokens: 400,
    outputTokens: 180,
    durationMs: 620,
    requestPreview: "[user]\n总结最近话题",
    responseText: '{"brief":"ok"}',
    toolCalls: [{ name: "chat_history", arguments: '{"action":"search"}' }],
  });
  await app.store.usage.record({
    purpose: "dialog",
    model: "deepseek-v4-flash",
    chatKey: "group:1054204419",
    status: "error",
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    durationMs: 150,
    error: "upstream 429 rate limited",
  });

  const subCalls = await admin.get<{
    total: number;
    items: {
      purpose: string;
      toolCalls: { name: string }[];
      requestPreview: string | null;
    }[];
  }>("/api/admin/llm-calls?purpose=subagent");

  assert.equal(subCalls.total, 1);
  assert.equal(subCalls.items[0]?.purpose, "subagent:chat_analyst");
  assert.equal(subCalls.items[0]?.toolCalls[0]?.name, "chat_history");
  assert.match(subCalls.items[0]?.requestPreview ?? "", /总结最近话题/);

  const errCalls = await admin.get<{
    total: number;
    items: { status: string; error: string | null }[];
  }>("/api/admin/llm-calls?status=error");

  assert.equal(errCalls.total, 1);
  assert.equal(errCalls.items[0]?.status, "error");
  assert.match(errCalls.items[0]?.error ?? "", /429/);

  // Active SSE connection does not hang app.close() during teardown.
  const sseRes = await admin.raw("GET", "/api/admin/events");

  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
});

test("OIDC PKCE login and callback using openid-client and bitnp-authz", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "test-rsa-1",
    use: "sig",
    alg: "RS256",
  };

  let expectedChallenge = "";
  let expectedNonce = "";
  let issuerUrl = "";
  let currentSub = "sub-admin-1";
  let currentRoles = ["permission-system-admin", "permission-techdept-access"];
  let expectedCode = "auth-code-1";

  const oidcStub = await startStubServer((req, res, bodyText) => {
    const reqUrl = new URL(req.url ?? "/", issuerUrl || "http://127.0.0.1");

    if (reqUrl.pathname === "/.well-known/openid-configuration") {
      sendJson(res, {
        issuer: issuerUrl,
        authorization_endpoint: `${issuerUrl}/authorize`,
        token_endpoint: `${issuerUrl}/token`,
        jwks_uri: `${issuerUrl}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      });

      return;
    }

    if (reqUrl.pathname === "/jwks") {
      sendJson(res, { keys: [jwk] });

      return;
    }

    if (reqUrl.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(bodyText);
      const computedChallenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");

      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("client_id"), "berry-console");
      assert.equal(form.get("client_secret"), "berry-oidc-secret");
      assert.equal(form.get("code"), expectedCode);
      assert.equal(computedChallenge, expectedChallenge);

      const nowSec = Math.floor(Date.now() / 1000);
      const headerB64 = Buffer.from(
        JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-rsa-1" }),
      ).toString("base64url");
      const payloadB64 = Buffer.from(
        JSON.stringify({
          iss: issuerUrl,
          sub: currentSub,
          aud: "berry-console",
          iat: nowSec,
          exp: nowSec + 300,
          nonce: expectedNonce,
          name: "测试账号",
          email: "user@bitnp.net",
          realm_access: { roles: currentRoles },
        }),
      ).toString("base64url");
      const signingInput = `${headerB64}.${payloadB64}`;
      const sigB64 = sign(
        "RSA-SHA256",
        Buffer.from(signingInput),
        privateKey,
      ).toString("base64url");

      sendJson(res, {
        access_token: "acc-token-1",
        token_type: "Bearer",
        expires_in: 300,
        id_token: `${signingInput}.${sigB64}`,
      });

      return;
    }

    res.statusCode = 404;
    res.end();
  }, t);

  issuerUrl = oidcStub.url;

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: false,
      oidcIssuer: oidcStub.url,
      oidcClientId: "berry-console",
      oidcClientSecret: "berry-oidc-secret",
    },
    {},
    t,
  );
  const { url } = await app.listen();

  app.env.publicUrl = url;

  async function runOidcLogin(opts: {
    sub: string;
    roles: string[];
    code: string;
  }) {
    currentSub = opts.sub;
    currentRoles = opts.roles;
    expectedCode = opts.code;

    const loginRes = await fetch(`${url}/api/auth/login?returnTo=%2Flogs`, {
      redirect: "manual",
    });

    assert.equal(loginRes.status, 302);
    const authUrl = new URL(loginRes.headers.get("location") ?? "");

    assert.equal(authUrl.origin, oidcStub.url);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    expectedChallenge = authUrl.searchParams.get("code_challenge") ?? "";
    expectedNonce = authUrl.searchParams.get("nonce") ?? "";
    const state = authUrl.searchParams.get("state") ?? "";

    assert.ok(expectedChallenge && expectedNonce && state);

    const cbUrl = new URL(`${url}/api/auth/callback`);

    cbUrl.searchParams.set("code", opts.code);
    cbUrl.searchParams.set("state", state);

    return fetch(cbUrl, { redirect: "manual" });
  }

  // 1) System admin succeeds.
  const adminCb = await runOidcLogin({
    sub: "sub-admin-1",
    roles: ["permission-system-admin", "permission-techdept-access"],
    code: "auth-code-1",
  });

  assert.equal(adminCb.status, 302);
  assert.equal(adminCb.headers.get("location"), "/logs");
  const adminCookie =
    (adminCb.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  assert.match(adminCookie, /^berry_session=/);
  const adminStatus = (await (
    await fetch(`${url}/api/auth/status`, { headers: { Cookie: adminCookie } })
  ).json()) as {
    state: string;
    user?: {
      subject: string;
      permissions: {
        systemAdmin: boolean;
        managementAccess?: boolean;
        accessDepartments: string[];
      };
    };
  };

  assert.equal(adminStatus.state, "active");
  assert.equal(adminStatus.user?.subject, "sub-admin-1");
  assert.equal(adminStatus.user?.permissions.systemAdmin, true);
  assert.equal(adminStatus.user?.permissions.managementAccess, false);
  assert.deepEqual(adminStatus.user?.permissions.accessDepartments, [
    "techdept",
  ]);

  // 2) Management role (without system-admin) succeeds.
  const mgmtCb = await runOidcLogin({
    sub: "sub-mgmt-1",
    roles: ["permission-management-access", "permission-techdept-access"],
    code: "auth-code-2",
  });
  const mgmtCookie =
    (mgmtCb.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  assert.equal(mgmtCb.status, 302);
  assert.equal(
    (
      await fetch(`${url}/api/admin/overview`, {
        headers: { Cookie: mgmtCookie },
      })
    ).status,
    200,
  );

  // 3) Ordinary member rejected with /login?error=not_admin.
  const memberCb = await runOidcLogin({
    sub: "sub-member-1",
    roles: ["permission-techdept-access"],
    code: "auth-code-3",
  });

  assert.equal(memberCb.status, 302);
  assert.equal(memberCb.headers.get("location"), "/login?error=not_admin");
  assert.equal(memberCb.headers.get("set-cookie"), null);

  // 4) Persisted session lacking both roles is treated as anonymous and rejected with 403.
  const unpriv = await app.store.sessions.create({
    subject: "sub-unpriv",
    name: "Member",
    email: "",
    avatar: "",
    permissions: {
      admitted: true,
      systemAdmin: false,
      managementAccess: false,
      manager: false,
      accessDepartments: ["techdept"],
      managedDepartments: [],
      positions: [],
    },
  });
  const unprivCookie = `berry_session=${unpriv.id}`;

  assert.equal(
    (
      (await (
        await fetch(`${url}/api/auth/status`, {
          headers: { Cookie: unprivCookie },
        })
      ).json()) as { state: string }
    ).state,
    "anonymous",
  );
  assert.equal(
    (
      await fetch(`${url}/api/admin/settings`, {
        headers: { Cookie: unprivCookie },
      })
    ).status,
    403,
  );
});

test("LogHub redaction, filtering, clear endpoint, and formatPrettyLogLine / printStartupBanner smoke", async (t) => {
  const { app } = await createTestBerryApp(
    { devAuthBypass: true, gatewayToken: "gw-super-secret-xyz" },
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

  const admin = await createAdminClient(app);
  const filtered = await admin.get<{
    items: { level: string; message: string }[];
  }>("/api/admin/logs?level=warn&scope=ops-test");

  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0]!.level, "warn");

  assert.equal((await admin.raw("POST", "/api/admin/logs/clear")).status, 200);
  assert.equal(app.logs.list().items.length, 0);

  // Smoke checks for human-readable pretty log formatter & startup banner.
  const prettyErr = formatPrettyLogLine(
    {
      time: Date.UTC(2026, 10, 21, 1, 2, 3, 45),
      level: "error",
      scope: "gateway",
      message: "Delivery failed",
      context: { deliveryId: 7, error: "timeout\nat line 2" },
    },
    false,
  );

  assert.ok(prettyErr.includes("ERROR"));
  assert.ok(prettyErr.includes("[gateway]"));
  assert.ok(prettyErr.includes("Delivery failed"));
  assert.ok(prettyErr.includes("deliveryId=7"));
  assert.ok(prettyErr.includes("timeout"));
  assert.ok(prettyErr.includes("at line 2"));

  // Capture stdout to verify printStartupBanner renders cleanly without throwing.
  const origWrite = process.stdout.write.bind(process.stdout);
  let bannerOut = "";

  process.stdout.write = (chunk: string | Uint8Array) => {
    bannerOut += String(chunk);

    return true;
  };

  try {
    printStartupBanner({
      url: "http://127.0.0.1:3000",
      devAuthBypass: true,
      gatewayConfigured: true,
      guildApiConfigured: false,
      bunkoConfigured: true,
    });
  } finally {
    process.stdout.write = origWrite;
  }

  assert.ok(bannerOut.includes("Berry"));
  assert.ok(bannerOut.includes("http://127.0.0.1:3000"));
});

test("AI traces correlate multi-step calls, surface errors in scope=error, and support ?summary=true & /traces/:id detail", async (t) => {
  const stub = await startStubServer((req, res) => {
    if (req.url === "/img.png") {
      res.setHeader("Content-Type", "image/png");
      res.end(TINY_PNG);

      return;
    }

    if (req.url === "/v1/chat/completions") {
      sendJson(res, {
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
        usage: { prompt_tokens: 120, completion_tokens: 400 },
      });

      return;
    }

    res.statusCode = 404;
    res.end();
  }, t);

  const { app } = await createTestBerryApp(
    { devAuthBypass: true },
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

  // 1) Correlated message trace (vision + gate + dialog + bot reply).
  const { message: userMsg } = await captureText(app, {
    kind: "group",
    chatId: "8801",
    id: "ob-u-1",
    userId: "12345",
    senderName: "测试同学",
    text: "[图片] 这张图写了啥",
    segments: [],
    mentionedBot: true,
    sentAt: Date.now() - 2000,
  });

  await app.media.enqueueMessageAssets(userMsg, [
    { kind: "image", rawUrl: `${stub.url}/img.png`, name: "img.png" },
  ]);
  await app.media.waitForMessages([userMsg.id]);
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
    requestPreview: "FULL_REQUEST_BLOB",
    responseText: JSON.stringify({
      units: [{ kind: "qq_reply", text: "图片刚下载失败了，再发一次试试" }],
    }),
  });
  await captureText(app, {
    kind: "group",
    chatId: "8801",
    id: "ob-bot-1",
    userId: "999999",
    senderName: "树莓娘",
    text: "图片刚下载失败了，再发一次试试",
    segments: [],
    replyToMessageId: "ob-u-1",
    isBot: true,
    sentAt: Date.now() - 500,
  });

  const admin = await createAdminClient(app);

  // Full trace list + summary mode + detail endpoint + message trace + chat traceSummary.
  const traces = await admin.get<{
    items: {
      id: string;
      chatTitle: string;
      triggerMessages: { id: number }[];
      replyMessages: { text: string }[];
      gateDecisions: { action: string }[];
      steps: { purpose: string; requestPreview?: string | null }[];
      outcome: { kind: string };
    }[];
  }>("/api/admin/ai/traces?limit=20");

  assert.equal(traces.items.length, 1);
  const trace = traces.items[0]!;

  assert.equal(trace.chatTitle, "技术保障中心");
  assert.equal(trace.triggerMessages[0]?.id, userMsg.id);
  assert.equal(trace.replyMessages[0]?.text, "图片刚下载失败了，再发一次试试");
  assert.equal(trace.gateDecisions[0]?.action, "reply");
  assert.deepEqual(trace.steps.map((s) => s.purpose).toSorted(), [
    "dialog",
    "vision",
  ]);
  assert.equal(trace.outcome.kind, "reply");

  const summaryRes = await admin.get<{
    items: { id: string; steps: { requestPreview: string | null }[] }[];
  }>("/api/admin/ai/traces?limit=20&summary=true");

  assert.ok(summaryRes.items[0]?.steps.every((s) => s.requestPreview === null));

  const detail = await admin.get<{
    id: string;
    steps: { requestPreview: string | null }[];
  }>(`/api/admin/ai/traces/${encodeURIComponent(trace.id)}`);

  assert.ok(detail.steps.some((s) => s.requestPreview === "FULL_REQUEST_BLOB"));

  const msgTrace = await admin.get<{ chatTitle: string; steps: unknown[] }>(
    `/api/admin/messages/${userMsg.id}/trace`,
  );

  assert.equal(msgTrace.chatTitle, "技术保障中心");
  assert.equal(msgTrace.steps.length, 2);

  const chatMsgs = await admin.get<{
    items: {
      id: number;
      traceSummary?: {
        hasTrace: boolean;
        gateAction: string | null;
        aiCalls: number;
      };
    }[];
  }>(`/api/admin/chats/${encodeURIComponent("group:8801")}/messages`);
  const fetched = chatMsgs.items.find((m) => m.id === userMsg.id);

  assert.equal(fetched?.traceSummary?.hasTrace, true);
  assert.equal(fetched?.traceSummary?.gateAction, "reply");
  assert.equal(fetched?.traceSummary?.aiCalls, 2);

  // 2) scope=error surfaces failed jobs, failed assets, failed deliveries, and failed LLM calls.
  await app.store.jobs.enqueue(
    "jargon_distill",
    "jargon-fail-1",
    "group:8801",
    { chatKey: "group:8801" },
  );
  const claimed = await app.store.jobs.claim(["jargon_distill"]);

  assert.ok(claimed);
  await app.store.jobs.retryOrFail(claimed, "上游模型 502 超时", false);

  const { message: imgFailMsg } = await captureText(app, {
    kind: "group",
    chatId: "8801",
    id: "ob-img-fail",
    userId: "1001",
    senderName: "测试成员",
    text: "[图片]",
    segments: [],
  });
  const badAsset = await app.store.assets.create({
    messageId: imgFailMsg.id,
    chatKey: "group:8801",
    kind: "image",
    rawUrl: "https://example.invalid/broken.png",
  });

  await app.store.assets.markFailed(badAsset.id, "下载图片 HTTP 404");

  const failedDelivery = await app.store.deliveries.create("group:8801", {
    kind: "qq_reply",
    text: "这条投递会失败",
  });

  await app.store.deliveries.updateStatus(failedDelivery.id, {
    status: "failed",
    attempts: 2,
    error: "OneBot 网关断开",
  });

  const { message: callFailMsg } = await captureText(app, {
    kind: "group",
    chatId: "8801",
    id: "ob-llm-fail",
    userId: "1002",
    senderName: "提问成员",
    text: "帮我查一下",
    segments: [],
    mentionedBot: true,
  });

  await app.store.usage.record({
    purpose: "gate",
    model: "gate-mini",
    chatKey: "group:8801",
    status: "ok",
    inputTokens: 100,
    cachedInputTokens: 0,
    outputTokens: 20,
    durationMs: 120,
    messageIds: [callFailMsg.id],
  });
  await app.store.usage.record({
    purpose: "dialog",
    model: "main-llm",
    chatKey: "group:8801",
    status: "error",
    inputTokens: 200,
    cachedInputTokens: 0,
    outputTokens: 0,
    durationMs: 450,
    error: "HTTP 429 rate_limit_exceeded",
    messageIds: [callFailMsg.id],
  });

  const errorTraces = await buildAiTraces(app, { scope: "error", limit: 50 });

  assert.ok(errorTraces.items.every((i) => i.status === "error"));
  assert.ok(errorTraces.items.some((i) => i.id === `job:${claimed.id}`));
  assert.equal(
    errorTraces.items.find((i) => i.id === `msg:${imgFailMsg.id}`)?.outcome
      .label,
    "媒体失败",
  );
  assert.match(
    errorTraces.items.find((i) => i.id === `delivery:${failedDelivery.id}`)
      ?.failedDeliveries[0]?.error ?? "",
    /网关断开/,
  );
  assert.equal(
    errorTraces.items.find((i) => i.id === `msg:${callFailMsg.id}`)?.steps
      .length,
    2,
  );

  const jargonErrors = await buildAiTraces(app, {
    scope: "error",
    purpose: "jargon_distill",
  });

  assert.equal(jargonErrors.total, 1);
  assert.equal(jargonErrors.items[0]!.id, `job:${claimed.id}`);
});
