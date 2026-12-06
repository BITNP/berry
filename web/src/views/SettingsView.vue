<script setup lang="ts">
import { ExternalLink, RefreshCw, Save } from "@lucide/vue";
import {
  NButton,
  NCard,
  NCollapse,
  NCollapseItem,
  NDescriptions,
  NDescriptionsItem,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpace,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { computed, onMounted, ref, watch } from "vue";

import { apiFetch } from "../api/client.ts";
import type {
  McpServerFormRow,
  McpStatusRow,
  McpToolRow,
} from "../components/settings/McpSettingsPane.vue";
import McpSettingsPane from "../components/settings/McpSettingsPane.vue";
import type {
  SettingFieldDef,
  SettingToggleDef,
} from "../components/settings/SettingsFields.vue";
import SettingsFields from "../components/settings/SettingsFields.vue";
import type {
  StoragePolicyForm,
  StorageSummary,
} from "../components/settings/StorageMaintenancePane.vue";
import StorageMaintenancePane from "../components/settings/StorageMaintenancePane.vue";
import { refreshShellStatus } from "../composables/useShellStatus.ts";
import { useQuerySync } from "../composables/useUrlQuery.ts";
import { WEEKDAY_OPTIONS } from "../utils/format.ts";

type ThinkingEffort = "none" | "low" | "medium" | "high";

interface ThinkingTaskOption {
  key: string;
  label: string;
  supportsThinking: boolean;
  defaultThinking: ThinkingEffort;
  defaultMaxOutputTokens: number;
}

interface RuntimeSettingsView {
  bot: Record<string, unknown>;
  mainModel: Record<string, unknown> & {
    taskThinkingEffort: Record<string, ThinkingEffort>;
    taskMaxOutputTokens: Record<string, number>;
  };
  gateModel: Record<string, unknown>;
  policy: Record<string, unknown> & {
    adminQQs: string[];
    allowedGroups: string[];
  };
  guildAutomation: Record<string, unknown> & {
    enabled: boolean;
    weeklySchedule: { kind: "weekly"; weekdays: string[]; time: string } | null;
  };
  bunko: Record<string, unknown>;
  groupDigest: Record<string, unknown> & {
    enabled: boolean;
    groups: string[];
  };
  mcpServers: McpServerFormRow[];
  media: Record<string, unknown> & {
    autoAnalyzeImages: boolean;
    autoTranscribeAudio: boolean;
  };
  social: Record<string, unknown> & {
    styleDistillEnabled: boolean;
    jargonLearnEnabled: boolean;
    impressionUpdateEnabled: boolean;
    stickerCollectEnabled: boolean;
  };
  storage: StoragePolicyForm;
}

interface EnvSummaryView {
  gatewayUrl: string;
  gatewayAccount: string;
  oidcIssuer: string;
  guildApiUrl: string;
  guildPublicUrl: string;
  guildConfigured: boolean;
  guildStreamConnected: boolean;
  bunkoPublicUrl: string;
  bunkoConfigured: boolean;
}

const VALID_TABS = new Set([
  "bot",
  "digest",
  "guild",
  "mcp",
  "media",
  "models",
  "policy",
  "social",
  "storage",
]);

const THINKING_OPTIONS: { label: string; value: ThinkingEffort }[] = [
  { label: "关闭", value: "none" },
  { label: "低", value: "low" },
  { label: "中", value: "medium" },
  { label: "高", value: "high" },
];
const THINKING_LABELS: Record<ThinkingEffort, string> = {
  none: "关闭",
  low: "低",
  medium: "中",
  high: "高",
};

const BOT_IDENTITY_FIELDS: SettingFieldDef[] = [
  {
    key: "botQQ",
    label: "机器人 QQ 号",
    kind: "text",
    placeholder: "纯数字 QQ 号",
  },
  { key: "timezone", label: "时区", kind: "text" },
  {
    key: "replyPaceMinMs",
    label: "多气泡最小间隔（毫秒，0 关闭）",
    kind: "number",
    min: 0,
    max: 5000,
    step: 100,
  },
  {
    key: "replyPaceMaxMs",
    label: "多气泡最大间隔（毫秒）",
    kind: "number",
    min: 0,
    max: 8000,
    step: 100,
  },
];
const BOT_TOGGLES: SettingToggleDef[] = [
  {
    key: "paused",
    label: "暂停被动应答",
    desc: "暂停群聊及私聊自动回复，仍保留后台消息采集",
  },
];
const BOT_PERSONA_FIELDS: SettingFieldDef[] = [
  { key: "names", label: "触发别名", kind: "tags", fullWidth: true },
  {
    key: "personaPrompt",
    label: "人设指令",
    kind: "textarea",
    rows: 6,
    fullWidth: true,
  },
  {
    key: "appearance",
    label: "形象设定（同步注入主对话及识图）",
    kind: "textarea",
    rows: 3,
    fullWidth: true,
  },
];

const MAIN_MODEL_FIELDS: SettingFieldDef[] = [
  { key: "baseURL", label: "API Base URL", kind: "text" },
  { key: "apiKey", label: "API Key", kind: "password" },
  { key: "model", label: "模型名", kind: "text" },
  {
    key: "thinkingEffort",
    label: "默认思考强度",
    kind: "select",
    options: THINKING_OPTIONS,
  },
  {
    key: "contextTokens",
    label: "上下文窗口（Tokens）",
    kind: "number",
    min: 8192,
    step: 4096,
  },
  {
    key: "maxOutputTokens",
    label: "单轮最大输出（Tokens）",
    kind: "number",
    min: 256,
    step: 512,
  },
  {
    key: "temperature",
    label: "温度",
    kind: "number",
    min: 0,
    max: 2,
    step: 0.1,
  },
  {
    key: "timeoutMs",
    label: "超时时间（毫秒）",
    kind: "number",
    min: 1000,
    step: 5000,
  },
];

const GATE_MODEL_FIELDS: SettingFieldDef[] = [
  { key: "baseURL", label: "API Base URL", kind: "text" },
  { key: "apiKey", label: "API Key", kind: "password" },
  { key: "model", label: "模型名", kind: "text" },
  {
    key: "minConfidence",
    label: "最低放行置信度",
    kind: "number",
    min: 0,
    max: 1,
    step: 0.05,
  },
  {
    key: "batchWindowMs",
    label: "微批合并窗口（毫秒）",
    kind: "number",
    min: 100,
    max: 10_000,
    step: 100,
  },
  {
    key: "contextMessages",
    label: "上下文消息条数",
    kind: "number",
    min: 0,
    max: 40,
  },
  {
    key: "timeoutMs",
    label: "超时时间（毫秒）",
    kind: "number",
    min: 1000,
    step: 1000,
  },
  {
    key: "cooldownWindowMinutes",
    label: "主动插话冷却窗口（分钟）",
    kind: "number",
    min: 1,
    max: 60,
  },
  {
    key: "proactiveSoftLimit",
    label: "主动插话软阈值（0 关闭）",
    kind: "number",
    min: 0,
    max: 50,
  },
  {
    key: "cooldownMinConfidence",
    label: "冷却期最低置信度",
    kind: "number",
    min: 0,
    max: 1,
    step: 0.05,
  },
];
const GATE_TOGGLES: SettingToggleDef[] = [
  {
    key: "failClosed",
    label: "异常时 Fail-Closed",
    desc: "分流报错时默认忽略而非放行",
  },
];

const VISION_FIELDS: SettingFieldDef[] = [
  {
    key: "visionBaseURL",
    label: "视觉模型 Base URL（留空沿用主模型）",
    kind: "text",
  },
  {
    key: "visionApiKey",
    label: "视觉模型 API Key（留空沿用主模型）",
    kind: "password",
  },
  {
    key: "visionModel",
    label: "视觉模型名称",
    kind: "text",
    placeholder: "留空沿用主模型",
  },
];
const VISION_TOGGLES: SettingToggleDef[] = [
  { key: "expandForwards", label: "自动展开合并转发消息" },
];
const AUDIO_FIELDS: SettingFieldDef[] = [
  { key: "audioBaseURL", label: "语音转写 Base URL", kind: "text" },
  { key: "audioApiKey", label: "语音转写 API Key", kind: "password" },
  { key: "audioModel", label: "Whisper 模型名称", kind: "text" },
];

const POLICY_FIELDS: SettingFieldDef[] = [
  {
    key: "privateAccessMode",
    label: "私聊响应范围",
    kind: "select",
    options: [
      { label: "所有私聊", value: "all" },
      { label: "仅管理员及网协在籍成员", value: "members_and_admins" },
      { label: "仅管理员及管理层", value: "admins_only" },
    ],
  },
  {
    key: "groupDefaultMode",
    label: "新群聊默认模式",
    kind: "select",
    options: [
      { label: "仅提及", value: "mention_only" },
      { label: "智能观察", value: "smart_observe" },
      { label: "关闭", value: "off" },
    ],
  },
];
const POLICY_TOGGLES: SettingToggleDef[] = [
  { key: "privateDefaultEnabled", label: "新私聊默认启用" },
  {
    key: "adminBypassGate",
    label: "管理员直连跳过小模型",
    desc: "管理员 @ / 引用 / 私聊消息直接进入主对话",
  },
];
const POLICY_ALLOWLIST_FIELDS: SettingFieldDef[] = [
  { key: "adminQQs", label: "管理员 QQ 列表", kind: "tags", fullWidth: true },
  {
    key: "allowedGroups",
    label: "允许群聊白名单（留空不限制）",
    kind: "tags",
    fullWidth: true,
  },
];

const BUNKO_FIELDS: SettingFieldDef[] = [
  {
    key: "autoRecordFolderId",
    label: "自动记录默认目录",
    kind: "bunkoFolder",
    fullWidth: true,
  },
];
const DIGEST_FIELDS: SettingFieldDef[] = [
  { key: "intervalMinutes", label: "巡检间隔（分钟）", kind: "number", min: 5 },
  { key: "minMessages", label: "最少新增消息数", kind: "number", min: 1 },
  { key: "folderId", label: "目标目录", kind: "bunkoFolder" },
  { key: "groups", label: "纳入摘要的群号列表", kind: "tags", fullWidth: true },
  {
    key: "prompt",
    label: "摘要整理提示词",
    kind: "textarea",
    rows: 3,
    fullWidth: true,
  },
];

const GUILD_FIELDS: SettingFieldDef[] = [
  { key: "pollSeconds", label: "巡检周期（秒）", kind: "number", min: 10 },
  {
    key: "dueAdvanceHours",
    label: "临期提前小时数",
    kind: "number",
    min: 0.5,
    step: 1,
  },
  { key: "weeklyFolderId", label: "周报归档目录", kind: "bunkoFolder" },
];
const GUILD_TOGGLES: SettingToggleDef[] = [
  { key: "dueReminderEnabled", label: "临期提醒" },
  { key: "assignmentsEnabled", label: "新指派私信提醒" },
  { key: "weeklyReportEnabled", label: "每周公会周报" },
];

const SOCIAL_CARDS: {
  title: string;
  toggleKey: keyof RuntimeSettingsView["social"];
  fields: SettingFieldDef[];
  toggles?: SettingToggleDef[];
}[] = [
  {
    title: "分群表达风格提炼",
    toggleKey: "styleDistillEnabled",
    fields: [
      {
        key: "styleDistillIntervalHours",
        label: "提炼周期（小时）",
        kind: "number",
        min: 1,
        max: 168,
      },
      {
        key: "styleDistillMinMessages",
        label: "最少新增消息数",
        kind: "number",
        min: 10,
        max: 500,
      },
    ],
  },
  {
    title: "群内黑话词典提炼",
    toggleKey: "jargonLearnEnabled",
    fields: [
      {
        key: "jargonIntervalHours",
        label: "提炼周期（小时）",
        kind: "number",
        min: 1,
        max: 168,
      },
      {
        key: "jargonMinMessages",
        label: "最少新增消息数",
        kind: "number",
        min: 10,
        max: 500,
      },
    ],
    toggles: [
      {
        key: "jargonAutoApprove",
        label: "自动审核通过",
        desc: "关闭后新提炼黑话进入待审核",
      },
    ],
  },
  {
    title: "成员轻量印象卡",
    toggleKey: "impressionUpdateEnabled",
    fields: [
      {
        key: "impressionIntervalHours",
        label: "更新周期（小时）",
        kind: "number",
        min: 1,
        max: 168,
      },
      {
        key: "impressionMinMessages",
        label: "最少发言条数",
        kind: "number",
        min: 3,
        max: 200,
      },
    ],
  },
  {
    title: "表情包库自动收集",
    toggleKey: "stickerCollectEnabled",
    fields: [
      {
        key: "stickerMaxCount",
        label: "自动收集上限（张）",
        kind: "number",
        min: 10,
        max: 2000,
      },
    ],
    toggles: [
      {
        key: "stickerAutoApprove",
        label: "自动审核通过",
        desc: "关闭后需人工审核上架",
      },
    ],
  },
];

const { route, replaceQuery } = useQuerySync();
const message = useMessage();

const loading = ref(false);
const saving = ref(false);
const activeTab = ref(
  typeof route.query.tab === "string" && VALID_TABS.has(route.query.tab)
    ? route.query.tab
    : "bot",
);
const settings = ref<RuntimeSettingsView | null>(null);
const thinkingTasks = ref<ThinkingTaskOption[]>([]);
const envSummary = ref<EnvSummaryView | null>(null);
const bunkoFolders = ref<{ id: string; path: string; isPrivate: boolean }[]>(
  [],
);
const bunkoLoaded = ref(false);
const mcpStatuses = ref<McpStatusRow[]>([]);
const mcpTools = ref<McpToolRow[]>([]);
const mcpLoaded = ref(false);
const storage = ref<StorageSummary | null>(null);
const triggeringGuild = ref<"due" | "assignments" | "weekly" | null>(null);

const customWeeklyEnabled = ref(false);
const weeklyDays = ref<string[]>(["sun"]);
const weeklyTime = ref("20:00");

const bunkoFolderOptions = computed(() => [
  { label: "工作区根目录（默认）", value: "" },
  ...bunkoFolders.value.map((f) => ({
    label: f.isPrivate ? `${f.path}（私密）` : f.path,
    value: f.id,
  })),
]);

const taskOverrideCount = computed(
  () =>
    Object.keys(settings.value?.mainModel.taskThinkingEffort ?? {}).length +
    Object.keys(settings.value?.mainModel.taskMaxOutputTokens ?? {}).length,
);

async function loadStorage() {
  try {
    storage.value = await apiFetch<StorageSummary>("/api/admin/storage");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载存储信息失败");
  }
}

async function loadMcp() {
  try {
    const res = await apiFetch<{
      statuses: McpStatusRow[];
      tools: McpToolRow[];
    }>("/api/admin/mcp");

    mcpStatuses.value = res.statuses;
    mcpTools.value = res.tools;
    mcpLoaded.value = true;
  } catch {
    // Non-critical.
  }
}

async function loadBunkoFolders() {
  if (bunkoLoaded.value) {
    return;
  }

  bunkoLoaded.value = true;

  try {
    bunkoFolders.value = (
      await apiFetch<{
        folders: { id: string; path: string; isPrivate: boolean }[];
      }>("/api/admin/bunko/folders")
    ).folders;
  } catch {
    // Non-critical.
  }
}

function loadTabExtras(tab: string) {
  if (tab === "storage") {
    void loadStorage();
  } else if (tab === "mcp" && !mcpLoaded.value) {
    void loadMcp();
  } else if (tab === "digest" || tab === "guild") {
    void loadBunkoFolders();
  }
}

async function loadSettings() {
  loading.value = true;

  try {
    const res = await apiFetch<{
      settings: RuntimeSettingsView;
      thinkingTasks: ThinkingTaskOption[];
      envSummary: EnvSummaryView;
    }>("/api/admin/settings");

    settings.value = res.settings;
    thinkingTasks.value = res.thinkingTasks;
    envSummary.value = res.envSummary;

    const ws = res.settings.guildAutomation.weeklySchedule;

    customWeeklyEnabled.value = ws?.kind === "weekly";
    weeklyDays.value = ws?.kind === "weekly" ? [...ws.weekdays] : ["sun"];
    weeklyTime.value = ws?.kind === "weekly" ? ws.time : "20:00";
    loadTabExtras(activeTab.value);
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载设置失败");
  } finally {
    loading.value = false;
  }
}

function setTaskOverride<T>(
  map: Record<string, T>,
  key: string,
  val: T | null,
): Record<string, T> {
  const next = { ...map };

  if (val === null) {
    delete next[key];
  } else {
    next[key] = val;
  }

  return next;
}

async function triggerGuildTask(task: "due" | "assignments" | "weekly") {
  const labels = {
    due: "到期提醒",
    assignments: "新指派通知",
    weekly: "生成周报",
  };

  triggeringGuild.value = task;

  try {
    const res = await apiFetch<{ alreadyActive: boolean; jobId: number }>(
      `/api/admin/guild/trigger/${task}`,
      { method: "POST" },
    );

    message[res.alreadyActive ? "info" : "success"](
      res.alreadyActive
        ? `「${labels[task]}」已在运行（任务 #${res.jobId}）`
        : `已入队「${labels[task]}」（任务 #${res.jobId}）`,
    );
  } catch (err) {
    message.error(err instanceof Error ? err.message : "触发公会任务失败");
  } finally {
    triggeringGuild.value = null;
  }
}

async function handleSave() {
  const s = settings.value;

  if (!s) {
    return;
  }

  for (const [label, list] of [
    ["管理员 QQ", s.policy.adminQQs],
    ["白名单群号", s.policy.allowedGroups],
    ["摘要监听群号", s.groupDigest.groups],
  ] as const) {
    const bad = list.find((v) => !/^\d+$/.test(v));

    if (bad) {
      message.warning(`${label}「${bad}」必须为纯数字`);

      return;
    }
  }

  if (customWeeklyEnabled.value && weeklyDays.value.length === 0) {
    message.warning("启用自定义周报周期时请至少选择一个星期");

    return;
  }

  saving.value = true;

  try {
    await apiFetch("/api/admin/settings", {
      method: "PUT",
      body: JSON.stringify({
        ...s,
        guildAutomation: {
          ...s.guildAutomation,
          weeklySchedule: customWeeklyEnabled.value
            ? {
                kind: "weekly",
                weekdays: [...weeklyDays.value],
                time: weeklyTime.value.trim() || "20:00",
              }
            : null,
        },
      }),
    });
    mcpLoaded.value = false;
    await Promise.all([loadSettings(), refreshShellStatus()]);
    message.success("设置已保存并生效");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "保存失败");
  } finally {
    saving.value = false;
  }
}

watch(activeTab, (tab) => {
  replaceQuery({ tab: tab === "bot" ? undefined : tab });
  loadTabExtras(tab);
});

watch(
  () => route.query.tab,
  (tab) => {
    activeTab.value =
      typeof tab === "string" && VALID_TABS.has(tab) ? tab : "bot";
  },
);

onMounted(() => {
  void loadSettings();
});
</script>

<template>
  <div class="settings-page">
    <div class="page-bar">
      <h1 class="page-title">系统设置</h1>
      <NSpace :size="8">
        <NButton :loading size="small" @click="loadSettings">
          <template #icon>
            <RefreshCw :size="14" />
          </template>
          重新加载
        </NButton>
        <NButton
          :disabled="!settings"
          :loading="saving"
          size="small"
          type="primary"
          @click="handleSave"
        >
          <template #icon>
            <Save :size="14" />
          </template>
          保存设置
        </NButton>
      </NSpace>
    </div>

    <NTabs
      v-if="settings"
      v-model:value="activeTab"
      class="settings-tabs"
      type="line"
    >
      <NTabPane name="bot" tab="基本信息">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard size="small" title="身份及应答节奏">
            <SettingsFields
              v-model:model="settings.bot"
              :fields="BOT_IDENTITY_FIELDS"
              :toggles="BOT_TOGGLES"
            />
          </NCard>

          <NCard size="small" title="人设及触发称呼">
            <SettingsFields
              v-model:model="settings.bot"
              :fields="BOT_PERSONA_FIELDS"
            />
          </NCard>

          <NCard v-if="envSummary" size="small">
            <NCollapse>
              <NCollapseItem name="env" title="环境变量摘要（只读）">
                <NDescriptions
                  bordered
                  :column="2"
                  label-placement="left"
                  size="small"
                >
                  <NDescriptionsItem label="Message Gateway">
                    <span class="mono">
                      {{ envSummary.gatewayUrl || "未设置" }}
                    </span>
                  </NDescriptionsItem>
                  <NDescriptionsItem label="网关账号">
                    <span class="mono">
                      {{ envSummary.gatewayAccount || "默认" }}
                    </span>
                  </NDescriptionsItem>
                  <NDescriptionsItem label="公会内部地址">
                    <span class="mono">
                      {{ envSummary.guildApiUrl || "未设置" }}
                    </span>
                  </NDescriptionsItem>
                  <NDescriptionsItem label="OIDC 发行方">
                    <span class="mono">
                      {{ envSummary.oidcIssuer || "未设置" }}
                    </span>
                  </NDescriptionsItem>
                </NDescriptions>
              </NCollapseItem>
            </NCollapse>
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="models" tab="模型参数">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard size="small" title="主对话模型">
            <SettingsFields
              v-model:model="settings.mainModel"
              :fields="MAIN_MODEL_FIELDS"
            />
          </NCard>

          <NCard size="small" title="分流小模型">
            <SettingsFields
              v-model:model="settings.gateModel"
              :fields="GATE_MODEL_FIELDS"
              :toggles="GATE_TOGGLES"
            />
          </NCard>

          <NCard
            v-if="thinkingTasks.length > 0"
            size="small"
            title="按任务覆盖参数"
          >
            <template #header-extra>
              <NSpace align="center" :size="8">
                <NTag v-if="taskOverrideCount > 0" size="small" type="info">
                  已覆盖 {{ taskOverrideCount }} 项
                </NTag>
                <NText v-else class="sub-note" depth="3">全部默认</NText>
                <NButton
                  v-if="taskOverrideCount > 0"
                  quaternary
                  size="tiny"
                  @click="
                    settings.mainModel.taskThinkingEffort = {};
                    settings.mainModel.taskMaxOutputTokens = {};
                  "
                >
                  全部恢复默认
                </NButton>
              </NSpace>
            </template>
            <div class="task-head">
              <span>任务</span>
              <span>思考强度</span>
              <span>最大输出（Tokens）</span>
            </div>
            <div v-for="task in thinkingTasks" :key="task.key" class="task-row">
              <div class="task-name">
                <span>{{ task.label }}</span>
                <span class="mono sub-note muted">{{ task.key }}</span>
              </div>
              <NSelect
                v-if="task.supportsThinking"
                class="w-sm"
                clearable
                :options="THINKING_OPTIONS"
                :placeholder="`默认 (${THINKING_LABELS[task.defaultThinking]})`"
                size="small"
                :value="settings.mainModel.taskThinkingEffort[task.key] ?? null"
                @update:value="
                  (v: ThinkingEffort | null) => {
                    settings!.mainModel.taskThinkingEffort = setTaskOverride(
                      settings!.mainModel.taskThinkingEffort,
                      task.key,
                      v,
                    );
                  }
                "
              />
              <NText v-else class="sub-note" depth="3">—</NText>
              <NInputNumber
                class="w-md"
                clearable
                :max="65536"
                :min="64"
                :placeholder="`默认 (${task.defaultMaxOutputTokens})`"
                :show-button="false"
                size="small"
                :step="256"
                :value="
                  settings.mainModel.taskMaxOutputTokens[task.key] ?? null
                "
                @update:value="
                  (v: number | null) => {
                    settings!.mainModel.taskMaxOutputTokens = setTaskOverride(
                      settings!.mainModel.taskMaxOutputTokens,
                      task.key,
                      typeof v === 'number' && Number.isFinite(v)
                        ? Math.round(v)
                        : null,
                    );
                  }
                "
              />
            </div>
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="media" tab="多模态识别">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard size="small" title="图片识别">
            <template #header-extra>
              <NSpace align="center" :size="8">
                <NText class="sub-note" depth="3">入站自动识图</NText>
                <NSwitch v-model:value="settings.media.autoAnalyzeImages" />
              </NSpace>
            </template>
            <SettingsFields
              v-model:model="settings.media"
              :fields="VISION_FIELDS"
              :toggles="VISION_TOGGLES"
            />
          </NCard>

          <NCard size="small" title="语音转写">
            <template #header-extra>
              <NSpace align="center" :size="8">
                <NText class="sub-note" depth="3">自动转写语音</NText>
                <NSwitch v-model:value="settings.media.autoTranscribeAudio" />
              </NSpace>
            </template>
            <SettingsFields
              v-model:model="settings.media"
              :fields="AUDIO_FIELDS"
            />
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="policy" tab="门控策略">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard size="small" title="默认接入策略">
            <SettingsFields
              v-model:model="settings.policy"
              :fields="POLICY_FIELDS"
              :toggles="POLICY_TOGGLES"
            />
          </NCard>
          <NCard size="small" title="权限白名单">
            <SettingsFields
              v-model:model="settings.policy"
              :fields="POLICY_ALLOWLIST_FIELDS"
            />
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="digest" tab="文库摘要">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard size="small" title="Bunko 云文档">
            <template #header-extra>
              <NSpace align="center" :size="8">
                <NTag
                  size="small"
                  :type="envSummary?.bunkoConfigured ? 'success' : 'default'"
                >
                  {{ envSummary?.bunkoConfigured ? "已接入" : "未配置" }}
                </NTag>
                <NButton
                  v-if="envSummary?.bunkoPublicUrl"
                  :href="envSummary.bunkoPublicUrl"
                  rel="noopener noreferrer"
                  size="tiny"
                  tag="a"
                  target="_blank"
                >
                  <template #icon>
                    <ExternalLink :size="12" />
                  </template>
                  打开云文档
                </NButton>
              </NSpace>
            </template>
            <SettingsFields
              v-model:model="settings.bunko"
              :bunko-folder-options
              :fields="BUNKO_FIELDS"
            />
          </NCard>

          <NCard size="small" title="群聊讨论摘要">
            <template #header-extra>
              <NSpace align="center" :size="8">
                <NText class="sub-note" depth="3">定期生成</NText>
                <NSwitch v-model:value="settings.groupDigest.enabled" />
              </NSpace>
            </template>
            <SettingsFields
              v-model:model="settings.groupDigest"
              :bunko-folder-options
              :cols="3"
              :fields="DIGEST_FIELDS"
            />
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="guild" tab="公会联动">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard v-if="envSummary" size="small" title="连接状态及手动触发">
            <template #header-extra>
              <NButton
                v-if="envSummary.guildPublicUrl"
                :href="envSummary.guildPublicUrl"
                rel="noopener noreferrer"
                size="tiny"
                tag="a"
                target="_blank"
              >
                <template #icon>
                  <ExternalLink :size="12" />
                </template>
                打开公会看板
              </NButton>
            </template>
            <div class="guild-bar">
              <NSpace :size="8">
                <NTag
                  size="small"
                  :type="envSummary.guildConfigured ? 'success' : 'default'"
                >
                  公会接口：{{
                    envSummary.guildConfigured ? "已就绪" : "未配置"
                  }}
                </NTag>
                <NTag
                  size="small"
                  :type="
                    envSummary.guildStreamConnected ? 'success' : 'default'
                  "
                >
                  事件流：{{
                    envSummary.guildStreamConnected ? "已连接" : "未连接"
                  }}
                </NTag>
              </NSpace>
              <NSpace :size="8" wrap>
                <NButton
                  v-for="[key, label, needBunko] in [
                    ['due', '触发到期提醒', false],
                    ['assignments', '触发新指派通知', false],
                    ['weekly', '生成本周周报', true],
                  ] as const"
                  :key
                  :disabled="
                    !envSummary.guildConfigured ||
                    (needBunko && !envSummary.bunkoConfigured)
                  "
                  :loading="triggeringGuild === key"
                  size="small"
                  @click="triggerGuildTask(key)"
                >
                  {{ label }}
                </NButton>
              </NSpace>
            </div>
          </NCard>

          <NCard size="small" title="自动巡检规则">
            <template #header-extra>
              <NSpace align="center" :size="8">
                <NText class="sub-note" depth="3">开启自动巡检</NText>
                <NSwitch v-model:value="settings.guildAutomation.enabled" />
              </NSpace>
            </template>
            <SettingsFields
              v-model:model="settings.guildAutomation"
              :bunko-folder-options
              :cols="3"
              :fields="GUILD_FIELDS"
              :toggles="GUILD_TOGGLES"
            />
            <div class="custom-weekly-row">
              <span>自定义周报触发时刻</span>
              <NSwitch v-model:value="customWeeklyEnabled" />
            </div>
            <div v-if="customWeeklyEnabled" class="form-grid-2 mt-md">
              <NFormItem label="每周触发日" :show-feedback="false">
                <NSelect
                  v-model:value="weeklyDays"
                  multiple
                  :options="WEEKDAY_OPTIONS"
                />
              </NFormItem>
              <NFormItem label="触发时刻（HH:mm）" :show-feedback="false">
                <NInput v-model:value="weeklyTime" placeholder="20:00" />
              </NFormItem>
            </div>
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="social" tab="拟人互动">
        <NForm class="stack-md" label-placement="top" size="small">
          <NCard
            v-for="card in SOCIAL_CARDS"
            :key="card.title"
            size="small"
            :title="card.title"
          >
            <template #header-extra>
              <NSwitch
                :value="Boolean(settings.social[card.toggleKey])"
                @update:value="(v) => (settings!.social[card.toggleKey] = v)"
              />
            </template>
            <SettingsFields
              v-model:model="settings.social"
              :fields="card.fields"
              :toggles="card.toggles"
            />
          </NCard>
        </NForm>
      </NTabPane>

      <NTabPane name="mcp" tab="MCP 服务">
        <McpSettingsPane
          v-model:servers="settings.mcpServers"
          :statuses="mcpStatuses"
          :tools="mcpTools"
        />
      </NTabPane>

      <NTabPane name="storage" tab="存储维护">
        <StorageMaintenancePane
          v-model:policy="settings.storage"
          :storage
          @purged="loadStorage"
        />
      </NTabPane>
    </NTabs>
  </div>
</template>

<style scoped>
.settings-page {
  max-width: 1040px;
  margin: 0 auto;
}

.settings-tabs :deep(.n-tabs-pane-wrapper) {
  padding-top: 14px;
}

.guild-bar,
.custom-weekly-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.custom-weekly-row {
  padding-top: 10px;
  border-top: 1px solid var(--berry-border);
}

.task-head,
.task-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 135px 185px;
  align-items: center;
  gap: 12px;
  padding: 7px 4px;
  border-bottom: 1px solid var(--berry-border);
}

.task-head {
  padding-top: 0;
  font-size: 12px;
  color: var(--berry-muted);
}

.task-row:last-child {
  border-bottom: none;
}

.task-name {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
}

@media (max-width: 780px) {
  .task-head {
    display: none;
  }

  .task-row {
    grid-template-columns: 1fr;
    gap: 6px;
  }
}
</style>
