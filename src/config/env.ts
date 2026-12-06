import { resolve } from "node:path";

export interface EnvConfig {
  host: string;
  port: number;
  publicUrl: string;
  dataDir: string;
  gatewayUrl: string;
  gatewayAccount: string;
  gatewayToken: string;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  devAuthBypass: boolean;
  devAuthSubject: string;
  devAuthName: string;
  keycloakAdminUrl: string;
  keycloakClientId: string;
  keycloakClientSecret: string;
  keycloakQqAttr: string;
  guildApiUrl: string;
  guildInternalToken: string;
  guildPublicUrl: string;
  bunkoApiUrl: string;
  bunkoApiKey: string;
  bunkoNotificationToken: string;
  bunkoPublicUrl: string;
  bunkoWorkspaceSlug: string;
  shortlinkOrigin: string;
  botQQ: string;
  allowedGroups: string[];
  mainBaseUrl: string;
  mainApiKey: string;
  mainModel: string;
  gateBaseUrl: string;
  gateApiKey: string;
  gateModel: string;
}

type RawEnv = Record<string, string | undefined>;

const readEnv = (env: RawEnv, key: string, fallback = ""): string =>
  (env[key] ?? fallback).trim();

const readUrl = (env: RawEnv, key: string, fallback = ""): string =>
  readEnv(env, key, fallback).replace(/\/+$/, "");

function readBool(env: RawEnv, key: string, fallback = false): boolean {
  const value = readEnv(env, key).toLowerCase();

  return value ? ["1", "on", "true", "yes"].includes(value) : fallback;
}

function readPort(env: RawEnv, key: string, fallback: number): number {
  const raw = readEnv(env, key);

  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(`Invalid port in ${key}: ${raw}`);
  }

  return parsed;
}

function readDigitList(env: RawEnv, key: string): string[] {
  const raw = readEnv(env, key);

  if (!raw) {
    return [];
  }

  const values = raw.split(/[\s,]+/).filter(Boolean);

  for (const item of values) {
    if (!/^\d+$/.test(item)) {
      throw new Error(`Invalid numeric ID in ${key}: ${item}`);
    }
  }

  return [...new Set(values)];
}

export function loadEnvConfig(env: RawEnv = process.env): EnvConfig {
  const publicUrl = readUrl(env, "BERRY_PUBLIC_URL", "http://127.0.0.1:3220");

  if (
    !URL.canParse(publicUrl) ||
    !["http:", "https:"].includes(new URL(publicUrl).protocol)
  ) {
    throw new Error(`BERRY_PUBLIC_URL must be an http(s) URL: ${publicUrl}`);
  }

  return {
    host: readEnv(env, "BERRY_HOST", "127.0.0.1"),
    port: readPort(env, "BERRY_PORT", 3220),
    publicUrl,
    dataDir: resolve(readEnv(env, "BERRY_DATA_DIR", "./data")),
    gatewayUrl: readUrl(env, "BERRY_GATEWAY_URL"),
    gatewayAccount: readEnv(env, "BERRY_GATEWAY_ACCOUNT", "qq"),
    gatewayToken: readEnv(env, "BERRY_GATEWAY_TOKEN"),
    oidcIssuer: readUrl(env, "BERRY_OIDC_ISSUER"),
    oidcClientId: readEnv(env, "BERRY_OIDC_CLIENT_ID"),
    oidcClientSecret: readEnv(env, "BERRY_OIDC_CLIENT_SECRET"),
    devAuthBypass: readBool(env, "BERRY_DEV_AUTH_BYPASS", false),
    devAuthSubject: readEnv(env, "BERRY_DEV_AUTH_SUBJECT", "dev-admin"),
    devAuthName: readEnv(env, "BERRY_DEV_AUTH_NAME", "Dev Admin"),
    keycloakAdminUrl: readUrl(env, "BERRY_KEYCLOAK_ADMIN_URL"),
    keycloakClientId: readEnv(env, "BERRY_KEYCLOAK_CLIENT_ID"),
    keycloakClientSecret: readEnv(env, "BERRY_KEYCLOAK_CLIENT_SECRET"),
    keycloakQqAttr: readEnv(env, "BERRY_KEYCLOAK_QQ_ATTR", "qq_number"),
    guildApiUrl: readUrl(env, "BERRY_GUILD_API_URL"),
    guildInternalToken: readEnv(env, "BERRY_GUILD_INTERNAL_TOKEN"),
    guildPublicUrl: readUrl(env, "BERRY_GUILD_PUBLIC_URL"),
    bunkoApiUrl: readUrl(env, "BERRY_BUNKO_API_URL"),
    bunkoApiKey: readEnv(env, "BERRY_BUNKO_API_KEY"),
    bunkoNotificationToken: readEnv(env, "BERRY_BUNKO_NOTIFICATION_TOKEN"),
    bunkoPublicUrl: readUrl(env, "BERRY_BUNKO_PUBLIC_URL"),
    bunkoWorkspaceSlug: readEnv(env, "BERRY_BUNKO_WORKSPACE_SLUG", "bitnp"),
    shortlinkOrigin: readUrl(
      env,
      "BERRY_SHORTLINK_ORIGIN",
      "https://p.bitnp.net",
    ),
    botQQ: readEnv(env, "BERRY_BOT_QQ"),
    allowedGroups: readDigitList(env, "BERRY_ALLOWED_GROUPS"),
    mainBaseUrl: readEnv(
      env,
      "BERRY_MAIN_BASE_URL",
      "https://api.openai.com/v1",
    ),
    mainApiKey: readEnv(env, "BERRY_MAIN_API_KEY"),
    mainModel: readEnv(env, "BERRY_MAIN_MODEL", "gpt-4.1-mini"),
    gateBaseUrl: readEnv(
      env,
      "BERRY_GATE_BASE_URL",
      "https://api.openai.com/v1",
    ),
    gateApiKey: readEnv(env, "BERRY_GATE_API_KEY"),
    gateModel: readEnv(env, "BERRY_GATE_MODEL", "gpt-4.1-nano"),
  };
}
