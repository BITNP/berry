import { extractMemoryFromMessage } from "./agent/memory-extractor.ts";
import type { BerryAgent } from "./agent/runner.ts";
import type { SocialDistiller } from "./agent/social-distiller.ts";
import type { SubagentRegistry } from "./agent/subagents/index.ts";
import type { MessageGate } from "./gate/gate.ts";
import type { GuildAutomationRunner } from "./guild/automation.ts";
import type { ScheduleRunner } from "./scheduler/runner.ts";
import type { AgentServices } from "./tools/types.ts";
import type {
  BuiltInJobKind,
  GuildTaskKind,
  JobKind,
  JobLane,
  JobPayload,
  JobRecord,
  JobTypeDescriptor,
  MessageRecord,
} from "./types.ts";

export interface JobSummaryContext {
  messagesById: ReadonlyMap<number, MessageRecord>;
}

export interface JobDefinition<K extends JobKind = JobKind> {
  readonly kind: K;
  readonly label: string;
  readonly lane: JobLane;
  readonly execute: (job: JobRecord<K>) => Promise<void>;
  readonly referencedMessageIds?: (payload: JobPayload<K>) => number[];
  readonly summarize?: (job: JobRecord<K>, ctx: JobSummaryContext) => string;
}

export interface DescribedJobMeta {
  label: string;
  lane: JobLane;
  summary: string;
}

export interface JobCatalog {
  get: (kind: string) => JobDefinition | undefined;
  allKinds: () => BuiltInJobKind[];
  kindsForLane: (lane: JobLane) => BuiltInJobKind[];
  descriptors: () => JobTypeDescriptor[];
  collectMessageIds: (jobs: readonly JobRecord[]) => number[];
  describeJob: (job: JobRecord, ctx: JobSummaryContext) => DescribedJobMeta;
}

const GUILD_TASK_LABELS: Record<GuildTaskKind, string> = {
  due: "公会到期提醒",
  assignments: "公会新指派通知",
  weekly: "生成公会周报",
};

function summarizeMessageList(
  ids: readonly number[],
  messagesById: ReadonlyMap<number, MessageRecord>,
  fallback: string,
): string {
  const first = ids.length > 0 ? messagesById.get(ids[0]!) : undefined;

  if (!first) {
    return fallback;
  }

  const head = `${first.senderName}: ${first.text.slice(0, 80)}`;

  return ids.length > 1 ? `${head}（共 ${ids.length} 条）` : head;
}

export function createJobCatalog(deps: {
  gate: MessageGate;
  agent: BerryAgent;
  social: SocialDistiller;
  subagents: SubagentRegistry;
  services: AgentServices;
  scheduler: ScheduleRunner;
  guildAutomation: GuildAutomationRunner;
}): JobCatalog {
  const defs: { [K in BuiltInJobKind]: JobDefinition<K> } = {
    gate_batch: {
      kind: "gate_batch",
      label: "消息分流",
      lane: "gate",
      execute: (job) => deps.gate.processBatch(job),
      referencedMessageIds: (p) => p.messageIds,
      summarize: (job, { messagesById }) =>
        summarizeMessageList(
          job.payload.messageIds,
          messagesById,
          `${job.payload.messageIds.length} 条候选消息`,
        ),
    },
    invoke: {
      kind: "invoke",
      label: "对话应答",
      lane: "dialog",
      execute: async (job) => {
        await deps.agent.invoke(job.payload, { jobId: job.id });
      },
      referencedMessageIds: (p) => p.triggerMessageIds,
      summarize: (job, { messagesById }) => {
        const p = job.payload;

        if (p.content) {
          const prefix =
            p.source === "schedule"
              ? "定时任务: "
              : p.source === "subagent_result"
                ? "子代理回传: "
                : "指令: ";

          return `${prefix}${p.content.slice(0, 90)}`;
        }

        return summarizeMessageList(
          p.triggerMessageIds,
          messagesById,
          p.senderName ? `${p.senderName} 触发` : p.source,
        );
      },
    },
    memory_update: {
      kind: "memory_update",
      label: "记忆提炼",
      lane: "background",
      execute: (job) =>
        extractMemoryFromMessage(
          deps.services,
          job.payload.chatKey,
          job.payload.messageId,
          { jobId: job.id },
        ),
      referencedMessageIds: (p) => [p.messageId],
      summarize: (job, { messagesById }) => {
        const id = job.payload.messageId;
        const msg = messagesById.get(id);

        return msg
          ? `${msg.senderName}: ${msg.text.slice(0, 80)}`
          : `消息 #${id}`;
      },
    },
    group_digest: {
      kind: "group_digest",
      label: "群聊摘要",
      lane: "background",
      execute: (job) => deps.scheduler.runGroupDigest(job),
      summarize: (job) => {
        const hours = Math.max(
          1,
          Math.round(
            (job.payload.endTimeMs - job.payload.startTimeMs) / 3_600_000,
          ),
        );

        return `近 ${hours} 小时群聊摘要`;
      },
    },
    guild_task: {
      kind: "guild_task",
      label: "公会任务",
      lane: "background",
      execute: async (job) => {
        if (job.payload.task === "due") {
          await deps.guildAutomation.runDueReminders();
        } else if (job.payload.task === "assignments") {
          await deps.guildAutomation.runAssignments();
        } else {
          await deps.guildAutomation.runWeeklyReport();
        }
      },
      summarize: (job) => GUILD_TASK_LABELS[job.payload.task],
    },
    subagent_task: {
      kind: "subagent_task",
      label: "后台子代理",
      lane: "background",
      execute: (job) =>
        deps.subagents.runBackground(deps.services, job.payload, {
          jobId: job.id,
        }),
      referencedMessageIds: (p) =>
        p.triggerMessageId ? [p.triggerMessageId] : [],
      summarize: (job) =>
        `${job.payload.kind}: ${job.payload.task.slice(0, 80)}`,
    },
    style_distill: {
      kind: "style_distill",
      label: "群风提炼",
      lane: "background",
      execute: async (job) => {
        await deps.social.distillChatStyle(job.payload.chatKey, {
          jobId: job.id,
        });
      },
      summarize: (job) => `提炼 ${job.payload.chatKey} 群表达风格`,
    },
    jargon_distill: {
      kind: "jargon_distill",
      label: "黑话提炼",
      lane: "background",
      execute: async (job) => {
        await deps.social.distillChatJargon(job.payload.chatKey, {
          jobId: job.id,
        });
      },
      summarize: (job) => `提炼 ${job.payload.chatKey} 群内黑话词条`,
    },
    impression_update: {
      kind: "impression_update",
      label: "成员印象",
      lane: "background",
      execute: async (job) => {
        await deps.social.refreshMemberImpression(job.payload.userId, {
          displayName: job.payload.displayName,
          jobId: job.id,
        });
      },
      summarize: (job) =>
        `更新成员 ${job.payload.displayName || job.payload.userId} 一句话印象`,
    },
  };

  const list = Object.values(defs) as JobDefinition[];
  const byKind = new Map<string, JobDefinition>(list.map((d) => [d.kind, d]));
  const kinds = Object.keys(defs) as BuiltInJobKind[];
  const descriptors: JobTypeDescriptor[] = list.map((d) => ({
    kind: d.kind,
    label: d.label,
    lane: d.lane,
  }));

  return {
    get: (kind) => byKind.get(kind),
    allKinds: () => kinds,
    kindsForLane: (lane) =>
      list.filter((d) => d.lane === lane).map((d) => d.kind as BuiltInJobKind),
    descriptors: () => descriptors,
    collectMessageIds(jobs) {
      const ids = new Set<number>();

      for (const job of jobs) {
        const ref = byKind.get(job.kind)?.referencedMessageIds;

        if (ref) {
          for (const id of ref(job.payload)) {
            ids.add(id);
          }
        }
      }

      return [...ids];
    },
    describeJob(job, ctx) {
      const def = byKind.get(job.kind);

      return def
        ? {
            label: def.label,
            lane: def.lane,
            summary: def.summarize ? def.summarize(job, ctx) : def.label,
          }
        : { label: job.kind, lane: "background", summary: job.chatKey };
    },
  };
}
