export type TagType =
  "default" | "info" | "success" | "warning" | "error" | "primary";

export interface LlmToolCallItem {
  id?: string;
  name: string;
  arguments: string;
  ok?: boolean;
  result?: string;
  durationMs?: number;
}

export interface LlmCallRow {
  id: number;
  day: string;
  purpose: string;
  model: string;
  chatKey: string | null;
  status: "ok" | "error";
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  durationMs: number;
  requestPreview: string | null;
  responseText: string | null;
  toolCalls: LlmToolCallItem[];
  error: string | null;
  cacheWarning: string | null;
  jobId?: number | null;
  messageIds?: number[];
  createdAt: number;
}

export interface TraceAssetView {
  id: number;
  messageId: number;
  kind: "image" | "audio" | "forward" | "file";
  rawUrl: string;
  filePath: string | null;
  mimeType: string;
  transcript: string | null;
  status: "pending" | "ready" | "failed";
  error: string | null;
}

export interface TraceMessageSnippet {
  id: number;
  onebotMessageId: string;
  senderName: string;
  userId: string;
  isBot: boolean;
  text: string;
  sentAt: number;
  replyToMessageId: string | null;
  assets: TraceAssetView[];
}

export interface TraceGateDecision {
  id: number;
  chatKey: string;
  messageId: number | null;
  action: "reply" | "memory" | "ignore";
  stage: string;
  confidence: number;
  reason: string;
  model: string;
  durationMs: number;
  createdAt: number;
}

export interface TraceOutcome {
  kind:
    | "reply"
    | "reaction"
    | "silent"
    | "ignore"
    | "memory"
    | "vision"
    | "error"
    | "other";
  label: string;
  preview: string;
}

export interface TraceFailedJob {
  id: number;
  kind: string;
  label: string;
  lane: "gate" | "dialog" | "background";
  summary: string;
  attempts: number;
  lastError: string;
  updatedAt: number;
}

export interface TraceFailedDelivery {
  id: number;
  kind: "qq_reply" | "qq_forward" | "qq_reaction" | "qq_poke" | "qq_image";
  label: string;
  summary: string;
  attempts: number;
  error: string;
  updatedAt: number;
}

export interface AiTraceView {
  id: string;
  kind: "message" | "job" | "delivery" | "standalone";
  chatKey: string | null;
  chatTitle: string;
  chatKind: "group" | "private" | null;
  triggerMessages: TraceMessageSnippet[];
  quotedMessages: TraceMessageSnippet[];
  replyMessages: TraceMessageSnippet[];
  instruction: string | null;
  gateDecisions: TraceGateDecision[];
  steps: LlmCallRow[];
  failedJobs: TraceFailedJob[];
  failedDeliveries: TraceFailedDelivery[];
  status: "ok" | "error";
  outcome: TraceOutcome;
  totalDurationMs: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  hasCacheWarning: boolean;
  startedAt: number;
  endedAt: number;
}

export interface MessageTraceSummary {
  gateAction: "reply" | "memory" | "ignore" | null;
  gateReason: string | null;
  aiCalls: number;
  aiErrors: number;
  hasTrace: boolean;
}

export interface ParsedDialogUnit {
  kind: "qq_reply" | "qq_reaction" | "qq_forward" | "qq_poke" | "qq_image";
  label: string;
  tagType: TagType;
  summary: string;
}

export function formatDurationHuman(ms: number): string {
  if (ms >= 60_000) {
    return `${(ms / 60_000).toFixed(1)}m`;
  }

  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`;
  }

  return `${Math.round(ms)}ms`;
}

const OUTCOME_TAG: Record<TraceOutcome["kind"], TagType> = {
  reply: "primary",
  reaction: "info",
  vision: "info",
  memory: "success",
  error: "error",
  silent: "default",
  ignore: "default",
  other: "default",
};

export const outcomeTagType = (kind: TraceOutcome["kind"]): TagType =>
  OUTCOME_TAG[kind] ?? "default";

export function gateActionMeta(
  action: string | null | undefined,
  prefix = "",
): { label: string; type: "primary" | "success" | "default" } | null {
  if (action === "reply") {
    return { label: `${prefix}回复`, type: "primary" };
  }

  if (action === "memory") {
    return { label: `${prefix}记忆`, type: "success" };
  }

  if (action === "ignore") {
    return { label: `${prefix}忽略`, type: "default" };
  }

  return null;
}

function tryJsonObject(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  const trimmed = raw?.trim();

  if (!trimmed?.startsWith("{")) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);

    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseDialogUnits(
  raw: string | null | undefined,
): ParsedDialogUnit[] | null {
  const parsed = tryJsonObject(raw);

  if (!parsed || !Array.isArray(parsed.units)) {
    return null;
  }

  const out: ParsedDialogUnit[] = [];

  for (const u of parsed.units as Record<string, unknown>[]) {
    if (u.kind === "qq_reply") {
      out.push({
        kind: "qq_reply",
        label: "发送回复",
        tagType: "primary",
        summary: String(u.text ?? ""),
      });
    } else if (u.kind === "qq_forward") {
      const count = Array.isArray(u.items) ? u.items.length : 0;

      out.push({
        kind: "qq_forward",
        label: `合并转发 (${count})`,
        tagType: "primary",
        summary: String(u.title ?? u.text ?? ""),
      });
    } else if (u.kind === "qq_reaction") {
      out.push({
        kind: "qq_reaction",
        label: u.remove ? "取消表情" : "贴表情",
        tagType: "info",
        summary: String(u.emojiId ?? ""),
      });
    } else if (u.kind === "qq_poke") {
      out.push({
        kind: "qq_poke",
        label: "戳一戳",
        tagType: "info",
        summary: u.userRef ? `戳了戳 ${String(u.userRef)}` : "戳了戳对方",
      });
    } else if (u.kind === "qq_image") {
      out.push({
        kind: "qq_image",
        label: "发送表情包",
        tagType: "info",
        summary:
          typeof u.stickerId === "number"
            ? `表情包 #${u.stickerId}`
            : "发送图片",
      });
    }
  }

  return out;
}

export function parseGateDecisionsFromResponse(raw: string | null | undefined):
  | {
      messageId?: number;
      action: string;
      confidence?: number;
      reason?: string;
    }[]
  | null {
  const parsed = tryJsonObject(raw);

  if (!parsed || !Array.isArray(parsed.decisions)) {
    return null;
  }

  return (parsed.decisions as Record<string, unknown>[]).map((d) => ({
    messageId: typeof d.messageId === "number" ? d.messageId : undefined,
    action: typeof d.action === "string" ? d.action : "ignore",
    confidence: typeof d.confidence === "number" ? d.confidence : undefined,
    reason: typeof d.reason === "string" ? d.reason : undefined,
  }));
}

export function parseSubagentBrief(
  raw: string | null | undefined,
): string | null {
  const parsed = tryJsonObject(raw);

  return typeof parsed?.brief === "string" && parsed.brief.trim()
    ? parsed.brief.trim()
    : null;
}

const PURPOSE_META: Record<
  string,
  { label: string; type: Exclude<TagType, "error"> }
> = {
  "dialog": { label: "主对话", type: "primary" },
  "subagent": { label: "子代理（全部）", type: "info" },
  "subagent:chat_analyst": { label: "子代理：聊天记录分析", type: "info" },
  "subagent:guild_operator": { label: "子代理：公会看板", type: "info" },
  "subagent:bunko_operator": { label: "子代理：Bunko 云文档", type: "info" },
  "subagent:mcp_operator": { label: "子代理：外部工具", type: "info" },
  "gate": { label: "门控分流", type: "default" },
  "memory_update": { label: "记忆提炼", type: "success" },
  "style_distill": { label: "群风提炼", type: "success" },
  "jargon_distill": { label: "黑话提炼", type: "success" },
  "impression_update": { label: "成员印象", type: "success" },
  "compaction": { label: "摘要压缩", type: "warning" },
  "vision": { label: "图像识别", type: "info" },
  "audio": { label: "语音转写", type: "info" },
  "report": { label: "公会周报", type: "success" },
};

export const PURPOSE_FILTER_OPTIONS = Object.entries(PURPOSE_META).map(
  ([value, meta]) => ({ label: meta.label, value }),
);

export function purposeMeta(purpose: string): {
  label: string;
  type: Exclude<TagType, "error">;
} {
  if (purpose === "subagent") {
    return { label: "子代理", type: "info" };
  }

  if (PURPOSE_META[purpose]) {
    return PURPOSE_META[purpose];
  }

  if (purpose.startsWith("subagent:")) {
    return {
      label: `子代理：${purpose.slice("subagent:".length)}`,
      type: "info",
    };
  }

  return { label: purpose, type: "default" };
}

export function prettyMaybeJson(raw: string | null | undefined): string {
  const trimmed = raw?.trim();

  if (!trimmed) {
    return "";
  }

  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw!;
    }
  }

  return raw!;
}

export function formatToolArguments(call: LlmToolCallItem): string {
  if (call.name === "run_readonly_script") {
    const parsed = tryJsonObject(call.arguments);

    if (
      parsed &&
      typeof parsed.code === "string" &&
      Object.keys(parsed).length === 1
    ) {
      return parsed.code;
    }
  }

  return prettyMaybeJson(call.arguments);
}
