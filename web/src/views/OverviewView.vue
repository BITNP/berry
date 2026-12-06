<script setup lang="ts">
import { ArrowRight, ExternalLink, RefreshCw, RotateCcw } from "@lucide/vue";
import {
  NAlert,
  NButton,
  NCard,
  NEmpty,
  NSpace,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";

import { apiFetch } from "../api/client.ts";
import { useLiveRefresh } from "../composables/useEventStream.ts";
import { purposeMeta } from "../utils/ai.ts";
import { formatBytes, formatPercent, formatTime } from "../utils/format.ts";

interface OverviewCallSummary {
  id: number;
  purpose: string;
  model: string;
  chatKey: string | null;
  status: "ok" | "error";
  durationMs: number;
  error: string | null;
  toolNames: string[];
  summary: string;
  createdAt: number;
}

interface OverviewDeliverySummary {
  id: number;
  chatKey: string;
  chatTitle: string;
  kind: string;
  status: "queued" | "retrying" | "sent" | "failed";
  error: string | null;
  summary: string;
  updatedAt: number;
}

interface OverviewResponse {
  workerRunning: boolean;
  botPaused: boolean;
  gatewayHealth: { configured: boolean; reachable: boolean };
  gatewayStreamConnected: boolean;
  pendingJobs: number;
  failedJobs: number;
  gate24h: { reply: number; memory: number; ignore: number };
  chatCount: number;
  activeChatCount: number;
  todayUsage: {
    calls: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  guildApiConfigured: boolean;
  guildStreamConnected: boolean;
  guildPublicUrl: string;
  bunkoConfigured: boolean;
  bunkoWorkspaceUrl: string;
  keycloakConfigured: boolean;
  mcpServers: { connected: boolean }[];
  storage: {
    dbBytes: number;
    tables: { messages: number; deliveries: number; llmUsage: number };
  };
  recentCalls: OverviewCallSummary[];
  recentDeliveries: OverviewDeliverySummary[];
}

const route = useRoute();
const router = useRouter();
const message = useMessage();

const loading = ref(false);
const retryingAll = ref(false);
const overview = ref<OverviewResponse | null>(null);

const deliveryStatusLabel: Record<
  OverviewDeliverySummary["status"],
  { text: string; type: "default" | "warning" | "success" | "error" }
> = {
  queued: { text: "待投递", type: "default" },
  retrying: { text: "重试中", type: "warning" },
  sent: { text: "已送达", type: "success" },
  failed: { text: "失败", type: "error" },
};

const metricCards = computed(() => {
  const ov = overview.value;

  if (!ov) {
    return [];
  }

  const gateTotal = ov.gate24h.reply + ov.gate24h.memory + ov.gate24h.ignore;
  const failedDeliveries = ov.recentDeliveries.filter(
    (d) => d.status === "failed",
  ).length;

  return [
    {
      label: "今日 AI 调用",
      value: `${ov.todayUsage.calls} 次 / ${ov.todayUsage.totalTokens.toLocaleString()} tok`,
      sub: `入 ${ov.todayUsage.inputTokens.toLocaleString()}（缓 ${formatPercent(ov.todayUsage.cachedInputTokens, ov.todayUsage.inputTokens)}） / 出 ${ov.todayUsage.outputTokens.toLocaleString()}`,
      to: "/ai?tab=usage",
    },
    {
      label: "24 小时分流",
      value: `${ov.gate24h.reply} / ${ov.gate24h.memory} / ${ov.gate24h.ignore}`,
      sub: `回复放行率 ${formatPercent(ov.gate24h.reply, gateTotal)}`,
      to: "/ai?scope=all&purpose=gate",
    },
    {
      label: "启用会话",
      value: `${ov.activeChatCount} / ${ov.chatCount}`,
      sub: ov.botPaused ? "自动应答已暂停" : "自动应答运行中",
      to: "/chats",
    },
    {
      label: "后台任务",
      value: `待处理 ${ov.pendingJobs}`,
      errorSuffix: ov.failedJobs > 0 ? `/ 失败 ${ov.failedJobs}` : "",
      sub: `调度器${ov.workerRunning ? "运行中" : "已停止"}`,
      to: ov.failedJobs > 0 ? "/ai?scope=error" : "/ai",
    },
    {
      label: "出站投递",
      value: `${ov.storage.tables.deliveries} 条`,
      sub:
        failedDeliveries > 0
          ? `近期失败 ${failedDeliveries} 条`
          : "近期投递正常",
      to: failedDeliveries > 0 ? "/ai?scope=error" : "/ai",
    },
    {
      label: "SQLite 存储",
      value: formatBytes(ov.storage.dbBytes),
      sub: `消息 ${ov.storage.tables.messages.toLocaleString()} 条 · 调用 ${ov.storage.tables.llmUsage.toLocaleString()} 次`,
      to: "/settings?tab=storage",
    },
  ];
});

const statusTags = computed(() => {
  const ov = overview.value;

  if (!ov) {
    return [];
  }

  const connectedMcp = ov.mcpServers.filter((s) => s.connected).length;

  return [
    {
      text: `Message Gateway：${ov.gatewayHealth.reachable ? "在线" : ov.gatewayHealth.configured ? "不可达" : "未配置"}`,
      type: ov.gatewayHealth.reachable
        ? ("success" as const)
        : ("warning" as const),
      to: "/logs",
    },
    {
      text: `网关事件流：${ov.gatewayStreamConnected ? "已连接" : "未连接"}`,
      type: ov.gatewayStreamConnected
        ? ("success" as const)
        : ("default" as const),
      to: "/logs",
    },
    {
      text: `公会接口：${ov.guildApiConfigured ? "已配置" : "未配置"}`,
      type: ov.guildApiConfigured ? ("success" as const) : ("default" as const),
      to: "/settings?tab=guild",
    },
    {
      text: `公会事件流：${ov.guildStreamConnected ? "已连接" : "未连接"}`,
      type: ov.guildStreamConnected
        ? ("success" as const)
        : ("default" as const),
      to: "/settings?tab=guild",
    },
    {
      text: `Bunko 云文档：${ov.bunkoConfigured ? "已接入" : "未配置"}`,
      type: ov.bunkoConfigured ? ("success" as const) : ("default" as const),
      to: "/settings?tab=digest",
    },
    {
      text: `Keycloak 目录：${ov.keycloakConfigured ? "已配置" : "未配置"}`,
      type: ov.keycloakConfigured ? ("success" as const) : ("default" as const),
      to: "/settings?tab=bot",
    },
    {
      text: `MCP 服务：${connectedMcp} / ${ov.mcpServers.length} 在线`,
      type: connectedMcp > 0 ? ("info" as const) : ("default" as const),
      to: "/settings?tab=mcp",
    },
  ];
});

async function loadAll() {
  loading.value = true;

  try {
    overview.value = await apiFetch<OverviewResponse>("/api/admin/overview");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载概览数据失败");
  } finally {
    loading.value = false;
  }
}

async function handleRetryAllFailed() {
  retryingAll.value = true;

  try {
    const res = await apiFetch<{ retried: number }>(
      "/api/admin/jobs/retry-failed",
      { method: "POST" },
    );

    message.success(`已重新入队 ${res.retried} 个失败任务`);
    await loadAll();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "批量重试失败");
  } finally {
    retryingAll.value = false;
  }
}

function openCallTrace(call: OverviewCallSummary) {
  const query: Record<string, string> = {
    scope: call.status === "error" ? "error" : "all",
  };

  if (call.chatKey) {
    query.chatKey = call.chatKey;
  }

  if (call.purpose === "gate") {
    query.purpose = "gate";
  }

  void router.push({ path: "/ai", query });
}

function openDeliveryTrace(item: OverviewDeliverySummary) {
  const query: Record<string, string> = {};

  if (item.chatKey) {
    query.chatKey = item.chatKey;
  }

  if (item.status === "failed") {
    query.scope = "error";
  }

  void router.push({ path: "/ai", query });
}

useLiveRefresh({
  events: ["job_update", "delivery_update", "gate_decision", "llm_call"],
  debounceMs: 500,
  refresh: () => loadAll(),
});

onMounted(() => {
  if (route.query.tab === "context") {
    void router.replace("/ai?tab=context");

    return;
  }

  if (route.query.tab === "storage") {
    void router.replace("/settings?tab=storage");

    return;
  }

  void loadAll();
});
</script>

<template>
  <div>
    <div class="page-bar">
      <h1 class="page-title">概览</h1>
      <NButton :loading size="small" @click="loadAll">
        <template #icon>
          <RefreshCw :size="14" />
        </template>
        刷新
      </NButton>
    </div>

    <div v-if="overview" class="metric-grid">
      <button
        v-for="card in metricCards"
        :key="card.label"
        class="metric-card"
        type="button"
        @click="router.push(card.to)"
      >
        <div class="metric-card-top">
          <span class="metric-label">{{ card.label }}</span>
          <ArrowRight class="metric-arrow" :size="13" />
        </div>
        <span class="metric-value">
          {{ card.value }}
          <NText v-if="card.errorSuffix" type="error">
            {{ card.errorSuffix }}
          </NText>
        </span>
        <span class="metric-sub">{{ card.sub }}</span>
      </button>
    </div>

    <NCard v-if="overview" class="mb-md" size="small">
      <NSpace :size="8" wrap>
        <NTag
          v-for="tag in statusTags"
          :key="tag.text"
          class="status-link"
          size="small"
          :type="tag.type"
          @click="router.push(tag.to)"
        >
          {{ tag.text }}
        </NTag>
        <NButton
          v-if="overview.guildPublicUrl"
          :href="overview.guildPublicUrl"
          quaternary
          rel="noopener noreferrer"
          size="tiny"
          tag="a"
          target="_blank"
        >
          <template #icon>
            <ExternalLink :size="12" />
          </template>
          公会看板
        </NButton>
        <NButton
          v-if="overview.bunkoWorkspaceUrl"
          :href="overview.bunkoWorkspaceUrl"
          quaternary
          rel="noopener noreferrer"
          size="tiny"
          tag="a"
          target="_blank"
        >
          <template #icon>
            <ExternalLink :size="12" />
          </template>
          Bunko 云文档
        </NButton>
      </NSpace>
    </NCard>

    <NAlert
      v-if="overview && overview.failedJobs > 0"
      class="mb-md"
      type="warning"
    >
      <div class="feed-row-top">
        <span>当前有 {{ overview.failedJobs }} 个后台任务执行失败。</span>
        <NSpace :size="8">
          <NButton
            :loading="retryingAll"
            secondary
            size="tiny"
            type="warning"
            @click="handleRetryAllFailed"
          >
            <template #icon>
              <RotateCcw :size="12" />
            </template>
            重试全部
          </NButton>
          <NButton
            quaternary
            size="tiny"
            @click="router.push('/ai?scope=error')"
          >
            查看异常
          </NButton>
        </NSpace>
      </div>
    </NAlert>

    <div v-if="overview" class="overview-grid">
      <NCard size="small" title="最近 AI 调用">
        <template #header-extra>
          <NButton quaternary size="tiny" @click="router.push('/ai')">
            查看全部
            <template #icon>
              <ArrowRight :size="12" />
            </template>
          </NButton>
        </template>

        <NEmpty
          v-if="overview.recentCalls.length === 0"
          class="py-empty"
          description="暂无 AI 调用记录"
        />

        <div v-else class="feed-list">
          <div
            v-for="call in overview.recentCalls"
            :key="call.id"
            class="feed-row feed-row-clickable"
            @click="openCallTrace(call)"
          >
            <div class="feed-row-top">
              <div class="feed-row-meta">
                <NTag size="tiny" :type="purposeMeta(call.purpose).type">
                  {{ purposeMeta(call.purpose).label }}
                </NTag>
                <NTag v-if="call.status === 'error'" size="tiny" type="error">
                  失败
                </NTag>
                <NTag
                  v-for="(name, idx) in call.toolNames"
                  :key="`${name}-${idx}`"
                  size="tiny"
                  type="info"
                >
                  {{ name }}
                </NTag>
                <span class="mono sub-note">{{ call.model }}</span>
              </div>
              <span class="tabular turn-time sub-note">
                {{ call.durationMs }} ms / {{ formatTime(call.createdAt) }}
              </span>
            </div>
            <div class="feed-row-body">
              <NText v-if="call.error" type="error">{{ call.error }}</NText>
              <template v-else>{{ call.summary }}</template>
            </div>
          </div>
        </div>
      </NCard>

      <NCard size="small" title="最近出站投递">
        <template #header-extra>
          <NButton quaternary size="tiny" @click="router.push('/ai')">
            查看全部
            <template #icon>
              <ArrowRight :size="12" />
            </template>
          </NButton>
        </template>

        <NEmpty
          v-if="overview.recentDeliveries.length === 0"
          class="py-empty"
          description="暂无出站记录"
        />

        <div v-else class="feed-list">
          <div
            v-for="item in overview.recentDeliveries"
            :key="item.id"
            class="feed-row feed-row-clickable"
            @click="openDeliveryTrace(item)"
          >
            <div class="feed-row-top">
              <div class="feed-row-meta">
                <NTag size="tiny" :type="deliveryStatusLabel[item.status].type">
                  {{ deliveryStatusLabel[item.status].text }}
                </NTag>
                <span class="sub-note">{{ item.chatTitle }}</span>
              </div>
              <span class="tabular turn-time sub-note">
                {{ formatTime(item.updatedAt) }}
              </span>
            </div>
            <div class="feed-row-body">
              <NText v-if="item.error" type="error">{{ item.error }}</NText>
              <template v-else>{{ item.summary || "—" }}</template>
            </div>
          </div>
        </div>
      </NCard>
    </div>
  </div>
</template>
