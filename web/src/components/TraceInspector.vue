<script setup lang="ts">
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Image as ImageIcon,
  MessageSquare,
  RotateCcw,
  Sparkles,
  Wrench,
} from "@lucide/vue";
import { NAlert, NButton, NImage, NTag, useMessage } from "naive-ui";
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";

import { apiFetch } from "../api/client.ts";
import type { AiTraceView, LlmCallRow, ParsedDialogUnit } from "../utils/ai.ts";
import {
  formatDurationHuman,
  formatToolArguments,
  gateActionMeta,
  outcomeTagType,
  parseDialogUnits,
  parseGateDecisionsFromResponse,
  parseSubagentBrief,
  prettyMaybeJson,
  purposeMeta,
} from "../utils/ai.ts";
import { formatClock, formatPercent, formatTime } from "../utils/format.ts";
import { routes } from "../utils/routes.ts";

const emit = defineEmits<{ refresh: [] }>();
const props = defineProps<{
  trace: AiTraceView | null;
  hideJumpToChat?: boolean;
}>();

const router = useRouter();
const message = useMessage();

const rawOpenByStep = ref<Record<number, boolean>>({});
const toolResultOpen = ref<Record<string, boolean>>({});
const retryingJobId = ref<number | null>(null);

interface RenderedStep {
  step: LlmCallRow;
  meta: ReturnType<typeof purposeMeta>;
  visionEmpty: boolean;
  dialogUnits: ParsedDialogUnit[] | null;
  gateDecisions: ReturnType<typeof parseGateDecisionsFromResponse>;
  subagentBrief: string | null;
  plainResponse: string;
  toolSummaries: string[];
}

function summarizeToolArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>)
        .map(([k, v]) => {
          const val =
            typeof v === "string"
              ? v.length > 60
                ? `"${v.slice(0, 60)}…"`
                : `"${v}"`
              : JSON.stringify(v);

          return `${k}: ${val}`;
        })
        .join(" · ");
    }
  } catch {
    // Fall back to raw text.
  }

  return raw.slice(0, 120);
}

// Parse structured LLM output once per trace change (never inside template loops).
const renderedSteps = computed<RenderedStep[]>(() =>
  (props.trace?.steps ?? []).map((step) => {
    const okText = step.status === "ok" ? step.responseText : null;
    const dialogUnits =
      step.purpose === "dialog" ? parseDialogUnits(okText) : null;
    const gateDecisions =
      step.purpose === "gate" ? parseGateDecisionsFromResponse(okText) : null;
    const subagentBrief = step.purpose.startsWith("subagent")
      ? parseSubagentBrief(okText)
      : null;

    return {
      step,
      meta: purposeMeta(step.purpose),
      visionEmpty:
        step.purpose === "vision" &&
        step.status === "ok" &&
        !(step.responseText ?? "").trim(),
      dialogUnits,
      gateDecisions,
      subagentBrief,
      plainResponse: okText
        ? okText.replaceAll(/\*\*([^*]+)\*\*/g, "$1").trim()
        : "",
      toolSummaries: step.toolCalls.map((tc) =>
        summarizeToolArgs(tc.arguments),
      ),
    };
  }),
);

watch(
  () => props.trace?.id,
  () => {
    rawOpenByStep.value = {};
    toolResultOpen.value = {};
  },
);

async function retryJob(jobId: number) {
  retryingJobId.value = jobId;

  try {
    const res = await apiFetch<{ retried: boolean }>(
      `/api/admin/jobs/${jobId}/retry`,
      { method: "POST" },
    );

    if (res.retried) {
      message.success(`任务 #${jobId} 已重新入队`);
      emit("refresh");
    } else {
      message.info(`任务 #${jobId} 当前无需重试`);
    }
  } catch (err) {
    message.error(err instanceof Error ? err.message : "重试任务失败");
  } finally {
    retryingJobId.value = null;
  }
}

async function copyText(text: string | null | undefined, label: string) {
  if (!text) {
    return;
  }

  try {
    await navigator.clipboard.writeText(text);
    message.success(`已复制${label}`);
  } catch {
    message.error("复制失败");
  }
}
</script>

<template>
  <div v-if="!trace" class="ti-empty">
    <Sparkles class="ti-empty-icon" :size="20" />
    <span>选择左侧追踪记录查看触发输入、AI 步骤和发出结果</span>
  </div>

  <div v-else class="ti-root">
    <header class="ti-header">
      <div class="ti-col-tight">
        <div class="ti-row-wrap">
          <span class="ti-chat-name">{{ trace.chatTitle }}</span>
          <NTag
            :bordered="false"
            size="small"
            :type="outcomeTagType(trace.outcome.kind)"
          >
            {{ trace.outcome.label }}
          </NTag>
          <NTag
            v-if="trace.hasCacheWarning"
            :bordered="false"
            size="small"
            type="warning"
          >
            缓存告警
          </NTag>
        </div>
        <div class="ti-meta tabular">
          <span>{{ formatTime(trace.startedAt) }}</span>
          <span>·</span>
          <span>{{ trace.steps.length }} 次调用</span>
          <span>·</span>
          <span>{{ formatDurationHuman(trace.totalDurationMs) }}</span>
          <template v-if="trace.totalInputTokens > 0">
            <span>·</span>
            <span>
              {{ trace.totalInputTokens.toLocaleString() }} /
              {{ trace.totalOutputTokens.toLocaleString() }} tok
            </span>
            <span v-if="trace.totalCachedTokens > 0" class="ti-ok">
              (缓存
              {{
                formatPercent(trace.totalCachedTokens, trace.totalInputTokens)
              }})
            </span>
          </template>
        </div>
      </div>

      <NButton
        v-if="trace.chatKey && !hideJumpToChat"
        quaternary
        size="small"
        @click="router.push(routes.chat(trace.chatKey!))"
      >
        <template #icon>
          <ExternalLink :size="13" />
        </template>
        查看会话
      </NButton>
    </header>

    <section
      v-if="trace.failedJobs.length > 0 || trace.failedDeliveries.length > 0"
      class="ti-section"
    >
      <div class="ti-label">异常记录</div>

      <NAlert
        v-for="job in trace.failedJobs"
        :key="`fj-${job.id}`"
        :show-icon="false"
        type="error"
      >
        <div class="ti-fail-row">
          <div class="ti-col-tight">
            <div class="ti-row-wrap sub-note">
              <NTag :bordered="false" size="tiny" type="error">
                {{ job.label }}
              </NTag>
              <span class="mono ti-muted">任务 #{{ job.id }}</span>
              <span class="tabular ti-muted">尝试 {{ job.attempts }} 次</span>
              <span class="tabular ti-muted">
                {{ formatTime(job.updatedAt) }}
              </span>
            </div>
            <div v-if="job.summary" class="pre-wrap">{{ job.summary }}</div>
            <div class="mono sub-note pre-wrap">{{ job.lastError }}</div>
          </div>
          <NButton
            :loading="retryingJobId === job.id"
            secondary
            size="tiny"
            type="error"
            @click="retryJob(job.id)"
          >
            <template #icon>
              <RotateCcw :size="12" />
            </template>
            重试任务
          </NButton>
        </div>
      </NAlert>

      <NAlert
        v-for="del in trace.failedDeliveries"
        :key="`fd-${del.id}`"
        :show-icon="false"
        type="error"
      >
        <div class="ti-col-tight">
          <div class="ti-row-wrap sub-note">
            <NTag :bordered="false" size="tiny" type="error">
              投递 · {{ del.label }}
            </NTag>
            <span class="mono ti-muted">投递 #{{ del.id }}</span>
            <span class="tabular ti-muted">尝试 {{ del.attempts }} 次</span>
            <span class="tabular ti-muted">
              {{ formatTime(del.updatedAt) }}
            </span>
          </div>
          <div v-if="del.summary" class="pre-wrap">{{ del.summary }}</div>
          <div class="mono sub-note pre-wrap">{{ del.error }}</div>
        </div>
      </NAlert>
    </section>

    <section
      v-if="
        trace.quotedMessages.length > 0 ||
        trace.triggerMessages.length > 0 ||
        trace.instruction
      "
      class="ti-section"
    >
      <div class="ti-label">触发输入</div>

      <div
        v-for="q in trace.quotedMessages"
        :key="`q-${q.id}`"
        class="ti-quote"
      >
        <strong>引用</strong>
        <span>{{ q.senderName }}</span>
        <span class="ti-ellipsis">{{ q.text }}</span>
      </div>

      <div
        v-for="msg in trace.triggerMessages"
        :key="`t-${msg.id}`"
        class="ti-card"
      >
        <div class="ti-msg-head">
          <MessageSquare class="ti-muted" :size="13" />
          <strong>{{ msg.senderName }}</strong>
          <span class="mono ti-muted">#{{ msg.id }}</span>
          <span class="ti-muted tabular ml-auto">
            {{ formatClock(msg.sentAt) }}
          </span>
        </div>
        <div v-if="msg.text" class="ti-body pre-wrap">{{ msg.text }}</div>

        <div v-if="msg.assets.length > 0" class="ti-col">
          <div
            v-for="asset in msg.assets"
            :key="asset.id"
            class="ti-asset-item"
          >
            <NImage
              v-if="asset.kind === 'image' && asset.filePath"
              class="ti-thumb"
              height="64"
              object-fit="cover"
              :src="`/api/admin/assets/${asset.id}/raw`"
              width="64"
            />
            <div v-else class="ti-thumb-placeholder">
              <ImageIcon :size="16" />
            </div>
            <div class="ti-col-tight ti-flex-1">
              <div class="ti-row-wrap">
                <NTag
                  :bordered="false"
                  size="tiny"
                  :type="
                    asset.status === 'ready'
                      ? 'success'
                      : asset.status === 'failed'
                        ? 'error'
                        : 'warning'
                  "
                >
                  {{
                    asset.status === "ready"
                      ? "已识别"
                      : asset.status === "failed"
                        ? "识别失败"
                        : "处理中"
                  }}
                </NTag>
                <span class="mono ti-muted">附件 #{{ asset.id }}</span>
              </div>
              <div v-if="asset.error" class="sub-note ti-err">
                {{ asset.error }}
              </div>
              <div v-else-if="asset.transcript" class="sub-note pre-wrap">
                {{ asset.transcript }}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="trace.triggerMessages.length === 0 && trace.instruction"
        class="ti-card"
      >
        <div class="ti-msg-head"><strong>系统指令 / 定时触发</strong></div>
        <div class="ti-body pre-wrap">{{ trace.instruction }}</div>
      </div>

      <div v-if="trace.gateDecisions.length > 0" class="ti-col-tight">
        <div
          v-for="g in trace.gateDecisions"
          :key="g.id"
          class="ti-row-wrap sub-note"
        >
          <NTag
            :bordered="false"
            size="tiny"
            :type="gateActionMeta(g.action)?.type ?? 'default'"
          >
            {{ gateActionMeta(g.action, "分流：")?.label ?? g.action }}
          </NTag>
          <span class="tabular ti-muted">
            {{ Math.round(g.confidence * 100) }}%
          </span>
          <span class="muted">{{ g.reason }}</span>
        </div>
      </div>

      <div v-if="trace.replyMessages.length > 0" class="ti-col-tight">
        <div class="ti-label">发出回复</div>
        <div
          v-for="reply in trace.replyMessages"
          :key="`r-${reply.id}`"
          class="ti-card ti-reply"
        >
          <div class="ti-msg-head">
            <strong class="ti-accent">树莓娘</strong>
            <span class="ti-muted tabular ml-auto">
              {{ formatClock(reply.sentAt) }}
            </span>
          </div>
          <div class="ti-body pre-wrap">{{ reply.text }}</div>
        </div>
      </div>
    </section>

    <section class="ti-section">
      <div class="ti-label">AI 执行步骤（{{ renderedSteps.length }}）</div>

      <div v-if="renderedSteps.length === 0" class="sub-note muted">
        未触发大模型调用（规则直接拦截或附件下载阶段失败）。
      </div>

      <div v-else class="ti-timeline">
        <article
          v-for="(item, idx) in renderedSteps"
          :key="item.step.id"
          class="ti-step"
        >
          <div class="ti-rail">
            <span
              class="ti-dot"
              :class="
                item.step.status === 'error' || item.visionEmpty ? 'err' : 'ok'
              "
            />
            <span v-if="idx < renderedSteps.length - 1" class="ti-rail-line" />
          </div>

          <div class="ti-col ti-flex-1">
            <div class="ti-row-wrap">
              <NTag :bordered="false" size="small" :type="item.meta.type">
                {{ item.meta.label }}
              </NTag>
              <span class="mono sub-note muted">{{ item.step.model }}</span>
              <span class="ti-meta tabular ml-auto">
                <span>{{ formatDurationHuman(item.step.durationMs) }}</span>
                <span>·</span>
                <span>
                  {{ item.step.inputTokens.toLocaleString() }} /
                  {{ item.step.outputTokens.toLocaleString() }} tok
                </span>
                <span v-if="item.step.cachedInputTokens > 0" class="ti-ok">
                  缓存
                  {{
                    formatPercent(
                      item.step.cachedInputTokens,
                      item.step.inputTokens,
                    )
                  }}
                </span>
                <span>·</span>
                <span>{{ formatClock(item.step.createdAt) }}</span>
              </span>
            </div>

            <NAlert
              v-if="item.step.error"
              class="sub-note"
              :show-icon="false"
              type="error"
            >
              {{ item.step.error }}
            </NAlert>
            <NAlert
              v-else-if="item.visionEmpty"
              class="sub-note"
              :show-icon="false"
              type="warning"
            >
              消耗 {{ item.step.outputTokens }} 输出 Token
              但正文为空（常见于思考模型被 max_tokens 截断）
            </NAlert>
            <NAlert
              v-if="item.step.cacheWarning"
              class="sub-note"
              :show-icon="false"
              type="warning"
            >
              {{ item.step.cacheWarning }}
            </NAlert>

            <div v-if="item.step.toolCalls.length > 0" class="ti-col-tight">
              <div
                v-for="(tc, tIdx) in item.step.toolCalls"
                :key="`${item.step.id}-${tc.name}-${tIdx}`"
                class="ti-card"
              >
                <div class="ti-tool-head">
                  <Wrench class="ti-muted" :size="12" />
                  <span class="mono ti-tool-name">{{ tc.name }}</span>
                  <CheckCircle2
                    v-if="tc.ok !== false"
                    class="ti-ok"
                    :size="13"
                  />
                  <AlertCircle v-else class="ti-err" :size="13" />
                  <span
                    v-if="tc.durationMs !== undefined"
                    class="tabular ti-muted"
                  >
                    {{ formatDurationHuman(tc.durationMs) }}
                  </span>
                  <span class="mono ti-muted ti-ellipsis ti-flex-1">
                    {{ item.toolSummaries[tIdx] }}
                  </span>
                  <button
                    class="ti-inline-btn"
                    type="button"
                    @click="
                      toolResultOpen[`${item.step.id}-${tIdx}`] =
                        !toolResultOpen[`${item.step.id}-${tIdx}`]
                    "
                  >
                    <ChevronDown
                      v-if="toolResultOpen[`${item.step.id}-${tIdx}`]"
                      :size="13"
                    />
                    <ChevronRight v-else :size="13" />
                    详情
                  </button>
                </div>

                <div
                  v-if="toolResultOpen[`${item.step.id}-${tIdx}`]"
                  class="ti-col-tight mt-xs"
                >
                  <div class="ti-sublabel">参数</div>
                  <pre class="code-block">{{ formatToolArguments(tc) }}</pre>
                  <template v-if="tc.result">
                    <div class="ti-sublabel">返回</div>
                    <pre class="code-block">{{
                      prettyMaybeJson(tc.result)
                    }}</pre>
                  </template>
                </div>
              </div>
            </div>

            <template
              v-if="item.step.responseText && item.step.status === 'ok'"
            >
              <template v-if="item.dialogUnits">
                <div
                  v-if="item.dialogUnits.length === 0"
                  class="sub-note muted"
                >
                  决定静默（不向 QQ 发言）
                </div>
                <div v-else class="ti-col-tight">
                  <div
                    v-for="(unit, uIdx) in item.dialogUnits"
                    :key="uIdx"
                    class="ti-unit-row"
                  >
                    <NTag :bordered="false" size="tiny" :type="unit.tagType">
                      {{ unit.label }}
                    </NTag>
                    <span class="pre-wrap">{{ unit.summary }}</span>
                  </div>
                </div>
              </template>

              <div v-else-if="item.gateDecisions" class="ti-col-tight">
                <div
                  v-for="(d, dIdx) in item.gateDecisions"
                  :key="dIdx"
                  class="ti-unit-row"
                >
                  <NTag
                    :bordered="false"
                    size="tiny"
                    :type="gateActionMeta(d.action)?.type ?? 'default'"
                  >
                    {{ gateActionMeta(d.action)?.label ?? d.action }}
                  </NTag>
                  <span v-if="d.messageId" class="mono ti-muted">
                    #{{ d.messageId }}
                  </span>
                  <span
                    v-if="d.confidence !== undefined"
                    class="tabular ti-muted"
                  >
                    {{ Math.round(d.confidence * 100) }}%
                  </span>
                  <span class="pre-wrap">{{ d.reason }}</span>
                </div>
              </div>

              <div v-else-if="item.subagentBrief" class="ti-card pre-wrap">
                {{ item.subagentBrief }}
              </div>

              <div v-else class="ti-card pre-wrap">
                {{ item.plainResponse }}
              </div>
            </template>

            <div class="ti-row-wrap">
              <button
                class="ti-inline-btn"
                type="button"
                @click="
                  rawOpenByStep[item.step.id] = !rawOpenByStep[item.step.id]
                "
              >
                <Code2 :size="12" />
                {{
                  rawOpenByStep[item.step.id]
                    ? "收起原始报文"
                    : "原始请求 / 响应"
                }}
              </button>
              <button
                v-if="rawOpenByStep[item.step.id] && item.step.requestPreview"
                class="ti-inline-btn"
                type="button"
                @click="copyText(item.step.requestPreview, '原始请求')"
              >
                <Copy :size="12" />
                复制请求
              </button>
              <button
                v-if="rawOpenByStep[item.step.id] && item.step.responseText"
                class="ti-inline-btn"
                type="button"
                @click="copyText(item.step.responseText, '原始响应')"
              >
                <Copy :size="12" />
                复制响应
              </button>
            </div>

            <div v-if="rawOpenByStep[item.step.id]" class="ti-col">
              <div v-if="item.step.requestPreview">
                <div class="ti-sublabel">Request Preview</div>
                <pre class="code-block ti-raw">{{
                  item.step.requestPreview
                }}</pre>
              </div>
              <div v-if="item.step.responseText">
                <div class="ti-sublabel">Raw Response</div>
                <pre class="code-block ti-raw">{{
                  prettyMaybeJson(item.step.responseText)
                }}</pre>
              </div>
            </div>
          </div>
        </article>
      </div>
    </section>
  </div>
</template>

<style scoped>
.ti-empty {
  height: 100%;
  min-height: 280px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--berry-muted);
  padding: 24px;
  text-align: center;
}

.ti-empty-icon {
  opacity: 0.45;
}

.ti-root,
.ti-timeline {
  display: flex;
  flex-direction: column;
}

.ti-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.ti-col-tight {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.ti-flex-1 {
  flex: 1;
  min-width: 0;
}

.ti-row-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.ti-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--berry-border);
}

.ti-chat-name {
  font-size: 15px;
  font-weight: 600;
}

.ti-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--berry-muted);
}

.ti-ok {
  color: var(--berry-success);
  font-weight: 500;
}

.ti-err {
  color: var(--berry-error);
}

.ti-accent {
  color: var(--berry-accent);
}

.ti-muted {
  font-size: 11px;
  color: var(--berry-muted);
}

.ti-ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ti-section {
  padding: 14px 18px;
  border-bottom: 1px solid var(--berry-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ti-section:last-child {
  border-bottom: none;
}

.ti-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--berry-muted);
}

.ti-sublabel {
  font-size: 11px;
  font-weight: 600;
  color: var(--berry-muted);
  margin-bottom: 4px;
}

.ti-fail-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.ti-quote {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 6px 10px;
  border-left: 2px solid var(--berry-border);
  background: var(--berry-inset);
  border-radius: 0 4px 4px 0;
  font-size: 12px;
  color: var(--berry-muted);
}

.ti-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 11px;
  border-radius: 6px;
  background: var(--berry-inset);
  border: 1px solid var(--berry-border);
  line-height: 1.55;
}

.ti-reply {
  border-color: var(--berry-accent-border);
  background: var(--berry-accent-soft);
}

.ti-msg-head,
.ti-tool-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  min-width: 0;
}

.ti-body {
  font-size: 13px;
}

.ti-asset-item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 8px;
  border-radius: 6px;
  background: var(--berry-surface);
  border: 1px solid var(--berry-border);
}

.ti-thumb {
  border-radius: 4px;
  flex-shrink: 0;
  overflow: hidden;
}

.ti-thumb-placeholder {
  width: 44px;
  height: 44px;
  border-radius: 4px;
  background: var(--berry-inset);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--berry-muted);
  flex-shrink: 0;
}

.ti-step {
  display: flex;
  gap: 12px;
  padding-bottom: 16px;
}

.ti-step:last-child {
  padding-bottom: 0;
}

.ti-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 12px;
  flex-shrink: 0;
  padding-top: 6px;
}

.ti-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.ti-dot.ok {
  background: var(--berry-success);
}

.ti-dot.err {
  background: var(--berry-error);
}

.ti-rail-line {
  width: 1px;
  flex: 1;
  margin-top: 4px;
  background: var(--berry-border);
}

.ti-tool-name {
  font-weight: 600;
  flex-shrink: 0;
}

.ti-unit-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  line-height: 1.5;
}

.ti-inline-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--berry-muted);
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}

.ti-inline-btn:hover {
  background: var(--berry-inset);
  color: inherit;
}

.ti-raw {
  max-height: 300px;
  overflow: auto;
  font-size: 11px;
}
</style>
