<script setup lang="ts">
import {
  ChevronLeft,
  FlaskConical,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
} from "@lucide/vue";
import {
  NAlert,
  NButton,
  NEmpty,
  NInput,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSpace,
  NSpin,
  NTabPane,
  NTabs,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

import { apiFetch } from "../api/client.ts";
import TraceInspector from "../components/TraceInspector.vue";
import GateDryRunModal from "../components/ai/GateDryRunModal.vue";
import GlobalContextPane from "../components/ai/GlobalContextPane.vue";
import UsageStatsPane from "../components/ai/UsageStatsPane.vue";
import { useChatOptions } from "../composables/useChatOptions.ts";
import { useLiveRefresh } from "../composables/useEventStream.ts";
import { useQuerySync } from "../composables/useUrlQuery.ts";
import { useIsMobile } from "../composables/useViewport.ts";
import type { AiTraceView } from "../utils/ai.ts";
import {
  PURPOSE_FILTER_OPTIONS,
  formatDurationHuman,
  outcomeTagType,
  purposeMeta,
} from "../utils/ai.ts";
import { formatTime } from "../utils/format.ts";

type AiTab = "calls" | "context" | "usage";
type TraceScope = "active" | "all" | "error";

interface JobCountsSummary {
  pending: number;
  running: number;
  failed: number;
}

const { route, replaceQuery } = useQuerySync();
const message = useMessage();
const { chatOptions } = useChatOptions();
const isMobile = useIsMobile(960);

const resolveTab = (raw: unknown): AiTab =>
  raw === "context" || raw === "usage" ? raw : "calls";

function resolveScope(
  scope: unknown,
  status: unknown,
  tab: unknown,
  purpose: string | null,
): TraceScope {
  if (scope === "active" || scope === "all" || scope === "error") {
    return scope;
  }

  if (status === "error") {
    return "error";
  }

  return purpose === "gate" || tab === "gate" ? "all" : "active";
}

const initialPurpose =
  typeof route.query.purpose === "string" && route.query.purpose
    ? route.query.purpose
    : route.query.tab === "gate"
      ? "gate"
      : null;

const activeTab = ref<AiTab>(resolveTab(route.query.tab));
const contextMode = ref<"active" | "full">(
  route.query.mode === "full" ? "full" : "active",
);
const traceScope = ref<TraceScope>(
  resolveScope(
    route.query.scope,
    route.query.status,
    route.query.tab,
    initialPurpose,
  ),
);
const filterPurpose = ref<string | null>(initialPurpose);
const filterChatKey = ref<string | null>(
  typeof route.query.chatKey === "string" && route.query.chatKey
    ? route.query.chatKey
    : null,
);
const filterSearch = ref(
  typeof route.query.q === "string" ? route.query.q : "",
);

const initialTraceId =
  typeof route.query.trace === "string" && route.query.trace
    ? route.query.trace
    : null;
const selectedTraceId = ref<string | null>(initialTraceId);
const pinnedTraceId = ref<string | null>(initialTraceId);
const mobileShowDetail = ref(false);

const loadingTraces = ref(false);
const loadingDetail = ref(false);
const traces = ref<AiTraceView[]>([]);
const totalTraces = ref(0);
const traceDetail = ref<AiTraceView | null>(null);
const jobCounts = ref<JobCountsSummary>({ pending: 0, running: 0, failed: 0 });
const retryingJobs = ref(false);
const dryRunOpen = ref(false);
const streamPaused = ref(false);

const contextPaneRef = ref<InstanceType<typeof GlobalContextPane> | null>(null);
const usagePaneRef = ref<InstanceType<typeof UsageStatsPane> | null>(null);

let detailSeq = 0;

const hasJobBanner = computed(
  () =>
    jobCounts.value.running > 0 ||
    jobCounts.value.pending > 0 ||
    jobCounts.value.failed > 0,
);

const activeTrace = computed(
  () =>
    (traceDetail.value?.id === selectedTraceId.value
      ? traceDetail.value
      : null) ??
    traces.value.find((t) => t.id === selectedTraceId.value) ??
    null,
);

function syncUrl() {
  if (activeTab.value !== "calls") {
    replaceQuery({
      tab: activeTab.value,
      mode:
        activeTab.value === "context" && contextMode.value === "full"
          ? "full"
          : undefined,
    });

    return;
  }

  replaceQuery({
    scope: traceScope.value === "active" ? undefined : traceScope.value,
    purpose: filterPurpose.value,
    chatKey: filterChatKey.value,
    q: filterSearch.value,
    trace: pinnedTraceId.value,
  });
}

async function loadTraceDetail(id: string | null) {
  const seq = ++detailSeq;

  if (!id) {
    traceDetail.value = null;
    loadingDetail.value = false;

    return;
  }

  loadingDetail.value = true;

  try {
    const detail = await apiFetch<AiTraceView>(
      `/api/admin/ai/traces/${encodeURIComponent(id)}`,
    );

    if (seq === detailSeq) {
      traceDetail.value = detail;
    }
  } catch {
    // Keep summary view on transient detail failure.
  } finally {
    if (seq === detailSeq) {
      loadingDetail.value = false;
    }
  }
}

function selectTrace(trace: AiTraceView) {
  selectedTraceId.value = trace.id;
  pinnedTraceId.value = trace.id;
  syncUrl();
  void loadTraceDetail(trace.id);
  if (isMobile.value) {
    mobileShowDetail.value = true;
  }
}

function traceHeadline(trace: AiTraceView): string {
  const first = trace.triggerMessages[0];

  if (first) {
    const text = first.text.replaceAll(/\s+/g, " ").trim();

    if (text) {
      return text;
    }

    if (first.assets.length > 0) {
      return `[附件 ×${first.assets.length}]`;
    }
  }

  return (
    trace.instruction?.replaceAll(/\s+/g, " ").trim() ||
    trace.failedJobs[0]?.summary ||
    trace.failedDeliveries[0]?.summary ||
    trace.outcome.preview ||
    "后台模型调用"
  );
}

function traceSender(trace: AiTraceView): string {
  const names = [
    ...new Set(trace.triggerMessages.map((m) => m.senderName).filter(Boolean)),
  ];

  if (names.length > 0) {
    return names.join("、");
  }

  if (trace.instruction) {
    return "系统指令";
  }

  if (trace.failedJobs[0]) {
    return `任务 #${trace.failedJobs[0].id}`;
  }

  return trace.failedDeliveries[0]
    ? `投递 #${trace.failedDeliveries[0].id}`
    : "";
}

function stepBadges(trace: AiTraceView) {
  const counts = new Map<
    string,
    { label: string; type: ReturnType<typeof purposeMeta>["type"]; n: number }
  >();

  for (const step of trace.steps) {
    const meta = purposeMeta(step.purpose);
    const short = meta.label.replace(/^子代理：/, "");
    const cur = counts.get(short);

    if (cur) {
      cur.n++;
    } else {
      counts.set(short, { label: short, type: meta.type, n: 1 });
    }
  }

  return [...counts.values()].slice(0, 3).map((i) => ({
    label: i.n > 1 ? `${i.label} ×${i.n}` : i.label,
    type: i.type,
  }));
}

async function loadTraces() {
  loadingTraces.value = true;

  try {
    const params = new URLSearchParams({
      limit: "80",
      scope: traceScope.value,
      summary: "true",
    });

    if (filterPurpose.value) {
      params.set("purpose", filterPurpose.value);
    }

    if (filterChatKey.value) {
      params.set("chatKey", filterChatKey.value);
    }

    if (filterSearch.value.trim()) {
      params.set("search", filterSearch.value.trim());
    }

    const res = await apiFetch<{
      items: AiTraceView[];
      total: number;
      jobCounts?: JobCountsSummary;
    }>(`/api/admin/ai/traces?${params.toString()}`);

    traces.value = res.items;
    totalTraces.value = res.total;
    if (res.jobCounts) {
      jobCounts.value = res.jobCounts;
    }

    const hasSelected =
      selectedTraceId.value &&
      res.items.some((item) => item.id === selectedTraceId.value);

    if (!hasSelected) {
      selectedTraceId.value = res.items[0]?.id ?? null;
      if (pinnedTraceId.value) {
        pinnedTraceId.value = null;
        syncUrl();
      }
    }

    await loadTraceDetail(selectedTraceId.value);
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载追踪链路失败");
  } finally {
    loadingTraces.value = false;
  }
}

async function handleRetryAllFailed() {
  retryingJobs.value = true;

  try {
    const res = await apiFetch<{ retried: number }>(
      "/api/admin/jobs/retry-failed",
      { method: "POST" },
    );

    message.success(`已重新入队 ${res.retried} 个失败任务`);
    await loadTraces();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "批量重试失败");
  } finally {
    retryingJobs.value = false;
  }
}

async function refreshAll() {
  if (activeTab.value === "context") {
    await contextPaneRef.value?.refresh();

    return;
  }

  if (activeTab.value === "usage") {
    await usagePaneRef.value?.refresh();

    return;
  }

  await loadTraces();
}

useLiveRefresh({
  events: ["llm_call", "gate_decision", "job_update"],
  paused: streamPaused,
  debounceMs: 600,
  enabled: () => activeTab.value === "calls",
  refresh: () => loadTraces(),
});

let filterTimer: ReturnType<typeof setTimeout> | null = null;

watch([traceScope, filterPurpose, filterChatKey], () => {
  syncUrl();
  if (activeTab.value === "calls") {
    void loadTraces();
  }
});

watch(filterSearch, () => {
  if (filterTimer) {
    clearTimeout(filterTimer);
  }

  filterTimer = setTimeout(() => {
    syncUrl();
    if (activeTab.value === "calls") {
      void loadTraces();
    }
  }, 240);
});

watch([activeTab, contextMode], ([tab], [prevTab]) => {
  syncUrl();
  if (tab === "calls" && prevTab !== "calls" && traces.value.length === 0) {
    void loadTraces();
  }
});

watch(isMobile, (mobile) => {
  if (!mobile) {
    mobileShowDetail.value = false;
  }
});

watch(
  () => route.query,
  (q) => {
    activeTab.value = resolveTab(q.tab);
    contextMode.value = q.mode === "full" ? "full" : "active";

    const nextChat =
      typeof q.chatKey === "string" && q.chatKey ? q.chatKey : null;
    const nextPurpose =
      typeof q.purpose === "string" && q.purpose
        ? q.purpose
        : q.tab === "gate"
          ? "gate"
          : null;
    const nextScope = resolveScope(q.scope, q.status, q.tab, nextPurpose);
    const nextSearch = typeof q.q === "string" ? q.q : "";
    const nextTrace = typeof q.trace === "string" && q.trace ? q.trace : null;

    if (nextChat !== filterChatKey.value) {
      filterChatKey.value = nextChat;
    }

    if (nextPurpose !== filterPurpose.value) {
      filterPurpose.value = nextPurpose;
    }

    if (nextScope !== traceScope.value) {
      traceScope.value = nextScope;
    }

    if (nextSearch !== filterSearch.value) {
      filterSearch.value = nextSearch;
    }

    if (nextTrace !== pinnedTraceId.value) {
      pinnedTraceId.value = nextTrace;
      if (nextTrace) {
        selectedTraceId.value = nextTrace;
        void loadTraceDetail(nextTrace);
      }
    }
  },
);

onMounted(() => {
  if (
    route.query.tab === "gate" ||
    route.query.tab === "jobs" ||
    route.query.tab === "deliveries" ||
    route.query.status === "error"
  ) {
    syncUrl();
  }

  if (activeTab.value === "calls") {
    void loadTraces();
  }
});

onUnmounted(() => {
  if (filterTimer) {
    clearTimeout(filterTimer);
  }
});
</script>

<template>
  <div class="ai-page">
    <div class="page-bar">
      <NSpace align="center" :size="10">
        <h2 class="page-title">运行追踪</h2>
        <NText v-if="activeTab === 'calls'" class="sub-note tabular" depth="3">
          {{ totalTraces }} 条链路
        </NText>
      </NSpace>
      <NSpace :size="8" wrap>
        <NButton
          v-if="activeTab === 'calls'"
          size="small"
          @click="dryRunOpen = true"
        >
          <template #icon>
            <FlaskConical :size="14" />
          </template>
          分流试跑
        </NButton>
        <NButton size="small" @click="streamPaused = !streamPaused">
          <template #icon>
            <Play v-if="streamPaused" :size="14" />
            <Pause v-else :size="14" />
          </template>
          {{ streamPaused ? "恢复实时流" : "暂停实时流" }}
        </NButton>
        <NButton :loading="loadingTraces" size="small" @click="refreshAll">
          <template #icon>
            <RefreshCw :size="14" />
          </template>
          刷新
        </NButton>
      </NSpace>
    </div>

    <NTabs v-model:value="activeTab" type="line">
      <NTabPane name="calls" tab="执行链路">
        <NAlert
          v-if="hasJobBanner"
          class="mb-sm"
          :show-icon="false"
          :type="jobCounts.failed > 0 ? 'warning' : 'info'"
        >
          <div class="jobs-strip">
            <span class="tabular">
              后台任务：{{
                [
                  jobCounts.running > 0 ? `运行中 ${jobCounts.running}` : "",
                  jobCounts.pending > 0 ? `排队 ${jobCounts.pending}` : "",
                  jobCounts.failed > 0 ? `失败 ${jobCounts.failed}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")
              }}
            </span>
            <NSpace v-if="jobCounts.failed > 0" :size="8">
              <NButton
                :loading="retryingJobs"
                secondary
                size="tiny"
                type="warning"
                @click="handleRetryAllFailed"
              >
                <template #icon>
                  <RotateCcw :size="12" />
                </template>
                重试全部失败
              </NButton>
              <NButton
                v-if="traceScope !== 'error'"
                quaternary
                size="tiny"
                @click="traceScope = 'error'"
              >
                仅看异常
              </NButton>
            </NSpace>
          </div>
        </NAlert>

        <div v-show="!isMobile || !mobileShowDetail" class="filter-bar">
          <NRadioGroup v-model:value="traceScope" size="small">
            <NRadioButton value="active">有效交互</NRadioButton>
            <NRadioButton value="all">全部</NRadioButton>
            <NRadioButton value="error">仅异常</NRadioButton>
          </NRadioGroup>
          <NSelect
            v-model:value="filterPurpose"
            class="w-md"
            clearable
            :options="PURPOSE_FILTER_OPTIONS"
            placeholder="全部环节"
            size="small"
          />
          <NSelect
            v-model:value="filterChatKey"
            class="w-lg"
            clearable
            filterable
            :options="chatOptions"
            placeholder="筛选会话（名称/群号）"
            size="small"
            tag
          />
          <NInput
            v-model:value="filterSearch"
            class="w-lg"
            clearable
            placeholder="搜索消息、发送者或工具"
            size="small"
          >
            <template #prefix>
              <Search :size="13" />
            </template>
          </NInput>
        </div>

        <div class="trace-workbench">
          <div v-show="!isMobile || !mobileShowDetail" class="trace-list-pane">
            <div
              v-if="loadingTraces && traces.length === 0"
              class="trace-list-state"
            >
              <NSpin size="small" />
            </div>
            <NEmpty
              v-else-if="traces.length === 0"
              class="trace-list-state"
              description="暂无匹配的追踪链路"
            />
            <div v-else class="trace-list-scroll">
              <button
                v-for="trace in traces"
                :key="trace.id"
                class="trace-row"
                :class="{
                  active: trace.id === selectedTraceId,
                  error: trace.status === 'error',
                }"
                type="button"
                @click="selectTrace(trace)"
              >
                <div class="trace-row-top">
                  <span class="trace-row-chat">{{ trace.chatTitle }}</span>
                  <span v-if="traceSender(trace)" class="trace-row-sender">
                    {{ traceSender(trace) }}
                  </span>
                  <span class="trace-row-time tabular">
                    {{ formatTime(trace.endedAt) }}
                  </span>
                </div>
                <div class="trace-row-headline">{{ traceHeadline(trace) }}</div>
                <div class="trace-row-bottom">
                  <div class="trace-row-pills">
                    <NTag
                      :bordered="false"
                      size="tiny"
                      :type="outcomeTagType(trace.outcome.kind)"
                    >
                      {{ trace.outcome.label }}
                    </NTag>
                    <NTag
                      v-for="badge in stepBadges(trace)"
                      :key="badge.label"
                      :bordered="false"
                      size="tiny"
                      :type="badge.type"
                    >
                      {{ badge.label }}
                    </NTag>
                  </div>
                  <span class="trace-row-dur tabular">
                    {{ formatDurationHuman(trace.totalDurationMs) }}
                  </span>
                </div>
              </button>
            </div>
          </div>

          <div v-show="!isMobile || mobileShowDetail" class="trace-detail-pane">
            <div v-if="isMobile" class="trace-mobile-bar">
              <NButton
                quaternary
                size="small"
                @click="mobileShowDetail = false"
              >
                <template #icon>
                  <ChevronLeft :size="15" />
                </template>
                返回链路列表
              </NButton>
            </div>
            <div class="trace-detail-scroll">
              <NSpin :show="loadingDetail && !traceDetail">
                <TraceInspector :trace="activeTrace" @refresh="refreshAll" />
              </NSpin>
            </div>
          </div>
        </div>
      </NTabPane>

      <NTabPane name="context" tab="全局上下文">
        <GlobalContextPane
          v-model:mode="contextMode"
          ref="contextPaneRef"
          :paused="streamPaused"
        />
      </NTabPane>

      <NTabPane name="usage" tab="用量统计">
        <UsageStatsPane ref="usagePaneRef" :paused="streamPaused" />
      </NTabPane>
    </NTabs>

    <GateDryRunModal v-model:show="dryRunOpen" @done="loadTraces" />
  </div>
</template>

<style scoped>
.ai-page {
  display: flex;
  flex-direction: column;
  min-height: calc(100vh - 88px);
}

.jobs-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.trace-workbench {
  display: grid;
  grid-template-columns: 370px minmax(0, 1fr);
  height: calc(100vh - 236px);
  min-height: 440px;
  border: 1px solid var(--berry-border);
  border-radius: 8px;
  background: var(--berry-surface);
  overflow: hidden;
}

.trace-list-pane {
  border-right: 1px solid var(--berry-border);
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--berry-inset);
}

.trace-list-scroll {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.trace-list-state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 16px;
}

.trace-row {
  appearance: none;
  border: none;
  border-bottom: 1px solid var(--berry-border);
  border-left: 3px solid transparent;
  background: transparent;
  color: inherit;
  text-align: left;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  cursor: pointer;
}

.trace-row:hover,
.trace-row.active {
  background: var(--berry-surface);
}

.trace-row.active {
  border-left-color: var(--berry-accent);
}

.trace-row.error:not(.active) {
  border-left-color: var(--berry-error);
}

.trace-row-top,
.trace-row-bottom {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.trace-row-bottom {
  justify-content: space-between;
}

.trace-row-chat {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.trace-row-sender,
.trace-row-time,
.trace-row-dur {
  font-size: 11px;
  color: var(--berry-muted);
}

.trace-row-sender {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.trace-row-time,
.trace-row-dur {
  flex-shrink: 0;
}

.trace-row-time {
  margin-left: auto;
}

.trace-row-headline {
  font-size: 13px;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.trace-row-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.trace-detail-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.trace-detail-scroll {
  flex: 1;
  overflow-y: auto;
}

.trace-mobile-bar {
  padding: 8px 12px;
  border-bottom: 1px solid var(--berry-border);
}

@media (max-width: 960px) {
  .trace-workbench {
    grid-template-columns: minmax(0, 1fr);
    height: calc(100vh - 230px);
  }

  .trace-list-pane {
    border-right: none;
  }
}
</style>
