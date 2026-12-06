import type { SQLInputValue } from "node:sqlite";

import type { LlmCallRecord, LlmToolCallSummary } from "../types.ts";
import type { EventBus } from "../utils/logger.ts";
import { formatDay } from "../utils/time.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, mapRow, placeholders, uniquePositiveInts } from "./db.ts";

export interface UsageDailyBucket {
  day: string;
  purpose: string;
  model: string;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  avgDurationMs: number;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

const MAX_PREVIEW_CHARS = 12_000;

const clipText = (
  v: string | null | undefined,
  max = MAX_PREVIEW_CHARS,
): string | null => (v ? (v.length > max ? `${v.slice(0, max)}…` : v) : null);

function decodeLlmCall(row: SqlRow): LlmCallRecord {
  const rec = mapRow<LlmCallRecord>(row, {
    json: { tool_calls_json: "toolCalls" },
    omit: ["message_ids_json"],
  });
  let messageIds: number[] = [];

  if (typeof row.message_ids_json === "string" && row.message_ids_json) {
    try {
      const parsed = JSON.parse(row.message_ids_json) as unknown;

      if (Array.isArray(parsed)) {
        messageIds = parsed.filter(
          (id): id is number => typeof id === "number",
        );
      }
    } catch {
      messageIds = [];
    }
  }

  return {
    ...rec,
    status: row.status === "error" ? "error" : "ok",
    cacheWarning: rec.cacheWarning ?? null,
    jobId: rec.jobId ?? null,
    messageIds,
  };
}

export class UsageStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async record(input: {
    purpose: string;
    model: string;
    chatKey?: string | null;
    status?: "ok" | "error";
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    durationMs: number;
    requestPreview?: string | null;
    responseText?: string | null;
    toolCalls?: LlmToolCallSummary[];
    error?: string | null;
    cacheWarning?: string | null;
    jobId?: number | null;
    messageIds?: number[];
    timeZone?: string;
  }): Promise<LlmCallRecord> {
    const now = Date.now();
    const toolCalls = input.toolCalls ?? [];
    const messageIds = uniquePositiveInts(input.messageIds);
    const record = decodeLlmCall(
      this.#db.get(
        `INSERT INTO llm_usage (day, purpose, model, chat_key, status, input_tokens, cached_input_tokens, output_tokens, duration_ms, request_preview, response_text, tool_calls_json, error, cache_warning, job_id, message_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        formatDay(now, input.timeZone ?? "Asia/Shanghai"),
        input.purpose,
        input.model,
        input.chatKey ?? null,
        input.status ?? (input.error ? "error" : "ok"),
        input.inputTokens,
        input.cachedInputTokens,
        input.outputTokens,
        input.durationMs,
        clipText(input.requestPreview),
        clipText(input.responseText),
        toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
        clipText(input.error, 2000),
        clipText(input.cacheWarning, 500),
        input.jobId ?? null,
        messageIds.length > 0 ? JSON.stringify(messageIds) : null,
        now,
      )!,
    );

    this.#events.emit({ type: "llm_call", data: record });

    return record;
  }

  public async updateToolCalls(
    id: number,
    toolCalls: LlmToolCallSummary[],
  ): Promise<LlmCallRecord | null> {
    const normalized: LlmToolCallSummary[] = toolCalls.map((c) => ({
      ...(c.id ? { id: c.id } : {}),
      name: c.name,
      arguments: clipText(c.arguments, 4000) ?? "",
      ...(c.ok === undefined ? {} : { ok: c.ok }),
      ...(c.result === undefined ? {} : { result: clipText(c.result) ?? "" }),
      ...(c.durationMs === undefined ? {} : { durationMs: c.durationMs }),
    }));
    const row = this.#db.get(
      "UPDATE llm_usage SET tool_calls_json = ? WHERE id = ? RETURNING *",
      normalized.length > 0 ? JSON.stringify(normalized) : null,
      id,
    );

    if (!row) {
      return null;
    }

    const record = decodeLlmCall(row);

    this.#events.emit({ type: "llm_call", data: record });

    return record;
  }

  public async listRecent(
    filter: {
      purpose?: string;
      excludePurpose?: string;
      status?: "ok" | "error";
      chatKey?: string;
      search?: string;
      limit?: number;
    } = {},
  ): Promise<{ items: LlmCallRecord[]; total: number }> {
    const w = new SqlWhere()
      .eq("status", filter.status)
      .eq("chat_key", filter.chatKey);

    if (filter.purpose === "subagent") {
      w.add("purpose LIKE 'subagent%'");
    } else if (filter.purpose) {
      w.eq("purpose", filter.purpose);
    } else if (filter.excludePurpose) {
      w.add("purpose != ?", filter.excludePurpose);
    }

    if (filter.search) {
      const s = filter.search;

      w.add(
        "(contains_text(model, ?) = 1 OR contains_text(coalesce(chat_key, ''), ?) = 1 OR contains_text(coalesce(request_preview, ''), ?) = 1 OR contains_text(coalesce(response_text, ''), ?) = 1 OR contains_text(coalesce(tool_calls_json, ''), ?) = 1 OR contains_text(coalesce(error, ''), ?) = 1)",
        s,
        s,
        s,
        s,
        s,
        s,
      );
    }

    const whereSql = w.sql();
    const limit = Math.min(200, Math.max(1, filter.limit ?? 80));

    return {
      items: this.#db
        .all(
          `SELECT * FROM llm_usage ${whereSql} ORDER BY id DESC LIMIT ?`,
          ...w.params,
          limit,
        )
        .map(decodeLlmCall),
      total: Number(
        this.#db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM llm_usage ${whereSql}`,
          ...w.params,
        )?.count ?? 0,
      ),
    };
  }

  public async todaySummary(timeZone = "Asia/Shanghai"): Promise<UsageTotals> {
    const row = this.#db.get<{
      calls: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
    }>(
      "SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens FROM llm_usage WHERE day = ?",
      formatDay(Date.now(), timeZone),
    );
    const inputTokens = Number(row?.input_tokens ?? 0);
    const outputTokens = Number(row?.output_tokens ?? 0);

    return {
      calls: Number(row?.calls ?? 0),
      inputTokens,
      cachedInputTokens: Number(row?.cached_input_tokens ?? 0),
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  public async dailySummary(days = 14): Promise<UsageDailyBucket[]> {
    return this.#db
      .all(
        `SELECT day, purpose, model, COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(ROUND(AVG(duration_ms)), 0) AS avg_duration_ms
         FROM llm_usage GROUP BY day, purpose, model ORDER BY day DESC, calls DESC LIMIT ?`,
        days * 20,
      )
      .map((r) => mapRow<UsageDailyBucket>(r));
  }

  public async listForTrace(input: {
    jobIds?: number[];
    messageId?: number;
    messageIds?: number[];
    limit?: number;
  }): Promise<LlmCallRecord[]> {
    const jobIds = uniquePositiveInts(input.jobIds);
    const messageIds = uniquePositiveInts([
      ...(input.messageIds ?? []),
      ...(input.messageId === undefined ? [] : [input.messageId]),
    ]);

    if (jobIds.length === 0 && messageIds.length === 0) {
      return [];
    }

    const branches: string[] = [];
    const params: SQLInputValue[] = [];

    if (jobIds.length > 0) {
      branches.push(`job_id IN (${placeholders(jobIds.length)})`);
      params.push(...jobIds);
    }

    if (messageIds.length > 0) {
      branches.push(
        `(message_ids_json IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(llm_usage.message_ids_json) WHERE value IN (${placeholders(messageIds.length)})))`,
      );
      params.push(...messageIds);
    }

    const limitSql = input.limit === undefined ? "" : " LIMIT ?";

    if (input.limit !== undefined) {
      params.push(Math.min(400, Math.max(1, input.limit)));
    }

    return this.#db
      .all(
        `SELECT * FROM llm_usage WHERE ${branches.join(" OR ")} ORDER BY created_at ASC, id ASC${limitSql}`,
        ...params,
      )
      .map(decodeLlmCall);
  }

  public listForGroups(input: {
    jobIds?: number[];
    messageIds?: number[];
    limit?: number;
  }): Promise<LlmCallRecord[]> {
    return this.listForTrace({
      jobIds: input.jobIds,
      messageIds: input.messageIds,
      limit: input.limit ?? 300,
    });
  }

  public listLinkedToMessages(messageIds: number[]): Promise<LlmCallRecord[]> {
    return this.listForTrace({ messageIds });
  }
}
