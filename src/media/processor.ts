import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { fileTypeFromBuffer } from "file-type";
import OpenAI from "openai";

import { completeChat } from "../agent/llm.ts";
import type { ModelIds } from "../agent/model-ids.ts";
import type { RuntimeSettings } from "../config/settings.ts";
import { resolveMaxOutputTokens } from "../config/settings.ts";
import type { MessageGatewayClient } from "../gateway/client.ts";
import type { ExtractedAttachment } from "../gateway/segments.ts";
import {
  cleanMentionName,
  parseOneBotSegments,
  renderMessageTextForModel,
} from "../gateway/segments.ts";
import type { Store } from "../store/index.ts";
import type { ChatKey, MessageAssetRecord, MessageRecord } from "../types.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import { maybeCollectSticker } from "./stickers.ts";

const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_FORWARD_CHARS = 8000;
const ASSET_CONCURRENCY = 4;
const ALLOWED_IMAGE_MIME_RE = /^image\/(?:jpeg|png|gif|webp)$/i;
const ASSET_LABELS: Record<MessageAssetRecord["kind"], string> = {
  image: "图片内容",
  audio: "语音转写",
  forward: "合并转发详情",
  file: "附件",
};

interface LocalImage {
  bytes: Buffer;
  mimeType: string;
  filePath: string;
  sha256: string;
  cachedTranscript: string | null;
}

class NonRetryableDownloadError extends Error {}

export class MediaProcessor {
  #store: Store;
  #gateway: MessageGatewayClient;
  #getSettings: () => RuntimeSettings;
  #logger = new Logger("media");
  #pendingByMessage = new Map<number, Promise<void>>();
  #audioClients = new Map<string, OpenAI>();
  #closed = false;

  constructor(
    store: Store,
    gateway: MessageGatewayClient,
    getSettings: () => RuntimeSettings,
  ) {
    this.#store = store;
    this.#gateway = gateway;
    this.#getSettings = getSettings;
  }

  public async enqueueMessageAssets(
    message: MessageRecord,
    attachments: ExtractedAttachment[],
  ): Promise<void> {
    if (attachments.length === 0 || this.#closed) {
      return;
    }

    const records = await this.#store.assets.createMany(
      attachments.map((att) => ({
        messageId: message.id,
        chatKey: message.chatKey,
        kind: att.kind,
        rawUrl: att.rawUrl,
        status: att.kind === "file" ? "ready" : "pending",
        transcript:
          att.kind === "file" && att.name ? `文件: ${att.name}` : null,
      })),
    );
    const items = records.map((record, i) => ({
      record,
      attachment: attachments[i]!,
    }));

    const task = this.#processList(items)
      .catch((error) => {
        this.#logger.warn("Media processing failed", {
          messageId: message.id,
          error: errorMessage(error),
        });
      })
      .finally(() => {
        this.#pendingByMessage.delete(message.id);
      });

    this.#pendingByMessage.set(message.id, task);
  }

  public async waitForMessages(messageIds: number[]): Promise<void> {
    const tasks = messageIds
      .map((id) => this.#pendingByMessage.get(id))
      .filter((p): p is Promise<void> => Boolean(p));

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  public async inspectAssetOnDemand(
    assetId: number,
  ): Promise<MessageAssetRecord> {
    const asset = await this.#store.assets.get(assetId);

    if (!asset) {
      throw new Error(`附件 #${assetId} 不存在`);
    }

    if (asset.status === "ready" && asset.transcript) {
      return asset;
    }

    await this.#processOne(
      asset,
      { kind: asset.kind, rawUrl: asset.rawUrl, name: "" },
      this.#getSettings(),
      true,
    );

    return (await this.#store.assets.get(assetId)) ?? asset;
  }

  public async askImageDetail(
    assetId: number,
    question: string,
    options?: { jobId?: number | null },
  ): Promise<{ asset: MessageAssetRecord; detail: string }> {
    const cleanQuestion = question.trim();

    if (!cleanQuestion) {
      throw new Error("请提供需要核对的具体读图问题或关注点");
    }

    let asset = await this.#store.assets.get(assetId);

    if (!asset) {
      throw new Error(`附件 #${assetId} 不存在`);
    }

    if (asset.kind !== "image") {
      throw new Error(`附件 #${assetId} 不是图片，无法进行细节读图`);
    }

    await this.waitForMessages([asset.messageId]);
    asset = (await this.#store.assets.get(assetId)) ?? asset;

    const local = await this.#ensureLocalImage(asset);

    if (!local) {
      throw new Error(`图片附件 #${assetId} 原图不可用，无法进行细节读图`);
    }

    if (asset.status !== "ready" || !asset.filePath) {
      asset =
        (await this.#store.assets.markReady(asset.id, {
          filePath: local.filePath,
          mimeType: local.mimeType,
          sha256: local.sha256,
          transcript: asset.transcript ?? "图片已缓存",
        })) ?? asset;
    }

    const detail = await this.#analyzeImage(
      local.bytes,
      local.mimeType,
      asset.chatKey,
      asset.messageId,
      this.#getSettings(),
      { question: cleanQuestion, jobId: options?.jobId ?? null },
    );

    return { asset, detail };
  }

  public resolveUserNames(
    chatKey: ChatKey,
    userIds: Iterable<string>,
    seedMessages?: readonly MessageRecord[],
  ): Promise<Map<string, string>> {
    return this.#gateway.resolveUserNames(chatKey, userIds, seedMessages);
  }

  public async enrichMessagesText(
    chatKey: ChatKey,
    messages: MessageRecord[],
    ids?: ModelIds,
  ): Promise<Map<number, string>> {
    const out = new Map<number, string>();

    if (messages.length === 0) {
      return out;
    }

    const settings = this.#getSettings();
    const [assetMap, reactionMap] = await Promise.all([
      this.#store.assets.listForMessages(messages.map((m) => m.id)),
      this.#store.reactions.aggregateForMessages(
        chatKey,
        messages.map((m) => m.onebotMessageId),
      ),
    ]);

    const userIdsToResolve = new Set<string>();

    for (const list of reactionMap.values()) {
      for (const r of list) {
        for (const uid of r.userIds) {
          userIdsToResolve.add(uid);
        }
      }
    }

    for (const msg of messages) {
      for (const seg of msg.segments) {
        if (seg.type === "at") {
          const qq = String(seg.data.qq ?? "").trim();

          if (
            qq &&
            qq !== "all" &&
            /^\d+$/.test(qq) &&
            !cleanMentionName(seg.data.name, qq)
          ) {
            userIdsToResolve.add(qq);
          }
        }
      }
    }

    const userNames =
      userIdsToResolve.size > 0
        ? await this.resolveUserNames(chatKey, userIdsToResolve, messages)
        : new Map<string, string>();
    const botLabel = settings.bot.names[0] || "树莓娘";
    const formatReactor = (uid: string): string => {
      if (uid === "bot" || (settings.bot.botQQ && uid === settings.bot.botQQ)) {
        return botLabel;
      }

      if (!uid || uid === "unknown") {
        return "未知用户";
      }

      const name = userNames.get(uid);

      if (ids) {
        const ref = ids.userRef(uid);

        return name ? `${name}(${ref})` : ref;
      }

      return name ?? uid;
    };

    for (const msg of messages) {
      const baseText = renderMessageTextForModel(msg, {
        botQQ: settings.bot.botQQ,
        botName: settings.bot.names[0],
        ids,
        userNames,
      });
      const extra: string[] = [];

      for (const a of assetMap.get(msg.id) ?? []) {
        if (a.status === "ready" && a.transcript) {
          extra.push(`[${ASSET_LABELS[a.kind]} #${a.id}: ${a.transcript}]`);
        }
      }

      const reactions = reactionMap.get(msg.onebotMessageId) ?? [];

      if (reactions.length > 0) {
        const badge = reactions
          .map((r) => {
            const names = r.userIds.slice(0, 8).map(formatReactor);
            const suffix =
              r.userIds.length > 8 ? `等${r.userIds.length}人` : "";

            return names.length > 0
              ? `${r.emojiName}×${r.count}(${names.join("、")}${suffix})`
              : `${r.emojiName}×${r.count}`;
          })
          .join("、");

        extra.push(`[表情回应: ${badge}]`);
      }

      out.set(
        msg.id,
        extra.length > 0 ? `${baseText}\n${extra.join("\n")}`.trim() : baseText,
      );
    }

    return out;
  }

  public async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled(this.#pendingByMessage.values());
  }

  async #processList(
    items: { record: MessageAssetRecord; attachment: ExtractedAttachment }[],
  ): Promise<void> {
    const settings = this.#getSettings();
    let index = 0;

    await Promise.all(
      Array.from(
        { length: Math.min(ASSET_CONCURRENCY, items.length) },
        async () => {
          while (!this.#closed && index < items.length) {
            const item = items[index++]!;

            try {
              await this.#processOne(
                item.record,
                item.attachment,
                settings,
                false,
              );
            } catch (error) {
              await this.#store.assets.markFailed(
                item.record.id,
                errorMessage(error),
              );
            }
          }
        },
      ),
    );
  }

  async #processOne(
    record: MessageAssetRecord,
    attachment: ExtractedAttachment,
    settings: RuntimeSettings,
    forceAnalyze: boolean,
  ): Promise<void> {
    if (record.kind === "forward") {
      if (!settings.media.expandForwards && !forceAnalyze) {
        return;
      }

      const transcript = await this.#expandForward(
        record.rawUrl,
        attachment.embeddedForward,
        settings.bot.botQQ,
      );

      await this.#store.assets.markReady(record.id, { transcript });

      return;
    }

    if (record.kind === "image") {
      const local = await this.#ensureLocalImage(record);

      if (!local) {
        return;
      }

      const transcript =
        local.cachedTranscript ??
        (settings.media.autoAnalyzeImages || forceAnalyze
          ? await this.#analyzeImage(
              local.bytes,
              local.mimeType,
              record.chatKey,
              record.messageId,
              settings,
            )
          : attachment.name || "图片已缓存");

      await this.#store.assets.markReady(record.id, {
        filePath: local.filePath,
        mimeType: local.mimeType,
        sha256: local.sha256,
        transcript,
      });
      await maybeCollectSticker(
        this.#store,
        record,
        attachment,
        local,
        transcript,
        settings,
      );

      return;
    }

    if (
      record.kind === "audio" &&
      (settings.media.autoTranscribeAudio || forceAnalyze) &&
      record.rawUrl.startsWith("http")
    ) {
      const bytes = await this.#downloadBytes(record.rawUrl);
      const detected = await fileTypeFromBuffer(bytes);
      const transcript = await this.#transcribeAudio(
        bytes,
        attachment.name || `audio.${detected?.ext ?? "mp3"}`,
        record.chatKey,
        record.messageId,
        settings,
      );

      await this.#store.assets.markReady(record.id, {
        mimeType: detected?.mime ?? "audio/mpeg",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        transcript,
      });
    }
  }

  async #ensureLocalImage(
    record: MessageAssetRecord,
  ): Promise<LocalImage | null> {
    if (record.filePath) {
      const existingBytes = await readFile(record.filePath).catch(() => null);

      if (existingBytes) {
        return {
          bytes: existingBytes,
          mimeType:
            record.mimeType ||
            (await fileTypeFromBuffer(existingBytes))?.mime ||
            "image/png",
          filePath: record.filePath,
          sha256:
            record.sha256 ||
            createHash("sha256").update(existingBytes).digest("hex"),
          cachedTranscript: record.transcript,
        };
      }
    }

    if (!record.rawUrl.startsWith("http")) {
      return null;
    }

    const bytes = await this.#downloadBytes(record.rawUrl);
    const detected = await fileTypeFromBuffer(bytes);

    if (!detected || !ALLOWED_IMAGE_MIME_RE.test(detected.mime)) {
      throw new Error("不支持的图片格式");
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const filePath = join(
      this.#store.assetsDir,
      "images",
      `${sha256}.${detected.ext}`,
    );
    const cached = await this.#store.assets.findReadyBySha256(sha256);

    try {
      await access(filePath);
    } catch {
      await writeFile(filePath, bytes);
    }

    return {
      bytes,
      mimeType: detected.mime,
      filePath,
      sha256,
      cachedTranscript: cached?.transcript ?? null,
    };
  }

  async #expandForward(
    forwardId: string,
    embedded: unknown[] | undefined,
    botQQ: string,
    depth = 0,
  ): Promise<string> {
    if (depth > 3) {
      return "[嵌套转发过深]";
    }

    const nodes =
      embedded && embedded.length > 0
        ? embedded
        : forwardId && this.#gateway.configured
          ? await this.#gateway.getForwardMsg(forwardId)
          : [];
    const lines: string[] = [];
    let totalChars = 0;

    for (const rawNode of nodes) {
      if (totalChars >= MAX_FORWARD_CHARS) {
        break;
      }

      if (!rawNode || typeof rawNode !== "object") {
        continue;
      }

      const node = rawNode as Record<string, unknown>;
      const sender =
        node.sender && typeof node.sender === "object"
          ? (node.sender as Record<string, unknown>)
          : {};
      const senderName = String(
        sender.card || sender.nickname || node.nickname || "成员",
      );
      const parsed = parseOneBotSegments(
        node.message ?? node.content ?? "",
        botQQ,
      );
      const nestedForwards = parsed.attachments.filter(
        (att) => att.kind === "forward",
      );
      let bodyText = parsed.text;

      if (nestedForwards.length > 0) {
        const expanded = await Promise.all(
          nestedForwards.map((n) =>
            this.#expandForward(n.rawUrl, n.embeddedForward, botQQ, depth + 1),
          ),
        );

        bodyText = [bodyText, ...expanded.map((sub) => `  ${sub}`)]
          .filter(Boolean)
          .join("\n")
          .trim();
      }

      if (bodyText) {
        const line = `${senderName}: ${bodyText}`;

        lines.push(line);
        totalChars += line.length + 1;
      }
    }

    return lines.join("\n").slice(0, MAX_FORWARD_CHARS) || "空转发消息";
  }

  async #downloadBytes(url: string): Promise<Buffer> {
    const delaysMs = [400, 1000];
    let lastError: unknown;

    for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });

        if (!res.ok) {
          const msg = `下载失败 HTTP ${res.status}`;

          throw res.status < 500 && res.status !== 429
            ? new NonRetryableDownloadError(msg)
            : new Error(msg);
        }

        const buf = Buffer.from(await res.arrayBuffer());

        if (buf.byteLength === 0 || buf.byteLength > MAX_ASSET_BYTES) {
          throw new NonRetryableDownloadError(
            "媒体体积超出允许范围（最大 8MB）",
          );
        }

        return buf;
      } catch (error) {
        lastError = error;
        if (
          attempt >= delaysMs.length ||
          error instanceof NonRetryableDownloadError
        ) {
          throw error;
        }

        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
      }
    }

    throw lastError instanceof Error ? lastError : new Error("媒体下载失败");
  }

  async #analyzeImage(
    bytes: Buffer,
    mimeType: string,
    chatKey: ChatKey,
    messageId: number,
    settings: RuntimeSettings,
    options?: { question?: string; jobId?: number | null },
  ): Promise<string> {
    const apiKey = settings.media.visionApiKey || settings.mainModel.apiKey;
    const baseURL = settings.media.visionBaseURL || settings.mainModel.baseURL;
    const model = settings.media.visionModel || settings.mainModel.model;

    if (!apiKey || !model) {
      return "图片已保存（未配置视觉模型密钥，跳过识图）";
    }

    const question = options?.question?.trim();
    const botName = settings.bot.names[0]?.trim() || "树莓娘";
    const appearance = settings.bot.appearance.trim();
    const appearanceHint = appearance
      ? `\n参考：本群机器人“${botName}”的官方形象为「${appearance}」。仅当图中人物明显符合该特征时才说明疑似${botName}；若明显不符（如动物、其他发色角色、三次元真人等），请如实描述原图主体，不要附和误称为${botName}。`
      : "";
    const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
    const completion = await completeChat({
      apiKey,
      baseURL,
      model,
      timeoutMs: settings.mainModel.timeoutMs,
      maxRetries: 1,
      store: this.#store,
      timeZone: settings.bot.timezone,
      purpose: "vision",
      chatKey,
      jobId: options?.jobId ?? null,
      messageIds: [messageId],
      params: {
        temperature: 0.2,
        max_tokens: resolveMaxOutputTokens(settings, "vision"),
        messages: [
          {
            role: "system",
            content: question
              ? `你是高精度细节读图助手。请仔细查看原图，严格围绕用户提出的问题或关注点作答，完整准确地提取相关文字、数值、代码、报错或画面细节；看不清或图中不存在的内容请如实说明，不要编造。${appearanceHint}`
              : `用简洁中文概括图片主要内容，提取关键可见文字、报错信息、代码或界面要点（简明扼要，细节可由后续按需详查）。${appearanceHint}`,
          },
          {
            role: "user",
            content: question
              ? [
                  { type: "text" as const, text: question },
                  { type: "image_url" as const, image_url: { url: dataUrl } },
                ]
              : [{ type: "image_url" as const, image_url: { url: dataUrl } }],
          },
        ],
      },
    });
    const content = completion.choices[0]?.message.content?.trim();

    if (!content) {
      throw new Error("视觉模型返回空内容（输出上限可能被思考过程耗尽）");
    }

    return content;
  }

  async #transcribeAudio(
    bytes: Buffer,
    filename: string,
    chatKey: ChatKey,
    messageId: number,
    settings: RuntimeSettings,
  ): Promise<string> {
    const apiKey = settings.media.audioApiKey || settings.mainModel.apiKey;
    const baseURL = settings.media.audioBaseURL || settings.mainModel.baseURL;
    const model = settings.media.audioModel || "whisper-1";

    if (!apiKey) {
      return "语音已收到（未配置语音转写密钥）";
    }

    const started = performance.now();
    const key = `${baseURL}|${apiKey}|${settings.mainModel.timeoutMs}`;
    let client = this.#audioClients.get(key);

    if (!client) {
      if (this.#audioClients.size >= 8) {
        this.#audioClients.clear();
      }

      client = new OpenAI({
        apiKey,
        baseURL,
        timeout: settings.mainModel.timeoutMs,
        maxRetries: 1,
      });
      this.#audioClients.set(key, client);
    }

    const res = await client.audio.transcriptions.create({
      model,
      file: await OpenAI.toFile(bytes, filename),
      response_format: "json",
    });

    await this.#store.usage.record({
      purpose: "audio",
      model,
      chatKey,
      messageIds: [messageId],
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: res.text.length,
      durationMs: Math.round(performance.now() - started),
      timeZone: settings.bot.timezone,
    });

    return res.text.trim() || "空白语音";
  }
}
