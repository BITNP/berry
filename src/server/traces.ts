import type { BerryApp } from "../app.ts";
import type {
  ChatConfig,
  DeliveryRecord,
  GateAction,
  GateDecisionRecord,
  JobLane,
  JobRecord,
  LlmCallRecord,
  MessageAssetRecord,
  MessageRecord,
} from "../types.ts";

export interface TraceMessageSnippet {
  id: number;
  onebotMessageId: string;
  senderName: string;
  userId: string;
  isBot: boolean;
  text: string;
  sentAt: number;
  replyToMessageId: string | null;
  assets: MessageAssetRecord[];
}

export interface TraceFailedJob {
  id: number;
  kind: string;
  label: string;
  lane: JobLane;
  summary: string;
  attempts: number;
  lastError: string;
  updatedAt: number;
}

export interface TraceFailedDelivery {
  id: number;
  kind: DeliveryRecord["kind"];
  label: string;
  summary: string;
  attempts: number;
  error: string;
  updatedAt: number;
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
  gateDecisions: GateDecisionRecord[];
  steps: LlmCallRecord[];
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
  gateAction: GateAction | null;
  gateReason: string | null;
  aiCalls: number;
  aiErrors: number;
  hasTrace: boolean;
}

interface RawTraceGroup {
  id: string;
  kind: AiTraceView["kind"];
  chatKey: string | null;
  messageIds: Set<number>;
  steps: LlmCallRecord[];
  failedJobs: Map<number, JobRecord>;
  failedDeliveries: Map<number, DeliveryRecord>;
  instruction: string | null;
}

const PURPOSE_LABELS: Record<string, string> = {
  dialog: "主对话",
  gate: "消息分流",
  vision: "图像识别",
  audio: "语音转写",
  memory_update: "记忆提炼",
  style_distill: "群风提炼",
  jargon_distill: "黑话提炼",
  impression_update: "成员印象",
  compaction: "上下文压缩",
  report: "周报汇总",
};

const DELIVERY_LABELS: Record<DeliveryRecord["kind"], string> = {
  qq_reply: "文本回复",
  qq_forward: "合并转发",
  qq_reaction: "表情回应",
  qq_poke: "戳一戳",
  qq_image: "表情包",
};

const JOB_KIND_PURPOSES: Record<string, readonly string[]> = {
  invoke: ["dialog"],
  gate_batch: ["gate"],
  media_process: ["vision", "audio"],
  guild_weekly_report: ["report"],
};

const GATE_LABELS: Record<string, string> = {
  reply: "回复",
  memory: "记忆",
  ignore: "忽略",
};

const cleanInline = (text: string, max = 140): string =>
  text
    .replaceAll(/\*\*([^*]+)\*\*/g, "$1")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, max);

const purposeLabel = (purpose?: string): string =>
  purpose
    ? (PURPOSE_LABELS[purpose] ??
      (purpose.startsWith("subagent") ? "子代理" : purpose))
    : "记录";

function parseJsonObj(raw?: string | null): Record<string, unknown> | null {
  const s = raw?.trim();

  if (!s?.startsWith("{")) {
    return null;
  }

  try {
    const v: unknown = JSON.parse(s);

    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function summarizeDelivery(delivery: DeliveryRecord): string {
  const { payload } = delivery;

  switch (payload.kind) {
    case "qq_reply": {
      return cleanInline(payload.text);
    }

    case "qq_forward": {
      return `${payload.title || "合并转发"}（${payload.items.length} 条）`;
    }

    case "qq_reaction": {
      return `${payload.remove ? "取消表情" : "贴表情"} #${payload.emojiId}`;
    }

    case "qq_poke": {
      return `戳了戳 ${payload.userId}`;
    }

    case "qq_image": {
      return payload.stickerId
        ? `发送表情包 #${payload.stickerId}`
        : "发送图片";
    }
  }
}

function parseDialogOutcome(steps: LlmCallRecord[]): TraceOutcome | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const call = steps[i]!;

    if (call.purpose !== "dialog") {
      continue;
    }

    if (call.status === "error") {
      return {
        kind: "error",
        label: "应答失败",
        preview: call.error ?? "模型调用失败",
      };
    }

    const units = parseJsonObj(call.responseText)?.units;

    if (!Array.isArray(units)) {
      continue;
    }

    if (units.length === 0) {
      return { kind: "silent", label: "静默", preview: "模型判断无需发言" };
    }

    const list = units as {
      kind?: string;
      text?: string;
      emojiId?: string;
      title?: string;
    }[];
    const reply = list.find(
      (u) => u.kind === "qq_reply" || u.kind === "qq_forward",
    );

    if (reply) {
      return {
        kind: "reply",
        label: list.length > 1 ? `回复 ×${list.length}` : "已回复",
        preview: cleanInline(reply.text ?? reply.title ?? ""),
      };
    }

    const reaction = list.find((u) => u.kind === "qq_reaction");

    if (reaction) {
      return {
        kind: "reaction",
        label: "表情回应",
        preview: `贴表情 ${reaction.emojiId ?? ""}`.trim(),
      };
    }

    if (list.some((u) => u.kind === "qq_poke")) {
      return { kind: "reaction", label: "戳一戳", preview: "戳了戳对方" };
    }

    if (list.some((u) => u.kind === "qq_image")) {
      return { kind: "reaction", label: "表情包", preview: "发送了表情包" };
    }
  }

  return null;
}

export function summarizeLlmCall(call?: LlmCallRecord): string {
  if (!call) {
    return "";
  }

  if (call.purpose === "dialog") {
    const out = parseDialogOutcome([call]);

    if (out) {
      return out.preview || out.label;
    }
  }

  if (call.purpose === "memory_update") {
    return call.toolCalls.length > 0
      ? `更新记忆（${call.toolCalls.length} 次操作）`
      : "检查记忆，无需写入";
  }

  const parsed = parseJsonObj(call.responseText);

  if (parsed) {
    if (typeof parsed.brief === "string" && parsed.brief.trim()) {
      return cleanInline(parsed.brief);
    }

    const first = Array.isArray(parsed.decisions)
      ? (parsed.decisions[0] as
          { action?: string; reason?: string } | undefined)
      : typeof parsed.action === "string"
        ? (parsed as { action?: string; reason?: string })
        : undefined;

    if (first) {
      return cleanInline(
        `${GATE_LABELS[first.action ?? ""] ?? "忽略"}：${first.reason ?? ""}`,
      );
    }

    if (Array.isArray(parsed.units) && parsed.units.length === 0) {
      return "模型判断无需发言";
    }
  }

  if (call.responseText?.trim()) {
    return cleanInline(call.responseText);
  }

  return call.toolCalls.length > 0
    ? `调用工具：${call.toolCalls.map((t) => t.name).join("、")}`
    : "";
}

function extractInstruction(call: LlmCallRecord): string | null {
  const m = call.requestPreview
    ? /"instruction":"((?:\\.|[^"\\]){1,400})"/.exec(call.requestPreview)
    : null;

  if (!m?.[1]) {
    return null;
  }

  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

const jobMsgIds = (job: JobRecord, berry: BerryApp): number[] =>
  berry.jobs.get(job.kind)?.referencedMessageIds?.(job.payload) ?? [];

const invokeInstruction = (job?: JobRecord): string | null =>
  job?.kind === "invoke" &&
  "content" in job.payload &&
  typeof job.payload.content === "string"
    ? job.payload.content
    : null;

const toSnippet = (
  m: MessageRecord,
  assets: Map<number, MessageAssetRecord[]>,
): TraceMessageSnippet => ({
  id: m.id,
  onebotMessageId: m.onebotMessageId,
  senderName: m.isBot ? "树莓娘" : m.senderName,
  userId: m.userId,
  isBot: m.isBot,
  text: m.text,
  sentAt: m.sentAt,
  replyToMessageId: m.replyToMessageId,
  assets: assets.get(m.id) ?? [],
});

const toFailedDelivery = (d: DeliveryRecord): TraceFailedDelivery => ({
  id: d.id,
  kind: d.kind,
  label: DELIVERY_LABELS[d.kind],
  summary: summarizeDelivery(d),
  attempts: d.attempts,
  error: d.error || "消息投递失败",
  updatedAt: d.updatedAt,
});

function toFailedJob(
  berry: BerryApp,
  job: JobRecord,
  msgs: ReadonlyMap<number, MessageRecord>,
): TraceFailedJob {
  const meta = berry.jobs.describeJob(job, { messagesById: msgs });

  return {
    id: job.id,
    kind: job.kind,
    label: meta.label,
    lane: meta.lane,
    summary: meta.summary,
    attempts: job.attempts,
    lastError: job.lastError || "任务执行失败",
    updatedAt: job.updatedAt,
  };
}

function computeOutcome(
  steps: LlmCallRecord[],
  gates: GateDecisionRecord[],
  replies: TraceMessageSnippet[],
  triggers: TraceMessageSnippet[],
  failedJobs: TraceFailedJob[],
  failedDeliveries: TraceFailedDelivery[],
): TraceOutcome {
  const dialog = parseDialogOutcome(steps);

  if (dialog?.kind === "error") {
    return dialog;
  }

  if (failedJobs[0]) {
    return {
      kind: "error",
      label: `${failedJobs[0].label}失败`,
      preview: failedJobs[0].lastError || failedJobs[0].summary,
    };
  }

  if (failedDeliveries[0]) {
    return {
      kind: "error",
      label: "投递失败",
      preview: failedDeliveries[0].error || failedDeliveries[0].summary,
    };
  }

  const failedStep = steps.find((s) => s.status === "error");

  if (failedStep) {
    return {
      kind: "error",
      label: `${purposeLabel(failedStep.purpose)}失败`,
      preview: failedStep.error ?? "模型调用异常",
    };
  }

  if (dialog) {
    return dialog;
  }

  if (replies[0]) {
    return {
      kind: "reply",
      label: replies.length > 1 ? `回复 ×${replies.length}` : "已回复",
      preview: cleanInline(replies[0].text),
    };
  }

  const failedAsset = triggers
    .flatMap((m) => m.assets)
    .find((a) => a.status === "failed");

  if (failedAsset) {
    return {
      kind: "error",
      label: "媒体失败",
      preview: failedAsset.error ?? "附件解析失败",
    };
  }

  const gate = gates.at(-1);

  if (gate?.action === "ignore") {
    return { kind: "ignore", label: "分流忽略", preview: gate.reason };
  }

  if (gate?.action === "memory") {
    return { kind: "memory", label: "记忆提炼", preview: gate.reason };
  }

  const vision = steps.findLast((s) => s.purpose === "vision");

  if (vision) {
    const text = cleanInline(vision.responseText ?? "");

    return text
      ? { kind: "vision", label: "图像识别", preview: text }
      : { kind: "error", label: "识图空白", preview: "视觉模型未返回正文" };
  }

  const mem = steps.find((s) => s.purpose === "memory_update");

  if (mem) {
    return {
      kind: "memory",
      label: "记忆提炼",
      preview: summarizeLlmCall(mem),
    };
  }

  const last = steps.at(-1);

  return {
    kind: "other",
    label: purposeLabel(last?.purpose),
    preview: summarizeLlmCall(last),
  };
}

function finalizeTrace(
  base: Omit<
    AiTraceView,
    | "status"
    | "outcome"
    | "totalDurationMs"
    | "totalInputTokens"
    | "totalCachedTokens"
    | "totalOutputTokens"
    | "hasCacheWarning"
    | "startedAt"
    | "endedAt"
  >,
): AiTraceView {
  const steps = [...base.steps].sort(
    (a, b) => a.createdAt - b.createdAt || a.id - b.id,
  );
  let totalDurationMs = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let hasCacheWarning = false;
  let hasStepError = false;
  const times: number[] = [];

  for (const s of steps) {
    totalDurationMs += s.durationMs;
    totalInputTokens += s.inputTokens;
    totalCachedTokens += s.cachedInputTokens;
    totalOutputTokens += s.outputTokens;
    hasCacheWarning ||= Boolean(s.cacheWarning);
    hasStepError ||= s.status === "error";
    times.push(s.createdAt);
  }

  for (const g of base.gateDecisions) {
    times.push(g.createdAt);
  }

  for (const m of base.triggerMessages) {
    times.push(m.sentAt);
  }

  for (const j of base.failedJobs) {
    times.push(j.updatedAt);
  }

  for (const d of base.failedDeliveries) {
    times.push(d.updatedAt);
  }

  const outcome = computeOutcome(
    steps,
    base.gateDecisions,
    base.replyMessages,
    base.triggerMessages,
    base.failedJobs,
    base.failedDeliveries,
  );
  const hasFailedAsset = base.triggerMessages.some((m) =>
    m.assets.some((a) => a.status === "failed"),
  );
  const startedAt = times.length > 0 ? Math.min(...times) : Date.now();
  const endedAt = times.length > 0 ? Math.max(...times) : startedAt;

  return {
    ...base,
    steps,
    status:
      hasStepError ||
      outcome.kind === "error" ||
      hasFailedAsset ||
      base.failedJobs.length > 0 ||
      base.failedDeliveries.length > 0
        ? "error"
        : "ok",
    outcome,
    totalDurationMs,
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    hasCacheWarning,
    startedAt,
    endedAt,
  };
}

async function hydrateGroups(
  berry: BerryApp,
  groups: RawTraceGroup[],
  chatByKey: ReadonlyMap<string, ChatConfig>,
  quoteHops = 1,
): Promise<AiTraceView[]> {
  const triggerIds = [...new Set(groups.flatMap((g) => [...g.messageIds]))];
  const [triggers, gateMap] = await Promise.all([
    berry.store.messages.getByIds(triggerIds),
    berry.store.gate.listByMessageIds(triggerIds),
  ]);
  const msgById = new Map(triggers.map((m) => [m.id, m]));

  // Batch quoted lookups (1 or 2 hops) and bot replies per chatKey in parallel.
  const quotedLookup = new Map<string, MessageRecord>();
  let frontier = triggers;

  for (let hop = 0; hop < quoteHops && frontier.length > 0; hop++) {
    const byChat = new Map<string, Set<string>>();

    for (const m of frontier) {
      if (
        m.replyToMessageId &&
        !quotedLookup.has(`${m.chatKey}\0${m.replyToMessageId}`)
      ) {
        const set = byChat.get(m.chatKey) ?? new Set<string>();

        set.add(m.replyToMessageId);
        byChat.set(m.chatKey, set);
      }
    }

    if (byChat.size === 0) {
      break;
    }

    const found = await Promise.all(
      [...byChat].map(
        async ([ck, ids]) =>
          [
            ck,
            await berry.store.messages.findByOnebotIds(ck, [...ids]),
          ] as const,
      ),
    );
    const nextFrontier: MessageRecord[] = [];

    for (const [ck, map] of found) {
      for (const [obId, rec] of map) {
        quotedLookup.set(`${ck}\0${obId}`, rec);
        nextFrontier.push(rec);
      }
    }

    frontier = nextFrontier;
  }

  const replyTargetsByChat = new Map<string, Set<string>>();

  for (const m of triggers) {
    const set = replyTargetsByChat.get(m.chatKey) ?? new Set<string>();

    set.add(m.onebotMessageId);
    replyTargetsByChat.set(m.chatKey, set);
  }

  const replyEntries = await Promise.all(
    [...replyTargetsByChat].map(
      async ([ck, ids]) =>
        [
          ck,
          await berry.store.messages.findBotRepliesTo(ck, [...ids]),
        ] as const,
    ),
  );
  const repliesLookup = new Map<string, MessageRecord[]>();

  for (const [ck, list] of replyEntries) {
    for (const r of list) {
      if (!r.replyToMessageId) {
        continue;
      }

      const key = `${ck}\0${r.replyToMessageId}`;
      const bucket = repliesLookup.get(key);

      if (bucket) {
        bucket.push(r);
      } else {
        repliesLookup.set(key, [r]);
      }
    }
  }

  const allMsgIds = [
    ...new Set([
      ...triggers.map((m) => m.id),
      ...[...quotedLookup.values()].map((m) => m.id),
      ...[...repliesLookup.values()].flat().map((m) => m.id),
    ]),
  ];
  const assetMap = await berry.store.assets.listForMessages(allMsgIds);

  return groups.map((g) => {
    const tMsgs = [...g.messageIds]
      .map((id) => msgById.get(id))
      .filter((m): m is MessageRecord => Boolean(m))
      .sort((a, b) => a.sentAt - b.sentAt || a.id - b.id);
    const chatKey = g.chatKey ?? tMsgs[0]?.chatKey ?? null;
    const chat = chatKey ? chatByKey.get(chatKey) : undefined;
    const quotedList: TraceMessageSnippet[] = [];
    const seenQuoted = new Set<number>(tMsgs.map((m) => m.id));
    const replyList: TraceMessageSnippet[] = [];
    const seenReplies = new Set<number>();

    for (const m of tMsgs) {
      let qId = m.replyToMessageId;

      for (let hop = 0; hop < quoteHops && qId; hop++) {
        const q = quotedLookup.get(`${m.chatKey}\0${qId}`);

        if (!q || seenQuoted.has(q.id)) {
          break;
        }

        seenQuoted.add(q.id);
        quotedList.push(toSnippet(q, assetMap));
        qId = q.replyToMessageId;
      }

      for (const r of repliesLookup.get(`${m.chatKey}\0${m.onebotMessageId}`) ??
        []) {
        if (!seenReplies.has(r.id)) {
          seenReplies.add(r.id);
          replyList.push(toSnippet(r, assetMap));
        }
      }
    }

    return finalizeTrace({
      id: g.id,
      kind: g.kind,
      chatKey,
      chatTitle: chat?.title || chat?.chatId || chatKey || "全局任务",
      chatKind: chat?.kind ?? tMsgs[0]?.kind ?? null,
      triggerMessages: tMsgs.map((m) => toSnippet(m, assetMap)),
      quotedMessages: quotedList,
      replyMessages: replyList,
      instruction: g.instruction,
      gateDecisions: [...g.messageIds]
        .flatMap((id) => gateMap.get(id) ?? [])
        .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id),
      steps: g.steps,
      failedJobs: [...g.failedJobs.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
        .map((job) => toFailedJob(berry, job, msgById)),
      failedDeliveries: [...g.failedDeliveries.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
        .map(toFailedDelivery),
    });
  });
}

export async function buildMessageTrace(
  berry: BerryApp,
  messageId: number,
): Promise<AiTraceView | null> {
  const message = await berry.store.messages.get(messageId);

  if (!message) {
    return null;
  }

  const [chat, jobs] = await Promise.all([
    berry.store.chats.get(message.chatKey),
    berry.store.jobs.list({ chatKey: message.chatKey, limit: 120 }),
  ]);
  const relatedJobs = jobs.filter((j) =>
    jobMsgIds(j, berry).includes(message.id),
  );
  const steps = await berry.store.usage.listForTrace({
    jobIds: relatedJobs.map((j) => j.id),
    messageId: message.id,
  });
  const group: RawTraceGroup = {
    id: `msg:${message.id}`,
    kind: "message",
    chatKey: message.chatKey,
    messageIds: new Set([message.id]),
    steps,
    failedJobs: new Map(
      relatedJobs.filter((j) => j.state === "failed").map((j) => [j.id, j]),
    ),
    failedDeliveries: new Map(),
    instruction: null,
  };
  const chatMap = chat ? new Map([[chat.chatKey, chat]]) : new Map();

  return (await hydrateGroups(berry, [group], chatMap, 2))[0] ?? null;
}

export async function buildTraceById(
  berry: BerryApp,
  rawId: string,
): Promise<AiTraceView | null> {
  const sepIdx = rawId.indexOf(":");
  const prefix = sepIdx > 0 ? rawId.slice(0, sepIdx) : "";
  const numId = sepIdx > 0 ? Number(rawId.slice(sepIdx + 1)) : 0;

  if (!Number.isInteger(numId) || numId < 1) {
    return null;
  }

  if (prefix === "msg") {
    return buildMessageTrace(berry, numId);
  }

  let group: RawTraceGroup | null = null;

  if (prefix === "job") {
    const [job] = await berry.store.jobs.getByIds([numId]);

    if (!job) {
      return null;
    }

    const msgIds = jobMsgIds(job, berry);

    if (msgIds[0]) {
      return buildMessageTrace(berry, msgIds[0]);
    }

    const steps = await berry.store.usage.listForTrace({ jobIds: [job.id] });

    group = {
      id: `job:${job.id}`,
      kind: "job",
      chatKey: job.chatKey || null,
      messageIds: new Set(),
      steps,
      failedJobs: job.state === "failed" ? new Map([[job.id, job]]) : new Map(),
      failedDeliveries: new Map(),
      instruction:
        invokeInstruction(job) ??
        steps.map(extractInstruction).find(Boolean) ??
        null,
    };
  } else if (prefix === "delivery") {
    const d = (await berry.store.deliveries.list(200)).find(
      (x) => x.id === numId,
    );

    if (!d) {
      return null;
    }

    group = {
      id: `delivery:${d.id}`,
      kind: "delivery",
      chatKey: d.chatKey,
      messageIds: new Set(),
      steps: [],
      failedJobs: new Map(),
      failedDeliveries:
        d.status === "failed" ? new Map([[d.id, d]]) : new Map(),
      instruction: null,
    };
  } else if (prefix === "call") {
    const call = (
      await berry.store.usage.listRecent({ limit: 200 })
    ).items.find((c) => c.id === numId);

    if (!call) {
      return null;
    }

    group = {
      id: `call:${call.id}`,
      kind: "standalone",
      chatKey: call.chatKey,
      messageIds: new Set(),
      steps: [call],
      failedJobs: new Map(),
      failedDeliveries: new Map(),
      instruction: extractInstruction(call),
    };
  }

  if (!group) {
    return null;
  }

  const chat = group.chatKey
    ? await berry.store.chats.get(group.chatKey)
    : null;
  const chatMap = chat ? new Map([[chat.chatKey, chat]]) : new Map();

  return (await hydrateGroups(berry, [group], chatMap, 2))[0] ?? null;
}

export async function buildAiTraces(
  berry: BerryApp,
  filter: {
    chatKey?: string;
    status?: "ok" | "error";
    purpose?: string;
    scope?: "all" | "active" | "error";
    search?: string;
    limit?: number;
    summary?: boolean;
  } = {},
): Promise<{
  items: AiTraceView[];
  total: number;
  jobCounts: Awaited<ReturnType<BerryApp["store"]["jobs"]["counts"]>>;
}> {
  const limit = Math.min(120, Math.max(1, filter.limit ?? 50));
  const errorOnly = filter.scope === "error" || filter.status === "error";

  const [
    { items: initialCalls },
    chats,
    recentJobs,
    failedJobRows,
    failedAssetRows,
    failedDeliveryRows,
    jobCounts,
  ] = await Promise.all([
    berry.store.usage.listRecent({
      chatKey: filter.chatKey,
      status: errorOnly ? "error" : undefined,
      purpose: filter.purpose,
      limit: 200,
    }),
    berry.store.chats.list(),
    berry.store.jobs.list({ chatKey: filter.chatKey, limit: 160 }),
    berry.store.jobs.list({
      chatKey: filter.chatKey,
      state: "failed",
      limit: 100,
    }),
    berry.store.assets.listFailed({ chatKey: filter.chatKey, limit: 80 }),
    berry.store.deliveries.listFailed({
      chatKey: filter.chatKey,
      limit: 60,
    }),
    berry.store.jobs.counts(berry.jobs.kindsForLane("background")),
  ]);

  const chatByKey = new Map(chats.map((c) => [c.chatKey, c]));
  const jobById = new Map<number, JobRecord>(
    [...recentJobs, ...failedJobRows].map((j) => [j.id, j]),
  );
  const missingJobIds = [
    ...new Set(
      initialCalls
        .map((c) => c.jobId)
        .filter((id): id is number => id !== null && !jobById.has(id)),
    ),
  ];

  if (missingJobIds.length > 0) {
    for (const j of await berry.store.jobs.getByIds(missingJobIds)) {
      jobById.set(j.id, j);
    }
  }

  let allCalls = initialCalls;

  if (errorOnly || Boolean(filter.purpose)) {
    const jobIds = new Set<number>();
    const msgIds = new Set<number>();

    for (const c of initialCalls) {
      if (c.jobId !== null) {
        jobIds.add(c.jobId);
      }

      for (const mid of c.messageIds) {
        msgIds.add(mid);
      }
    }

    for (const j of failedJobRows) {
      jobIds.add(j.id);
      for (const mid of jobMsgIds(j, berry)) {
        msgIds.add(mid);
      }
    }

    for (const a of failedAssetRows) {
      msgIds.add(a.messageId);
    }

    const siblings = await berry.store.usage.listForTrace({
      jobIds: [...jobIds],
      messageIds: [...msgIds],
      limit: 400,
    });

    allCalls = [
      ...new Map([...initialCalls, ...siblings].map((c) => [c.id, c])).values(),
    ];
  }

  const groups = new Map<string, RawTraceGroup>();

  function ensureGroup(
    id: string,
    kind: AiTraceView["kind"],
    chatKey: string | null,
  ) {
    let g = groups.get(id);

    if (!g) {
      g = {
        id,
        kind,
        chatKey,
        messageIds: new Set(),
        steps: [],
        failedJobs: new Map(),
        failedDeliveries: new Map(),
        instruction: null,
      };
      groups.set(id, g);
    }

    return g;
  }

  for (const call of allCalls) {
    const job = call.jobId === null ? undefined : jobById.get(call.jobId);
    const msgIds =
      call.messageIds.length > 0
        ? call.messageIds
        : job
          ? jobMsgIds(job, berry)
          : [];
    const g =
      msgIds[0] === undefined
        ? job
          ? ensureGroup(`job:${job.id}`, "job", call.chatKey)
          : ensureGroup(`call:${call.id}`, "standalone", call.chatKey)
        : ensureGroup(`msg:${msgIds[0]}`, "message", call.chatKey);

    for (const mid of msgIds) {
      g.messageIds.add(mid);
    }

    if (job?.state === "failed") {
      g.failedJobs.set(job.id, job);
    }

    g.instruction ??= invokeInstruction(job) ?? extractInstruction(call);
    g.steps.push(call);
  }

  for (const job of failedJobRows) {
    const msgIds = jobMsgIds(job, berry);
    const g =
      msgIds[0] === undefined
        ? ensureGroup(`job:${job.id}`, "job", job.chatKey || null)
        : ensureGroup(`msg:${msgIds[0]}`, "message", job.chatKey || null);

    for (const mid of msgIds) {
      g.messageIds.add(mid);
    }

    g.failedJobs.set(job.id, job);
    g.instruction ??= invokeInstruction(job);
  }

  for (const asset of failedAssetRows) {
    ensureGroup(
      `msg:${asset.messageId}`,
      "message",
      asset.chatKey,
    ).messageIds.add(asset.messageId);
  }

  for (const d of failedDeliveryRows) {
    ensureGroup(`delivery:${d.id}`, "delivery", d.chatKey).failedDeliveries.set(
      d.id,
      d,
    );
  }

  let traces = await hydrateGroups(berry, [...groups.values()], chatByKey, 1);

  if (filter.status) {
    traces = traces.filter((t) => t.status === filter.status);
  }

  if (filter.scope === "error") {
    traces = traces.filter((t) => t.status === "error");
  } else if (filter.scope === "active") {
    traces = traces.filter(
      (t) =>
        t.steps.some((s) => s.purpose !== "gate") ||
        t.failedJobs.length > 0 ||
        t.failedDeliveries.length > 0,
    );
  }

  if (filter.purpose) {
    const p = filter.purpose;

    traces = traces.filter(
      (t) =>
        (p === "subagent" &&
          t.steps.some((s) => s.purpose.startsWith("subagent"))) ||
        t.steps.some((s) => s.purpose === p) ||
        t.failedJobs.some(
          (j) =>
            j.kind === p || (JOB_KIND_PURPOSES[j.kind]?.includes(p) ?? false),
        ) ||
        (p === "dialog" && t.failedDeliveries.length > 0) ||
        ((p === "vision" || p === "audio") &&
          t.triggerMessages.some((m) =>
            m.assets.some(
              (a) =>
                a.status === "failed" &&
                ((p === "vision" && a.kind === "image") ||
                  (p === "audio" && a.kind === "audio")),
            ),
          )),
    );
  }

  if (filter.search?.trim()) {
    const q = filter.search.trim().toLowerCase();
    const has = (s?: string | null) => Boolean(s?.toLowerCase().includes(q));

    traces = traces.filter(
      (t) =>
        has(t.chatTitle) ||
        has(t.chatKey) ||
        has(t.instruction) ||
        has(t.outcome.label) ||
        has(t.outcome.preview) ||
        t.triggerMessages.some(
          (m) =>
            has(m.senderName) ||
            has(m.text) ||
            m.assets.some((a) => has(a.error)),
        ) ||
        t.replyMessages.some((m) => has(m.text)) ||
        t.failedJobs.some(
          (j) =>
            has(j.label) || has(j.kind) || has(j.summary) || has(j.lastError),
        ) ||
        t.failedDeliveries.some(
          (d) => has(d.label) || has(d.summary) || has(d.error),
        ) ||
        t.steps.some(
          (s) =>
            has(s.model) ||
            has(s.error) ||
            has(s.responseText) ||
            s.toolCalls.some((tc) => has(tc.name)),
        ),
    );
  }

  traces.sort((a, b) => b.endedAt - a.endedAt);
  const sliced = traces.slice(0, limit);

  return {
    total: traces.length,
    jobCounts,
    items: filter.summary
      ? sliced.map((t) => ({
          ...t,
          quotedMessages: [],
          steps: t.steps.map((s) => ({
            ...s,
            requestPreview: null,
            responseText: null,
            toolCalls: [],
          })),
        }))
      : sliced,
  };
}

export async function summarizeMessageTraces(
  berry: BerryApp,
  messages: MessageRecord[],
  assetMap: Map<number, MessageAssetRecord[]>,
): Promise<Map<number, MessageTraceSummary>> {
  const ids = messages.map((m) => m.id);
  const idSet = new Set(ids);
  const [gateMap, linkedCalls] = await Promise.all([
    berry.store.gate.listByMessageIds(ids),
    berry.store.usage.listForTrace({ messageIds: ids }),
  ]);
  const callStats = new Map<number, { count: number; errors: number }>();

  for (const call of linkedCalls) {
    for (const mid of new Set(call.messageIds)) {
      if (!idSet.has(mid)) {
        continue;
      }

      const cur = callStats.get(mid) ?? { count: 0, errors: 0 };

      cur.count++;
      if (call.status === "error") {
        cur.errors++;
      }

      callStats.set(mid, cur);
    }
  }

  return new Map(
    messages.map((msg) => {
      const gate = gateMap.get(msg.id)?.at(-1) ?? null;
      const stats = callStats.get(msg.id) ?? { count: 0, errors: 0 };
      const hasAsset = (assetMap.get(msg.id) ?? []).some(
        (a) => a.status !== "pending",
      );

      return [
        msg.id,
        {
          gateAction: gate?.action ?? null,
          gateReason: gate?.reason ?? null,
          aiCalls: stats.count,
          aiErrors: stats.errors,
          hasTrace: gate !== null || stats.count > 0 || hasAsset,
        },
      ];
    }),
  );
}
