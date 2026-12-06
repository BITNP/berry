<script setup lang="ts">
import { Sparkles } from "@lucide/vue";
import { NAvatar, NButton, NTag, NText } from "naive-ui";
import { computed } from "vue";

import type { MessageTraceSummary } from "../utils/ai.ts";
import { gateActionMeta } from "../utils/ai.ts";
import { formatTime } from "../utils/format.ts";

export interface MessageAssetView {
  id: number;
  messageId: number;
  kind: "image" | "audio" | "forward" | "file";
  rawUrl: string;
  filePath: string | null;
  mimeType: string;
  transcript: string | null;
  status: "pending" | "ready" | "failed";
  error: string | null;
}

export interface ChatMessageView {
  id: number;
  onebotMessageId: string;
  userId: string;
  senderName: string;
  text: string;
  isBot: boolean;
  mentionedBot: boolean;
  recalledAt: number | null;
  sentAt: number;
  assets: MessageAssetView[];
  reactions: { emojiId: string; emojiName: string; count: number }[];
  traceSummary?: MessageTraceSummary;
}

const emit = defineEmits<{
  openTrace: [msg: ChatMessageView];
  collectSticker: [assetId: number];
}>();

const props = defineProps<{
  msg: ChatMessageView;
  collectingAssetId: number | null;
}>();

const ASSET_LABELS: Record<MessageAssetView["kind"], string> = {
  image: "图片识别",
  audio: "语音转写",
  forward: "合并转发",
  file: "附件",
};

const gateMeta = computed(() =>
  gateActionMeta(props.msg.traceSummary?.gateAction, "分流 · "),
);
</script>

<template>
  <div class="timeline-row">
    <div class="timeline-item" :class="{ bot: msg.isBot }">
      <NAvatar
        round
        :size="28"
        :src="`/api/admin/avatars/user/${msg.userId}`"
      />
      <div class="timeline-body">
        <div class="timeline-meta">
          <strong class="sender-name">
            {{ msg.senderName || msg.userId }}
          </strong>
          <span class="mono muted sub-xs">{{ msg.userId }}</span>
          <NTag v-if="msg.isBot" size="tiny" type="primary">树莓娘</NTag>
          <NTag v-if="msg.mentionedBot" size="tiny" type="info">@提及</NTag>
          <NTag v-if="msg.recalledAt" size="tiny" type="warning">已撤回</NTag>
          <span class="tabular muted sub-xs ml-auto">
            {{ formatTime(msg.sentAt) }}
          </span>
        </div>

        <div class="msg-text pre-wrap">{{ msg.text }}</div>

        <div v-if="msg.assets.length > 0" class="asset-list">
          <div v-for="asset in msg.assets" :key="asset.id" class="asset-card">
            <template v-if="asset.kind === 'image' && asset.filePath">
              <a
                :href="`/api/admin/assets/${asset.id}/raw`"
                rel="noreferrer"
                target="_blank"
              >
                <img
                  alt="消息图片"
                  class="asset-image"
                  loading="lazy"
                  :src="`/api/admin/assets/${asset.id}/raw`"
                />
              </a>
              <NButton
                class="mt-xs"
                :loading="collectingAssetId === asset.id"
                quaternary
                size="tiny"
                @click="emit('collectSticker', asset.id)"
              >
                收进表情包库
              </NButton>
            </template>
            <div v-if="asset.transcript || asset.error" class="asset-note">
              <NTag class="mr-xs" size="tiny">
                {{ ASSET_LABELS[asset.kind] }}
              </NTag>
              <NText v-if="asset.transcript">{{ asset.transcript }}</NText>
              <NText v-else type="error">{{ asset.error }}</NText>
            </div>
          </div>
        </div>

        <div v-if="msg.reactions.length > 0" class="reaction-row">
          <NTag v-for="r in msg.reactions" :key="r.emojiId" round size="small">
            {{ r.emojiName }} × {{ r.count }}
          </NTag>
        </div>

        <div v-if="msg.traceSummary?.hasTrace" class="trace-bar">
          <NTag
            v-if="gateMeta"
            size="tiny"
            :title="msg.traceSummary.gateReason || undefined"
            :type="gateMeta.type"
          >
            {{ gateMeta.label }}
          </NTag>
          <NTag v-if="msg.traceSummary.aiErrors > 0" size="tiny" type="error">
            AI 异常 · {{ msg.traceSummary.aiErrors }}/{{
              msg.traceSummary.aiCalls
            }}
          </NTag>
          <span v-else-if="msg.traceSummary.aiCalls > 0" class="muted tabular">
            AI {{ msg.traceSummary.aiCalls }} 步
          </span>
          <span v-if="msg.traceSummary.gateReason" class="trace-reason muted">
            {{ msg.traceSummary.gateReason }}
          </span>
          <button
            class="trace-btn ml-auto"
            type="button"
            @click="emit('openTrace', msg)"
          >
            <Sparkles :size="12" />
            <span>查看追踪</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.timeline-row {
  padding-bottom: 10px;
}

.timeline-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--berry-border);
  border-radius: 6px;
  background: var(--berry-surface);
}

.timeline-item.bot {
  background: var(--berry-inset);
}

.timeline-body {
  flex: 1;
  min-width: 0;
}

.timeline-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.sub-xs {
  font-size: 11px;
}

.msg-text {
  line-height: 1.55;
}

.asset-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}

.asset-card {
  padding: 8px;
  border-radius: 6px;
  border: 1px solid var(--berry-border);
  background: var(--berry-inset);
}

.asset-image {
  display: block;
  max-width: 240px;
  max-height: 180px;
  border-radius: 4px;
  object-fit: contain;
}

.asset-note {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
}

.reaction-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.trace-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--berry-border);
  font-size: 11px;
}

.trace-reason {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 340px;
}

.trace-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--berry-border);
  border-radius: 4px;
  background: transparent;
  color: var(--berry-accent);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.trace-btn:hover {
  background: var(--berry-inset);
  border-color: var(--berry-accent);
}

.trace-btn:focus-visible {
  outline: 2px solid var(--berry-accent);
  outline-offset: 1px;
}
</style>
