<script setup lang="ts">
import { Plus, RefreshCw } from "@lucide/vue";
import type { DataTableColumns } from "naive-ui";
import {
  NButton,
  NCard,
  NDataTable,
  NDatePicker,
  NForm,
  NFormItem,
  NInput,
  NModal,
  NSelect,
  NSpace,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { computed, h, onMounted, ref, watch } from "vue";

import { apiFetch } from "../api/client.ts";
import { useChatOptions } from "../composables/useChatOptions.ts";
import { useLiveRefresh } from "../composables/useEventStream.ts";
import { useQuerySync } from "../composables/useUrlQuery.ts";
import { formatTime } from "../utils/format.ts";
import {
  renderDeleteButton,
  renderEditButton,
  renderRowActions,
} from "../utils/table.ts";

type MemoryScope = "global" | "chat" | "user";

interface MemoryRow {
  id: number;
  scope: MemoryScope;
  ownerId: string;
  key: string;
  summary: string;
  content: string;
  expiresAt: number | null;
  updatedAt: number;
}

const SCOPE_META: Record<
  MemoryScope,
  { label: string; tagType: "primary" | "info" | "default" }
> = {
  global: { label: "全局", tagType: "primary" },
  chat: { label: "群聊", tagType: "info" },
  user: { label: "成员", tagType: "default" },
};

const SCOPE_OPTIONS = [
  { label: "全局记忆", value: "global" },
  { label: "群聊记忆", value: "chat" },
  { label: "成员记忆", value: "user" },
];

const parseScope = (raw: unknown): MemoryScope | null =>
  raw === "global" || raw === "chat" || raw === "user" ? raw : null;

const { route, replaceQuery } = useQuerySync();
const message = useMessage();
const { chatOptions, userOptions, chatTitle, userName } = useChatOptions();

const loading = ref(false);
const saving = ref(false);
const items = ref<MemoryRow[]>([]);
const filterScope = ref<MemoryScope | null>(parseScope(route.query.scope));
const filterOwnerId = ref<string | null>(
  typeof route.query.ownerId === "string" && route.query.ownerId
    ? route.query.ownerId
    : null,
);
const filterSearch = ref(
  typeof route.query.q === "string" ? route.query.q : "",
);

const modalOpen = ref(false);
const isEdit = ref(false);
const form = ref<{
  scope: MemoryScope;
  ownerId: string | null;
  key: string;
  summary: string;
  content: string;
  expiresAt: number | null;
}>({
  scope: "chat",
  ownerId: null,
  key: "",
  summary: "",
  content: "",
  expiresAt: null,
});

function formatOwner(scope: MemoryScope, ownerId: string): string {
  if (scope === "global" || ownerId === "global") {
    return "全局";
  }

  if (scope === "chat") {
    const title = chatTitle(ownerId);

    return title === ownerId ? ownerId : `${title} (${ownerId})`;
  }

  const name = userName(ownerId);

  return name && name !== ownerId ? `${name} (${ownerId})` : ownerId;
}

const ownerFilterOptions = computed(() => {
  if (filterScope.value === "global") {
    return [{ label: "全局", value: "global" }];
  }

  if (filterScope.value === "chat") {
    return chatOptions.value;
  }

  if (filterScope.value === "user") {
    return userOptions.value;
  }

  return [
    { label: "全局", value: "global" },
    ...chatOptions.value,
    ...userOptions.value,
  ];
});

const visibleItems = computed(() => {
  const kw = filterSearch.value.trim().toLowerCase();

  if (!kw) {
    return items.value;
  }

  return items.value.filter(
    (r) =>
      r.key.toLowerCase().includes(kw) ||
      r.summary.toLowerCase().includes(kw) ||
      r.content.toLowerCase().includes(kw) ||
      r.ownerId.toLowerCase().includes(kw) ||
      formatOwner(r.scope, r.ownerId).toLowerCase().includes(kw),
  );
});

async function loadMemories() {
  loading.value = true;

  try {
    const qs = new URLSearchParams();

    if (filterScope.value) {
      qs.set("scope", filterScope.value);
    }

    if (filterOwnerId.value?.trim()) {
      qs.set("ownerId", filterOwnerId.value.trim());
    }

    items.value = (
      await apiFetch<{ items: MemoryRow[] }>(
        `/api/admin/memories?${qs.toString()}`,
      )
    ).items;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载记忆列表失败");
  } finally {
    loading.value = false;
  }
}

useLiveRefresh({
  events: ["memory_update"],
  debounceMs: 300,
  refresh: () => loadMemories(),
});

function openCreate() {
  isEdit.value = false;
  form.value = {
    scope: filterScope.value ?? "chat",
    ownerId: filterScope.value === "global" ? "global" : null,
    key: "",
    summary: "",
    content: "",
    expiresAt: null,
  };
  modalOpen.value = true;
}

function openEdit(row: MemoryRow) {
  isEdit.value = true;
  form.value = {
    scope: row.scope,
    ownerId: row.ownerId,
    key: row.key,
    summary: row.summary,
    content: row.content,
    expiresAt: row.expiresAt ?? null,
  };
  modalOpen.value = true;
}

function normalizeOwnerId(scope: MemoryScope, raw: string | null): string {
  if (scope === "global") {
    return "global";
  }

  const trimmed = (raw ?? "").trim();

  if (!trimmed) {
    return "";
  }

  return scope === "chat"
    ? /^\d+$/.test(trimmed)
      ? `group:${trimmed}`
      : trimmed
    : trimmed.replace(/^private:/, "");
}

async function handleSave() {
  const ownerId = normalizeOwnerId(form.value.scope, form.value.ownerId);

  if (!ownerId || !form.value.key.trim() || !form.value.summary.trim()) {
    message.warning("请填写归属、键名和摘要");

    return;
  }

  saving.value = true;

  try {
    await apiFetch("/api/admin/memories", {
      method: "PUT",
      body: JSON.stringify({
        scope: form.value.scope,
        ownerId,
        key: form.value.key.trim(),
        summary: form.value.summary.trim(),
        content: form.value.content.trim(),
        expiresAt: form.value.expiresAt,
      }),
    });
    modalOpen.value = false;
    message.success("已保存记忆条目");
    await loadMemories();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "保存失败");
  } finally {
    saving.value = false;
  }
}

async function handleDelete(row: MemoryRow) {
  try {
    const qs = new URLSearchParams({
      scope: row.scope,
      ownerId: row.ownerId,
      key: row.key,
    });

    await apiFetch(`/api/admin/memories?${qs.toString()}`, {
      method: "DELETE",
    });
    message.success("已删除记忆");
    await loadMemories();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "删除失败");
  }
}

const columns: DataTableColumns<MemoryRow> = [
  {
    title: "范围",
    key: "scope",
    width: 84,
    render: (row) =>
      h(
        NTag,
        { size: "small", type: SCOPE_META[row.scope].tagType },
        { default: () => SCOPE_META[row.scope].label },
      ),
  },
  {
    title: "归属",
    key: "ownerId",
    width: 196,
    ellipsis: { tooltip: true },
    render: (row) => formatOwner(row.scope, row.ownerId),
  },
  {
    title: "键名",
    key: "key",
    width: 150,
    render: (row) => h("span", { class: "mono" }, row.key),
  },
  { title: "摘要", key: "summary", minWidth: 190, ellipsis: { tooltip: true } },
  { title: "详情", key: "content", minWidth: 220, ellipsis: { tooltip: true } },
  {
    title: "有效期",
    key: "expiresAt",
    width: 144,
    render: (row) =>
      row.expiresAt
        ? h("span", { class: "tabular" }, formatTime(row.expiresAt))
        : h(NText, { depth: 3 }, { default: () => "永久" }),
  },
  {
    title: "更新时间",
    key: "updatedAt",
    width: 144,
    render: (row) => h("span", { class: "tabular" }, formatTime(row.updatedAt)),
  },
  {
    title: "操作",
    key: "actions",
    width: 112,
    render: (row) =>
      renderRowActions([
        renderEditButton(() => openEdit(row)),
        renderDeleteButton("确定删除这条记忆？", () => handleDelete(row)),
      ]),
  },
];

const syncUrl = () =>
  replaceQuery({
    scope: filterScope.value,
    ownerId: filterOwnerId.value,
    q: filterSearch.value,
  });

watch([filterScope, filterOwnerId], () => {
  syncUrl();
  void loadMemories();
});
watch(filterSearch, syncUrl);
watch(
  () => route.query,
  (q) => {
    const nextScope = parseScope(q.scope);
    const nextOwner =
      typeof q.ownerId === "string" && q.ownerId ? q.ownerId : null;
    const nextSearch = typeof q.q === "string" ? q.q : "";

    if (nextScope !== filterScope.value) {
      filterScope.value = nextScope;
    }

    if (nextOwner !== filterOwnerId.value) {
      filterOwnerId.value = nextOwner;
    }

    if (nextSearch !== filterSearch.value) {
      filterSearch.value = nextSearch;
    }
  },
);

onMounted(() => {
  void loadMemories();
});
</script>

<template>
  <div>
    <div class="page-bar">
      <NSpace align="center" :size="10">
        <h1 class="page-title">长期记忆</h1>
        <NText class="sub-note tabular" depth="3">
          {{ visibleItems.length }} 条
        </NText>
      </NSpace>
      <NButton size="small" type="primary" @click="openCreate">
        <template #icon>
          <Plus :size="14" />
        </template>
        新增记忆
      </NButton>
    </div>

    <div class="filter-bar">
      <NSelect
        v-model:value="filterScope"
        class="w-sm"
        clearable
        :options="SCOPE_OPTIONS"
        placeholder="全部范围"
        size="small"
      />
      <NSelect
        v-model:value="filterOwnerId"
        class="w-lg"
        clearable
        filterable
        :options="ownerFilterOptions"
        placeholder="选择或输入归属"
        size="small"
        tag
      />
      <NInput
        v-model:value="filterSearch"
        class="w-md"
        clearable
        placeholder="关键词筛选"
        size="small"
      />
      <NButton :loading size="small" @click="loadMemories">
        <template #icon>
          <RefreshCw :size="14" />
        </template>
        查询
      </NButton>
    </div>

    <NCard size="small">
      <NDataTable
        :columns
        :data="visibleItems"
        :loading
        :pagination="{ pageSize: 20 }"
        :scroll-x="900"
        size="small"
      />
    </NCard>

    <NModal
      v-model:show="modalOpen"
      class="modal-md"
      preset="card"
      :title="isEdit ? '编辑记忆' : '新增记忆'"
    >
      <NForm label-placement="top" size="small">
        <NFormItem label="范围">
          <NSelect
            :disabled="isEdit"
            :options="SCOPE_OPTIONS"
            :value="form.scope"
            @update:value="
              (s: MemoryScope) => {
                form.scope = s;
                if (!isEdit) form.ownerId = s === 'global' ? 'global' : null;
              }
            "
          />
        </NFormItem>
        <NFormItem
          v-if="form.scope !== 'global'"
          :label="form.scope === 'user' ? '目标成员' : '目标会话'"
        >
          <NSelect
            v-if="!isEdit"
            v-model:value="form.ownerId"
            clearable
            filterable
            :options="form.scope === 'chat' ? chatOptions : userOptions"
            :placeholder="
              form.scope === 'chat'
                ? '选择会话或输入群号'
                : '选择成员或输入 QQ 号'
            "
            tag
          />
          <NInput
            v-else
            disabled
            :value="formatOwner(form.scope, form.ownerId ?? '')"
          />
        </NFormItem>
        <NFormItem label="记忆键名">
          <NInput
            v-model:value="form.key"
            :disabled="isEdit"
            placeholder="例如 alert_channel"
          />
        </NFormItem>
        <NFormItem label="一句话摘要">
          <NInput v-model:value="form.summary" />
        </NFormItem>
        <NFormItem label="完整内容">
          <NInput v-model:value="form.content" :rows="4" type="textarea" />
        </NFormItem>
        <NFormItem label="过期时间（留空永久有效）">
          <NDatePicker
            v-model:value="form.expiresAt"
            class="w-full"
            clearable
            type="datetime"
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
