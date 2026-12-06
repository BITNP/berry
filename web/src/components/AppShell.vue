<script setup lang="ts">
import {
  BookOpen,
  Brain,
  Clock,
  Cpu,
  LayoutDashboard,
  LogOut,
  Menu,
  MessagesSquare,
  Moon,
  Pause,
  Play,
  ScrollText,
  SlidersHorizontal,
  Smile,
  Sun,
  UserCheck,
} from "@lucide/vue";
import type { MenuOption } from "naive-ui";
import {
  NAvatar,
  NButton,
  NDrawer,
  NDrawerContent,
  NIcon,
  NLayout,
  NLayoutContent,
  NLayoutHeader,
  NLayoutSider,
  NMenu,
  NTag,
  NTooltip,
  useMessage,
} from "naive-ui";
import type { Component } from "vue";
import { computed, h, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import { apiFetch } from "../api/client.ts";
import { logout, useAuth } from "../composables/useAuth.ts";
import {
  useEventStream,
  useLiveRefresh,
} from "../composables/useEventStream.ts";
import { useShellStatus } from "../composables/useShellStatus.ts";
import { useTheme } from "../composables/useTheme.ts";
import { useIsMobile } from "../composables/useViewport.ts";

const route = useRoute();
const router = useRouter();
const auth = useAuth();
const message = useMessage();
const { theme, toggle: toggleTheme } = useTheme();
const isMobile = useIsMobile(859);
const { status, refresh: loadStatus } = useShellStatus();

const mobileDrawerOpen = ref(false);
const togglingPause = ref(false);

const { connected: sseConnected } = useEventStream(() => undefined);

useLiveRefresh({
  events: ["job_update", "delivery_update", "message_update"],
  debounceMs: 500,
  refresh: () => loadStatus(),
});

const renderIcon = (icon: Component) => () =>
  h(NIcon, null, { default: () => h(icon, { size: 16 }) });

const menuOptions: MenuOption[] = [
  {
    type: "group",
    label: "监控",
    key: "grp-monitor",
    children: [
      { key: "/overview", label: "概览", icon: renderIcon(LayoutDashboard) },
      { key: "/ai", label: "运行追踪", icon: renderIcon(Cpu) },
      { key: "/logs", label: "系统日志", icon: renderIcon(ScrollText) },
    ],
  },
  {
    type: "group",
    label: "内容",
    key: "grp-content",
    children: [
      { key: "/chats", label: "会话", icon: renderIcon(MessagesSquare) },
      { key: "/memories", label: "长期记忆", icon: renderIcon(Brain) },
      { key: "/jargon", label: "群内黑话", icon: renderIcon(BookOpen) },
      { key: "/impressions", label: "成员印象", icon: renderIcon(UserCheck) },
      { key: "/stickers", label: "表情包库", icon: renderIcon(Smile) },
    ],
  },
  {
    type: "group",
    label: "系统",
    key: "grp-system",
    children: [
      { key: "/schedules", label: "定时任务", icon: renderIcon(Clock) },
      {
        key: "/settings",
        label: "系统设置",
        icon: renderIcon(SlidersHorizontal),
      },
    ],
  },
];

const currentTitle = computed(() =>
  typeof route.meta.title === "string" ? route.meta.title : "控制台",
);

const userRoleLabel = computed(() =>
  auth.devAuthBypass
    ? "开发免登"
    : auth.user?.permissions.systemAdmin
      ? "系统管理员"
      : "网协管理层",
);

const botAvatarUrl = computed(() =>
  status.value?.botQQ ? `/api/admin/avatars/user/${status.value.botQQ}` : "",
);

const botDisplayName = computed(() => {
  const acc = status.value?.botAccount;

  if (acc?.nickname) {
    return `${acc.nickname} (${acc.user_id})`;
  }

  return status.value?.botQQ ? `QQ ${status.value.botQQ}` : "Berry";
});

const gatewayState = computed(() => {
  const s = status.value;

  if (!s) {
    return null;
  }

  if (s.gatewayHealth.reachable && s.gatewayStreamConnected) {
    return {
      type: "success" as const,
      dot: "ok",
      tip: "Message Gateway 在线，事件流已连接",
    };
  }

  if (s.gatewayHealth.reachable) {
    return {
      type: "warning" as const,
      dot: "warn",
      tip: "Message Gateway 在线，事件流未连接",
    };
  }

  return {
    type: "error" as const,
    dot: "",
    tip: s.gatewayHealth.configured
      ? "Message Gateway 不可达"
      : "未配置 Gateway URL",
  };
});

async function handleSelectMenu(key: string) {
  mobileDrawerOpen.value = false;
  if (key !== route.path) {
    await router.push(key);
  }
}

watch(
  () => [route.fullPath, isMobile.value],
  () => {
    mobileDrawerOpen.value = false;
  },
);

async function handleToggleBotPause() {
  if (!status.value || togglingPause.value) {
    return;
  }

  togglingPause.value = true;

  try {
    const res = await apiFetch<{ botPaused: boolean }>("/api/admin/bot/state", {
      method: "POST",
      body: JSON.stringify({ paused: !status.value.botPaused }),
    });

    status.value.botPaused = res.botPaused;
    message.success(
      res.botPaused ? "已暂停被动应答（仍持续记录消息）" : "已恢复自动应答",
    );
  } catch (err) {
    message.error(err instanceof Error ? err.message : "切换状态失败");
  } finally {
    togglingPause.value = false;
  }
}

async function handleLogout() {
  await logout();
  await router.replace("/login");
}

let statusTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  void loadStatus();
  statusTimer = setInterval(() => {
    void loadStatus();
  }, 30_000);
});

onUnmounted(() => {
  if (statusTimer) {
    clearInterval(statusTimer);
  }
});
</script>

<template>
  <NLayout class="layout-root" has-sider position="absolute">
    <NLayoutSider
      v-if="!isMobile"
      bordered
      content-style="height: 100%;"
      :width="196"
    >
      <div class="sider-inner">
        <div class="brand-header">
          <span class="brand-dot" />
          <span class="brand-name">Berry</span>
          <span class="brand-sub">树莓娘</span>
        </div>

        <div class="sider-menu-scroll">
          <NMenu
            :indent="0"
            :options="menuOptions"
            :root-indent="16"
            :value="route.path"
            @update:value="handleSelectMenu"
          />
        </div>

        <div class="sider-footer">
          <div class="user-card">
            <NAvatar
              v-if="auth.user?.avatar"
              round
              :size="28"
              :src="auth.user.avatar"
            />
            <NAvatar v-else round :size="28">
              {{ (auth.user?.name || "A").slice(0, 1).toUpperCase() }}
            </NAvatar>
            <div class="user-meta">
              <div class="user-name">{{ auth.user?.name || "管理员" }}</div>
              <div class="user-role">{{ userRoleLabel }}</div>
            </div>
          </div>
          <NButton block quaternary size="small" @click="handleLogout">
            <template #icon>
              <LogOut :size="14" />
            </template>
            退出登录
          </NButton>
        </div>
      </div>
    </NLayoutSider>

    <NDrawer
      v-model:show="mobileDrawerOpen"
      :auto-focus="false"
      placement="left"
      :width="220"
    >
      <NDrawerContent
        body-content-style="padding: 10px 8px;"
        title="Berry 树莓娘"
      >
        <NMenu
          :indent="0"
          :options="menuOptions"
          :root-indent="16"
          :value="route.path"
          @update:value="handleSelectMenu"
        />
        <template #footer>
          <div class="drawer-footer-col">
            <div class="user-name sub-note">
              {{ auth.user?.name || "管理员" }}
            </div>
            <NButton block size="small" @click="handleLogout">
              <template #icon>
                <LogOut :size="14" />
              </template>
              退出登录
            </NButton>
          </div>
        </template>
      </NDrawerContent>
    </NDrawer>

    <NLayout
      class="layout-main"
      content-style="display: flex; flex-direction: column; height: 100%;"
    >
      <NLayoutHeader bordered class="shell-header">
        <div class="header-left">
          <NButton
            v-if="isMobile"
            aria-label="打开导航"
            quaternary
            size="small"
            @click="mobileDrawerOpen = true"
          >
            <template #icon>
              <Menu :size="16" />
            </template>
          </NButton>
          <span class="header-title">{{ currentTitle }}</span>
        </div>

        <div class="header-right">
          <div v-if="status" class="bot-chip">
            <NAvatar v-if="botAvatarUrl" round :size="22" :src="botAvatarUrl" />
            <span v-if="!isMobile" class="bot-label">{{ botDisplayName }}</span>
            <NTag size="small" :type="status.botPaused ? 'warning' : 'success'">
              {{ status.botPaused ? "已暂停" : "运行中" }}
            </NTag>
            <NButton
              :loading="togglingPause"
              secondary
              size="tiny"
              :type="status.botPaused ? 'primary' : 'default'"
              @click="handleToggleBotPause"
            >
              <template #icon>
                <Play v-if="status.botPaused" :size="12" />
                <Pause v-else :size="12" />
              </template>
              {{ status.botPaused ? "恢复" : "暂停" }}
            </NButton>
          </div>

          <NButton
            v-if="status && status.activeBackgroundJobs > 0"
            secondary
            size="tiny"
            type="info"
            @click="router.push('/ai')"
          >
            <span class="dot ok" />
            后台任务 {{ status.activeBackgroundJobs }}
          </NButton>

          <NTooltip v-if="gatewayState">
            <template #trigger>
              <NTag size="small" :type="gatewayState.type">
                <span class="dot" :class="gatewayState.dot" />
                网关
              </NTag>
            </template>
            {{ gatewayState.tip }}
          </NTooltip>

          <NTooltip>
            <template #trigger>
              <span class="sse-badge">
                <span class="dot" :class="{ ok: sseConnected }" />
                <span v-if="!isMobile">实时流</span>
              </span>
            </template>
            {{ sseConnected ? "SSE 事件流已连接" : "SSE 重连中" }}
          </NTooltip>

          <NTooltip>
            <template #trigger>
              <NButton
                aria-label="切换明暗主题"
                quaternary
                size="small"
                @click="toggleTheme"
              >
                <template #icon>
                  <Sun v-if="theme === 'dark'" :size="15" />
                  <Moon v-else :size="15" />
                </template>
              </NButton>
            </template>
            {{ theme === "dark" ? "切换到浅色外观" : "切换到深色外观" }}
          </NTooltip>
        </div>
      </NLayoutHeader>

      <NLayoutContent class="shell-main">
        <div class="content-container">
          <slot />
        </div>
      </NLayoutContent>
    </NLayout>
  </NLayout>
</template>

<style scoped>
.layout-root {
  height: 100vh;
  overflow: hidden;
}

.layout-main {
  height: 100%;
  min-width: 0;
}

.drawer-footer-col,
.sider-footer {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.drawer-footer-col {
  width: 100%;
}

.sider-inner {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 10px 8px;
  overflow: hidden;
}

.sider-menu-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.brand-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px 12px;
}

.brand-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  background: var(--berry-accent);
  flex-shrink: 0;
}

.brand-name {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.brand-sub,
.user-role,
.sse-badge {
  font-size: 12px;
  color: var(--berry-muted);
}

.user-role {
  font-size: 11px;
}

.sider-footer {
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--berry-border);
}

.user-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
}

.user-meta {
  min-width: 0;
}

.user-name {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.shell-header {
  height: 48px;
  flex-shrink: 0;
  padding: 0 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.header-left,
.header-right,
.bot-chip {
  display: flex;
  align-items: center;
  gap: 8px;
}

.header-left {
  min-width: 0;
  flex-shrink: 0;
}

.header-title {
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
}

.bot-label {
  font-size: 12px;
  font-weight: 500;
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sse-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--berry-error);
  margin-right: 4px;
}

.dot.ok {
  background: var(--berry-success);
}

.dot.warn {
  background: var(--berry-warning);
}

.sse-badge .dot {
  margin-right: 0;
}

.shell-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.content-container {
  max-width: 1600px;
  margin: 0 auto;
  padding: 18px 20px 32px;
}

@media (max-width: 640px) {
  .bot-label {
    display: none;
  }

  .shell-header {
    padding: 0 8px;
    gap: 6px;
    overflow: hidden;
  }

  .header-title {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .header-right {
    gap: 5px;
    flex-shrink: 0;
  }

  .bot-chip {
    gap: 4px;
  }

  .content-container {
    padding: 14px 12px 24px;
  }
}

@media (max-width: 480px) {
  .header-title {
    max-width: 92px;
  }

  .bot-chip :deep(.n-avatar) {
    display: none;
  }
}
</style>
