import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import type { BerryDatabase } from "./db.ts";
import { chunkArray, placeholders } from "./db.ts";

export interface StorageSummary {
  dbBytes: number;
  dbMainBytes: number;
  dbWalBytes: number;
  assetsFiles: number;
  assetsBytes: number;
  avatarsFiles: number;
  avatarsBytes: number;
  tables: {
    messages: number;
    gateDecisions: number;
    conversations: number;
    tapeEntries: number;
    memories: number;
    messageAssets: number;
    jobs: number;
    deliveries: number;
    schedules: number;
    guildAuditLogs: number;
    llmUsage: number;
  };
  tableBytes: {
    messages: number;
    gateDecisions: number;
    tapeEntries: number;
    memories: number;
    messageAssets: number;
    jobs: number;
    deliveries: number;
    schedules: number;
    guildAuditLogs: number;
    llmUsage: number;
  };
}

export type PurgeScope =
  "llm_traces" | "archived_tape" | "runtime_logs" | "messages";

export interface PurgeOptions {
  olderThanDays: number;
  scopes: readonly PurgeScope[];
  compact?: boolean;
}

export interface PurgeResult {
  olderThanDays: number;
  scopes: PurgeScope[];
  deletedMessages: number;
  deletedDecisions: number;
  deletedJobs: number;
  deletedDeliveries: number;
  deletedAssetRows: number;
  deletedExpiredMemories: number;
  trimmedLlmUsage: number;
  deletedTapeEntries: number;
  dbFreedBytes: number;
  freedBytes: number;
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

async function folderStats(
  dir: string,
): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;

  try {
    const entries = await readdir(dir, {
      recursive: true,
      withFileTypes: true,
    });
    const paths = entries
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name));

    for (const batch of chunkArray(paths, 64)) {
      for (const size of await Promise.all(batch.map(fileSize))) {
        files++;
        bytes += size;
      }
    }
  } catch {
    // Missing folder is fine.
  }

  return { files, bytes };
}

export class MaintenanceStore {
  #db: BerryDatabase;

  constructor(database: BerryDatabase) {
    this.#db = database;
  }

  public async inspectStorage(): Promise<StorageSummary> {
    const count = (t: string) =>
      Number(
        this.#db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${t}`)?.c ?? 0,
      );
    let sizeMap = new Map<string, number>();

    try {
      sizeMap = new Map(
        this.#db
          .all<{ tbl: string; bytes: number }>(
            "SELECT COALESCE(sm.tbl_name, d.name) AS tbl, SUM(d.pgsize) AS bytes FROM dbstat d LEFT JOIN sqlite_master sm ON sm.name = d.name GROUP BY tbl",
          )
          .map((r) => [r.tbl, Number(r.bytes)]),
      );
    } catch {
      // dbstat virtual table optional in some SQLite builds.
    }

    const bytesOf = (t: string) => sizeMap.get(t) ?? 0;
    const [dbMain, dbWal, assets, avatars] = await Promise.all([
      fileSize(join(this.#db.dataDir, "berry.sqlite")),
      fileSize(join(this.#db.dataDir, "berry.sqlite-wal")),
      folderStats(this.#db.assetsDir),
      folderStats(this.#db.avatarsDir),
    ]);

    return {
      dbBytes: dbMain + dbWal,
      dbMainBytes: dbMain,
      dbWalBytes: dbWal,
      assetsFiles: assets.files,
      assetsBytes: assets.bytes,
      avatarsFiles: avatars.files,
      avatarsBytes: avatars.bytes,
      tables: {
        messages: count("messages"),
        gateDecisions: count("gate_decisions"),
        conversations: count("conversations"),
        tapeEntries: count("tape_entries"),
        memories: count("memories"),
        messageAssets: count("message_assets"),
        jobs: count("jobs"),
        deliveries: count("deliveries"),
        schedules: count("schedules"),
        guildAuditLogs: count("guild_audit_logs"),
        llmUsage: count("llm_usage"),
      },
      tableBytes: {
        messages: bytesOf("messages"),
        gateDecisions: bytesOf("gate_decisions"),
        tapeEntries: bytesOf("tape_entries"),
        memories: bytesOf("memories"),
        messageAssets: bytesOf("message_assets"),
        jobs: bytesOf("jobs"),
        deliveries: bytesOf("deliveries"),
        schedules: bytesOf("schedules"),
        guildAuditLogs: bytesOf("guild_audit_logs"),
        llmUsage: bytesOf("llm_usage"),
      },
    };
  }

  public async compactDatabase(): Promise<{
    beforeBytes: number;
    afterBytes: number;
    freedBytes: number;
  }> {
    const beforeBytes = await this.#dbBytes();

    this.#db.compact();
    const afterBytes = await this.#dbBytes();

    return {
      beforeBytes,
      afterBytes,
      freedBytes: Math.max(0, beforeBytes - afterBytes),
    };
  }

  public async purgeData(options: PurgeOptions): Promise<PurgeResult> {
    const safeDays = Math.max(
      1,
      Math.min(3650, Math.floor(options.olderThanDays)),
    );
    const scopes = [...new Set(options.scopes)];
    const scopeSet = new Set<PurgeScope>(scopes);
    const shouldCompact = options.compact ?? true;
    const now = Date.now();
    const cutoff = now - safeDays * 86_400_000;
    const dbBefore = shouldCompact ? await this.#dbBytes() : 0;
    const orphanPaths: string[] = [];

    const counts = this.#db.tx(() => {
      const msgRes = scopeSet.has("messages")
        ? this.#purgeMessages(cutoff)
        : { deletedMessages: 0, deletedAssetRows: 0, orphanPaths: [] };

      orphanPaths.push(...msgRes.orphanPaths);

      return {
        deletedMessages: msgRes.deletedMessages,
        deletedAssetRows: msgRes.deletedAssetRows,
        deletedExpiredMemories: scopeSet.has("runtime_logs")
          ? this.#db.run(
              "DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?",
              now,
            ).changes
          : 0,
        deletedDecisions: scopeSet.has("runtime_logs")
          ? this.#db.run(
              "DELETE FROM gate_decisions WHERE created_at < ?",
              cutoff,
            ).changes
          : 0,
        deletedJobs: scopeSet.has("runtime_logs")
          ? this.#db.run(
              "DELETE FROM jobs WHERE state IN ('done', 'failed') AND updated_at < ?",
              cutoff,
            ).changes
          : 0,
        deletedDeliveries: scopeSet.has("runtime_logs")
          ? this.#db.run(
              "DELETE FROM deliveries WHERE status IN ('sent', 'failed') AND updated_at < ?",
              cutoff,
            ).changes
          : 0,
        trimmedLlmUsage: scopeSet.has("llm_traces")
          ? this.#db.run(
              "UPDATE llm_usage SET request_preview = NULL, response_text = NULL, tool_calls_json = NULL WHERE created_at < ? AND (request_preview IS NOT NULL OR response_text IS NOT NULL OR tool_calls_json IS NOT NULL)",
              cutoff,
            ).changes
          : 0,
        deletedTapeEntries: scopeSet.has("archived_tape")
          ? this.#purgeArchivedTape(cutoff)
          : 0,
      };
    });

    let assetFreedBytes = 0;

    for (const p of orphanPaths) {
      assetFreedBytes += await fileSize(p);
      await rm(p, { force: true });
    }

    let dbFreedBytes = 0;

    if (shouldCompact) {
      this.#db.compact();
      dbFreedBytes = Math.max(0, dbBefore - (await this.#dbBytes()));
    }

    return {
      olderThanDays: safeDays,
      scopes,
      ...counts,
      dbFreedBytes,
      freedBytes: assetFreedBytes + dbFreedBytes,
    };
  }

  async #dbBytes(): Promise<number> {
    const [a, b] = await Promise.all([
      fileSize(join(this.#db.dataDir, "berry.sqlite")),
      fileSize(join(this.#db.dataDir, "berry.sqlite-wal")),
    ]);

    return a + b;
  }

  #purgeMessages(cutoff: number): {
    deletedMessages: number;
    deletedAssetRows: number;
    orphanPaths: string[];
  } {
    const protectedIds = new Set<number>(
      this.#db
        .all<{ source_message_id: number }>(
          "SELECT source_message_id FROM memories WHERE source_message_id IS NOT NULL",
        )
        .map((r) => r.source_message_id),
    );

    for (const job of this.#db.all<{ payload_json: string }>(
      "SELECT payload_json FROM jobs WHERE state IN ('pending', 'running')",
    )) {
      const p = JSON.parse(job.payload_json) as {
        messageId?: number;
        messageIds?: number[];
        triggerMessageIds?: number[];
      };

      if (p.messageId !== undefined) {
        protectedIds.add(p.messageId);
      }

      for (const id of [
        ...(p.messageIds ?? []),
        ...(p.triggerMessageIds ?? []),
      ]) {
        protectedIds.add(id);
      }
    }

    const deletable = this.#db
      .all<{ id: number }>("SELECT id FROM messages WHERE sent_at < ?", cutoff)
      .map((r) => r.id)
      .filter((id) => !protectedIds.has(id));

    if (deletable.length === 0) {
      return { deletedMessages: 0, deletedAssetRows: 0, orphanPaths: [] };
    }

    const pathCandidates = new Set<string>();
    let deletedAssetRows = 0;
    let deletedMessages = 0;

    for (const batch of chunkArray(deletable, 500)) {
      const ph = placeholders(batch.length);

      for (const a of this.#db.all<{ file_path: string }>(
        `SELECT file_path FROM message_assets WHERE message_id IN (${ph}) AND file_path IS NOT NULL`,
        ...batch,
      )) {
        pathCandidates.add(a.file_path);
      }

      deletedAssetRows += this.#db.run(
        `DELETE FROM message_assets WHERE message_id IN (${ph})`,
        ...batch,
      ).changes;
      deletedMessages += this.#db.run(
        `DELETE FROM messages WHERE id IN (${ph})`,
        ...batch,
      ).changes;
    }

    const orphanPaths: string[] = [];

    for (const batch of chunkArray([...pathCandidates], 500)) {
      const ph = placeholders(batch.length);
      const used = new Set<string>([
        ...this.#db
          .all<{ file_path: string }>(
            `SELECT file_path FROM message_assets WHERE file_path IN (${ph})`,
            ...batch,
          )
          .map((r) => r.file_path),
        ...this.#db
          .all<{ file_path: string }>(
            `SELECT file_path FROM stickers WHERE file_path IN (${ph})`,
            ...batch,
          )
          .map((r) => r.file_path),
      ]);

      for (const c of batch) {
        if (!used.has(c)) {
          orphanPaths.push(c);
        }
      }
    }

    return { deletedMessages, deletedAssetRows, orphanPaths };
  }

  #purgeArchivedTape(cutoff: number): number {
    const anchor = this.#db.get<{ id: number; payload_json: string }>(
      "SELECT id, payload_json FROM tape_entries WHERE tape_id = 'global' AND kind = 'anchor' ORDER BY id DESC LIMIT 1",
    );
    let activeAfter = 0;
    let archivedMax: number | null = null;

    if (anchor) {
      let cutoffEntryId: number | null = null;

      try {
        const p = JSON.parse(anchor.payload_json) as {
          reason?: string;
          cutoffEntryId?: number;
        };

        if (p.reason === "compact" && typeof p.cutoffEntryId === "number") {
          cutoffEntryId = p.cutoffEntryId;
        }
      } catch {
        // Fall back to anchor.id.
      }

      activeAfter = cutoffEntryId ?? anchor.id;
      archivedMax =
        cutoffEntryId === null
          ? anchor.id - 1
          : Math.min(anchor.id - 1, cutoffEntryId);
    }

    const activeSidecars = [
      ...new Set(
        this.#db
          .all<{ sidecar_id: string }>(
            "SELECT sidecar_id FROM tape_entries WHERE tape_id = 'global' AND id > ? AND sidecar_id IS NOT NULL",
            activeAfter,
          )
          .map((r) => `sidecar:${r.sidecar_id}`),
      ),
    ];
    const sidecarCond =
      activeSidecars.length > 0
        ? `(tape_id LIKE 'sidecar:%' AND tape_id NOT IN (${placeholders(activeSidecars.length)}))`
        : "tape_id LIKE 'sidecar:%'";

    return archivedMax !== null && archivedMax > 0
      ? this.#db.run(
          `DELETE FROM tape_entries WHERE created_at < ? AND (${sidecarCond} OR (tape_id = 'global' AND id <= ?))`,
          cutoff,
          ...activeSidecars,
          archivedMax,
        ).changes
      : this.#db.run(
          `DELETE FROM tape_entries WHERE created_at < ? AND ${sidecarCond}`,
          cutoff,
          ...activeSidecars,
        ).changes;
  }
}
