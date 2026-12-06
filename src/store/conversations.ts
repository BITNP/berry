import { randomUUID } from "node:crypto";

import type { AccessRole } from "../identity/permissions.ts";
import type {
  ConversationRecord,
  OutputResult,
  TapeAnchorPayload,
  TapeEntryRecord,
  TapeHandoff,
  TurnMessage,
} from "../types.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { SqlWhere, mapRow, placeholders, uniquePositiveInts } from "./db.ts";

const GLOBAL_KEY = "global";

export interface ConversationHead {
  chatKey: string;
  sessionId: string;
  summary: string;
  afterMessageId: number;
  updatedAt: number;
}

const INSERT_TAPE_SQL =
  "INSERT INTO tape_entries (tape_id, kind, turn_id, chat_key, role, payload_json, sidecar_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

function decodeTapeEntry(row: SqlRow): TapeEntryRecord {
  const payload = JSON.parse(String(row.payload_json)) as unknown;
  const base = {
    id: Number(row.id),
    tapeId: String(row.tape_id),
    turnId: String(row.turn_id),
    chatKey: String(row.chat_key),
    createdAt: Number(row.created_at),
  };

  if (row.kind === "anchor") {
    return {
      ...base,
      kind: "anchor",
      role: "anchor",
      anchor: payload as TapeAnchorPayload,
      sidecarId: null,
    };
  }

  const message = payload as TurnMessage;

  return {
    ...base,
    kind: "message",
    role: message.role,
    message,
    sidecarId: (row.sidecar_id as string | null) ?? null,
  };
}

function extractSidecarId(msg: TurnMessage): string | null {
  if (msg.role !== "tool") {
    return null;
  }

  try {
    const id = (JSON.parse(msg.content) as { result?: { sidecarId?: unknown } })
      .result?.sidecarId;

    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

// Project Tape messages for non-admin scopes without exposing privileged tool transcripts.
function projectMessages(
  entries: TapeEntryRecord[],
  scopedToChat: boolean,
): TurnMessage[] {
  const out: TurnMessage[] = [];

  for (const entry of entries) {
    if (entry.kind !== "message") {
      continue;
    }

    const msg = entry.message;

    if (!scopedToChat) {
      out.push(msg);
    } else if (msg.role === "assistant" && msg.tool_calls?.length) {
      if (msg.content?.trim()) {
        out.push({ role: "assistant", content: msg.content });
      }
    } else if (msg.role !== "tool") {
      out.push(msg);
    }
  }

  return out;
}

export class ConversationsStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async head(_chatKey = GLOBAL_KEY): Promise<ConversationHead> {
    return this.#getOrCreateHead();
  }

  public async open(): Promise<ConversationRecord> {
    return this.buildView();
  }

  public async get(): Promise<ConversationRecord | null> {
    const row = this.#readHead();

    return row ? this.#assembleView(row) : null;
  }

  public async buildView(options?: {
    role?: AccessRole;
    chatKey?: string;
  }): Promise<ConversationRecord & { scopedToChat: boolean }> {
    return this.#assembleView(this.#getOrCreateHead(), options);
  }

  // Disabled global cross-chat feed to prevent cross-actor leakage (DB column kept).
  public async pushOutputResult(_result: OutputResult): Promise<void> {}

  public async drainPendingResults(): Promise<OutputResult[]> {
    return [];
  }

  public async appendTurn(
    sessionId: string,
    turnMessages: TurnMessage[],
    meta?: { chatKey?: string; turnId?: string },
  ): Promise<boolean> {
    if (turnMessages.length === 0) {
      return Boolean(this.#hasSession(sessionId));
    }

    const now = Date.now();
    const chatKey = meta?.chatKey ?? "";
    const turnId = meta?.turnId ?? randomUUID();
    const appended = this.#db.tx(() => {
      if (!this.#hasSession(sessionId)) {
        return false;
      }

      for (const msg of turnMessages) {
        this.#db.run(
          INSERT_TAPE_SQL,
          GLOBAL_KEY,
          "message",
          turnId,
          chatKey,
          msg.role,
          JSON.stringify(msg),
          extractSidecarId(msg),
          now,
        );
      }

      this.#db.run(
        "UPDATE conversations SET updated_at = ? WHERE chat_key = ? AND session_id = ?",
        now,
        GLOBAL_KEY,
        sessionId,
      );

      return true;
    });

    if (appended) {
      this.#events.emit({ type: "conversation_update", data: { sessionId } });
    }

    return appended;
  }

  public async appendCompactAnchor(
    sessionId: string,
    cutoffEntryId: number,
    handoff: TapeHandoff,
  ): Promise<TapeEntryRecord | null> {
    const now = Date.now();
    const anchor = this.#db.tx(() => {
      if (!this.#hasSession(sessionId)) {
        return null;
      }

      const payload: TapeAnchorPayload = {
        reason: "compact",
        sessionId,
        cutoffEntryId,
        handoff,
      };
      const row = this.#db.get(
        `${INSERT_TAPE_SQL} RETURNING *`,
        GLOBAL_KEY,
        "anchor",
        "",
        "",
        "anchor",
        JSON.stringify(payload),
        null,
        now,
      )!;

      this.#db.run(
        "UPDATE conversations SET summary = ?, updated_at = ? WHERE chat_key = ? AND session_id = ?",
        handoff.summary,
        now,
        GLOBAL_KEY,
        sessionId,
      );

      return decodeTapeEntry(row);
    });

    if (anchor) {
      this.#events.emit({ type: "conversation_update", data: { sessionId } });
    }

    return anchor;
  }

  public async reset(afterMessageId = 0): Promise<ConversationRecord> {
    const now = Date.now();
    const nextSessionId = randomUUID();
    const record = this.#db.tx(() => {
      const head = mapRow<ConversationHead>(
        this.#db.get(
          `INSERT INTO conversations (chat_key, session_id, summary, messages_json, pending_results_json, after_message_id, updated_at)
           VALUES (?, ?, '', '[]', '[]', ?, ?)
           ON CONFLICT (chat_key) DO UPDATE SET
             session_id = excluded.session_id, summary = '', messages_json = '[]',
             pending_results_json = '[]', after_message_id = excluded.after_message_id, updated_at = excluded.updated_at
           RETURNING chat_key, session_id, summary, after_message_id, updated_at`,
          GLOBAL_KEY,
          nextSessionId,
          afterMessageId,
          now,
        )!,
      );
      const payload: TapeAnchorPayload = {
        reason: "reset",
        sessionId: nextSessionId,
        afterMessageId,
        cutoffEntryId: 0,
      };

      this.#db.run(
        INSERT_TAPE_SQL,
        GLOBAL_KEY,
        "anchor",
        "",
        "",
        "anchor",
        JSON.stringify(payload),
        null,
        now,
      );

      return this.#assembleView(head);
    });

    this.#events.emit({
      type: "conversation_update",
      data: { sessionId: record.sessionId },
    });

    return record;
  }

  public async appendSidecar(
    sidecarId: string,
    meta: { chatKey: string; kind: string; task: string; forked: boolean },
    turnMessages: TurnMessage[],
  ): Promise<void> {
    const now = Date.now();
    const tapeId = `sidecar:${sidecarId}`;
    const header: TurnMessage = {
      role: "user",
      content: JSON.stringify({
        kind: meta.kind,
        task: meta.task,
        forked: meta.forked,
      }),
    };

    this.#db.tx(() => {
      for (const msg of [header, ...turnMessages]) {
        this.#db.run(
          INSERT_TAPE_SQL,
          tapeId,
          "message",
          sidecarId,
          meta.chatKey,
          msg.role,
          JSON.stringify(msg),
          null,
          now,
        );
      }
    });
  }

  public async listEntries(options?: {
    tapeId?: string;
    limit?: number;
    beforeId?: number;
    afterId?: number;
  }): Promise<TapeEntryRecord[]> {
    const w = new SqlWhere().eq(
      "tape_id",
      options?.tapeId?.trim() || GLOBAL_KEY,
    );

    if (options?.beforeId !== undefined) {
      w.add("id < ?", options.beforeId);
    }

    if (options?.afterId !== undefined) {
      w.add("id > ?", options.afterId);
    }

    return this.#db
      .all(
        `SELECT * FROM tape_entries ${w.sql()} ORDER BY id DESC LIMIT ?`,
        ...w.params,
        Math.min(500, Math.max(1, options?.limit ?? 200)),
      )
      .reverse()
      .map(decodeTapeEntry);
  }

  public async getEntriesByIds(
    ids: number[],
    tapeId = GLOBAL_KEY,
  ): Promise<TapeEntryRecord[]> {
    const clean = uniquePositiveInts(ids);

    if (clean.length === 0) {
      return [];
    }

    return this.#db
      .all(
        `SELECT * FROM tape_entries WHERE tape_id = ? AND id IN (${placeholders(clean.length)}) ORDER BY id ASC`,
        tapeId,
        ...clean,
      )
      .map(decodeTapeEntry);
  }

  #hasSession(sessionId: string): boolean {
    return Boolean(
      this.#db.get(
        "SELECT 1 FROM conversations WHERE chat_key = ? AND session_id = ?",
        GLOBAL_KEY,
        sessionId,
      ),
    );
  }

  #readHead(): ConversationHead | null {
    const row = this.#db.get(
      "SELECT chat_key, session_id, summary, after_message_id, updated_at FROM conversations WHERE chat_key = ?",
      GLOBAL_KEY,
    );

    return row ? mapRow<ConversationHead>(row) : null;
  }

  #getOrCreateHead(): ConversationHead {
    const existing = this.#readHead();

    if (existing) {
      return existing;
    }

    this.#db.run(
      "INSERT OR IGNORE INTO conversations (chat_key, session_id, summary, messages_json, pending_results_json, after_message_id, updated_at) VALUES (?, ?, '', '[]', '[]', 0, ?)",
      GLOBAL_KEY,
      randomUUID(),
      Date.now(),
    );

    return this.#readHead()!;
  }

  #assembleView(
    head: ConversationHead,
    options?: { role?: AccessRole; chatKey?: string },
  ): ConversationRecord & { scopedToChat: boolean } {
    const anchorRow = this.#db.get(
      "SELECT * FROM tape_entries WHERE tape_id = ? AND kind = 'anchor' ORDER BY id DESC LIMIT 1",
      GLOBAL_KEY,
    );
    const latestAnchor = anchorRow ? decodeTapeEntry(anchorRow) : null;
    const anchorPayload =
      latestAnchor?.kind === "anchor" ? latestAnchor.anchor : null;
    const startAfterId =
      anchorPayload?.reason === "compact"
        ? anchorPayload.cutoffEntryId
        : (latestAnchor?.id ?? 0);
    const scopedToChat = Boolean(
      options?.role && options.role !== "admin" && options.chatKey,
    );
    const w = new SqlWhere()
      .eq("tape_id", GLOBAL_KEY)
      .add("kind = 'message'")
      .add("id > ?", startAfterId);

    if (scopedToChat && options?.chatKey) {
      w.eq("chat_key", options.chatKey);
    }

    const entries = this.#db
      .all(`SELECT * FROM tape_entries ${w.sql()} ORDER BY id ASC`, ...w.params)
      .map(decodeTapeEntry);
    const handoff = scopedToChat ? null : (anchorPayload?.handoff ?? null);

    return {
      ...head,
      summary: handoff?.summary ?? "",
      handoff,
      anchorEntryId: latestAnchor?.id ?? null,
      messages: projectMessages(entries, scopedToChat),
      entries,
      pendingResults: [],
      scopedToChat,
    };
  }
}
