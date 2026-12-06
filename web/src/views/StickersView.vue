<script setup lang="ts">
import { Check, RefreshCw, Upload } from "@lucide/vue";
import type { DataTableColumns } from "naive-ui";
import {
  NButton,
  NCard,
  NDataTable,
  NDynamicTags,
  NForm,
  NFormItem,
  NImage,
  NInput,
  NModal,
  NSelect,
  NSpace,
  NSwitch,
  NTag,
  NText,
  useMessage,
} from "naive-ui";
import { h, onMounted, onUnmounted, ref, watch } from "vue";

import { apiFetch } from "../api/client.ts";
import { useQuerySync } from "../composables/useUrlQuery.ts";
import { formatTime } from "../utils/format.ts";
import {
  REVIEW_STATUS_OPTIONS,
  renderDeleteButton,
  renderEditButton,
  renderRowActions,
} from "../utils/table.ts";

type StickerStatus = "approved" | "pending";

interface StickerRow {
  id: number;
  meaning: string;
  tags: string[];
  status: StickerStatus;
  enabled: boolean;
  useCount: number;
  reviewedBy: string | null;
  reviewedAt: number | null;
  updatedAt: number;
}

const parseStatus = (raw: unknown): StickerStatus | null =>
  raw === "approved" || raw === "pending" ? raw : null;

const { route, replaceQuery } = useQuerySync();
const message = useMessage();

const loading = ref(false);
const saving = ref(false);
const items = ref<StickerRow[]>([]);
const filterStatus = ref<StickerStatus | null>(parseStatus(route.query.status));
const filterSearch = ref(
  typeof route.query.q === "string" ? route.query.q : "",
);

const modalOpen = ref(false);
const editingId = ref<number | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const form = ref({
  dataUrl: "",
  filename: "",
  meaning: "",
  tags: [] as string[],
  status: "approved",
  enabled: true,
});

async function loadStickers() {
  loading.value = true;

  try {
    const qs = new URLSearchParams();

    if (filterStatus.value) {
      qs.set("status", filterStatus.value);
    }

    if (filterSearch.value.trim()) {
      qs.set("search", filterSearch.value.trim());
    }

    const q = qs.toString();

    items.value = (
      await apiFetch<{ items: StickerRow[] }>(
        `/api/admin/stickers${q ? `?${q}` : ""}`,
      )
    ).items;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载表情包库失败");
  } finally {
    loading.value = false;
  }
}

function openUpload() {
  editingId.value = null;
  form.value = {
    dataUrl: "",
    filename: "",
    meaning: "",
    tags: [],
    status: "approved",
    enabled: true,
  };
  if (fileInputRef.value) {
    fileInputRef.value.value = "";
  }

  modalOpen.value = true;
}

function openEdit(row: StickerRow) {
  editingId.value = row.id;
  form.value = {
    dataUrl: "",
    filename: "",
    meaning: row.meaning,
    tags: [...row.tags],
    status: row.status,
    enabled: row.enabled,
  };
  modalOpen.value = true;
}

function readPickedFile(file: File | undefined) {
  if (!file) {
    return;
  }

  if (file.size > 8 * 1024 * 1024) {
    message.warning("图片大小不能超过 8 MB");

    return;
  }

  const reader = new FileReader();

  reader.addEventListener("load", () => {
    if (typeof reader.result === "string") {
      form.value.dataUrl = reader.result;
      form.value.filename = file.name || "clipboard-image.png";
    }
  });
  reader.readAsDataURL(file);
}

function handlePaste(event: ClipboardEvent) {
  if (modalOpen.value && editingId.value !== null) {
    return;
  }

  const file =
    [...(event.clipboardData?.items ?? [])]
      .find((i) => i.kind === "file" && i.type.startsWith("image/"))
      ?.getAsFile() ??
    [...(event.clipboardData?.files ?? [])].find((f) =>
      f.type.startsWith("image/"),
    );

  if (!file) {
    return;
  }

  event.preventDefault();
  if (!modalOpen.value) {
    openUpload();
  }

  readPickedFile(file);
}

async function handleSave() {
  if (editingId.value === null && !form.value.dataUrl) {
    message.warning("请先选择一张图片");

    return;
  }

  saving.value = true;

  try {
    if (editingId.value === null) {
      const res = await apiFetch<{ created: boolean }>(
        "/api/admin/stickers/upload",
        { method: "POST", body: JSON.stringify(form.value) },
      );

      message.success(
        res.created ? "已上传并上架表情包" : "表情包已存在，已更新信息",
      );
    } else {
      await apiFetch(`/api/admin/stickers/${editingId.value}`, {
        method: "PATCH",
        body: JSON.stringify({
          meaning: form.value.meaning,
          tags: form.value.tags,
          status: form.value.status,
          enabled: form.value.enabled,
        }),
      });
      message.success("表情包已更新");
    }

    modalOpen.value = false;
    await loadStickers();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "保存失败");
  } finally {
    saving.value = false;
  }
}

async function patchSticker(
  row: StickerRow,
  patch: Partial<{ status: StickerStatus; enabled: boolean }>,
) {
  try {
    Object.assign(
      row,
      await apiFetch<StickerRow>(`/api/admin/stickers/${row.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    );
    message.success("已更新");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "更新失败");
  }
}

async function handleDelete(row: StickerRow) {
  try {
    await apiFetch(`/api/admin/stickers/${row.id}`, { method: "DELETE" });
    message.success("已删除表情包");
    await loadStickers();
  } catch (err) {
    message.error(err instanceof Error ? err.message : "删除失败");
  }
}

const columns: DataTableColumns<StickerRow> = [
  {
    title: "预览",
    key: "preview",
    width: 72,
    render: (row) =>
      h(NImage, {
        src: `/api/admin/stickers/${row.id}/file`,
        width: 48,
        height: 48,
        objectFit: "contain",
        style: "border-radius: 6px; background: var(--berry-inset);",
      }),
  },
  {
    title: "识图含义",
    key: "meaning",
    minWidth: 220,
    ellipsis: { tooltip: true },
  },
  {
    title: "情绪标签",
    key: "tags",
    width: 180,
    render: (row) =>
      h(NSpace, { size: 4 }, () =>
        row.tags.map((tag) =>
          h(NTag, { size: "tiny", bordered: false }, { default: () => tag }),
        ),
      ),
  },
  {
    title: "审核",
    key: "status",
    width: 85,
    render: (row) =>
      h(
        NTag,
        {
          size: "tiny",
          bordered: false,
          type: row.status === "approved" ? "success" : "warning",
        },
        { default: () => (row.status === "approved" ? "已通过" : "待审核") },
      ),
  },
  {
    title: "审核人",
    key: "reviewedBy",
    width: 110,
    ellipsis: { tooltip: true },
    render: (row) =>
      row.reviewedBy
        ? h(
            "span",
            {
              title: row.reviewedAt
                ? `${row.reviewedBy} · ${formatTime(row.reviewedAt)}`
                : undefined,
            },
            row.reviewedBy,
          )
        : h(NText, { depth: 3 }, { default: () => "—" }),
  },
  {
    title: "启用",
    key: "enabled",
    width: 70,
    render: (row) =>
      h(NSwitch, {
        size: "small",
        value: row.enabled,
        onUpdateValue: (v: boolean) => {
          void patchSticker(row, { enabled: v });
        },
      }),
  },
  { title: "使用", key: "useCount", width: 65 },
  {
    title: "收录时间",
    key: "updatedAt",
    width: 115,
    render: (row) => formatTime(row.updatedAt),
  },
  {
    title: "操作",
    key: "actions",
    width: 155,
    render: (row) =>
      renderRowActions([
        ...(row.status === "pending"
          ? [
              h(
                NButton,
                {
                  size: "tiny",
                  secondary: true,
                  type: "success",
                  onClick: () => {
                    void patchSticker(row, { status: "approved" });
                  },
                },
                { icon: () => h(Check, { size: 12 }), default: () => "通过" },
              ),
            ]
          : []),
        renderEditButton(() => openEdit(row), true),
        renderDeleteButton("确定删除这张表情包？", () => handleDelete(row)),
      ]),
  },
];

function syncAndLoad() {
  replaceQuery({ status: filterStatus.value, q: filterSearch.value });
  void loadStickers();
}

watch(filterStatus, syncAndLoad);
watch(
  () => route.query,
  (q) => {
    const nextStatus = parseStatus(q.status);
    const nextSearch = typeof q.q === "string" ? q.q : "";

    if (nextStatus !== filterStatus.value) {
      filterStatus.value = nextStatus;
    }

    if (nextSearch !== filterSearch.value) {
      filterSearch.value = nextSearch;
      void loadStickers();
    }
  },
);

onMounted(() => {
  window.addEventListener("paste", handlePaste);
  void loadStickers();
});
onUnmounted(() => window.removeEventListener("paste", handlePaste));
</script>

<template>
  <div>
    <div class="page-bar">
      <NSpace align="center" :size="10">
        <h1 class="page-title">表情包库</h1>
        <NText class="sub-note tabular" depth="3">{{ items.length }} 张</NText>
      </NSpace>
      <NButton size="small" type="primary" @click="openUpload">
        <template #icon>
          <Upload :size="14" />
        </template>
        上传表情包
      </NButton>
    </div>

    <div class="filter-bar">
      <NSelect
        v-model:value="filterStatus"
        class="w-sm"
        clearable
        :options="REVIEW_STATUS_OPTIONS"
        placeholder="全部审核状态"
        size="small"
      />
      <NInput
        v-model:value="filterSearch"
        class="w-lg"
        clearable
        placeholder="搜含义 / 标签 / 审核人"
        size="small"
        @clear="syncAndLoad"
        @keyup.enter="syncAndLoad"
      />
      <NButton :loading size="small" @click="syncAndLoad">
        <template #icon>
          <RefreshCw :size="14" />
        </template>
        刷新
      </NButton>
    </div>

    <NCard size="small">
      <NDataTable
        :columns
        :data="items"
        :loading
        :pagination="{ pageSize: 20 }"
        :scroll-x="1030"
        size="small"
      />
    </NCard>

    <NModal
      v-model:show="modalOpen"
      class="modal-md"
      preset="card"
      :title="editingId === null ? '上传表情包' : '编辑表情包'"
    >
      <NForm label-placement="top" size="small">
        <NFormItem
          v-if="editingId === null"
          label="图片文件（PNG / JPG / GIF / WebP，最大 8 MB）"
        >
          <div
            class="upload-dropzone"
            @click="fileInputRef?.click()"
            @dragover.prevent
            @drop.prevent="
              (e: DragEvent) => readPickedFile(e.dataTransfer?.files[0])
            "
          >
            <input
              ref="fileInputRef"
              accept="image/png,image/jpeg,image/gif,image/webp"
              class="hidden-file"
              type="file"
              @change="
                (e: Event) =>
                  readPickedFile((e.target as HTMLInputElement).files?.[0])
              "
            />
            <img
              v-if="form.dataUrl"
              alt="表情包预览"
              class="upload-preview"
              :src="form.dataUrl"
            />
            <div class="upload-meta">
              <NText strong>
                {{ form.filename || "点击选择、拖拽或直接 Ctrl+V 粘贴图片" }}
              </NText>
              <NText class="sub-note" depth="3">
                {{
                  form.dataUrl ? "点击、拖拽或 Ctrl+V 替换" : "支持剪贴板粘贴"
                }}
              </NText>
            </div>
          </div>
        </NFormItem>

        <NFormItem label="含义描述">
          <NInput
            v-model:value="form.meaning"
            maxlength="200"
            placeholder="留空默认使用文件名"
            :rows="2"
            show-count
            type="textarea"
          />
        </NFormItem>
        <NFormItem label="情绪标签">
          <NDynamicTags v-model:value="form.tags" />
        </NFormItem>
        <NSpace :size="20">
          <NFormItem label="审核状态">
            <NSelect
              v-model:value="form.status"
              class="w-sm"
              :options="REVIEW_STATUS_OPTIONS"
            />
          </NFormItem>
          <NFormItem label="启用">
            <NSwitch v-model:value="form.enabled" />
          </NFormItem>
        </NSpace>
        <NSpace justify="end">
          <NButton @click="modalOpen = false">取消</NButton>
          <NButton
            :disabled="editingId === null && !form.dataUrl"
            :loading="saving"
            type="primary"
            @click="handleSave"
          >
            {{ editingId === null ? "上传并上架" : "保存" }}
          </NButton>
        </NSpace>
      </NForm>
    </NModal>
  </div>
</template>

<style scoped>
.upload-dropzone {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 16px;
  border: 1px dashed var(--berry-border);
  border-radius: 8px;
  background: var(--berry-inset);
  cursor: pointer;
}

.upload-dropzone:hover {
  border-color: var(--berry-accent);
}

.hidden-file {
  display: none;
}

.upload-preview {
  width: 64px;
  height: 64px;
  object-fit: contain;
  border-radius: 6px;
  background: var(--berry-surface);
  flex-shrink: 0;
}

.upload-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
</style>
