import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SQLInputValue, StatementSync } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";

import { migrateBerryDatabase } from "./schema.ts";

export type SqlRow = Record<string, unknown>;

const MAX_STMT_CACHE = 512;
const CAMEL_CACHE = new Map<string, string>();

function toCamel(key: string): string {
  let cached = CAMEL_CACHE.get(key);

  if (!cached) {
    cached = key.replaceAll(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    CAMEL_CACHE.set(key, cached);
  }

  return cached;
}

export const placeholders = (n: number): string =>
  n <= 0 ? "" : Array.from({ length: n }).fill("?").join(", ");

export function chunkArray<T>(items: readonly T[], size = 500): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }

  return out;
}

export const uniquePositiveInts = (ids?: readonly number[]): number[] => [
  ...new Set((ids ?? []).filter((id) => Number.isInteger(id) && id > 0)),
];

export function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;

    return Array.isArray(parsed)
      ? parsed
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.trim())
          .filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

export function normalizeTagList(
  items: readonly string[] | undefined,
  maxLen: number,
  maxCount = 12,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of items ?? []) {
    const clean = raw.trim().slice(0, maxLen);
    const key = clean.toLowerCase();

    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
      if (out.length >= maxCount) {
        break;
      }
    }
  }

  return out;
}

export interface RowMapOptions {
  bool?: readonly string[];
  json?: Record<string, string>;
  strArray?: Record<string, string>;
  omit?: readonly string[];
}

export function mapRow<T>(row: SqlRow, opts?: RowMapOptions): T {
  const boolSet = opts?.bool ? new Set(opts.bool) : null;
  const omitSet = opts?.omit ? new Set(opts.omit) : null;
  const out: Record<string, unknown> = {};

  for (const [col, val] of Object.entries(row)) {
    if (omitSet?.has(col)) {
      continue;
    }

    if (opts?.json && col in opts.json) {
      out[opts.json[col]!] =
        typeof val === "string" && val ? JSON.parse(val) : [];
    } else if (opts?.strArray && col in opts.strArray) {
      out[opts.strArray[col]!] = parseStringArray(val);
    } else if (boolSet?.has(col)) {
      out[toCamel(col)] = Boolean(val);
    } else {
      out[toCamel(col)] = val;
    }
  }

  return out as T;
}

export class SqlWhere {
  public readonly clauses: string[] = [];
  public readonly params: SQLInputValue[] = [];

  public add(clause: string, ...params: SQLInputValue[]): this {
    this.clauses.push(clause);
    this.params.push(...params);

    return this;
  }

  public eq(column: string, value: SQLInputValue | undefined): this {
    return value === undefined ? this : this.add(`${column} = ?`, value);
  }

  public in(column: string, values: readonly SQLInputValue[]): this {
    return this.add(`${column} IN (${placeholders(values.length)})`, ...values);
  }

  public sql(): string {
    return this.clauses.length > 0 ? `WHERE ${this.clauses.join(" AND ")}` : "";
  }
}

export function buildSet(
  fields: Record<string, SQLInputValue | undefined>,
  extraClauses: readonly string[] = [],
): { sql: string; params: SQLInputValue[] } {
  const sets = [...extraClauses];
  const params: SQLInputValue[] = [];

  for (const [col, val] of Object.entries(fields)) {
    if (val !== undefined) {
      sets.push(`${col} = ?`);
      params.push(val);
    }
  }

  return { sql: sets.join(", "), params };
}

export class BerryDatabase {
  public readonly sqlite: DatabaseSync;
  public readonly dataDir: string;
  public readonly assetsDir: string;
  public readonly avatarsDir: string;
  #stmts = new Map<string, StatementSync>();
  #txDepth = 0;

  private constructor(
    sqlite: DatabaseSync,
    dirs: { dataDir: string; assetsDir: string; avatarsDir: string },
  ) {
    this.sqlite = sqlite;
    this.dataDir = dirs.dataDir;
    this.assetsDir = dirs.assetsDir;
    this.avatarsDir = dirs.avatarsDir;
  }

  public static open(dataDir: string): BerryDatabase {
    const assetsDir = join(dataDir, "assets");
    const avatarsDir = join(dataDir, "avatars");

    mkdirSync(join(assetsDir, "images"), { recursive: true });
    mkdirSync(avatarsDir, { recursive: true });

    const sqlite = new DatabaseSync(join(dataDir, "berry.sqlite"));

    sqlite.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;",
    );
    sqlite.function("contains_text", { deterministic: true }, (value, query) =>
      Number(String(value).toLowerCase().includes(String(query).toLowerCase())),
    );

    let cachedPattern = "";
    let cachedRegex: RegExp | null = null;

    sqlite.function("matches_regex", { deterministic: true }, (value, pat) => {
      const source = String(pat);

      if (source !== cachedPattern || !cachedRegex) {
        cachedPattern = source;
        cachedRegex = new RegExp(source, "i");
      }

      return Number(cachedRegex.test(String(value)));
    });

    const database = new BerryDatabase(sqlite, {
      dataDir,
      assetsDir,
      avatarsDir,
    });

    migrateBerryDatabase(database);

    return database;
  }

  public stmt(sql: string): StatementSync {
    let cached = this.#stmts.get(sql);

    if (!cached) {
      if (this.#stmts.size >= MAX_STMT_CACHE) {
        this.#stmts.clear();
      }

      cached = this.sqlite.prepare(sql);
      this.#stmts.set(sql, cached);
    }

    return cached;
  }

  public get<T = SqlRow>(
    sql: string,
    ...params: SQLInputValue[]
  ): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }

  public all<T = SqlRow>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  public run(
    sql: string,
    ...params: SQLInputValue[]
  ): { changes: number; lastInsertRowid: number } {
    const res = this.stmt(sql).run(...params);

    return {
      changes: Number(res.changes),
      lastInsertRowid: Number(res.lastInsertRowid),
    };
  }

  public exec(sql: string): void {
    this.sqlite.exec(sql);
  }

  public tx<T>(fn: () => T): T {
    const outer = this.#txDepth === 0;

    this.#txDepth++;
    if (outer) {
      this.sqlite.exec("BEGIN IMMEDIATE");
    }

    try {
      const result = fn();

      if (outer) {
        this.sqlite.exec("COMMIT");
      }

      return result;
    } catch (error) {
      if (outer) {
        try {
          this.sqlite.exec("ROLLBACK");
        } catch {
          // Ignore if SQLite already rolled back.
        }
      }

      throw error;
    } finally {
      this.#txDepth--;
    }
  }

  public compact(): void {
    this.sqlite.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  }

  public close(): void {
    this.#stmts.clear();
    if (this.sqlite.isOpen) {
      this.sqlite.close();
    }
  }
}
