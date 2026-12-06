import type {
  ChatKey,
  DeliveryRecord,
  DeliveryStatus,
  GuildAuditRecord,
  OutputUnit,
} from "../types.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, buildSet, mapRow } from "./db.ts";

const decodeDelivery = (row: SqlRow): DeliveryRecord =>
  mapRow<DeliveryRecord>(row, { json: { payload_json: "payload" } });

export class DeliveriesStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async create(
    chatKey: ChatKey,
    unit: OutputUnit,
  ): Promise<DeliveryRecord> {
    const now = Date.now();
    const record = decodeDelivery(
      this.#db.get(
        `INSERT INTO deliveries (chat_key, kind, payload_json, gateway_delivery_id, status, attempts, error, onebot_message_id, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'queued', 0, NULL, NULL, ?, ?) RETURNING *`,
        chatKey,
        unit.kind,
        JSON.stringify(unit),
        now,
        now,
      )!,
    );

    this.#events.emit({ type: "delivery_update", data: record });

    return record;
  }

  public async updateStatus(
    id: number,
    patch: {
      gatewayDeliveryId?: string | null;
      status: DeliveryStatus;
      attempts?: number;
      error?: string | null;
      onebotMessageId?: string | null;
    },
  ): Promise<DeliveryRecord | null> {
    const set = buildSet({
      gateway_delivery_id: patch.gatewayDeliveryId,
      status: patch.status,
      attempts: patch.attempts,
      error: patch.error,
      onebot_message_id: patch.onebotMessageId,
      updated_at: Date.now(),
    });
    const row = this.#db.get(
      `UPDATE deliveries SET ${set.sql} WHERE id = ? RETURNING *`,
      ...set.params,
      id,
    );

    if (!row) {
      return null;
    }

    const record = decodeDelivery(row);

    this.#events.emit({ type: "delivery_update", data: record });

    return record;
  }

  public async list(limit = 100): Promise<DeliveryRecord[]> {
    return this.#db
      .all("SELECT * FROM deliveries ORDER BY id DESC LIMIT ?", limit)
      .map(decodeDelivery);
  }

  public async listFailed(
    filter: { chatKey?: string; limit?: number } = {},
  ): Promise<DeliveryRecord[]> {
    const w = new SqlWhere()
      .add("status = 'failed'")
      .eq("chat_key", filter.chatKey);

    return this.#db
      .all(
        `SELECT * FROM deliveries ${w.sql()} ORDER BY updated_at DESC, id DESC LIMIT ?`,
        ...w.params,
        Math.min(200, Math.max(1, filter.limit ?? 60)),
      )
      .map(decodeDelivery);
  }
}

export class GuildAuditStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async record(input: {
    chatKey: string;
    qqUserId: string;
    actorSubject: string;
    actorName: string;
    action: GuildAuditRecord["action"];
    nodeId: number | null;
    targetTitle: string;
    requestJson: string;
    responseJson: string;
    error?: string | null;
  }): Promise<GuildAuditRecord> {
    const record = mapRow<GuildAuditRecord>(
      this.#db.get(
        `INSERT INTO guild_audit_logs (chat_key, qq_user_id, actor_subject, actor_name, action, node_id, target_title, request_json, response_json, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        input.chatKey,
        input.qqUserId,
        input.actorSubject,
        input.actorName,
        input.action,
        input.nodeId,
        input.targetTitle,
        input.requestJson,
        input.responseJson,
        input.error ?? null,
        Date.now(),
      )!,
    );

    this.#events.emit({ type: "guild_audit", data: record });

    return record;
  }

  public async list(limit = 100): Promise<GuildAuditRecord[]> {
    return this.#db
      .all("SELECT * FROM guild_audit_logs ORDER BY id DESC LIMIT ?", limit)
      .map((r) => mapRow<GuildAuditRecord>(r));
  }
}
