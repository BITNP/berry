import type { Static, TProperties } from "typebox";
import { Type } from "typebox";
import * as Value from "typebox/value";

import type { EnvConfig } from "./env.ts";

export const DEFAULT_PERSONA = `你是北京理工大学网络开拓者协会（BITNP，简称“网协”）的吉祥物兼值班小助手“树莓娘”。
性格可靠、直率、带点小傲娇和主见，用自然口语和群友交流，不装腔、不无脑讨好，避免官方套话与无意义感叹号。
回答技术问题、协查任务或操作公会看板前，先核对事实与权限，不确定时不编造。`;

export const DEFAULT_BOT_APPEARANCE =
  "由网协数字媒体部（现数字媒体中心）设计的日系二次元萌系/Q版少女：珊瑚橙粉色（桃粉偏橙）长双马尾、齐刘海带呆毛、左侧一股细麻花辫，紫色渐变大眼睛；头戴白底粉内耳长兔耳发箍，双马尾扎有白绿条纹蝴蝶结发饰与明黄色丝带，双耳垂挂红果绿叶浆果状细长吊坠耳饰；身穿粉白配色露肩荷叶边连衣裙（胸前白色交叉绑带、领口浅紫颈环配红橙蝴蝶结、白色灯笼长袖、裙摆白色心形花边）搭白色过膝袜。并非动物（如奶牛、猫、狗等）、蓝发或其他发色角色，也非三次元真人。";

const section = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { default: {}, additionalProperties: false });

const intRange = (minimum: number, maximum: number, def: number) =>
  Type.Integer({ minimum, maximum, default: def });

const digitList = () =>
  Type.Array(Type.String({ pattern: "^\\d+$" }), { default: [] });

export const scheduleSpecSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("once"),
    at: Type.String({ minLength: 1 }),
  }),
  Type.Object({
    kind: Type.Literal("interval"),
    everySeconds: Type.Optional(Type.Integer({ minimum: 1 })),
    everyMinutes: Type.Optional(Type.Integer({ minimum: 1 })),
    everyHours: Type.Optional(Type.Integer({ minimum: 1 })),
    everyDays: Type.Optional(Type.Integer({ minimum: 1 })),
  }),
  Type.Object({
    kind: Type.Literal("daily"),
    time: Type.String({ minLength: 1 }),
  }),
  Type.Object({
    kind: Type.Literal("weekly"),
    weekdays: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    time: Type.String({ minLength: 1 }),
  }),
  Type.Object({
    kind: Type.Literal("monthly"),
    daysOfMonth: Type.Array(Type.Integer({ minimum: 1, maximum: 31 }), {
      minItems: 1,
    }),
    time: Type.String({ minLength: 1 }),
  }),
  Type.Object({
    kind: Type.Literal("yearly"),
    month: Type.Integer({ minimum: 1, maximum: 12 }),
    day: Type.Integer({ minimum: 1, maximum: 31 }),
    time: Type.String({ minLength: 1 }),
  }),
]);

export const thinkingEffortSchema = Type.Union([
  Type.Literal("none"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
]);

export type ThinkingEffort = Static<typeof thinkingEffortSchema>;

export const mcpServerSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, pattern: "^[a-zA-Z0-9_-]+$" }),
    enabled: Type.Boolean({ default: true }),
    transport: Type.Union([Type.Literal("stdio"), Type.Literal("http")]),
    command: Type.Optional(Type.String()),
    args: Type.Optional(Type.Array(Type.String())),
    url: Type.Optional(Type.String()),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    allowedTools: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

export const runtimeSettingsSchema = Type.Object(
  {
    bot: section({
      botQQ: Type.String({ pattern: "^\\d*$", default: "" }),
      names: Type.Array(Type.String(), {
        default: ["树莓娘", "树莓", "berry"],
      }),
      personaPrompt: Type.String({ default: DEFAULT_PERSONA }),
      appearance: Type.String({ default: DEFAULT_BOT_APPEARANCE }),
      timezone: Type.String({ default: "Asia/Shanghai" }),
      paused: Type.Boolean({ default: false }),
      replyPaceMinMs: intRange(0, 5000, 600),
      replyPaceMaxMs: intRange(0, 8000, 1800),
    }),
    mainModel: section({
      baseURL: Type.String({ default: "https://api.openai.com/v1" }),
      apiKey: Type.String({ default: "" }),
      model: Type.String({ default: "gpt-4.1-mini" }),
      contextTokens: Type.Integer({ minimum: 8192, default: 128_000 }),
      maxOutputTokens: Type.Integer({ minimum: 256, default: 4096 }),
      temperature: Type.Number({ minimum: 0, maximum: 2, default: 0.3 }),
      timeoutMs: Type.Integer({ minimum: 1000, default: 120_000 }),
      thinkingEffort: Type.Union(thinkingEffortSchema.anyOf, {
        default: "none",
      }),
      taskThinkingEffort: Type.Record(Type.String(), thinkingEffortSchema, {
        default: {},
      }),
      taskMaxOutputTokens: Type.Record(
        Type.String(),
        Type.Integer({ minimum: 64, maximum: 65_536 }),
        { default: {} },
      ),
    }),
    gateModel: section({
      baseURL: Type.String({ default: "https://api.openai.com/v1" }),
      apiKey: Type.String({ default: "" }),
      model: Type.String({ default: "gpt-4.1-nano" }),
      minConfidence: Type.Number({ minimum: 0, maximum: 1, default: 0.65 }),
      failClosed: Type.Boolean({ default: true }),
      batchWindowMs: intRange(100, 10_000, 1000),
      contextMessages: intRange(0, 40, 15),
      timeoutMs: Type.Integer({ minimum: 1000, default: 25_000 }),
      cooldownWindowMinutes: intRange(1, 60, 10),
      proactiveSoftLimit: intRange(0, 50, 5),
      cooldownMinConfidence: Type.Number({
        minimum: 0,
        maximum: 1,
        default: 0.82,
      }),
    }),
    policy: section({
      privateDefaultEnabled: Type.Boolean({ default: true }),
      privateAccessMode: Type.Union(
        [
          Type.Literal("all"),
          Type.Literal("members_and_admins"),
          Type.Literal("admins_only"),
        ],
        { default: "all" },
      ),
      groupDefaultMode: Type.Union(
        [
          Type.Literal("off"),
          Type.Literal("mention_only"),
          Type.Literal("smart_observe"),
        ],
        { default: "mention_only" },
      ),
      adminBypassGate: Type.Boolean({ default: true }),
      adminQQs: digitList(),
      allowedGroups: digitList(),
    }),
    guildAutomation: section({
      enabled: Type.Boolean({ default: false }),
      pollSeconds: Type.Integer({ minimum: 10, default: 60 }),
      dueReminderEnabled: Type.Boolean({ default: true }),
      dueAdvanceHours: Type.Number({ minimum: 0.5, default: 24 }),
      assignmentsEnabled: Type.Boolean({ default: true }),
      weeklyReportEnabled: Type.Boolean({ default: true }),
      weeklySchedule: Type.Union([scheduleSpecSchema, Type.Null()], {
        default: null,
      }),
      weeklyFolderId: Type.String({ default: "" }),
    }),
    bunko: section({
      autoRecordFolderId: Type.String({ default: "" }),
    }),
    groupDigest: section({
      enabled: Type.Boolean({ default: false }),
      groups: digitList(),
      intervalMinutes: Type.Integer({ minimum: 5, default: 60 }),
      minMessages: Type.Integer({ minimum: 1, default: 3 }),
      prompt: Type.String({
        default: "整理这段时间内有价值的群聊讨论、技术结论、争议和后续事项。",
      }),
      folderId: Type.String({ default: "" }),
    }),
    mcpServers: Type.Array(mcpServerSchema, { default: [] }),
    media: section({
      autoAnalyzeImages: Type.Boolean({ default: true }),
      visionBaseURL: Type.String({ default: "" }),
      visionApiKey: Type.String({ default: "" }),
      visionModel: Type.String({ default: "" }),
      autoTranscribeAudio: Type.Boolean({ default: false }),
      audioBaseURL: Type.String({ default: "" }),
      audioApiKey: Type.String({ default: "" }),
      audioModel: Type.String({ default: "whisper-1" }),
      expandForwards: Type.Boolean({ default: true }),
    }),
    social: section({
      styleDistillEnabled: Type.Boolean({ default: false }),
      styleDistillIntervalHours: intRange(1, 168, 24),
      styleDistillMinMessages: intRange(10, 500, 30),
      jargonLearnEnabled: Type.Boolean({ default: false }),
      jargonIntervalHours: intRange(1, 168, 12),
      jargonMinMessages: intRange(10, 500, 30),
      jargonAutoApprove: Type.Boolean({ default: false }),
      impressionUpdateEnabled: Type.Boolean({ default: false }),
      impressionIntervalHours: intRange(1, 168, 24),
      impressionMinMessages: intRange(3, 200, 8),
      stickerCollectEnabled: Type.Boolean({ default: false }),
      stickerAutoApprove: Type.Boolean({ default: false }),
      stickerMaxCount: intRange(10, 2000, 200),
    }),
    storage: section({
      autoPurgeEnabled: Type.Boolean({ default: true }),
      llmTracesRetentionDays: intRange(1, 365, 7),
      archivedTapeRetentionDays: intRange(1, 365, 7),
      runtimeLogsRetentionDays: intRange(1, 365, 14),
    }),
  },
  { additionalProperties: false },
);

export type RuntimeSettings = Static<typeof runtimeSettingsSchema>;
export type McpServerConfig = Static<typeof mcpServerSchema>;

export const seedSettingsFromEnv = (env: EnvConfig): RuntimeSettings =>
  parseSettings({
    bot: { botQQ: env.botQQ },
    policy: { allowedGroups: env.allowedGroups },
    mainModel: {
      baseURL: env.mainBaseUrl,
      apiKey: env.mainApiKey,
      model: env.mainModel,
    },
    gateModel: {
      baseURL: env.gateBaseUrl,
      apiKey: env.gateApiKey,
      model: env.gateModel,
    },
  });

export function parseSettings(input: unknown): RuntimeSettings {
  const defaulted = Value.Clean(
    runtimeSettingsSchema,
    Value.Default(runtimeSettingsSchema, structuredClone(input ?? {})),
  ) as RuntimeSettings;

  if (!Value.Check(runtimeSettingsSchema, defaulted)) {
    const details = [...Value.Errors(runtimeSettingsSchema, defaulted)]
      .map((err) => `${err.instancePath || "/"} ${err.message}`)
      .join("; ");

    throw new Error(`Invalid runtime settings: ${details}`);
  }

  for (const [label, url] of [
    ["mainModel.baseURL", defaulted.mainModel.baseURL],
    ["gateModel.baseURL", defaulted.gateModel.baseURL],
    ["media.visionBaseURL", defaulted.media.visionBaseURL],
    ["media.audioBaseURL", defaulted.media.audioBaseURL],
  ] as const) {
    if (
      url &&
      (!URL.canParse(url) ||
        !["http:", "https:"].includes(new URL(url).protocol))
    ) {
      throw new Error(`${label} must be an http(s) URL`);
    }
  }

  if (
    defaulted.mainModel.contextTokens <=
    defaulted.mainModel.maxOutputTokens + 4096
  ) {
    throw new Error(
      "mainModel.contextTokens must exceed maxOutputTokens + 4096",
    );
  }

  defaulted.policy.allowedGroups = [...new Set(defaulted.policy.allowedGroups)];

  return defaulted;
}

const NO_THINKING_PURPOSES = new Set([
  "compaction",
  "impression_update",
  "jargon_distill",
  "memory_update",
  "style_distill",
]);

export function resolveThinkingEffort(
  settings: RuntimeSettings,
  purpose: string,
  fallback?: ThinkingEffort,
): ThinkingEffort {
  const overrides = settings.mainModel.taskThinkingEffort;
  const exact = overrides[purpose];

  if (exact) {
    return exact;
  }

  if (purpose.startsWith("subagent:") && overrides.subagent) {
    return overrides.subagent;
  }

  if (fallback) {
    return fallback;
  }

  const base = settings.mainModel.thinkingEffort;

  if (NO_THINKING_PURPOSES.has(purpose)) {
    return "none";
  }

  if (purpose === "subagent" || purpose.startsWith("subagent:")) {
    return base === "none" ? "none" : "low";
  }

  return base;
}

export const DEFAULT_TASK_MAX_OUTPUT_TOKENS: Record<string, number> = {
  gate: 2048,
  vision: 2048,
};

export function resolveMaxOutputTokens(
  settings: RuntimeSettings,
  purpose: string,
): number {
  const overrides = settings.mainModel.taskMaxOutputTokens;
  const exact = overrides[purpose];

  if (exact !== undefined) {
    return exact;
  }

  if (purpose.startsWith("subagent:") && overrides.subagent !== undefined) {
    return overrides.subagent;
  }

  return (
    DEFAULT_TASK_MAX_OUTPUT_TOKENS[purpose] ??
    settings.mainModel.maxOutputTokens
  );
}

export function isGroupAllowed(
  settings: Pick<RuntimeSettings, "policy">,
  groupId: string,
): boolean {
  const allowlist = settings.policy.allowedGroups;

  return allowlist.length === 0 || allowlist.includes(groupId);
}
