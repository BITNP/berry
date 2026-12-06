import { randomUUID } from "node:crypto";

import { Cron } from "croner";

import type { ChatKind, ScheduleRecord, ScheduleSpec } from "../types.ts";
import { makeChatKey } from "../utils/chat-key.ts";
import type { EventBus } from "../utils/logger.ts";
import type { BerryDatabase, SqlRow } from "./db.ts";
import { mapRow } from "./db.ts";

const WEEKDAY_MAP: Record<string, number> = {
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
  sun: 0,
  sunday: 0,
};

function parseClock(time: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());

  if (!m) {
    throw new Error(`Invalid HH:MM time: ${time}`);
  }

  const hour = Number(m[1]);
  const minute = Number(m[2]);

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Invalid clock value: ${time}`);
  }

  return { hour, minute };
}

function nextCronRunMs(
  pattern: string,
  afterMs: number,
  timeZone: string,
): number | null {
  const cron = new Cron(pattern, { timezone: timeZone });
  let next = cron.nextRun(new Date(afterMs));

  if (next && next.getTime() <= afterMs) {
    next = cron.nextRun(new Date(afterMs + 1000));
  }

  return next ? next.getTime() : null;
}

export function computeNextRunAt(
  spec: ScheduleSpec,
  afterMs: number,
  timeZone = "Asia/Shanghai",
): number | null {
  switch (spec.kind) {
    case "once": {
      const target = Date.parse(spec.at);

      if (Number.isNaN(target)) {
        throw new TypeError(`Invalid once timestamp: ${spec.at}`);
      }

      return target > afterMs ? target : null;
    }

    case "interval": {
      const ms =
        ((spec.everySeconds ?? 0) +
          (spec.everyMinutes ?? 0) * 60 +
          (spec.everyHours ?? 0) * 3600 +
          (spec.everyDays ?? 0) * 86_400) *
        1000;

      if (ms <= 0) {
        throw new Error("Interval schedule requires a positive duration");
      }

      return afterMs + ms;
    }

    case "daily": {
      const { hour, minute } = parseClock(spec.time);

      return nextCronRunMs(`${minute} ${hour} * * *`, afterMs, timeZone);
    }

    case "weekly": {
      const { hour, minute } = parseClock(spec.time);
      const weekdays = [
        ...new Set(
          spec.weekdays.map((item) => {
            const day = WEEKDAY_MAP[item.trim().toLowerCase()];

            if (day === undefined) {
              throw new Error(`Invalid weekday: ${item}`);
            }

            return day;
          }),
        ),
      ];

      if (weekdays.length === 0) {
        throw new Error("Weekly schedule requires at least one weekday");
      }

      return nextCronRunMs(
        `${minute} ${hour} * * ${weekdays.join(",")}`,
        afterMs,
        timeZone,
      );
    }

    case "monthly": {
      const { hour, minute } = parseClock(spec.time);
      const days = [
        ...new Set(
          spec.daysOfMonth.filter(
            (d) => Number.isInteger(d) && d >= 1 && d <= 31,
          ),
        ),
      ];

      if (days.length === 0) {
        throw new Error(
          "Monthly schedule requires at least one valid day of month",
        );
      }

      return nextCronRunMs(
        `${minute} ${hour} ${days.join(",")} * *`,
        afterMs,
        timeZone,
      );
    }

    case "yearly": {
      const { hour, minute } = parseClock(spec.time);
      const probe = new Date(Date.UTC(2024, spec.month - 1, spec.day));

      if (
        probe.getUTCMonth() + 1 !== spec.month ||
        probe.getUTCDate() !== spec.day
      ) {
        return null;
      }

      return nextCronRunMs(
        `${minute} ${hour} ${spec.day} ${spec.month} *`,
        afterMs,
        timeZone,
      );
    }
  }
}

const decodeSchedule = (row: SqlRow): ScheduleRecord =>
  mapRow<ScheduleRecord>(row, {
    bool: ["enabled"],
    json: { schedule_json: "schedule" },
  });

export class SchedulesStore {
  #db: BerryDatabase;
  #events: EventBus;

  constructor(database: BerryDatabase, events: EventBus) {
    this.#db = database;
    this.#events = events;
  }

  public async list(): Promise<ScheduleRecord[]> {
    return this.#db
      .all("SELECT * FROM schedules ORDER BY created_at DESC")
      .map(decodeSchedule);
  }

  public async get(id: string): Promise<ScheduleRecord | null> {
    const row = this.#db.get("SELECT * FROM schedules WHERE id = ?", id);

    return row ? decodeSchedule(row) : null;
  }

  public async create(
    input: {
      title: string;
      kind?: ChatKind | "";
      chatId?: string;
      content: string;
      schedule: ScheduleSpec;
      enabled?: boolean;
    },
    timeZone: string,
  ): Promise<ScheduleRecord> {
    const now = Date.now();
    const enabled = input.enabled ?? true;
    const kind = input.kind ?? "";
    const chatId = input.chatId ?? "";
    const record = decodeSchedule(
      this.#db.get(
        `INSERT INTO schedules (id, title, chat_key, kind, chat_id, content, schedule_json, enabled, next_run_at, last_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) RETURNING *`,
        randomUUID().slice(0, 8),
        input.title,
        kind && chatId ? makeChatKey(kind, chatId) : "",
        kind,
        chatId,
        input.content,
        JSON.stringify(input.schedule),
        Number(enabled),
        enabled ? computeNextRunAt(input.schedule, now, timeZone) : null,
        now,
        now,
      )!,
    );

    this.#events.emit({ type: "schedule_update", data: { id: record.id } });

    return record;
  }

  public async update(
    id: string,
    patch: {
      title?: string;
      content?: string;
      schedule?: ScheduleSpec;
      enabled?: boolean;
      kind?: ChatKind | "";
      chatId?: string;
    },
    timeZone: string,
  ): Promise<ScheduleRecord | null> {
    const existingRow = this.#db.get(
      "SELECT * FROM schedules WHERE id = ?",
      id,
    );

    if (!existingRow) {
      return null;
    }

    const existing = decodeSchedule(existingRow);
    const now = Date.now();
    const nextSchedule = patch.schedule ?? existing.schedule;
    const nextEnabled = patch.enabled ?? existing.enabled;
    const nextKind = patch.kind ?? existing.kind;
    const nextChatId = patch.chatId ?? existing.chatId;
    const row = this.#db.get(
      `UPDATE schedules SET title = ?, content = ?, schedule_json = ?, enabled = ?, kind = ?, chat_id = ?, chat_key = ?, next_run_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
      patch.title ?? existing.title,
      patch.content ?? existing.content,
      JSON.stringify(nextSchedule),
      Number(nextEnabled),
      nextKind,
      nextChatId,
      nextKind && nextChatId ? makeChatKey(nextKind, nextChatId) : "",
      nextEnabled ? computeNextRunAt(nextSchedule, now, timeZone) : null,
      now,
      id,
    );
    const record = row ? decodeSchedule(row) : null;

    if (record) {
      this.#events.emit({ type: "schedule_update", data: { id: record.id } });
    }

    return record;
  }

  public async remove(id: string): Promise<boolean> {
    const deleted =
      this.#db.run("DELETE FROM schedules WHERE id = ?", id).changes > 0;

    if (deleted) {
      this.#events.emit({ type: "schedule_update", data: { id } });
    }

    return deleted;
  }

  public async due(now = Date.now()): Promise<ScheduleRecord[]> {
    return this.#db
      .all(
        "SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?",
        now,
      )
      .map(decodeSchedule);
  }

  public async markFired(
    record: ScheduleRecord,
    firedAt: number,
    timeZone: string,
  ): Promise<void> {
    this.markFiredSync(record, firedAt, timeZone);
  }

  public markFiredSync(
    record: ScheduleRecord,
    firedAt: number,
    timeZone: string,
  ): void {
    const nextRunAt = computeNextRunAt(record.schedule, firedAt, timeZone);
    const stillEnabled =
      record.schedule.kind === "once" ? false : record.enabled;

    this.#db.run(
      "UPDATE schedules SET last_run_at = ?, next_run_at = ?, enabled = ?, updated_at = ? WHERE id = ?",
      firedAt,
      stillEnabled ? nextRunAt : null,
      Number(stillEnabled),
      Date.now(),
      record.id,
    );
    this.#events.emit({ type: "schedule_update", data: { id: record.id } });
  }
}
