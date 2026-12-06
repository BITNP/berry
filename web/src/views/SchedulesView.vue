<script setup lang="ts">
import { Play, Plus, RefreshCw } from "@lucide/vue";
import type { DataTableColumns } from "naive-ui";
import {
  NButton,
  NCard,
  NDataTable,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NModal,
  NSelect,
  NSpace,
  NSwitch,
  NTag,
  useMessage,
} from "naive-ui";
import { computed, h, onMounted, ref } from "vue";

import { apiFetch } from "../api/client.ts";
import { useChatOptions } from "../composables/useChatOptions.ts";
import { useLiveRefresh } from "../composables/useEventStream.ts";
import type { ScheduleSpecView } from "../utils/format.ts";
import {
  WEEKDAY_OPTIONS,
  formatScheduleLabel,
  formatTime,
} from "../utils/format.ts";
import {
  renderDeleteButton,
  renderEditButton,
  renderRowActions,
} from "../utils/table.ts";

interface ScheduleRow {
  id: string;
  title: string;
  chatKey: string;
  kind: "group" | "private" | "";
  chatId: string;
  content: string;
  schedule: ScheduleSpecView;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
}

const DAY_OF_MONTH_OPTIONS = Array.from({ length: 31 }, (_, i) => ({
  label: `${i + 1} 日`,
  value: i + 1,
}));

const SPEC_KIND_OPTIONS = [
  { label: "单次执行", value: "once" },
  { label: "固定间隔", value: "interval" },
  { label: "每天", value: "daily" },
  { label: "每周", value: "weekly" },
  { label: "每月", value: "monthly" },
  { label: "每年", value: "yearly" },
];

const message = useMessage();
const { chats, chatOptions, chatTitle } = useChatOptions();

const loading = ref(false);
const saving = ref(false);
const items = ref<ScheduleRow[]>([]);
const runningId = ref<string | null>(null);
const modalOpen = ref(false);
const editingId = ref<string | null>(null);

const defaultForm = () => ({
  title: "",
  kind: "group",
  chatId: chats.value[0]?.chatId ?? "",
  content: "",
  enabled: true,
  specKind: "daily" as ScheduleSpecView["kind"],
  onceAt: new Date(Date.now() + 3_600_000).toISOString().slice(0, 19),
  everyDays: 0,
  everyHours: 0,
  everyMinutes: 30,
  everySeconds: 0,
  time: "09:30",
  weekdays: ["mon"] as string[],
  daysOfMonth: [1] as number[],
  month: 1,
  day: 1,
});
const form = ref(defaultForm());

const selectedChatKey = computed({
  get: () =>
    form.value.kind && form.value.chatId
      ? `${form.value.kind}:${form.value.chatId}`
      : null,
  set: (val: string | null) => {
    if (!val) {
      form.value.kind = "";
      form.value.chatId = "";

      return;
    }

    const idx = val.indexOf(":");

    if (idx > 0) {
      form.value.kind = val.slice(0, idx) === "private" ? "private" : "group";
      form.value.chatId = val.slice(idx + 1);
    }
  },
});

async function loadData() {
  loading.value = true;

  try {
    items.value = (
      await apiFetch<{ items: ScheduleRow[] }>("/api/admin/schedules")
    ).items;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载定时任务失败");
  } finally {
    loading.value = false;
  }
}

useLiveRefresh({
  events: ["schedule_update"],
  debounceMs: 300,
  refresh: () => loadData(),
});

function openCreate() {
  editingId.value = null;
  form.value = defaultForm();
  modalOpen.value = true;
}

function openEdit(row: ScheduleRow) {
  editingId.value = row.id;
  const s = row.schedule;

  form.value = {
    title: row.title,
    kind: row.kind,
    chatId: row.chatId,
    content: row.content,
    enabled: row.enabled,
    specKind: s.kind,
    onceAt: s.at ?? "",
    everyDays: s.everyDays ?? 0,
    everyHours: s.everyHours ?? 0,
    everyMinutes: s.everyMinutes ?? 0,
    everySeconds: s.everySeconds ?? 0,
    time: s.time ?? "09:30",
    weekdays: s.weekdays?.length ? [...s.weekdays] : ["mon"],
    daysOfMonth: s.daysOfMonth?.length ? [...s.daysOfMonth] : [1],
    month: s.month ?? 1,
    day: s.day ?? 1,
  };
  modalOpen.value = true;
}

function buildScheduleSpec(): ScheduleSpecView | null {
  const f = form.value;
  const time = f.time.trim() || "09:00";

  if (f.specKind === "once") {
    if (!f.onceAt.trim()) {
      message.warning("请填写单次触发时间");

      return null;
    }

    return { kind: "once", at: f.onceAt.trim() };
  }

  if (f.specKind === "interval") {
    const spec: ScheduleSpecView = {
      kind: "interval",
      ...(f.everyDays > 0 ? { everyDays: f.everyDays } : {}),
      ...(f.everyHours > 0 ? { everyHours: f.everyHours } : {}),
      ...(f.everyMinutes > 0 ? { everyMinutes: f.everyMinutes } : {}),
      ...(f.everySeconds > 0 ? { everySeconds: f.everySeconds } : {}),
    };

    if (
      !spec.everyDays &&
      !spec.everyHours &&
      !spec.everyMinutes &&
      !spec.everySeconds
    ) {
      message.warning("固定间隔至少设置一个大于 0 的时间单位");

      return null;
    }

    return spec;
  }

  if (f.specKind === "daily") {
    return { kind: "daily", time };
  }

  if (f.specKind === "weekly") {
    if (f.weekdays.length === 0) {
      message.warning("每周任务请至少选择一个星期");

      return null;
    }

    return { kind: "weekly", weekdays: f.weekdays, time };
  }

  if (f.specKind === "monthly") {
    if (f.daysOfMonth.length === 0) {
      message.warning("每月任务请至少选择一天");

      return null;
    }

    return { kind: "monthly", daysOfMonth: f.daysOfMonth, time };
  }

  return { kind: "yearly", month: f.month, day: f.day, time };
}

async function handleSave() {
  if (!form.value.title.trim() || !form.value.content.trim()) {
    message.warning("请填写任务标题和触发指令");

    return;
  }

  const schedule = buildScheduleSpec();

  if (!schedule) {
    return;
  }

  saving.value = true;

  try {
    const payload = {
      title: form.value.title.trim(),
      kind: form.value.kind,
      chatId: form.value.chatId.trim(),
      content: form.value.content.trim(),
      enabled: form.value.enabled,
      schedule,
    };

    await apiFetch(
      editingId.value
        ? `/api/admin/schedules/${encodeURIComponent(editingId.value)}`
        : "/api/admin/schedules",
      {
        method: editingId.value ? "PATCH" : "POST",
        body: JSON.stringify(payload),
      },
    );
    modalOpen.value = false;
    message.success("定时任务已保存");
    await loadData();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "保存定时任务失败");
  } finally {
    saving.value = false;
  }
}

async function toggleEnabled(row: ScheduleRow, enabled: boolean) {
  try {
    Object.assign(
      row,
      await apiFetch<ScheduleRow>(
        `/api/admin/schedules/${encodeURIComponent(row.id)}`,
        { method: "PATCH", body: JSON.stringify({ enabled }) },
      ),
    );
  } catch (err) {
    message.error(err instanceof Error ? err.message : "更新状态失败");
  }
}

async function handleRunNow(row: ScheduleRow) {
  runningId.value = row.id;

  try {
    await apiFetch(`/api/admin/schedules/${encodeURIComponent(row.id)}/run`, {
      method: "POST",
    });
    message.success(`任务「${row.title}」已立即入队`);
  } catch (err) {
    message.error(err instanceof Error ? err.message : "触发失败");
  } finally {
    runningId.value = null;
  }
}

async function handleDelete(row: ScheduleRow) {
  try {
    await apiFetch(`/api/admin/schedules/${encodeURIComponent(row.id)}`, {
      method: "DELETE",
    });
    message.success("已删除定时任务");
    await loadData();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "删除失败");
  }
}

const columns: DataTableColumns<ScheduleRow> = [
  { title: "标题", key: "title", minWidth: 130, ellipsis: { tooltip: true } },
  {
    title: "目标会话",
    key: "chatKey",
    width: 184,
    ellipsis: { tooltip: true },
    render: (row) => {
      if (!row.chatKey) {
        return h(NTag, { size: "small" }, { default: () => "全局" });
      }

      const title = chatTitle(row.chatKey);

      return title === row.chatKey
        ? h("span", { class: "mono" }, row.chatKey)
        : h("span", { title: row.chatKey }, title);
    },
  },
  {
    title: "周期规则",
    key: "schedule",
    minWidth: 125,
    render: (row) => formatScheduleLabel(row.schedule),
  },
  {
    title: "启用",
    key: "enabled",
    width: 64,
    render: (row) =>
      h(NSwitch, {
        size: "small",
        value: row.enabled,
        onUpdateValue: (v: boolean) => {
          void toggleEnabled(row, v);
        },
      }),
  },
  {
    title: "下次触发",
    key: "nextRunAt",
    width: 132,
    render: (row) => h("span", { class: "tabular" }, formatTime(row.nextRunAt)),
  },
  {
    title: "上次触发",
    key: "lastRunAt",
    width: 132,
    render: (row) => h("span", { class: "tabular" }, formatTime(row.lastRunAt)),
  },
  {
    title: "操作",
    key: "actions",
    width: 184,
    render: (row) =>
      renderRowActions([
        h(
          NButton,
          {
            size: "tiny",
            secondary: true,
            loading: runningId.value === row.id,
            onClick: () => {
              void handleRunNow(row);
            },
          },
          { icon: () => h(Play, { size: 12 }), default: () => "执行" },
        ),
        renderEditButton(() => openEdit(row)),
        renderDeleteButton("确定删除该定时任务？", () => handleDelete(row)),
      ]),
  },
];

onMounted(() => {
  void loadData();
});
</script>

<template>
  <div>
    <div class="page-bar">
      <h1 class="page-title">定时任务</h1>
      <NSpace :size="8">
        <NButton :loading size="small" @click="loadData">
          <template #icon>
            <RefreshCw :size="14" />
          </template>
          刷新
        </NButton>
        <NButton size="small" type="primary" @click="openCreate">
          <template #icon>
            <Plus :size="14" />
          </template>
          新建定时任务
        </NButton>
      </NSpace>
    </div>

    <NCard size="small">
      <NDataTable
        :columns
        :data="items"
        :loading
        :pagination="{ pageSize: 20 }"
        :scroll-x="880"
        size="small"
      />
    </NCard>

    <NModal
      v-model:show="modalOpen"
      class="modal-md"
      preset="card"
      :title="editingId ? '编辑定时任务' : '新建定时任务'"
    >
      <NForm label-placement="top" size="small">
        <NFormItem label="任务名称">
          <NInput
            v-model:value="form.title"
            placeholder="例如 周五服务器巡检提醒"
          />
        </NFormItem>

        <NFormItem label="绑定已登记会话">
          <NSelect
            v-model:value="selectedChatKey"
            clearable
            filterable
            :options="chatOptions"
            placeholder="可选，也可在下方手动填写"
          />
        </NFormItem>

        <div class="schedule-target-grid">
          <NFormItem label="目标类型">
            <NSelect
              v-model:value="form.kind"
              :options="[
                { label: '群聊', value: 'group' },
                { label: '私聊', value: 'private' },
                { label: '未绑定', value: '' },
              ]"
            />
          </NFormItem>
          <NFormItem label="群号 / QQ 号">
            <NInput v-model:value="form.chatId" placeholder="例如 10248888" />
          </NFormItem>
          <NFormItem label="启用">
            <NSwitch v-model:value="form.enabled" />
          </NFormItem>
        </div>

        <NFormItem label="周期类型">
          <NSelect v-model:value="form.specKind" :options="SPEC_KIND_OPTIONS" />
        </NFormItem>

        <NFormItem v-if="form.specKind === 'once'" label="触发时间">
          <NInput
            v-model:value="form.onceAt"
            placeholder="例如 2026-11-20T20:00:00"
          />
        </NFormItem>

        <NFormItem v-if="form.specKind === 'interval'" label="间隔周期">
          <div class="interval-grid">
            <NInputNumber
              v-for="[key, unit] in [
                ['everyDays', '天'],
                ['everyHours', '小时'],
                ['everyMinutes', '分钟'],
                ['everySeconds', '秒'],
              ] as const"
              v-model:value="form[key]"
              :key
              :min="0"
              :show-button="false"
            >
              <template #suffix>
                <span class="sub-note muted">{{ unit }}</span>
              </template>
            </NInputNumber>
          </div>
        </NFormItem>

        <NFormItem v-if="form.specKind === 'weekly'" label="每周触发日">
          <NSelect
            v-model:value="form.weekdays"
            multiple
            :options="WEEKDAY_OPTIONS"
          />
        </NFormItem>

        <NFormItem v-if="form.specKind === 'monthly'" label="每月日期">
          <NSelect
            v-model:value="form.daysOfMonth"
            multiple
            :options="DAY_OF_MONTH_OPTIONS"
          />
        </NFormItem>

        <div v-if="form.specKind === 'yearly'" class="form-grid-3">
          <NFormItem label="月份">
            <NInputNumber
              v-model:value="form.month"
              class="w-full"
              :max="12"
              :min="1"
              :show-button="false"
            />
          </NFormItem>
          <NFormItem label="日期">
            <NInputNumber
              v-model:value="form.day"
              class="w-full"
              :max="31"
              :min="1"
              :show-button="false"
            />
          </NFormItem>
          <NFormItem label="触发时刻">
            <NInput v-model:value="form.time" placeholder="09:30" />
          </NFormItem>
        </div>

        <NFormItem
          v-if="['daily', 'weekly', 'monthly'].includes(form.specKind)"
          label="触发时刻（HH:mm）"
        >
          <NInput v-model:value="form.time" class="w-md" placeholder="09:30" />
        </NFormItem>

        <NFormItem label="触发指令">
          <NInput
            v-model:value="form.content"
            placeholder="例如：提醒大家今晚 19:30 巡检服务器负载"
            :rows="3"
            type="textarea"
          />
        </NFormItem>

        <NSpace justify="end">
          <NButton @click="modalOpen = false">取消</NButton>
          <NButton :loading="saving" type="primary" @click="handleSave">
            保存
          </NButton>
        </NSpace>
      </NForm>
    </NModal>
  </div>
</template>

<style scoped>
.schedule-target-grid {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr) auto;
  gap: 12px;
}

.interval-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  width: 100%;
}

@media (max-width: 520px) {
  .schedule-target-grid {
    grid-template-columns: 1fr;
    gap: 0;
  }

  .interval-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
