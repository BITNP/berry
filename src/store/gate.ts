import type { GateAction, GateDecisionRecord, GateStage } from "../types.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, mapRow, placeholders, uniquePositiveInts } from "./db.ts";

const decodeDecision = (row: SqlRow): GateDecisionRecord =>
  mapRow<GateDecisionRecord>(row);

export interface GateDecisionInput {
  chatKey: string;
  messageId: number | null;
  action: GateAction;
  stage: GateStage;
  confidence: number;
  reason: string;
  model: string;
  durationMs: number;
  createdAt?: number;
}

export interface GateDecisionView extends GateDecisionRecord {
  senderName: string | null;
  userId: string | null;
  messageText: string | null;
}

export class GateDecisionsStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async record(input: GateDecisionInput): Promise<GateDecisionRecord> {
    const decision = this.#insertOne(input, input.createdAt ?? Date.now());

    this.#events.emit({ type: "gate_decision", data: decision });

    return decision;
  }

  public async recordBatch(
    inputs: readonly GateDecisionInput[],
  ): Promise<GateDecisionRecord[]> {
    if (inputs.length === 0) {
      return [];
    }

    const now = Date.now();
    const decisions = this.#db.tx(() =>
      inputs.map((input) => this.#insertOne(input, input.createdAt ?? now)),
    );

    for (const d of decisions) {
      this.#events.emit({ type: "gate_decision", data: d });
    }

    return decisions;
  }

  public async list(
    filters: {
      action?: GateAction;
      stage?: GateStage;
      chatKey?: string;
      search?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<{ items: GateDecisionView[]; total: number }> {
    const w = new SqlWhere()
      .eq("gd.action", filters.action)
      .eq("gd.stage", filters.stage)
      .eq("gd.chat_key", filters.chatKey);

    if (filters.search) {
      w.add(
        "(contains_text(gd.reason, ?) = 1 OR contains_text(coalesce(m.text, ''), ?) = 1 OR contains_text(coalesce(m.sender_name, ''), ?) = 1)",
        filters.search,
        filters.search,
        filters.search,
      );
    }

    const fromWhere = `FROM gate_decisions gd LEFT JOIN messages m ON m.id = gd.message_id ${w.sql()}`;
    const rows = this.#db.all(
      `SELECT gd.*, m.sender_name, m.user_id, m.text AS message_text ${fromWhere} ORDER BY gd.id DESC LIMIT ? OFFSET ?`,
      ...w.params,
      Math.min(200, Math.max(1, filters.limit ?? 50)),
      Math.max(0, filters.offset ?? 0),
    );
    const total = Number(
      this.#db.get<{ total: number }>(
        `SELECT COUNT(*) AS total ${fromWhere}`,
        ...w.params,
      )?.total ?? 0,
    );

    return {
      items: rows.map((r) => mapRow<GateDecisionView>(r)),
      total,
    };
  }

  public async summarySince(sinceMs: number): Promise<{
    reply: number;
    memory: number;
    ignore: number;
  }> {
    const out = { reply: 0, memory: 0, ignore: 0 };

    for (const r of this.#db.all<{ action: string; count: number }>(
      "SELECT action, COUNT(*) AS count FROM gate_decisions WHERE created_at >= ? AND stage != 'dry_run' GROUP BY action",
      sinceMs,
    )) {
      if (
        r.action === "reply" ||
        r.action === "memory" ||
        r.action === "ignore"
      ) {
        out[r.action] = Number(r.count);
      }
    }

    return out;
  }

  public async listByMessageIds(
    messageIds: number[],
  ): Promise<Map<number, GateDecisionRecord[]>> {
    const unique = uniquePositiveInts(messageIds);
    const map = new Map<number, GateDecisionRecord[]>();

    if (unique.length === 0) {
      return map;
    }

    for (const row of this.#db.all(
      `SELECT * FROM gate_decisions WHERE message_id IN (${placeholders(unique.length)}) ORDER BY created_at ASC, id ASC`,
      ...unique,
    )) {
      const item = decodeDecision(row);

      if (item.messageId === null) {
        continue;
      }

      const list = map.get(item.messageId);

      if (list) {
        list.push(item);
      } else {
        map.set(item.messageId, [item]);
      }
    }

    return map;
  }

  public async recentReplyStats(
    chatKey: string,
    windowMs: number,
    now = Date.now(),
  ): Promise<{
    totalReplies: number;
    proactiveReplies: number;
    lastReplyAt: number | null;
  }> {
    const rows = this.#db.all<{
      created_at: number;
      mentioned_bot: number | null;
      quoted_bot: number | null;
    }>(
      `SELECT gd.created_at, m.mentioned_bot, m.quoted_bot FROM gate_decisions gd
       LEFT JOIN messages m ON m.id = gd.message_id
       WHERE gd.chat_key = ? AND gd.action = 'reply' AND gd.stage != 'dry_run' AND gd.created_at >= ?
       ORDER BY gd.created_at DESC`,
      chatKey,
      now - Math.max(0, windowMs),
    );

    return {
      totalReplies: rows.length,
      proactiveReplies: rows.filter(
        (r) => r.mentioned_bot === 0 && r.quoted_bot === 0,
      ).length,
      lastReplyAt: rows[0]?.created_at ?? null,
    };
  }

  #insertOne(input: GateDecisionInput, createdAt: number): GateDecisionRecord {
    return decodeDecision(
      this.#db.get(
        `INSERT INTO gate_decisions (chat_key, message_id, action, stage, confidence, reason, model, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        input.chatKey,
        input.messageId,
        input.action,
        input.stage,
        input.confidence,
        input.reason,
        input.model,
        input.durationMs,
        createdAt,
      )!,
    );
  }
}
