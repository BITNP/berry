import type { BerryDatabase } from "./db.ts";

interface SqlMigration {
  name: string;
  up: (db: BerryDatabase) => void;
}

function addColumnIfMissing(
  db: BerryDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const cols = db.all<{ name: string }>(`PRAGMA table_info(${table})`);

  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

const INITIAL_DDL = `
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, data_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chats (chat_key TEXT PRIMARY KEY, kind TEXT NOT NULL, chat_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, trigger_mode TEXT NOT NULL DEFAULT 'mention_only', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL, kind TEXT NOT NULL, chat_id TEXT NOT NULL, onebot_message_id TEXT NOT NULL, user_id TEXT NOT NULL, sender_name TEXT NOT NULL, text TEXT NOT NULL, segments_json TEXT NOT NULL, reply_to_message_id TEXT, is_bot INTEGER NOT NULL DEFAULT 0, mentioned_bot INTEGER NOT NULL DEFAULT 0, quoted_bot INTEGER NOT NULL DEFAULT 0, recalled_at INTEGER, sent_at INTEGER NOT NULL, received_at INTEGER NOT NULL, CONSTRAINT uq_messages_chat_onebot UNIQUE (chat_key, onebot_message_id));
CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages (chat_key, id);
CREATE INDEX IF NOT EXISTS idx_messages_chat_sent ON messages (chat_key, sent_at);
CREATE TABLE IF NOT EXISTS gate_decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL, message_id INTEGER, action TEXT NOT NULL, stage TEXT NOT NULL, confidence REAL NOT NULL, reason TEXT NOT NULL, model TEXT NOT NULL, duration_ms INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_gate_created ON gate_decisions (created_at);
CREATE INDEX IF NOT EXISTS idx_gate_action_created ON gate_decisions (action, created_at);
CREATE INDEX IF NOT EXISTS idx_gate_chat_created ON gate_decisions (chat_key, created_at);
CREATE TABLE IF NOT EXISTS conversations (chat_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, summary TEXT NOT NULL, messages_json TEXT NOT NULL, pending_results_json TEXT NOT NULL, after_message_id INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, owner_id TEXT NOT NULL, key TEXT NOT NULL, summary TEXT NOT NULL, content TEXT NOT NULL, source_message_id INTEGER, updated_at INTEGER NOT NULL, CONSTRAINT uq_memories_scope_owner_key UNIQUE (scope, owner_id, key));
CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, chat_key TEXT NOT NULL, payload_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, run_after INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_state_run ON jobs (state, run_after);
CREATE TABLE IF NOT EXISTS deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, gateway_delivery_id TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, onebot_message_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_deliveries_created ON deliveries (created_at);
CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, title TEXT NOT NULL, chat_key TEXT NOT NULL, kind TEXT NOT NULL, chat_id TEXT NOT NULL, content TEXT NOT NULL, schedule_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, next_run_at INTEGER, last_run_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cursors (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS guild_audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL, qq_user_id TEXT NOT NULL, actor_subject TEXT NOT NULL, actor_name TEXT NOT NULL, action TEXT NOT NULL, node_id INTEGER, target_title TEXT NOT NULL, request_json TEXT NOT NULL, response_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS llm_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, purpose TEXT NOT NULL, model TEXT NOT NULL, chat_key TEXT, status TEXT NOT NULL DEFAULT 'ok', input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, duration_ms INTEGER NOT NULL, request_preview TEXT, response_text TEXT, tool_calls_json TEXT, error TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_usage_day_purpose ON llm_usage (day, purpose);
CREATE TABLE IF NOT EXISTS admin_sessions (id TEXT PRIMARY KEY, subject TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, avatar TEXT NOT NULL, permissions_json TEXT NOT NULL, csrf_token TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS message_assets (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL, chat_key TEXT NOT NULL, kind TEXT NOT NULL, raw_url TEXT NOT NULL, file_path TEXT, mime_type TEXT NOT NULL DEFAULT '', sha256 TEXT NOT NULL DEFAULT '', transcript TEXT, status TEXT NOT NULL DEFAULT 'pending', error TEXT, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_message_assets_message ON message_assets (message_id);
CREATE INDEX IF NOT EXISTS idx_message_assets_sha256 ON message_assets (sha256);
CREATE TABLE IF NOT EXISTS message_reactions (chat_key TEXT NOT NULL, onebot_message_id TEXT NOT NULL, emoji_id TEXT NOT NULL, emoji_name TEXT NOT NULL, user_id TEXT NOT NULL, updated_at INTEGER NOT NULL, CONSTRAINT pk_message_reactions PRIMARY KEY (chat_key, onebot_message_id, emoji_id, user_id));
`;

const PERF_INDEXES_DDL = `
CREATE INDEX IF NOT EXISTS idx_jobs_active ON jobs (state, kind, run_after, id) WHERE state IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS idx_jobs_active_chat ON jobs (kind, state, chat_key) WHERE state IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS idx_messages_chat_sent_id ON messages (chat_key, sent_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_user_id ON messages (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat_user_id ON messages (chat_key, user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sent_at ON messages (sent_at);
CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages (chat_key, reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gate_message_id ON gate_decisions (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules (next_run_at) WHERE enabled = 1 AND next_run_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deliveries_failed ON deliveries (updated_at DESC, id DESC) WHERE status = 'failed';
CREATE INDEX IF NOT EXISTS idx_message_assets_failed ON message_assets (updated_at DESC, id DESC) WHERE status = 'failed';
CREATE INDEX IF NOT EXISTS idx_tape_entries_global_chat ON tape_entries (tape_id, kind, chat_key, id);
CREATE INDEX IF NOT EXISTS idx_tape_entries_created ON tape_entries (created_at);
`;

const MIGRATIONS: readonly SqlMigration[] = [
  { name: "001_initial_schema", up: (db) => db.exec(INITIAL_DDL) },
  {
    name: "002_llm_usage_trace_columns",
    up(db) {
      addColumnIfMissing(
        db,
        "llm_usage",
        "status",
        "TEXT NOT NULL DEFAULT 'ok'",
      );
      for (const col of [
        "request_preview",
        "response_text",
        "tool_calls_json",
        "error",
      ]) {
        addColumnIfMissing(db, "llm_usage", col, "TEXT");
      }

      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_usage_created_at ON llm_usage (created_at)",
      );
    },
  },
  {
    name: "003_chats_internal",
    up: (db) =>
      addColumnIfMissing(db, "chats", "internal", "INTEGER NOT NULL DEFAULT 0"),
  },
  {
    name: "004_memories_expires_at",
    up(db) {
      addColumnIfMissing(db, "memories", "expires_at", "INTEGER");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_memories_expires_at ON memories (expires_at)",
      );
    },
  },
  {
    name: "005_tape_entries",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tape_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, tape_id TEXT NOT NULL, kind TEXT NOT NULL, turn_id TEXT NOT NULL DEFAULT '', chat_key TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL, sidecar_id TEXT, created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_tape_entries_tape_id ON tape_entries (tape_id, id);
        CREATE INDEX IF NOT EXISTS idx_tape_entries_tape_kind ON tape_entries (tape_id, kind, id);
      `);

      const count = db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM tape_entries WHERE tape_id = 'global'",
      )?.count;
      const legacy = count
        ? undefined
        : db.get<{
            session_id: string;
            summary: string;
            messages_json: string;
            updated_at: number;
          }>(
            "SELECT session_id, summary, messages_json, updated_at FROM conversations WHERE chat_key = 'global' LIMIT 1",
          );

      if (!legacy) {
        return;
      }

      const ts = Number(legacy.updated_at || Date.now());
      const insertSql =
        "INSERT INTO tape_entries (tape_id, kind, turn_id, chat_key, role, payload_json, sidecar_id, created_at) VALUES ('global', ?, ?, '', ?, ?, NULL, ?)";

      if (legacy.summary?.trim()) {
        db.run(
          insertSql,
          "anchor",
          "",
          "anchor",
          JSON.stringify({
            reason: "compact",
            sessionId: legacy.session_id,
            cutoffEntryId: 0,
            handoff: {
              summary: legacy.summary,
              confirmedFacts: [],
              openTasks: [],
              pendingFollowups: [],
              sourceEntryIds: [],
            },
          }),
          ts,
        );
      }

      for (const msg of JSON.parse(legacy.messages_json || "[]") as {
        role?: string;
      }[]) {
        if (msg && typeof msg.role === "string") {
          db.run(
            insertSql,
            "message",
            "legacy",
            msg.role,
            JSON.stringify(msg),
            ts,
          );
        }
      }
    },
  },
  {
    name: "006_llm_usage_cache_warning",
    up: (db) => addColumnIfMissing(db, "llm_usage", "cache_warning", "TEXT"),
  },
  {
    name: "007_llm_usage_trace_links",
    up(db) {
      addColumnIfMissing(db, "llm_usage", "job_id", "INTEGER");
      addColumnIfMissing(db, "llm_usage", "message_ids_json", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_llm_usage_job_id ON llm_usage (job_id)",
      );
    },
  },
  {
    name: "008_chats_style_prompt",
    up: (db) =>
      addColumnIfMissing(
        db,
        "chats",
        "style_prompt",
        "TEXT NOT NULL DEFAULT ''",
      ),
  },
  {
    name: "009_jargon_entries",
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS jargon_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL DEFAULT 'global', term TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]', meaning TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'approved', source TEXT NOT NULL DEFAULT 'manual', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, CONSTRAINT uq_jargon_chat_term UNIQUE (chat_key, term));
        CREATE INDEX IF NOT EXISTS idx_jargon_status_chat ON jargon_entries (status, chat_key);
      `),
  },
  {
    name: "010_member_impressions",
    up: (db) =>
      db.exec(
        "CREATE TABLE IF NOT EXISTS member_impressions (user_id TEXT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT '', impression TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', locked INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)",
      ),
  },
  {
    name: "011_stickers",
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, sha256 TEXT NOT NULL UNIQUE, file_path TEXT NOT NULL, mime_type TEXT NOT NULL, meaning TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', source_chat_key TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', enabled INTEGER NOT NULL DEFAULT 1, use_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_stickers_status_enabled ON stickers (status, enabled);
      `),
  },
  {
    name: "012_global_jargon",
    up(db) {
      const rows = db.all<{
        id: number;
        chat_key: string;
        term: string;
        status: string;
        updated_at: number;
      }>("SELECT id, chat_key, term, status, updated_at FROM jargon_entries");
      const winners = new Map<string, (typeof rows)[number]>();
      const rank = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
        Number(a.status === "approved") - Number(b.status === "approved") ||
        Number(a.chat_key === "global") - Number(b.chat_key === "global") ||
        a.updated_at - b.updated_at ||
        a.id - b.id;

      for (const row of rows) {
        const key = row.term.trim().toLowerCase();
        const prev = winners.get(key);

        if (!prev) {
          winners.set(key, row);
        } else if (rank(row, prev) > 0) {
          db.run("DELETE FROM jargon_entries WHERE id = ?", prev.id);
          winners.set(key, row);
        } else {
          db.run("DELETE FROM jargon_entries WHERE id = ?", row.id);
        }
      }

      for (const w of winners.values()) {
        if (w.chat_key !== "global") {
          db.run(
            "UPDATE jargon_entries SET chat_key = 'global' WHERE id = ?",
            w.id,
          );
        }
      }
    },
  },
  {
    name: "013_sticker_reviewer",
    up(db) {
      addColumnIfMissing(db, "stickers", "reviewed_by", "TEXT");
      addColumnIfMissing(db, "stickers", "reviewed_at", "INTEGER");
    },
  },
  { name: "014_performance_indexes", up: (db) => db.exec(PERF_INDEXES_DDL) },
];

export function migrateBerryDatabase(db: BerryDatabase): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS kysely_migration (name VARCHAR(255) NOT NULL PRIMARY KEY, timestamp VARCHAR(255) NOT NULL)",
  );
  const applied = new Set(
    db
      .all<{ name: string }>("SELECT name FROM kysely_migration")
      .map((r) => r.name),
  );

  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) {
      continue;
    }

    db.tx(() => {
      m.up(db);
      db.run(
        "INSERT INTO kysely_migration (name, timestamp) VALUES (?, ?)",
        m.name,
        new Date().toISOString(),
      );
    });
  }
}
