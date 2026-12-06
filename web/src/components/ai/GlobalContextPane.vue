<script setup lang="ts">
import { RotateCcw } from "@lucide/vue";
import {
  NButton,
  NCard,
  NModal,
  NPopconfirm,
  NRadioButton,
  NRadioGroup,
  NSpace,
  NSpin,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { computed, onMounted, ref, watch } from "vue";

import { apiFetch } from "../../api/client.ts";
import { useLiveRefresh } from "../../composables/useEventStream.ts";
import { prettyMaybeJson } from "../../utils/ai.ts";
import { formatTime } from "../../utils/format.ts";
import ChronoVirtualList from "../ChronoVirtualList.vue";

interface TapeHandoffView {
  summary: string;
  confirmedFacts: string[];
  openTasks: string[];
  pendingFollowups: string[];
}

interface TapeEntryView {
  id: number;
  tapeId: string;
  kind: "message" | "anchor";
  chatKey: string;
  role: string;
  sidecarId: string | null;
  createdAt: number;
  message?: {
    content: string | null;
    tool_calls?: { function: { name: string; arguments: string } }[];
  };
  anchor?: {
    reason: "compact" | "reset";
    sessionId: string;
    afterMessageId?: number;
    handoff?: TapeHandoffView;
  };
}

interface ConversationView {
  sessionId: string;
  handoff: TapeHandoffView | null;
  anchorEntryId: number | null;
  afterMessageId: number;
  updatedAt: number;
  entries: TapeEntryView[];
}

interface ContextTurnItem {
  key: string;
  index: number;
  kind: "message" | "anchor";
  role: string;
  chatKey: string;
  toolNames: string[];
  sidecarId: string | null;
  anchorReason?: "compact" | "reset";
  body: string;
  preview: string;
  isLong: boolean;
}

const props = defineProps<{ paused?: boolean }>();
const contextMode = defineModel<"active" | "full">("mode", {
  default: "active",
});

const message = useMessage();
const TURN_PREVIEW_LIMIT = 900;

const loading = ref(false);
const loadingTape = ref(false);
const resettingContext = ref(false);
const conversation = ref<ConversationView | null>(null);
const fullTapeEntries = ref<TapeEntryView[]>([]);
const expandedTurns = ref<Record<string, boolean>>({});

const sidecarModalOpen = ref(false);
const sidecarIdActive = ref<string | null>(null);
const sidecarEntries = ref<TapeEntryView[]>([]);
const loadingSidecar = ref(false);

const ROLE_TAG: Record<string, "info" | "primary" | "warning" | "default"> = {
  user: "info",
  assistant: "primary",
  tool: "warning",
};

function formatTapeEntry(entry: TapeEntryView): ContextTurnItem {
  const isAnchor = entry.kind === "anchor" && Boolean(entry.anchor);
  const body = isAnchor
    ? entry.anchor!.handoff
      ? JSON.stringify(entry.anchor!.handoff, null, 2)
      : `重置检查点（session: ${entry.anchor!.sessionId}${entry.anchor!.afterMessageId ? `, afterMessageId: ${entry.anchor!.afterMessageId}` : ""}）`
    : entry.message?.content
      ? prettyMaybeJson(entry.message.content)
      : entry.message?.tool_calls?.length
        ? JSON.stringify(
            entry.message.tool_calls.map((c) => ({
              tool: c.function.name,
              args: prettyMaybeJson(c.function.arguments),
            })),
            null,
            2,
          )
        : "(empty)";
  const isLong = body.length > TURN_PREVIEW_LIMIT;

  return {
    key: `tape-${entry.tapeId}-${entry.id}`,
    index: entry.id,
    kind: entry.kind,
    role: isAnchor ? "anchor" : entry.role,
    chatKey: entry.chatKey,
    toolNames: (entry.message?.tool_calls ?? []).map((c) => c.function.name),
    sidecarId: isAnchor ? null : entry.sidecarId,
    anchorReason: entry.anchor?.reason,
    body,
    preview: isLong ? `${body.slice(0, TURN_PREVIEW_LIMIT)}\n…` : body,
    isLong,
  };
}

const contextItems = computed(() => {
  const source =
    contextMode.value === "full" &&
    (fullTapeEntries.value.length > 0 || !loadingTape.value)
      ? fullTapeEntries.value
      : (conversation.value?.entries ?? []);

  return source.map(formatTapeEntry);
});

const sidecarItems = computed(() => sidecarEntries.value.map(formatTapeEntry));

async function loadFullTape() {
  loadingTape.value = true;

  try {
    const res = await apiFetch<{ entries: TapeEntryView[] }>(
      "/api/admin/tape?tapeId=global&limit=300",
    );

    fullTapeEntries.value = res.entries;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载完整 Tape 失败");
  } finally {
    loadingTape.value = false;
  }
}

async function refresh() {
  loading.value = true;

  try {
    conversation.value = await apiFetch<ConversationView>(
      "/api/admin/conversation",
    );
    if (contextMode.value === "full") {
      await loadFullTape();
    }
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载全局上下文失败");
  } finally {
    loading.value = false;
  }
}

watch(contextMode, (mode) => {
  if (mode === "full") {
    void loadFullTape();
  }
});

async function openSidecar(sidecarId: string) {
  sidecarIdActive.value = sidecarId;
  sidecarModalOpen.value = true;
  loadingSidecar.value = true;
  sidecarEntries.value = [];

  try {
    const res = await apiFetch<{ entries: TapeEntryView[] }>(
      `/api/admin/tape?tapeId=${encodeURIComponent(`sidecar:${sidecarId}`)}&limit=200`,
    );

    sidecarEntries.value = res.entries;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载子代理轨迹失败");
  } finally {
    loadingSidecar.value = false;
  }
}

async function handleResetConversation() {
  resettingContext.value = true;

  try {
    await apiFetch("/api/admin/conversation/reset", { method: "POST" });
    message.success("已开启新的全局对话上下文");
    await refresh();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "开启新对话失败");
  } finally {
    resettingContext.value = false;
  }
}

useLiveRefresh({
  events: ["conversation_update"],
  enabled: () => !props.paused,
  debounceMs: 600,
  refresh: () => refresh(),
});

onMounted(() => {
  void refresh();
});
defineExpose({ refresh, loading });
</script>

<template>
  <NCard size="small">
    <NSpace v-if="conversation" :size="12" vertical>
      <div class="ctx-head">
        <div>
          <div class="ctx-title">
            <span>全局对话上下文</span>
            <NText class="mono sub-note" depth="3">
              session {{ conversation.sessionId }} · afterMessageId
              {{ conversation.afterMessageId }} ·
              {{ formatTime(conversation.updatedAt) }}
            </NText>
          </div>
          <NText class="sub-note" depth="3">
            QQ 内管理员发送
            <span class="mono">#NEW#</span>
            /
            <span class="mono">/new</span>
            也可开启新上下文
          </NText>
        </div>
        <NPopconfirm
          positive-text="确认开启"
          @positive-click="handleResetConversation"
        >
          <template #trigger>
            <NButton
              :loading="resettingContext"
              secondary
              size="small"
              type="warning"
            >
              <template #icon>
                <RotateCcw :size="14" />
              </template>
              开启新对话
            </NButton>
          </template>
          确认开启新的全局上下文？（历史对话保留在完整
          Tape，记忆/黑话/表情包不受影响）
        </NPopconfirm>
      </div>

      <div v-if="conversation.handoff" class="handoff-box">
        <strong>
          结构化交接摘要（Anchor #{{ conversation.anchorEntryId ?? "-" }}）
        </strong>
        <div class="pre-wrap">{{ conversation.handoff.summary }}</div>
        <div
          v-for="[label, list] in [
            ['已确认事实', conversation.handoff.confirmedFacts],
            ['未完成任务', conversation.handoff.openTasks],
            ['待跟进事项', conversation.handoff.pendingFollowups],
          ] as const"
          v-show="list.length > 0"
          :key="label"
          class="sub-note"
        >
          <strong>{{ label }}：</strong>
          {{ list.join("；") }}
        </div>
      </div>

      <div class="ctx-panel">
        <div class="ctx-panel-head">
          <NSpace align="center" :size="8">
            <strong>
              {{ contextMode === "full" ? "完整 Tape 时间线" : "活跃对话轮次" }}
            </strong>
            <NText class="tabular sub-note" depth="3">
              {{ contextItems.length }} 条
            </NText>
            <NSpin v-if="loadingTape" :size="12" />
          </NSpace>
          <NRadioGroup v-model:value="contextMode" size="small">
            <NRadioButton value="active">当前活跃</NRadioButton>
            <NRadioButton value="full">完整 Tape</NRadioButton>
          </NRadioGroup>
        </div>

        <ChronoVirtualList
          class="ctx-vlist"
          :empty-text="
            loadingTape ? '正在加载完整 Tape...' : '全局上下文当前暂无短期轮次'
          "
          :item-size="54"
          :items="contextItems"
          key-field="key"
        >
          <template #default="{ item }">
            <div class="ctx-item">
              <div
                class="turn-box"
                :class="
                  item.kind === 'anchor'
                    ? item.anchorReason === 'reset'
                      ? 'turn-box-anchor-reset'
                      : 'turn-box-anchor-compact'
                    : ''
                "
              >
                <div class="turn-head">
                  <span class="mono turn-time">#{{ item.index }}</span>
                  <NTag
                    size="tiny"
                    :type="
                      item.kind === 'anchor'
                        ? item.anchorReason === 'reset'
                          ? 'warning'
                          : 'success'
                        : (ROLE_TAG[item.role] ?? 'default')
                    "
                  >
                    {{
                      item.kind === "anchor"
                        ? `anchor: ${item.anchorReason}`
                        : item.role
                    }}
                  </NTag>
                  <NTag v-if="item.chatKey" size="tiny">
                    {{ item.chatKey }}
                  </NTag>
                  <NTag
                    v-for="(toolName, idx) in item.toolNames"
                    :key="`${toolName}-${idx}`"
                    size="tiny"
                    type="info"
                  >
                    {{ toolName }}
                  </NTag>
                  <NButton
                    v-if="item.sidecarId"
                    secondary
                    size="tiny"
                    type="primary"
                    @click="openSidecar(item.sidecarId)"
                  >
                    Sidecar {{ item.sidecarId }}
                  </NButton>
                  <NButton
                    v-if="item.isLong"
                    class="ml-auto"
                    quaternary
                    size="tiny"
                    @click="expandedTurns[item.key] = !expandedTurns[item.key]"
                  >
                    {{
                      expandedTurns[item.key]
                        ? "收起"
                        : `展开 (${item.body.length.toLocaleString()} 字)`
                    }}
                  </NButton>
                </div>
                <pre class="code-block mt-xs">{{
                  expandedTurns[item.key] ? item.body : item.preview
                }}</pre>
              </div>
            </div>
          </template>
        </ChronoVirtualList>
      </div>
    </NSpace>

    <NModal
      v-model:show="sidecarModalOpen"
      preset="card"
      :style="{ width: '680px', maxWidth: '94vw' }"
      :title="`子代理轨迹 · ${sidecarIdActive ?? ''}`"
    >
      <div v-if="loadingSidecar" class="loading-box">
        <NSpin size="small" />
      </div>
      <NSpace v-else class="sidecar-scroll" :size="10" vertical>
        <div v-for="item in sidecarItems" :key="item.key" class="turn-box">
          <div class="turn-head">
            <span class="mono turn-time">#{{ item.index }}</span>
            <NTag size="tiny" :type="ROLE_TAG[item.role] ?? 'default'">
              {{ item.role }}
            </NTag>
            <NTag
              v-for="(toolName, idx) in item.toolNames"
              :key="`${toolName}-${idx}`"
              size="tiny"
              type="info"
            >
              {{ toolName }}
            </NTag>
          </div>
          <pre class="code-block mt-xs">{{ item.body }}</pre>
        </div>
      </NSpace>
    </NModal>
  </NCard>
</template>

<style scoped>
.ctx-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--berry-border);
}

.ctx-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 14px;
  font-weight: 600;
}

.handoff-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 6px;
  border: 1px solid var(--berry-border);
  background: var(--berry-inset);
}

.ctx-panel {
  border: 1px solid var(--berry-border);
  border-radius: 6px;
  overflow: hidden;
}

.ctx-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--berry-border);
  background: var(--berry-inset);
}

.ctx-vlist {
  height: 520px;
}

.ctx-item {
  padding: 6px 10px;
}

.loading-box {
  display: flex;
  justify-content: center;
  padding: 32px;
}

.sidecar-scroll {
  max-height: 68vh;
  overflow-y: auto;
}
</style>
