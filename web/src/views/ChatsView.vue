<script setup lang="ts">
import {
  ChevronLeft,
  Download,
  FileText,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
} from "@lucide/vue";
import {
  NAlert,
  NAvatar,
  NButton,
  NCard,
  NDrawer,
  NDrawerContent,
  NEmpty,
  NForm,
  NFormItem,
  NInput,
  NModal,
  NRadioButton,
  NRadioGroup,
  NSelect,
  NSpace,
  NSpin,
  NSwitch,
  NText,
  useMessage,
} from "naive-ui";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

import { apiFetch } from "../api/client.ts";
import type { ChatMessageView } from "../components/ChatMessageItem.vue";
import ChatMessageItem from "../components/ChatMessageItem.vue";
import ChronoVirtualList from "../components/ChronoVirtualList.vue";
import TraceInspector from "../components/TraceInspector.vue";
import { useLiveRefresh } from "../composables/useEventStream.ts";
import { useQuerySync } from "../composables/useUrlQuery.ts";
import { useIsMobile } from "../composables/useViewport.ts";
import type { AiTraceView } from "../utils/ai.ts";
import { formatTime } from "../utils/format.ts";

type ChatKind = "group" | "private";
type TriggerMode = "off" | "mention_only" | "smart_observe";

interface ChatRow {
  chatKey: string;
  kind: ChatKind;
  chatId: string;
  title: string;
  enabled: boolean;
  triggerMode: TriggerMode;
  stylePrompt?: string;
  updatedAt: number;
}

const MESSAGE_PAGE_SIZE = 80;
const TRIGGER_OPTIONS = [
  { label: "智能观察", value: "smart_observe" },
  { label: "仅提及", value: "mention_only" },
  { label: "关闭", value: "off" },
];
const TRIGGER_LABELS: Record<TriggerMode, string> = {
  smart_observe: "智能观察",
  mention_only: "仅提及",
  off: "关闭",
};

const { route, replaceQuery } = useQuerySync();
const message = useMessage();
const isMobile = useIsMobile(859);

const loading = ref(false);
const syncing = ref(false);
const chats = ref<ChatRow[]>([]);
const filterText = ref(typeof route.query.q === "string" ? route.query.q : "");
const filterKind = ref<"all" | ChatKind>(
  route.query.kind === "group" || route.query.kind === "private"
    ? route.query.kind
    : "all",
);
const mobileShowDetail = ref(false);
const busyBackfill = ref<string | null>(null);
const busyDigest = ref<string | null>(null);
const collectingAssetId = ref<number | null>(null);

const createModalOpen = ref(false);
const creating = ref(false);
const createForm = ref({
  kind: "group",
  chatId: "",
  title: "",
  enabled: true,
  triggerMode: "mention_only",
});

const styleModalOpen = ref(false);
const styleDraft = ref("");
const savingStyle = ref(false);
const generatingStyle = ref(false);

const selectedChatKey = ref<string | null>(null);
const messageSearch = ref(
  typeof route.query.search === "string" ? route.query.search : "",
);
const loadingMessages = ref(false);
const loadingOlderMessages = ref(false);
const hasOlderMessages = ref(false);
const messages = ref<ChatMessageView[]>([]);
const injectContent = ref("");
const injecting = ref(false);

const traceDrawerOpen = ref(false);
const traceLoading = ref(false);
const traceError = ref<string | null>(null);
const activeTraceMessage = ref<ChatMessageView | null>(null);
const activeMessageTrace = ref<AiTraceView | null>(null);
let traceReqSeq = 0;

const filteredChats = computed(() => {
  const kw = filterText.value.trim().toLowerCase();

  return chats.value.filter(
    (c) =>
      (filterKind.value === "all" || c.kind === filterKind.value) &&
      (!kw ||
        c.title.toLowerCase().includes(kw) ||
        c.chatId.includes(kw) ||
        c.chatKey.toLowerCase().includes(kw)),
  );
});

const activeChat = computed(
  () => chats.value.find((c) => c.chatKey === selectedChatKey.value) ?? null,
);

const chatAvatar = (row: ChatRow) =>
  `/api/admin/avatars/${row.kind === "group" ? "group" : "user"}/${row.chatId}`;

function syncUrl() {
  replaceQuery({
    chatKey: selectedChatKey.value,
    kind: filterKind.value === "all" ? undefined : filterKind.value,
    q: filterText.value,
    search: messageSearch.value,
  });
}

async function loadChats(silent = false) {
  if (!silent) {
    loading.value = true;
  }

  try {
    chats.value = (
      await apiFetch<{ items: ChatRow[] }>("/api/admin/chats")
    ).items;
  } catch (err) {
    if (!silent) {
      message.error(err instanceof Error ? err.message : "加载会话列表失败");
    }
  } finally {
    if (!silent) {
      loading.value = false;
    }
  }
}

async function selectChat(
  row: ChatRow,
  opts: { syncQuery?: boolean; preserveSearch?: boolean } = {},
) {
  const changed = selectedChatKey.value !== row.chatKey;

  selectedChatKey.value = row.chatKey;
  if (isMobile.value) {
    mobileShowDetail.value = true;
  }

  if (changed) {
    if (!opts.preserveSearch) {
      messageSearch.value = "";
    }

    messages.value = [];
    hasOlderMessages.value = false;
  }

  if (opts.syncQuery ?? true) {
    syncUrl();
  }

  await loadMessages();
}

async function handleSyncGroups() {
  syncing.value = true;

  try {
    const res = await apiFetch<{ synced: number; items: ChatRow[] }>(
      "/api/admin/chats/sync",
      { method: "POST" },
    );

    chats.value = res.items;
    message.success(`已从网关同步 ${res.synced} 个群`);
  } catch (err) {
    message.error(err instanceof Error ? err.message : "同步群列表失败");
  } finally {
    syncing.value = false;
  }
}

async function handleCreateChat() {
  if (!createForm.value.chatId.trim()) {
    message.warning("请填写 QQ 号或群号");

    return;
  }

  creating.value = true;

  try {
    const f = createForm.value;
    const saved = await apiFetch<ChatRow>("/api/admin/chats", {
      method: "POST",
      body: JSON.stringify(
        f.kind === "private"
          ? {
              kind: f.kind,
              chatId: f.chatId,
              title: f.title,
              enabled: f.enabled,
            }
          : f,
      ),
    });

    createModalOpen.value = false;
    createForm.value = {
      kind: "group",
      chatId: "",
      title: "",
      enabled: true,
      triggerMode: "mention_only",
    };
    message.success("已保存会话");
    await loadChats();
    const created = chats.value.find((c) => c.chatKey === saved.chatKey);

    if (created) {
      await selectChat(created);
    }
  } catch (err) {
    message.error(err instanceof Error ? err.message : "登记会话失败");
  } finally {
    creating.value = false;
  }
}

async function patchChat(
  row: ChatRow,
  patch: Partial<
    Pick<ChatRow, "enabled" | "triggerMode" | "title" | "stylePrompt">
  >,
) {
  try {
    Object.assign(
      row,
      await apiFetch<ChatRow>(
        `/api/admin/chats/${encodeURIComponent(row.chatKey)}`,
        { method: "PATCH", body: JSON.stringify(patch) },
      ),
    );
    message.success("会话配置已更新");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "更新会话失败");
    await loadChats();
  }
}

async function handleBackfill(row: ChatRow) {
  busyBackfill.value = row.chatKey;

  try {
    const res = await apiFetch<{
      total: number;
      imported: number;
      reachedStart: boolean;
    }>(`/api/admin/chats/${encodeURIComponent(row.chatKey)}/backfill`, {
      method: "POST",
      body: JSON.stringify({ count: 200 }),
    });

    message.success(
      res.imported === 0 && res.reachedStart
        ? "已到历史起点，没有更早的消息可补录"
        : `历史补录完成：新增 ${res.imported} / 拉取 ${res.total} 条`,
    );
    if (activeChat.value?.chatKey === row.chatKey) {
      await loadMessages();
    }
  } catch (err) {
    message.error(err instanceof Error ? err.message : "历史补录失败");
  } finally {
    busyBackfill.value = null;
  }
}

async function handleDigest(row: ChatRow) {
  busyDigest.value = row.chatKey;

  try {
    await apiFetch(
      `/api/admin/chats/${encodeURIComponent(row.chatKey)}/digest`,
      { method: "POST", body: JSON.stringify({ lookbackHours: 24 }) },
    );
    message.success("群聊摘要任务已入队");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "提交摘要任务失败");
  } finally {
    busyDigest.value = null;
  }
}

async function handleGenerateStyle() {
  if (!activeChat.value) {
    return;
  }

  generatingStyle.value = true;

  try {
    const res = await apiFetch<{ chat: ChatRow }>(
      `/api/admin/chats/${encodeURIComponent(activeChat.value.chatKey)}/style/generate`,
      { method: "POST" },
    );

    Object.assign(activeChat.value, res.chat);
    styleDraft.value = res.chat.stylePrompt ?? "";
    message.success("已从近期聊天提炼并保存群风格");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "提炼群风格失败");
  } finally {
    generatingStyle.value = false;
  }
}

async function handleSaveStyle() {
  if (!activeChat.value) {
    return;
  }

  savingStyle.value = true;

  try {
    await patchChat(activeChat.value, { stylePrompt: styleDraft.value });
    styleModalOpen.value = false;
  } finally {
    savingStyle.value = false;
  }
}

function fetchChatMessages(
  chatKey: string,
  params: Record<string, string | number | undefined>,
) {
  const qs = new URLSearchParams();

  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      qs.set(k, String(v));
    }
  }

  return apiFetch<{ items: ChatMessageView[] }>(
    `/api/admin/chats/${encodeURIComponent(chatKey)}/messages?${qs.toString()}`,
  );
}

async function loadMessages() {
  if (!activeChat.value) {
    return;
  }

  const targetKey = activeChat.value.chatKey;

  loadingMessages.value = true;

  try {
    const res = await fetchChatMessages(targetKey, {
      limit: MESSAGE_PAGE_SIZE,
      search: messageSearch.value.trim(),
    });

    if (activeChat.value?.chatKey !== targetKey) {
      return;
    }

    messages.value = res.items;
    hasOlderMessages.value = res.items.length >= MESSAGE_PAGE_SIZE;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载消息失败");
  } finally {
    loadingMessages.value = false;
  }
}

async function loadOlderMessages() {
  if (
    !activeChat.value ||
    loadingOlderMessages.value ||
    !hasOlderMessages.value ||
    messages.value.length === 0
  ) {
    return;
  }

  const targetKey = activeChat.value.chatKey;

  loadingOlderMessages.value = true;

  try {
    const res = await fetchChatMessages(targetKey, {
      limit: MESSAGE_PAGE_SIZE,
      beforeId: messages.value[0]!.id,
      search: messageSearch.value.trim(),
    });

    if (activeChat.value?.chatKey !== targetKey) {
      return;
    }

    const existing = new Set(messages.value.map((m) => m.id));
    const older = res.items.filter((m) => !existing.has(m.id));

    if (older.length > 0) {
      messages.value = [...older, ...messages.value];
    }

    hasOlderMessages.value = res.items.length >= MESSAGE_PAGE_SIZE;
  } catch (err) {
    message.error(err instanceof Error ? err.message : "加载更早消息失败");
  } finally {
    loadingOlderMessages.value = false;
  }
}

// Reconcile tail updates (recalls, asset transcripts, reactions, traceSummary) AND catch >30 bursts via afterId.
async function pollLatestMessages() {
  if (
    !activeChat.value ||
    messageSearch.value.trim() ||
    loadingMessages.value
  ) {
    return;
  }

  const targetKey = activeChat.value.chatKey;

  try {
    const prevLastId = messages.value.at(-1)?.id ?? 0;
    const latest = (
      await fetchChatMessages(targetKey, { limit: MESSAGE_PAGE_SIZE })
    ).items;

    if (activeChat.value?.chatKey !== targetKey) {
      return;
    }

    if (messages.value.length === 0) {
      messages.value = latest;
      hasOlderMessages.value = latest.length >= MESSAGE_PAGE_SIZE;

      return;
    }

    let mergedIncoming = latest;

    if (prevLastId > 0 && latest.length > 0 && latest[0]!.id > prevLastId) {
      const gap = (
        await fetchChatMessages(targetKey, {
          limit: 200,
          afterId: prevLastId,
        })
      ).items;

      mergedIncoming = [...gap, ...latest];
    }

    const byId = new Map<number, ChatMessageView>();

    for (const m of messages.value) {
      byId.set(m.id, m);
    }

    for (const m of mergedIncoming) {
      byId.set(m.id, m);
    }

    messages.value = [...byId.values()].sort(
      (a, b) => a.sentAt - b.sentAt || a.id - b.id,
    );
  } catch {
    // Keep existing timeline on transient SSE refresh errors.
  }
}

useLiveRefresh({
  events: ["message_update", "delivery_update", "job_update"],
  debounceMs: 250,
  enabled: () => activeChat.value !== null && !messageSearch.value.trim(),
  match: (_type, data) => {
    const ev = data as { chatKey?: string | null };

    return !ev.chatKey || ev.chatKey === activeChat.value!.chatKey;
  },
  refresh: () => pollLatestMessages(),
});

useLiveRefresh({
  events: ["message_update", "delivery_update"],
  debounceMs: 600,
  refresh: () => loadChats(true),
});

async function handleInject() {
  if (!activeChat.value || !injectContent.value.trim()) {
    message.warning("请输入指令内容");

    return;
  }

  injecting.value = true;

  try {
    await apiFetch(
      `/api/admin/chats/${encodeURIComponent(activeChat.value.chatKey)}/inject`,
      {
        method: "POST",
        body: JSON.stringify({ content: injectContent.value.trim() }),
      },
    );
    injectContent.value = "";
    message.success("指令已进入执行队列");
  } catch (err) {
    message.error(err instanceof Error ? err.message : "下发失败");
  } finally {
    injecting.value = false;
  }
}

async function openMessageTrace(msg: ChatMessageView) {
  const seq = ++traceReqSeq;

  activeTraceMessage.value = msg;
  activeMessageTrace.value = null;
  traceError.value = null;
  traceDrawerOpen.value = true;
  traceLoading.value = true;

  try {
    const trace = await apiFetch<AiTraceView>(
      `/api/admin/messages/${msg.id}/trace`,
    );

    if (seq === traceReqSeq) {
      activeMessageTrace.value = trace;
    }
  } catch (err) {
    if (seq === traceReqSeq) {
      traceError.value =
        err instanceof Error ? err.message : "加载消息 AI 追踪失败";
    }
  } finally {
    if (seq === traceReqSeq) {
      traceLoading.value = false;
    }
  }
}

async function collectAssetAsSticker(assetId: number) {
  collectingAssetId.value = assetId;

  try {
    const res = await apiFetch<{ created: boolean }>(
      `/api/admin/stickers/from-asset/${assetId}`,
      { method: "POST" },
    );

    message.success(
      res.created ? "已收进表情包库并上架" : "该图片已在表情包库中",
    );
  } catch (err) {
    message.error(err instanceof Error ? err.message : "收录表情包失败");
  } finally {
    collectingAssetId.value = null;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let filterTimer: ReturnType<typeof setTimeout> | null = null;

watch(filterKind, syncUrl);
watch(filterText, () => {
  if (filterTimer) {
    clearTimeout(filterTimer);
  }

  filterTimer = setTimeout(syncUrl, 240);
});
watch(messageSearch, () => {
  if (!activeChat.value) {
    return;
  }

  if (searchTimer) {
    clearTimeout(searchTimer);
  }

  searchTimer = setTimeout(() => {
    syncUrl();
    void loadMessages();
  }, 260);
});
watch(isMobile, (mobile) => {
  if (!mobile) {
    mobileShowDetail.value = false;
  }
});
watch(
  () => route.query,
  (q) => {
    const nextKind: "all" | ChatKind =
      q.kind === "group" || q.kind === "private" ? q.kind : "all";
    const nextQ = typeof q.q === "string" ? q.q : "";
    const nextSearch = typeof q.search === "string" ? q.search : "";
    const nextKey =
      (typeof q.chatKey === "string" && q.chatKey) ||
      (typeof q.chat === "string" && q.chat) ||
      "";

    if (nextKind !== filterKind.value) {
      filterKind.value = nextKind;
    }

    if (nextQ !== filterText.value) {
      filterText.value = nextQ;
    }

    if (nextSearch !== messageSearch.value) {
      messageSearch.value = nextSearch;
    }

    if (nextKey && nextKey !== selectedChatKey.value) {
      const match = chats.value.find((c) => c.chatKey === nextKey);

      if (match) {
        void selectChat(match, { syncQuery: false, preserveSearch: true });
      }
    }
  },
);

onMounted(async () => {
  await loadChats();
  const queryChat =
    (typeof route.query.chatKey === "string" && route.query.chatKey) ||
    (typeof route.query.chat === "string" && route.query.chat) ||
    "";
  const target =
    (queryChat && chats.value.find((c) => c.chatKey === queryChat)) ||
    (isMobile.value ? null : chats.value[0]);

  if (target) {
    await selectChat(target, { syncQuery: false, preserveSearch: true });
  }
});

onUnmounted(() => {
  if (searchTimer) {
    clearTimeout(searchTimer);
  }

  if (filterTimer) {
    clearTimeout(filterTimer);
  }
});
</script>

<template>
  <div class="chats-page">
    <div class="chats-workspace">
      <NCard
        v-show="!isMobile || !mobileShowDetail"
        class="chats-pane"
        content-style="padding: 10px; display: flex; flex-direction: column; gap: 8px; height: 100%; min-height: 0;"
        size="small"
      >
        <div class="sider-top">
          <strong>会话 ({{ chats.length }})</strong>
          <NSpace :size="4">
            <NButton
              :loading="syncing"
              quaternary
              size="tiny"
              @click="handleSyncGroups"
            >
              <template #icon>
                <RefreshCw :size="13" />
              </template>
              同步群
            </NButton>
            <NButton size="tiny" type="primary" @click="createModalOpen = true">
              <template #icon>
                <Plus :size="13" />
              </template>
              登记
            </NButton>
          </NSpace>
        </div>

        <NRadioGroup
          v-model:value="filterKind"
          class="kind-switch"
          size="small"
        >
          <NRadioButton value="all">全部</NRadioButton>
          <NRadioButton value="group">群聊</NRadioButton>
          <NRadioButton value="private">私聊</NRadioButton>
        </NRadioGroup>

        <NInput
          v-model:value="filterText"
          clearable
          placeholder="搜索群名、昵称或号码"
          size="small"
        >
          <template #prefix>
            <Search :size="13" />
          </template>
        </NInput>

        <div class="chat-list">
          <NEmpty
            v-if="!loading && filteredChats.length === 0"
            class="py-empty"
            description="暂无匹配会话"
          />
          <button
            v-for="chat in filteredChats"
            :key="chat.chatKey"
            class="chat-row"
            :class="{
              active: chat.chatKey === selectedChatKey,
              disabled: !chat.enabled,
            }"
            type="button"
            @click="selectChat(chat)"
          >
            <NAvatar round :size="34" :src="chatAvatar(chat)" />
            <div class="chat-row-main">
              <div class="chat-row-head">
                <span class="chat-row-title">
                  {{ chat.title || chat.chatId }}
                </span>
                <span class="chat-row-sub tabular">
                  {{ formatTime(chat.updatedAt) }}
                </span>
              </div>
              <div class="chat-row-meta">
                <span class="status-dot" :class="chat.enabled ? 'on' : 'off'" />
                <span>
                  {{
                    chat.kind === "private"
                      ? chat.enabled
                        ? "私聊"
                        : "已停用"
                      : TRIGGER_LABELS[chat.triggerMode]
                  }}
                </span>
                <span class="mono ml-auto chat-row-id">{{ chat.chatId }}</span>
              </div>
            </div>
          </button>
        </div>
      </NCard>

      <NCard
        v-show="!isMobile || mobileShowDetail"
        class="chats-pane"
        content-style="padding: 0; display: flex; flex-direction: column; height: 100%; min-height: 0;"
        size="small"
      >
        <template v-if="activeChat">
          <div class="chat-header">
            <div class="chat-header-left">
              <NButton
                v-if="isMobile"
                quaternary
                size="small"
                @click="mobileShowDetail = false"
              >
                <template #icon>
                  <ChevronLeft :size="16" />
                </template>
              </NButton>
              <NAvatar round :size="32" :src="chatAvatar(activeChat)" />
              <div class="chat-row-main">
                <div class="chat-header-title">
                  {{ activeChat.title || activeChat.chatId }}
                </div>
                <div class="mono muted chat-row-sub">
                  {{ activeChat.chatKey }}
                </div>
              </div>
            </div>

            <NSpace align="center" :size="8" wrap>
              <NSpace align="center" :size="6">
                <NText class="sub-note" depth="3">启用</NText>
                <NSwitch
                  size="small"
                  :value="activeChat.enabled"
                  @update:value="
                    (v: boolean) => patchChat(activeChat!, { enabled: v })
                  "
                />
              </NSpace>
              <NSelect
                v-if="activeChat.kind === 'group'"
                class="w-sm"
                :options="TRIGGER_OPTIONS"
                size="small"
                :value="activeChat.triggerMode"
                @update:value="
                  (v: TriggerMode) => patchChat(activeChat!, { triggerMode: v })
                "
              />
              <NButton
                :loading="busyBackfill === activeChat.chatKey"
                secondary
                size="small"
                @click="handleBackfill(activeChat)"
              >
                <template #icon>
                  <Download :size="13" />
                </template>
                补录更早
              </NButton>
              <NButton
                v-if="activeChat.kind === 'group'"
                :loading="busyDigest === activeChat.chatKey"
                secondary
                size="small"
                @click="handleDigest(activeChat)"
              >
                <template #icon>
                  <FileText :size="13" />
                </template>
                生成摘要
              </NButton>
              <NButton
                v-if="activeChat.kind === 'group'"
                secondary
                size="small"
                @click="
                  styleDraft = activeChat.stylePrompt ?? '';
                  styleModalOpen = true;
                "
              >
                <template #icon>
                  <Sparkles :size="13" />
                </template>
                群风格
              </NButton>
            </NSpace>
          </div>

          <div class="chat-search-bar">
            <NInput
              v-model:value="messageSearch"
              clearable
              placeholder="搜索当前会话消息内容或发送者"
              size="small"
              @keyup.enter="loadMessages"
            >
              <template #prefix>
                <Search :size="13" />
              </template>
            </NInput>
            <NButton
              :loading="loadingMessages"
              size="small"
              @click="loadMessages"
            >
              <template #icon>
                <RefreshCw :size="13" />
              </template>
              刷新
            </NButton>
          </div>

          <div class="chat-stream-wrap">
            <ChronoVirtualList
              class="chat-stream-shell"
              empty-text="暂无消息记录"
              :has-older="hasOlderMessages"
              :item-size="52"
              :items="messages"
              key-field="id"
              :loading-older="loadingOlderMessages"
              @load-older="loadOlderMessages"
            >
              <template #default="{ item: msg }">
                <ChatMessageItem
                  :collecting-asset-id
                  :msg
                  @collect-sticker="collectAssetAsSticker"
                  @open-trace="openMessageTrace"
                />
              </template>
            </ChronoVirtualList>
          </div>

          <div class="chat-composer">
            <NInput
              v-model:value="injectContent"
              :autosize="{ minRows: 1, maxRows: 4 }"
              placeholder="向该会话下发管理指令唤醒树莓娘（Ctrl+Enter 发送）"
              size="small"
              type="textarea"
              @keydown="
                (e: KeyboardEvent) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleInject();
                  }
                }
              "
            />
            <NButton
              :disabled="!injectContent.trim()"
              :loading="injecting"
              size="small"
              type="primary"
              @click="handleInject"
            >
              <template #icon>
                <Send :size="13" />
              </template>
              发送指令
            </NButton>
          </div>
        </template>

        <div v-else class="chat-empty-wrap">
          <NEmpty description="从左侧选择一个会话查看消息并管理配置" />
        </div>
      </NCard>
    </div>

    <NModal
      v-model:show="createModalOpen"
      class="modal-sm"
      preset="card"
      title="登记会话"
    >
      <NForm label-placement="top" size="small">
        <NFormItem label="类型">
          <NSelect
            v-model:value="createForm.kind"
            :options="[
              { label: '群聊', value: 'group' },
              { label: '私聊', value: 'private' },
            ]"
          />
        </NFormItem>
        <NFormItem label="群号 / QQ 号">
          <NInput
            v-model:value="createForm.chatId"
            placeholder="例如 10248888"
          />
        </NFormItem>
        <NFormItem label="显示名称">
          <NInput
            v-model:value="createForm.title"
            :placeholder="
              createForm.kind === 'private'
                ? '留空自动获取昵称'
                : '留空自动获取群名'
            "
          />
        </NFormItem>
        <NFormItem v-if="createForm.kind === 'group'" label="触发策略">
          <NSelect
            v-model:value="createForm.triggerMode"
            :options="TRIGGER_OPTIONS"
          />
        </NFormItem>
        <NFormItem label="启用状态">
          <NSwitch v-model:value="createForm.enabled" />
        </NFormItem>
        <NSpace justify="end">
          <NButton @click="createModalOpen = false">取消</NButton>
          <NButton :loading="creating" type="primary" @click="handleCreateChat">
            保存
          </NButton>
        </NSpace>
      </NForm>
    </NModal>

    <NModal
      v-model:show="styleModalOpen"
      class="modal-md"
      preset="card"
      title="分群表达风格"
    >
      <NForm label-placement="top" size="small">
        <NFormItem label="风格提示（留空沿用默认）">
          <NInput
            v-model:value="styleDraft"
            maxlength="600"
            placeholder="例如：本群技术讨论为主，回复直给简洁"
            :rows="5"
            show-count
            type="textarea"
          />
        </NFormItem>
        <NSpace justify="space-between">
          <NButton
            :loading="generatingStyle"
            secondary
            size="small"
            @click="handleGenerateStyle"
          >
            <template #icon>
              <Sparkles :size="13" />
            </template>
            从近期聊天提炼
          </NButton>
          <NSpace :size="8">
            <NButton size="small" @click="styleDraft = ''">清空</NButton>
            <NButton
              :loading="savingStyle"
              size="small"
              type="primary"
              @click="handleSaveStyle"
            >
              保存风格
            </NButton>
          </NSpace>
        </NSpace>
      </NForm>
    </NModal>

    <NDrawer
      v-model:show="traceDrawerOpen"
      placement="right"
      :width="isMobile ? '94vw' : 760"
    >
      <NDrawerContent
        closable
        :title="
          activeTraceMessage
            ? `消息追踪 · ${activeTraceMessage.senderName || activeTraceMessage.userId}`
            : '消息 AI 追踪'
        "
      >
        <div v-if="traceLoading" class="trace-drawer-state">
          <NSpin size="medium" />
        </div>
        <NAlert v-else-if="traceError" type="error">{{ traceError }}</NAlert>
        <TraceInspector
          v-else-if="activeMessageTrace"
          hide-jump-to-chat
          :trace="activeMessageTrace"
        />
        <div v-else class="trace-drawer-state">
          <NEmpty description="该消息暂无关联 AI 追踪" />
        </div>
      </NDrawerContent>
    </NDrawer>
  </div>
</template>

<style scoped>
.chats-page {
  height: calc(100vh - 88px);
  min-height: 480px;
}

.chats-workspace {
  display: grid;
  grid-template-columns: 296px minmax(0, 1fr);
  gap: 12px;
  height: 100%;
  min-height: 0;
}

.chats-pane {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.sider-top,
.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.kind-switch {
  display: flex;
  width: 100%;
}

.kind-switch :deep(.n-radio-button) {
  flex: 1;
  text-align: center;
}

.chat-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.chat-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 9px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.chat-row:hover,
.chat-row.active {
  background: var(--berry-inset);
}

.chat-row.active {
  border-color: var(--berry-accent);
}

.chat-row.disabled {
  opacity: 0.62;
}

.chat-row-main {
  flex: 1;
  min-width: 0;
}

.chat-row-head,
.chat-row-meta {
  display: flex;
  align-items: center;
  gap: 6px;
}

.chat-row-head {
  justify-content: space-between;
}

.chat-row-meta {
  margin-top: 2px;
  font-size: 11px;
  color: var(--berry-muted);
}

.chat-row-title,
.chat-row-id,
.chat-header-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chat-row-title {
  font-weight: 600;
}

.chat-row-sub {
  font-size: 11px;
  color: var(--berry-muted);
  flex-shrink: 0;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex-shrink: 0;
}

.status-dot.on {
  background: var(--berry-success);
}

.status-dot.off {
  background: var(--berry-muted);
}

.chat-header {
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid var(--berry-border);
  flex-shrink: 0;
}

.chat-header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.chat-header-title {
  font-size: 15px;
  font-weight: 600;
}

.chat-search-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--berry-border);
  flex-shrink: 0;
}

.chat-stream-wrap {
  flex: 1;
  min-height: 0;
  padding: 8px 14px 0;
  display: flex;
  flex-direction: column;
}

.chat-stream-shell {
  flex: 1;
  min-height: 0;
  height: 100%;
}

.chat-composer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--berry-border);
  flex-shrink: 0;
}

.chat-empty-wrap,
.trace-drawer-state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 200px;
  padding: 24px;
}

@media (max-width: 859px) {
  .chats-page {
    height: calc(100vh - 82px);
  }

  .chats-workspace {
    grid-template-columns: 1fr;
  }

  .chat-header,
  .chat-search-bar,
  .chat-stream-wrap,
  .chat-composer {
    padding-left: 10px;
    padding-right: 10px;
  }
}
</style>
