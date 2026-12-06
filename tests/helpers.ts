import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ModelIds } from "../src/agent/model-ids.ts";
import { BerryApp } from "../src/app.ts";
import type { EnvConfig } from "../src/config/env.ts";
import { loadEnvConfig } from "../src/config/env.ts";
import type { RuntimeSettings } from "../src/config/settings.ts";
import type { ToolActor, ToolContext } from "../src/tools/types.ts";
import type { OneBotSegment } from "../src/types.ts";

export interface RuntimeSettingsPatch {
  bot?: Partial<RuntimeSettings["bot"]>;
  mainModel?: Partial<RuntimeSettings["mainModel"]>;
  gateModel?: Partial<RuntimeSettings["gateModel"]>;
  policy?: Partial<RuntimeSettings["policy"]>;
  guildAutomation?: Partial<RuntimeSettings["guildAutomation"]>;
  bunko?: Partial<RuntimeSettings["bunko"]>;
  groupDigest?: Partial<RuntimeSettings["groupDigest"]>;
  media?: Partial<RuntimeSettings["media"]>;
  social?: Partial<RuntimeSettings["social"]>;
}

export interface StubServer {
  url: string;
  close: () => Promise<void>;
}

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
export const TINY_PNG = Buffer.from(TINY_PNG_BASE64, "base64");
export const TINY_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

export function sendJson(
  res: ServerResponse,
  data: unknown,
  status = 200,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(data));
}

export async function startStubServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    bodyText: string,
  ) => void | Promise<void>,
  t?: TestContext,
): Promise<StubServer> {
  const handlerErrors: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];

    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    const bodyText = Buffer.concat(chunks).toString("utf8");

    try {
      await handler(req, res, bodyText);
    } catch (error) {
      handlerErrors.push(error);
      if (!res.headersSent) {
        sendJson(
          res,
          { error: error instanceof Error ? error.message : String(error) },
          500,
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  let closed = false;
  let checked = false;

  async function close() {
    if (!closed) {
      closed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    if (!checked && handlerErrors.length > 0) {
      checked = true;
      const first = handlerErrors[0];

      throw first instanceof Error ? first : new Error(String(first));
    }
  }

  t?.after(close);

  return {
    url: `http://127.0.0.1:${port}`,
    close,
  };
}

export interface LlmMessage {
  role: string;
  content: unknown;
  tool_calls?: unknown[];
}

export interface LlmRequestBody {
  model?: string;
  messages: LlmMessage[];
  max_tokens?: number;
  reasoning_effort?: string;
  tools?: {
    function: {
      name: string;
      parameters: Record<string, unknown>;
    };
  }[];
  [key: string]: unknown;
}

export const chatReply = (
  content: unknown,
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } = { prompt_tokens: 100, completion_tokens: 20 },
) => ({
  id: "chat-reply",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content:
          typeof content === "string" ? content : JSON.stringify(content),
      },
      finish_reason: "stop",
    },
  ],
  usage,
});

export const chatToolCalls = (
  calls: { id: string; name: string; args: Record<string, unknown> }[],
) => ({
  id: "chat-tools",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: "function",
          function: {
            name: c.name,
            arguments: JSON.stringify(c.args),
          },
        })),
      },
      finish_reason: "tool_calls",
    },
  ],
});

export async function startLlmStub(
  handler: (
    body: LlmRequestBody,
    req: IncomingMessage,
    res: ServerResponse,
  ) => unknown | Promise<unknown>,
  t?: TestContext,
): Promise<StubServer & { v1Url: string; requests: LlmRequestBody[] }> {
  const requests: LlmRequestBody[] = [];
  const stub = await startStubServer(async (req, res, bodyText) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end();

      return;
    }

    const parsed = JSON.parse(bodyText) as LlmRequestBody;

    requests.push(parsed);
    const out = await handler(parsed, req, res);

    if (!res.headersSent && !res.writableEnded) {
      sendJson(res, out ?? chatReply({ units: [] }));
    }
  }, t);

  return { ...stub, v1Url: `${stub.url}/v1`, requests };
}

export interface GatewayCall {
  action: string;
  method: string;
  path: string;
  body: Record<string, unknown>;
}

export type GatewayActionHandler = (
  body: Record<string, unknown>,
  req: IncomingMessage,
  res: ServerResponse,
) => unknown | Promise<unknown>;

export async function startGatewayStub(
  actions: Record<string, GatewayActionHandler> = {},
  t?: TestContext,
): Promise<StubServer & { calls: GatewayCall[] }> {
  const calls: GatewayCall[] = [];
  let seq = 0;

  const stub = await startStubServer(async (req, res, bodyText) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/healthz") {
      sendJson(res, { status: "ok" });

      return;
    }

    const body = bodyText
      ? (JSON.parse(bodyText) as Record<string, unknown>)
      : {};
    const match = /^\/api\/v1\/accounts\/[^/]+\/(.+)$/.exec(url.pathname);
    const action = match?.[1] ?? url.pathname.split("/").pop() ?? "";

    calls.push({
      action,
      method: req.method ?? "",
      path: req.url ?? "",
      body,
    });

    const handler =
      actions[action] ??
      Object.entries(actions).find(
        ([k]) => k.endsWith("*") && action.startsWith(k.slice(0, -1)),
      )?.[1] ??
      actions["*"];

    if (handler) {
      const out = await handler(body, req, res);

      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, out);
      }

      return;
    }

    seq += 1;
    const data = action.endsWith("_msg_async")
      ? { message_id: `gw-msg-${seq}` }
      : action.includes("history")
        ? { messages: [] }
        : action.endsWith("_list")
          ? []
          : {};

    sendJson(res, { status: "ok", retcode: 0, data });
  }, t);

  return { ...stub, calls };
}

export interface StubKeycloakUser {
  id: string;
  username: string;
  firstName?: string;
  enabled?: boolean;
  qq?: string;
  roles?: string[];
  groups?: { id: string; name: string; path: string }[];
}

export async function startKeycloakStub(
  users: StubKeycloakUser[] | (() => StubKeycloakUser[]),
  t?: TestContext,
  options?: {
    onRoleLookup?: (
      user: StubKeycloakUser,
      res: ServerResponse,
    ) => unknown | undefined;
  },
): Promise<
  StubServer & {
    env: Pick<
      EnvConfig,
      | "oidcIssuer"
      | "keycloakAdminUrl"
      | "keycloakClientId"
      | "keycloakClientSecret"
    >;
  }
> {
  const getUsers = () => (typeof users === "function" ? users() : users);
  const toKcUser = (u: StubKeycloakUser) => ({
    id: u.id,
    username: u.username,
    ...(u.firstName === undefined ? {} : { firstName: u.firstName }),
    enabled: u.enabled ?? true,
    attributes: u.qq ? { qq_number: [u.qq] } : {},
  });

  const stub = await startStubServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/realms/bitnp/protocol/openid-connect/token") {
      sendJson(res, { access_token: "kc-tok", expires_in: 300 });

      return;
    }

    const list = getUsers();

    if (url.pathname === "/admin/realms/bitnp/users") {
      const q = url.searchParams.get("q") ?? "";
      const search = url.searchParams.get("search") ?? "";
      const matches = list.filter((u) => {
        if (q) {
          return u.qq !== undefined && `qq_number:${u.qq}` === q;
        }

        if (search) {
          return (
            (u.firstName ?? "").includes(search) || u.username.includes(search)
          );
        }

        return false;
      });

      sendJson(res, matches.map(toKcUser));

      return;
    }

    for (const u of list) {
      if (url.pathname === `/admin/realms/bitnp/users/${u.id}`) {
        sendJson(res, toKcUser(u));

        return;
      }

      if (
        url.pathname ===
        `/admin/realms/bitnp/users/${u.id}/role-mappings/realm/composite`
      ) {
        if (options?.onRoleLookup) {
          const custom = options.onRoleLookup(u, res);

          if (res.writableEnded) {
            return;
          }

          if (custom !== undefined) {
            sendJson(res, custom);

            return;
          }
        }

        sendJson(
          res,
          (u.roles ?? []).map((name) => ({ name })),
        );

        return;
      }

      if (url.pathname === `/admin/realms/bitnp/users/${u.id}/groups`) {
        sendJson(res, u.groups ?? []);

        return;
      }
    }

    sendJson(res, {}, 404);
  }, t);

  return {
    ...stub,
    env: {
      oidcIssuer: `${stub.url}/realms/bitnp`,
      keycloakAdminUrl: `${stub.url}/admin/realms/bitnp`,
      keycloakClientId: "berry-admin",
      keycloakClientSecret: "kc-sec",
    },
  };
}

export interface RecordedApiRequest {
  method: string;
  path: string;
  auth: string | undefined;
  actor: string | undefined;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export async function startJsonApiStub(
  handler: (ctx: {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    method: string;
    bodyText: string;
    body: unknown;
  }) => unknown | Promise<unknown>,
  t?: TestContext,
): Promise<StubServer & { requests: RecordedApiRequest[] }> {
  const requests: RecordedApiRequest[] = [];
  const stub = await startStubServer(async (req, res, bodyText) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const body = bodyText
      ? (() => {
          try {
            return JSON.parse(bodyText) as unknown;
          } catch {
            return bodyText;
          }
        })()
      : null;

    requests.push({
      method,
      path: req.url ?? "",
      auth: req.headers.authorization,
      actor: req.headers["x-act-as-subject"] as string | undefined,
      headers: req.headers,
      body,
    });

    const out = await handler({ req, res, url, method, bodyText, body });

    if (!res.headersSent && !res.writableEnded) {
      if (out === undefined) {
        res.statusCode = 404;
        res.end();
      } else {
        sendJson(res, out);
      }
    }
  }, t);

  return { ...stub, requests };
}

export const startGuildStub = startJsonApiStub;
export const startBunkoStub = startJsonApiStub;

export interface AdminClient {
  url: string;
  csrfToken: string;
  cookie: string;
  raw: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<Response>;
  get: <T = unknown>(path: string) => Promise<T>;
  post: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  put: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  patch: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  del: <T = unknown>(path: string) => Promise<T>;
}

export async function createAdminClient(
  app: BerryApp,
  opts: { url?: string; cookie?: string; csrfToken?: string } = {},
): Promise<AdminClient> {
  const url = opts.url ?? (await app.listen()).url;
  const cookie = opts.cookie ?? "";
  let csrfToken = opts.csrfToken ?? "";

  if (!csrfToken) {
    const statusRes = await fetch(`${url}/api/auth/status`, {
      headers: cookie ? { Cookie: cookie } : undefined,
    });
    const statusJson = (await statusRes.json()) as { csrfToken?: string };

    csrfToken = statusJson.csrfToken ?? "";
  }

  function raw(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ) {
    const headers: Record<string, string> = {};

    if (cookie) {
      headers.Cookie = cookie;
    }

    if (method !== "GET" && method !== "HEAD" && csrfToken) {
      headers["X-CSRF-Token"] = csrfToken;
    }

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    Object.assign(headers, extraHeaders);

    return fetch(`${url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const json = async <T>(method: string, path: string, body?: unknown) =>
    (await (await raw(method, path, body)).json()) as T;

  return {
    url,
    csrfToken,
    cookie,
    raw,
    get: <T = unknown>(path: string) => json<T>("GET", path),
    post: <T = unknown>(path: string, body?: unknown) =>
      json<T>("POST", path, body),
    put: <T = unknown>(path: string, body?: unknown) =>
      json<T>("PUT", path, body),
    patch: <T = unknown>(path: string, body?: unknown) =>
      json<T>("PATCH", path, body),
    del: <T = unknown>(path: string) => json<T>("DELETE", path),
  };
}

export async function createTestBerryApp(
  overrides: Partial<EnvConfig> = {},
  settingsPatch: RuntimeSettingsPatch = {},
  t?: TestContext,
): Promise<{
  app: BerryApp;
  cleanup: () => Promise<void>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), "berry-test-"));
  let app: BerryApp | null = null;

  async function cleanup() {
    if (app) {
      await app.close();
      app = null;
    }

    await rm(dataDir, { recursive: true, force: true });
  }

  t?.after(cleanup);

  const env = loadEnvConfig({
    BERRY_HOST: "127.0.0.1",
    BERRY_PORT: "0",
    BERRY_DATA_DIR: dataDir,
    BERRY_BOT_QQ: "999999",
    BERRY_MAIN_API_KEY: "test-main-key",
    BERRY_MAIN_MODEL: "gpt-test-main",
    BERRY_GATE_API_KEY: "test-gate-key",
    BERRY_GATE_MODEL: "gpt-test-gate",
    BERRY_SHORTLINK_ORIGIN: "",
  });

  Object.assign(env, overrides);
  app = await BerryApp.create(env, { startBackground: false });

  await app.updateSettings({
    ...app.settings,
    bot: {
      ...app.settings.bot,
      replyPaceMinMs: 0,
      replyPaceMaxMs: 0,
      ...settingsPatch.bot,
    },
    mainModel: { ...app.settings.mainModel, ...settingsPatch.mainModel },
    gateModel: { ...app.settings.gateModel, ...settingsPatch.gateModel },
    policy: { ...app.settings.policy, ...settingsPatch.policy },
    guildAutomation: {
      ...app.settings.guildAutomation,
      ...settingsPatch.guildAutomation,
    },
    bunko: {
      ...app.settings.bunko,
      ...settingsPatch.bunko,
    },
    groupDigest: {
      ...app.settings.groupDigest,
      ...settingsPatch.groupDigest,
    },
    media: { ...app.settings.media, ...settingsPatch.media },
    social: { ...app.settings.social, ...settingsPatch.social },
  });

  return { app, cleanup };
}

export const captureText = (
  app: BerryApp,
  input: {
    kind: "group" | "private";
    chatId: string;
    id: string;
    userId: string;
    senderName: string;
    text: string;
    mentionedBot?: boolean;
    isBot?: boolean;
    replyToMessageId?: string | null;
    segments?: OneBotSegment[];
    sentAt?: number;
  },
) =>
  app.store.messages.capture({
    kind: input.kind,
    chatId: input.chatId,
    onebotMessageId: input.id,
    userId: input.userId,
    senderName: input.senderName,
    text: input.text,
    segments: input.segments ?? [{ type: "text", data: { text: input.text } }],
    replyToMessageId: input.replyToMessageId ?? null,
    isBot: input.isBot ?? false,
    mentionedBot: input.mentionedBot ?? false,
    sentAt: input.sentAt ?? Date.now(),
  });

export const makeToolContext = (
  app: BerryApp,
  actor: Partial<ToolActor> & Pick<ToolActor, "chatKey" | "role">,
  ids = new ModelIds(),
): ToolContext => ({
  services: app.services,
  ids,
  actor: {
    senderQQ: "10001",
    actorSubject: null,
    actorName: actor.role,
    ...actor,
  },
});

export async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }

    await delay(25);
  }

  throw new Error("waitUntil timed out");
}
