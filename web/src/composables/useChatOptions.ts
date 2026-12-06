import { computed, onMounted, ref } from "vue";

import { apiFetch } from "../api/client.ts";

export interface KnownChatItem {
  chatKey: string;
  kind: "group" | "private";
  chatId: string;
  title: string;
}

export interface KnownUserItem {
  userId: string;
  name: string;
}

const CACHE_TTL_MS = 60_000;
const chats = ref<KnownChatItem[]>([]);
const users = ref<KnownUserItem[]>([]);
let loadedAt = 0;
let inflight: Promise<void> | null = null;

async function ensureLoaded(force = false): Promise<void> {
  if (!force && loadedAt > 0 && Date.now() - loadedAt < CACHE_TTL_MS) {
    return;
  }

  if (inflight) {
    return inflight;
  }

  inflight = Promise.all([
    apiFetch<{ items: KnownChatItem[] }>("/api/admin/chats"),
    apiFetch<{ items: KnownUserItem[] }>("/api/admin/users"),
  ])
    .then(([chatRes, userRes]) => {
      chats.value = chatRes.items;
      users.value = userRes.items;
      loadedAt = Date.now();
    })
    .catch(() => {
      // Non-critical autocomplete helper; keep previous data.
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
}

const chatOptions = computed(() =>
  chats.value.map((c) => ({
    label: c.title ? `${c.title} (${c.chatKey})` : c.chatKey,
    value: c.chatKey,
  })),
);

const groupOptions = computed(() =>
  chats.value
    .filter((c) => c.kind === "group")
    .map((c) => ({
      label: c.title ? `${c.title} (${c.chatKey})` : c.chatKey,
      value: c.chatKey,
    })),
);

const userOptions = computed(() =>
  users.value.map((u) => ({
    label: u.name && u.name !== u.userId ? `${u.name} (${u.userId})` : u.userId,
    value: u.userId,
  })),
);

const chatTitleMap = computed(
  () =>
    new Map(
      chats.value.filter((c) => c.title).map((c) => [c.chatKey, c.title]),
    ),
);

const userNameMap = computed(
  () => new Map(users.value.map((u) => [u.userId, u.name])),
);

export function useChatOptions() {
  onMounted(() => {
    void ensureLoaded();
  });

  return {
    chats,
    users,
    chatOptions,
    groupOptions,
    userOptions,
    chatTitle: (chatKey: string) => chatTitleMap.value.get(chatKey) ?? chatKey,
    userName: (userId: string) => userNameMap.value.get(userId) ?? "",
    refreshOptions: () => ensureLoaded(true),
  };
}
