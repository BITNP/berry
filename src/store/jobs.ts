import { randomUUID } from "node:crypto";

import type {
  ChatKey,
  JobKind,
  JobPayload,
  JobPayloads,
  JobRecord,
  UnifiedInput,
} from "../types.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, mapRow, placeholders, uniquePositiveInts } from "./db.ts";

export interface JobListFilter {
  limit?: number;
  kind?: string;
  kinds?: readonly string[];
  state?: JobRecord["state"];
  chatKey?: string;
}

export interface JobCountsSummary {
  pending: number;
  running: number;
  failed: number;
  backgroundActive: number;
}

const decodeJob = <K extends JobKind>(row: SqlRow): JobRecord<K> =>
  mapRow<JobRecord<K>>(row, { json: { payload_json: "payload" } });

const INSERT_JOB_SQL = `INSERT INTO jobs (kind, dedupe_key, chat_key, payload_json, state, attempts, run_after, last_error, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)`;

export class JobsStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async recoverOnStartup(): Promise<number> {
    return this.#db.run(
      "UPDATE jobs SET state = 'pending', updated_at = ? WHERE state = 'running'",
      Date.now(),
    ).changes;
  }

  public async enqueue<K extends JobKind>(
    kind: K,
    dedupeKey: string,
    chatKey: string,
    payload: JobPayload<K>,
    runAfter = Date.now(),
  ): Promise<void> {
    this.enqueueSync(kind, dedupeKey, chatKey, payload, runAfter);
  }

  public enqueueSync<K extends JobKind>(
    kind: K,
    dedupeKey: string,
    chatKey: string,
    payload: JobPayload<K>,
    runAfter = Date.now(),
  ): void {
    const now = Date.now();

    this.#db.run(
      INSERT_JOB_SQL.replace("INSERT INTO", "INSERT OR IGNORE INTO"),
      kind,
      dedupeKey,
      chatKey,
      JSON.stringify(payload),
      runAfter,
      now,
      now,
    );
  }

  public async enqueueUniqueActive<K extends JobKind>(
    kind: K,
    chatKey: string,
    payload: JobPayload<K>,
    options: { runAfter?: number } = {},
  ): Promise<{ job: JobRecord<K>; alreadyActive: boolean }> {
    const now = Date.now();
    const res = this.#db.tx(() => {
      const existing = this.#db.get(
        "SELECT * FROM jobs WHERE kind = ? AND chat_key = ? AND state IN ('pending', 'running') ORDER BY id DESC LIMIT 1",
        kind,
        chatKey,
      );

      if (existing) {
        return { job: decodeJob<K>(existing), alreadyActive: true };
      }

      const created = this.#db.get(
        `${INSERT_JOB_SQL} RETURNING *`,
        kind,
        `${kind}:${chatKey}:${now}:${randomUUID().slice(0, 6)}`,
        chatKey,
        JSON.stringify(payload),
        options.runAfter ?? now,
        now,
        now,
      )!;

      return { job: decodeJob<K>(created), alreadyActive: false };
    });

    if (!res.alreadyActive) {
      this.#emit(res.job.id, res.job.kind, res.job.chatKey, res.job.state);
    }

    return res;
  }

  public async coalesceGateBatch(
    chatKey: ChatKey,
    messageId: number,
    runAfter: number,
  ): Promise<void> {
    const now = Date.now();

    this.#db.tx(() => {
      const pending = this.#db.get<{
        id: number;
        payload_json: string;
        run_after: number;
      }>(
        "SELECT id, payload_json, run_after FROM jobs WHERE kind = 'gate_batch' AND state = 'pending' AND chat_key = ? LIMIT 1",
        chatKey,
      );

      if (pending) {
        const payload = JSON.parse(
          pending.payload_json,
        ) as JobPayloads["gate_batch"];
        const nextRunAfter = Math.min(pending.run_after, runAfter);
        const added = !payload.messageIds.includes(messageId);

        if (added) {
          payload.messageIds.push(messageId);
        }

        if (added || nextRunAfter < pending.run_after) {
          this.#db.run(
            "UPDATE jobs SET payload_json = ?, run_after = ?, updated_at = ? WHERE id = ?",
            JSON.stringify(payload),
            nextRunAfter,
            now,
            pending.id,
          );
        }

        return;
      }

      this.#db.run(
        INSERT_JOB_SQL,
        "gate_batch",
        `gate_batch:${chatKey}:${messageId}:${now}`,
        chatKey,
        JSON.stringify({ chatKey, messageIds: [messageId] }),
        runAfter,
        now,
        now,
      );
    });
  }

  public async coalesceInvoke(payload: UnifiedInput): Promise<void> {
    if (payload.source !== "qq_batch") {
      this.enqueueSync(
        "invoke",
        `invoke:${payload.chatKey}:${payload.source}:${Date.now()}:${randomUUID().slice(0, 6)}`,
        payload.chatKey,
        payload,
      );

      return;
    }

    const now = Date.now();

    this.#db.tx(() => {
      const pendingRows = this.#db.all<{ id: number; payload_json: string }>(
        "SELECT id, payload_json FROM jobs WHERE kind = 'invoke' AND state = 'pending' AND chat_key = ? ORDER BY id ASC",
        payload.chatKey,
      );

      for (const row of pendingRows) {
        const existing = JSON.parse(row.payload_json) as UnifiedInput;

        if (
          existing.source !== "qq_batch" ||
          existing.triggerMessageIds.length >= 12
        ) {
          continue;
        }

        const canCoalesce =
          existing.accessRole && payload.accessRole
            ? existing.accessRole === payload.accessRole
            : Boolean(
                payload.senderId && existing.senderId === payload.senderId,
              );

        if (!canCoalesce) {
          continue;
        }

        const mergedIds = [
          ...new Set([
            ...existing.triggerMessageIds,
            ...payload.triggerMessageIds,
          ]),
        ].sort((a, b) => a - b);
        const sameSender = Boolean(
          existing.senderId &&
          payload.senderId &&
          existing.senderId === payload.senderId,
        );

        this.#db.run(
          "UPDATE jobs SET payload_json = ?, updated_at = ? WHERE id = ?",
          JSON.stringify({
            ...existing,
            triggerMessageIds: mergedIds,
            accessRole: payload.accessRole ?? existing.accessRole,
            senderId: sameSender ? existing.senderId : undefined,
            senderName: sameSender
              ? (payload.senderName ?? existing.senderName)
              : undefined,
          } satisfies UnifiedInput),
          now,
          row.id,
        );

        return;
      }

      const firstId = payload.triggerMessageIds[0] ?? 0;
      const lastId = payload.triggerMessageIds.at(-1) ?? 0;

      this.#db.run(
        INSERT_JOB_SQL,
        "invoke",
        `invoke:${payload.chatKey}:${firstId}-${lastId}:${now}:${randomUUID().slice(0, 6)}`,
        payload.chatKey,
        JSON.stringify(payload),
        now,
        now,
        now,
      );
    });
  }

  public nextPendingRunAt(kinds?: readonly JobKind[]): number | null {
    if (kinds?.length === 0) {
      return null;
    }

    const row = kinds
      ? this.#db.get<{ next_run: number | null }>(
          `SELECT MIN(run_after) AS next_run FROM jobs WHERE state = 'pending' AND kind IN (${placeholders(kinds.length)})`,
          ...kinds,
        )
      : this.#db.get<{ next_run: number | null }>(
          "SELECT MIN(run_after) AS next_run FROM jobs WHERE state = 'pending'",
        );

    return row?.next_run ?? null;
  }

  public async claim(
    kinds: JobKind[],
    now = Date.now(),
    options: {
      maxPerChatKey?: number;
      excludeChatKeys?: readonly string[];
    } = {},
  ): Promise<JobRecord | null> {
    return this.claimSync(kinds, now, options);
  }

  public claimSync(
    kinds: JobKind[],
    now = Date.now(),
    options: {
      maxPerChatKey?: number;
      excludeChatKeys?: readonly string[];
    } = {},
  ): JobRecord | null {
    if (kinds.length === 0) {
      return null;
    }

    const w = new SqlWhere()
      .add("state = 'pending'")
      .in("kind", kinds)
      .add("run_after <= ?", now);

    if (options.excludeChatKeys?.length) {
      w.add(
        `chat_key NOT IN (${placeholders(options.excludeChatKeys.length)})`,
        ...options.excludeChatKeys,
      );
    } else if (options.maxPerChatKey && options.maxPerChatKey > 0) {
      w.add(
        `chat_key NOT IN (SELECT chat_key FROM jobs WHERE state = 'running' AND kind IN (${placeholders(kinds.length)}) GROUP BY chat_key HAVING COUNT(*) >= ?)`,
        ...kinds,
        options.maxPerChatKey,
      );
    }

    // Read-only fast path: zero write transactions when no job is ready.
    const next = this.#db.get<{ id: number; attempts: number }>(
      `SELECT id, attempts FROM jobs ${w.sql()} ORDER BY run_after ASC, id ASC LIMIT 1`,
      ...w.params,
    );

    if (!next) {
      return null;
    }

    const updated = this.#db.get(
      "UPDATE jobs SET state = 'running', attempts = ?, updated_at = ? WHERE id = ? AND state = 'pending' RETURNING *",
      next.attempts + 1,
      now,
      next.id,
    );

    if (!updated) {
      return null;
    }

    const job = decodeJob(updated);

    this.#emit(job.id, job.kind, job.chatKey, job.state);

    return job;
  }

  public async done(id: number): Promise<void> {
    const row = this.#db.get<{ id: number; kind: string; chat_key: string }>(
      "UPDATE jobs SET state = 'done', last_error = NULL, updated_at = ? WHERE id = ? RETURNING id, kind, chat_key",
      Date.now(),
      id,
    );

    if (row) {
      this.#emit(row.id, row.kind, row.chat_key, "done");
    }
  }

  public async interrupt(id: number): Promise<void> {
    this.#db.run(
      "UPDATE jobs SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'running'",
      Date.now(),
      id,
    );
  }

  public async retryOrFail(
    job: JobRecord,
    error: string,
    retryable: boolean,
  ): Promise<"pending" | "failed"> {
    const now = Date.now();
    const state = retryable && job.attempts < 4 ? "pending" : "failed";
    const backoffMs = Math.min(
      60_000,
      2000 * 2 ** Math.max(0, job.attempts - 1),
    );

    this.#db.run(
      "UPDATE jobs SET state = ?, last_error = ?, run_after = ?, updated_at = ? WHERE id = ?",
      state,
      error,
      state === "pending" ? now + backoffMs : job.runAfter,
      now,
      job.id,
    );
    this.#emit(job.id, job.kind, job.chatKey, state);

    return state;
  }

  public async retry(id: number): Promise<boolean> {
    const now = Date.now();
    const row = this.#db.get<{ id: number; kind: string; chat_key: string }>(
      "UPDATE jobs SET state = 'pending', attempts = 0, run_after = ?, last_error = NULL, updated_at = ? WHERE id = ? AND state IN ('failed', 'done') RETURNING id, kind, chat_key",
      now,
      now,
      id,
    );

    if (row) {
      this.#emit(row.id, row.kind, row.chat_key, "pending");
    }

    return Boolean(row);
  }

  public async retryAllFailed(): Promise<number> {
    const now = Date.now();
    const rows = this.#db.all<{ id: number; kind: string; chat_key: string }>(
      "UPDATE jobs SET state = 'pending', attempts = 0, run_after = ?, last_error = NULL, updated_at = ? WHERE state = 'failed' RETURNING id, kind, chat_key",
      now,
      now,
    );

    for (const r of rows) {
      this.#emit(r.id, r.kind, r.chat_key, "pending");
    }

    return rows.length;
  }

  public async cancel(id: number): Promise<boolean> {
    const row = this.#db.get<{ id: number; kind: string; chat_key: string }>(
      "UPDATE jobs SET state = 'failed', last_error = '已人工取消', updated_at = ? WHERE id = ? AND state = 'pending' RETURNING id, kind, chat_key",
      Date.now(),
      id,
    );

    if (row) {
      this.#emit(row.id, row.kind, row.chat_key, "failed");
    }

    return Boolean(row);
  }

  public async getByIds(ids: number[]): Promise<JobRecord[]> {
    const unique = uniquePositiveInts(ids);

    if (unique.length === 0) {
      return [];
    }

    return this.#db
      .all(
        `SELECT * FROM jobs WHERE id IN (${placeholders(unique.length)})`,
        ...unique,
      )
      .map(decodeJob);
  }

  public async list(
    filter: number | JobListFilter = 100,
  ): Promise<JobRecord[]> {
    const opts: JobListFilter =
      typeof filter === "number" ? { limit: filter } : filter;
    const w = new SqlWhere()
      .eq("state", opts.state)
      .eq("chat_key", opts.chatKey);

    if (opts.kind) {
      w.eq("kind", opts.kind);
    } else if (opts.kinds) {
      if (opts.kinds.length === 0) {
        return [];
      }

      w.in("kind", opts.kinds);
    }

    return this.#db
      .all(
        `SELECT * FROM jobs ${w.sql()} ORDER BY id DESC LIMIT ?`,
        ...w.params,
        Math.min(200, Math.max(1, opts.limit ?? 100)),
      )
      .map(decodeJob);
  }

  public async counts(
    backgroundKinds: readonly string[] = [],
  ): Promise<JobCountsSummary> {
    const bgSet = new Set(backgroundKinds);
    const out: JobCountsSummary = {
      pending: 0,
      running: 0,
      failed: 0,
      backgroundActive: 0,
    };

    for (const row of this.#db.all<{
      kind: string;
      state: string;
      cnt: number;
    }>(
      "SELECT kind, state, COUNT(*) AS cnt FROM jobs WHERE state IN ('pending', 'running', 'failed') GROUP BY kind, state",
    )) {
      const n = Number(row.cnt);

      if (
        row.state === "pending" ||
        row.state === "running" ||
        row.state === "failed"
      ) {
        out[row.state] += n;
      }

      if (
        (row.state === "pending" || row.state === "running") &&
        bgSet.has(row.kind)
      ) {
        out.backgroundActive += n;
      }
    }

    return out;
  }

  #emit(
    id: number,
    kind: JobKind,
    chatKey: string,
    state: JobRecord["state"],
  ): void {
    this.#events.emit({
      type: "job_update",
      data: { id, kind, chatKey, state },
    });
  }
}
