<script setup lang="ts">
import { HardDrive, Trash2 } from "@lucide/vue";
import {
  NAlert,
  NButton,
  NCard,
  NDescriptions,
  NDescriptionsItem,
  NInputNumber,
  NPopconfirm,
  NSpace,
  NSwitch,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { computed, ref, watch } from "vue";

import { apiFetch } from "../../api/client.ts";
import { formatBytes } from "../../utils/format.ts";

export type PurgeScope =
  "llm_traces" | "archived_tape" | "runtime_logs" | "messages";

export interface StoragePolicyForm {
  autoPurgeEnabled: boolean;
  llmTracesRetentionDays: number;
  archivedTapeRetentionDays: number;
  runtimeLogsRetentionDays: number;
}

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

interface PurgeResult {
  olderThanDays: number;
  deletedMessages: number;
  deletedDecisions: number;
  deletedJobs: number;
  deletedDeliveries: number;
  deletedAssetRows: number;
  deletedExpiredMemories: number;
  trimmedLlmUsage: number;
  deletedTapeEntries: number;
  freedBytes: number;
}

const emit = defineEmits<{ purged: [] }>();
const props = defineProps<{ storage: StorageSummary | null }>();
const policy = defineModel<StoragePolicyForm>("policy", { required: true });

const message = useMessage();
const purgingScope = ref<PurgeScope | null>(null);
const compacting = ref(false);
const lastPurge = ref<PurgeResult | null>(null);

const manualDays = ref<Record<PurgeScope, number>>({
  llm_traces: policy.value.llmTracesRetentionDays || 7,
  archived_tape: policy.value.archivedTapeRetentionDays || 7,
  runtime_logs: policy.value.runtimeLogsRetentionDays || 14,
  messages: 90,
});

watch(
  () => [
    policy.value.llmTracesRetentionDays,
    policy.value.archivedTapeRetentionDays,
    policy.value.runtimeLogsRetentionDays,
  ],
  ([llm, tape, logs]) => {
    manualDays.value.llm_traces = llm;
    manualDays.value.archived_tape = tape;
    manualDays.value.runtime_logs = logs;
  },
);

const fmtStat = (count: number, bytes?: number) =>
  bytes && bytes > 0
    ? `${count.toLocaleString()} 条 · ${formatBytes(bytes)}`
    : `${count.toLocaleString()} 条`;

const scopeRows = computed(() => {
  const s = props.storage;

  if (!s) {
    return [];
  }

  const t = s.tables;
  const b = s.tableBytes;

  return [
    {
      scope: "llm_traces" as PurgeScope,
      title: "AI 调用记录",
      stat: fmtStat(t.llmUsage, b?.llmUsage),
      desc: "清空超期的请求/回复及工具报文，完整保留每日 Token 统计。",
      policyKey: "llmTracesRetentionDays" as const,
      confirm: (days: number) =>
        `清空超过 ${days} 天的 AI 调用报文并压缩数据库（保留 Token 统计）？`,
      destructive: false,
    },
    {
      scope: "archived_tape" as PurgeScope,
      title: "归档对话记录带",
      stat: fmtStat(t.tapeEntries, b?.tapeEntries),
      desc: "删除超期子代理侧轨及锚点之前的旧上下文，不碰活跃对话。",
      policyKey: "archivedTapeRetentionDays" as const,
      confirm: (days: number) =>
        `删除超过 ${days} 天的归档记录带并压缩数据库（不碰活跃对话）？`,
      destructive: false,
    },
    {
      scope: "runtime_logs" as PurgeScope,
      title: "分流 / 任务 / 投递日志",
      stat: fmtStat(
        t.gateDecisions + t.jobs + t.deliveries,
        b ? b.gateDecisions + b.jobs + b.deliveries : 0,
      ),
      desc: `分流 ${t.gateDecisions.toLocaleString()} · 任务 ${t.jobs.toLocaleString()} · 投递 ${t.deliveries.toLocaleString()} 及过期记忆。`,
      policyKey: "runtimeLogsRetentionDays" as const,
      confirm: (days: number) =>
        `删除超过 ${days} 天的分流/任务/投递日志及过期记忆？`,
      destructive: false,
    },
    {
      scope: "messages" as PurgeScope,
      title: "本地聊天消息及媒体",
      stat: fmtStat(t.messages, b ? b.messages + b.messageAssets : 0),
      desc: `默认永久保留，绝不自动清理；手动清理仍保护记忆引用、活跃任务及表情包（含 ${t.messageAssets.toLocaleString()} 条媒体索引）。`,
      policyKey: null,
      confirm: (days: number) =>
        `确定删除超过 ${days} 天的本地聊天消息及孤立媒体缓存？`,
      destructive: true,
    },
  ];
});

function summarizePurge(res: PurgeResult): string {
  const parts = [
    res.trimmedLlmUsage && `裁剪 ${res.trimmedLlmUsage} 条 AI 报文`,
    res.deletedTapeEntries && `删除 ${res.deletedTapeEntries} 条归档带`,
    res.deletedDecisions +
      res.deletedJobs +
      res.deletedDeliveries +
      res.deletedExpiredMemories >
      0 &&
      `删除 ${res.deletedDecisions} 分流/${res.deletedJobs} 任务/${res.deletedDeliveries} 投递`,
    (res.deletedMessages || res.deletedAssetRows) &&
      `删除 ${res.deletedMessages} 消息/${res.deletedAssetRows} 媒体索引`,
  ].filter(Boolean);

  return `${parts.join("；") || "无超期记录"}；释放 ${formatBytes(res.freedBytes)}`;
}

async function handlePurge(scope: PurgeScope) {
  purgingScope.value = scope;

  try {
    const res = await apiFetch<PurgeResult>("/api/admin/storage/purge", {
      method: "POST",
      body: JSON.stringify({
        olderThanDays: manualDays.value[scope],
        scopes: [scope],
      }),
    });

    lastPurge.value = res;
    message.success(`清理完成：${summarizePurge(res)}`);
    emit("purged");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "存储清理失败");
  } finally {
    purgingScope.value = null;
  }
}

async function handleCompact() {
  compacting.value = true;

  try {
    const res = await apiFetch<{
      beforeBytes: number;
      afterBytes: number;
      freedBytes: number;
    }>("/api/admin/storage/compact", { method: "POST" });

    message.success(
      `数据库压缩完成：${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}（释放 ${formatBytes(res.freedBytes)}）`,
    );
    emit("purged");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "压缩数据库失败");
  } finally {
    compacting.value = false;
  }
}
</script>

<template>
  <div v-if="storage" class="stack-md">
    <NCard size="small" title="存储概览">
      <template #header-extra>
        <NButton
          :loading="compacting"
          secondary
          size="tiny"
          @click="handleCompact"
        >
          <template #icon>
            <HardDrive :size="13" />
          </template>
          压缩数据库
        </NButton>
      </template>

      <NDescriptions bordered :column="3" label-placement="left" size="small">
        <NDescriptionsItem label="SQLite 库文件">
          {{ formatBytes(storage.dbBytes) }}
          <NText v-if="storage.dbWalBytes > 0" depth="3">
            （主库 {{ formatBytes(storage.dbMainBytes) }} / WAL
            {{ formatBytes(storage.dbWalBytes) }}）
          </NText>
        </NDescriptionsItem>
        <NDescriptionsItem label="媒体缓存">
          {{ storage.assetsFiles }} 文件 /
          {{ formatBytes(storage.assetsBytes) }}
        </NDescriptionsItem>
        <NDescriptionsItem label="头像缓存">
          {{ storage.avatarsFiles }} 文件 /
          {{ formatBytes(storage.avatarsBytes) }}
        </NDescriptionsItem>
        <NDescriptionsItem label="结构化记忆">
          {{ fmtStat(storage.tables.memories, storage.tableBytes?.memories) }}
        </NDescriptionsItem>
        <NDescriptionsItem label="定时任务">
          {{ fmtStat(storage.tables.schedules, storage.tableBytes?.schedules) }}
        </NDescriptionsItem>
        <NDescriptionsItem label="公会审计">
          {{
            fmtStat(
              storage.tables.guildAuditLogs,
              storage.tableBytes?.guildAuditLogs,
            )
          }}
        </NDescriptionsItem>
      </NDescriptions>
    </NCard>

    <NCard size="small" title="分类清理与保留策略">
      <template #header-extra>
        <NSpace align="center" :size="8">
          <NText class="sub-note" depth="2">每日自动清理运行期数据</NText>
          <NSwitch v-model:value="policy.autoPurgeEnabled" size="small" />
        </NSpace>
      </template>

      <div class="scope-list">
        <div
          v-for="row in scopeRows"
          :key="row.scope"
          class="scope-row"
          :class="{ protected: row.destructive }"
        >
          <div class="scope-info">
            <div class="scope-title">
              <span>{{ row.title }}</span>
              <NText class="tabular sub-note" depth="3">{{ row.stat }}</NText>
            </div>
            <NText class="sub-note" depth="3">{{ row.desc }}</NText>
          </div>

          <div class="scope-ctrl">
            <template v-if="row.policyKey">
              <NText depth="3">自动保留</NText>
              <NInputNumber
                v-model:value="policy[row.policyKey]"
                class="w-84"
                :disabled="!policy.autoPurgeEnabled"
                :max="365"
                :min="1"
                size="small"
              />
              <NText depth="3">天</NText>
            </template>
            <NTag v-else :bordered="false" size="small" type="success">
              不自动清理
            </NTag>
          </div>

          <div class="scope-ctrl">
            <NInputNumber
              v-model:value="manualDays[row.scope]"
              class="w-84"
              :max="3650"
              :min="1"
              size="small"
            />
            <NText depth="3">天前</NText>
            <NPopconfirm @positive-click="handlePurge(row.scope)">
              <template #trigger>
                <NButton
                  :loading="purgingScope === row.scope"
                  secondary
                  size="small"
                  :type="row.destructive ? 'error' : 'warning'"
                >
                  <template #icon>
                    <Trash2 :size="13" />
                  </template>
                  {{ row.destructive ? "手动清理" : "清理" }}
                </NButton>
              </template>
              {{ row.confirm(manualDays[row.scope]) }}
            </NPopconfirm>
          </div>
        </div>
      </div>

      <NAlert v-if="lastPurge" class="mt-md" type="success">
        本次清理（保留最近 {{ lastPurge.olderThanDays }} 天）：{{
          summarizePurge(lastPurge)
        }}。
      </NAlert>
    </NCard>
  </div>
</template>

<style scoped>
.scope-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--berry-border);
  border-radius: 8px;
  overflow: hidden;
}

.scope-row {
  display: grid;
  grid-template-columns: minmax(260px, 1fr) auto auto;
  align-items: center;
  gap: 12px 18px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--berry-border);
}

.scope-row:last-child {
  border-bottom: none;
}

.scope-row.protected {
  background: var(--berry-inset);
}

.scope-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.scope-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-weight: 600;
}

.scope-ctrl {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  white-space: nowrap;
}

.w-84 {
  width: 84px;
}

@media (max-width: 860px) {
  .scope-row {
    grid-template-columns: 1fr;
    gap: 8px;
  }
}
</style>
