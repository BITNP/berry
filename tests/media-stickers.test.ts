import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { ModelIds } from "../src/agent/model-ids.ts";
import {
  buildSignedStickerUrl,
  checkStickerEligibility,
  readImageDimensions,
} from "../src/media/stickers.ts";
import { inspectMediaTool } from "../src/tools/media.ts";
import { resolveTools } from "../src/tools/registry.ts";
import { saveStickerTool } from "../src/tools/stickers.ts";
import {
  TINY_GIF,
  TINY_PNG,
  TINY_PNG_BASE64,
  captureText,
  chatReply,
  chatToolCalls,
  createAdminClient,
  createTestBerryApp,
  makeToolContext,
  sendJson,
  startGatewayStub,
  startLlmStub,
  startStubServer,
} from "./helpers.ts";

function makePngHeader(w: number, h: number): Buffer {
  const buf = Buffer.alloc(24);

  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);

  return buf;
}

test("MediaProcessor detects MIME via magic bytes, fails on empty vision output, and inspect_media supports Q&A with chat ACL", async (t) => {
  const visionCalls: {
    maxTokens?: number;
    system: string;
    user: unknown;
  }[] = [];
  let returnEmptyVision = false;

  const mediaStub = await startStubServer((req, res) => {
    if (req.url === "/valid.png") {
      res.setHeader("Content-Type", "application/octet-stream");
      res.end(TINY_PNG);

      return;
    }

    if (req.url === "/empty.gif") {
      res.setHeader("Content-Type", "image/gif");
      res.end(TINY_GIF);

      return;
    }

    res.setHeader("Content-Type", "image/png");
    res.end("not-real-png-bytes");
  }, t);

  const visionLlm = await startLlmStub((req) => {
    const system = String(
      req.messages.find((m) => m.role === "system")?.content ?? "",
    );
    const user = req.messages.find((m) => m.role === "user")?.content;

    visionCalls.push({ maxTokens: req.max_tokens, system, user });
    if (returnEmptyVision) {
      return {
        id: "chatcmpl-empty",
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              reasoning_content: "thinking only...",
            },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 400 },
      };
    }

    const isDetail =
      Array.isArray(user) &&
      user.some(
        (part) =>
          typeof part === "object" &&
          part !== null &&
          (part as { type?: string }).type === "text",
      );

    return chatReply(
      isDetail
        ? "右下角版本号为 v0.2.1，报错为 ECONNREFUSED 127.0.0.1:5432"
        : "一张终端报错截图",
    );
  }, t);

  const { app } = await createTestBerryApp(
    { mainBaseUrl: visionLlm.v1Url },
    {
      media: {
        autoAnalyzeImages: true,
        visionBaseURL: visionLlm.v1Url,
        visionApiKey: "test-key",
        visionModel: "vision-test",
      },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "91001",
    title: "技术群",
    enabled: true,
    triggerMode: "mention_only",
  });

  // 1) Magic-byte MIME detection rejects spoofed headers; valid PNG succeeds and analyzes.
  const capOk = await captureText(app, {
    kind: "group",
    chatId: "91001",
    id: "img-ok",
    userId: "40001",
    senderName: "群友",
    text: "[图片]",
    segments: [{ type: "image", data: { url: `${mediaStub.url}/valid.png` } }],
  });
  const capBad = await captureText(app, {
    kind: "group",
    chatId: "91001",
    id: "img-bad",
    userId: "40001",
    senderName: "群友",
    text: "[图片]",
  });

  await app.media.enqueueMessageAssets(capOk.message, [
    { kind: "image", rawUrl: `${mediaStub.url}/valid.png`, name: "" },
  ]);
  await app.media.enqueueMessageAssets(capBad.message, [
    { kind: "image", rawUrl: `${mediaStub.url}/bad.bin`, name: "" },
  ]);
  await app.media.waitForMessages([capOk.message.id, capBad.message.id]);

  const okAsset = (await app.store.assets.listForMessage(capOk.message.id))[0]!;
  const badAsset = (
    await app.store.assets.listForMessage(capBad.message.id)
  )[0]!;

  assert.equal(okAsset.status, "ready");
  assert.equal(okAsset.mimeType, "image/png");
  assert.match(okAsset.filePath ?? "", /\.png$/);
  assert.equal(okAsset.transcript, "一张终端报错截图");
  assert.equal(badAsset.status, "failed");
  assert.match(badAsset.error ?? "", /不支持的图片格式/);

  const enriched = await app.media.enrichMessagesText("group:91001", [
    capOk.message,
  ]);

  assert.match(
    enriched.get(capOk.message.id) ?? "",
    new RegExp(`\\[图片内容 #${okAsset.id}: 一张终端报错截图\\]`),
  );

  // 2) inspect_media targeted detail Q&A preserves original summary & enforces chat ACL.
  const detailRes = (await inspectMediaTool
    .bind(
      makeToolContext(app, {
        chatKey: "group:91001",
        role: "member",
        senderQQ: "40001",
      }),
    )
    .execute({
      assetId: okAsset.id,
      question: "帮我看清右下角版本号和具体报错端口",
    })) as { assetId: number; summary: string | null; detail: string };

  assert.equal(detailRes.assetId, okAsset.id);
  assert.equal(detailRes.summary, "一张终端报错截图");
  assert.match(detailRes.detail, /v0\.2\.1.*5432/);
  assert.ok((visionCalls[0]?.maxTokens ?? 0) >= 2048);
  assert.match(visionCalls[0]?.system ?? "", /珊瑚橙粉色.*双马尾/);
  assert.equal(
    (await app.store.assets.get(okAsset.id))?.transcript,
    "一张终端报错截图",
  );

  await assert.rejects(
    () =>
      inspectMediaTool
        .bind(
          makeToolContext(app, {
            chatKey: "group:99999",
            role: "member",
            senderQQ: "40002",
          }),
        )
        .execute({ assetId: okAsset.id, question: "看看里面写了什么" }),
    /仅管理员|无权/,
  );

  // 3) Empty vision output fails asset instead of caching placeholder.
  returnEmptyVision = true;
  const capEmpty = await captureText(app, {
    kind: "group",
    chatId: "91001",
    id: "img-empty",
    userId: "40001",
    senderName: "群友",
    text: "[图片]",
  });

  await app.media.enqueueMessageAssets(capEmpty.message, [
    { kind: "image", rawUrl: `${mediaStub.url}/empty.gif`, name: "empty.gif" },
  ]);
  await app.media.waitForMessages([capEmpty.message.id]);
  const emptyAsset = (
    await app.store.assets.listForMessage(capEmpty.message.id)
  )[0];

  assert.equal(emptyAsset?.status, "failed");
  assert.match(emptyAsset?.error ?? "", /空内容/);
});

test("sticker lifecycle: auto-collect, review & reviewer tracking, upload, save_sticker guards/filter/dedup, and search_stickers + availableStickers", async (t) => {
  // Pure filter checks from src/media/stickers.ts.
  assert.deepEqual(readImageDimensions(makePngHeader(256, 256)), {
    width: 256,
    height: 256,
  });
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(600, 60),
      meaning: "回应通知",
    }).ok,
    false,
  );
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(400, 900),
      meaning: "聊天记录",
    }).ok,
    false,
  );
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(256, 256),
      meaning: "好树莓…（兔耳女孩树莓娘表情包）",
    }).ok,
    true,
  );
  assert.equal(
    checkStickerEligibility({
      bytes: makePngHeader(300, 300),
      transcript: "一张动画截图风格的树莓娘震惊表情包，睁大眼睛张嘴惊讶",
      meaning: "震惊表情包",
    }).ok,
    true,
  );

  let capturedAvailableStickers:
    { total: number; items: { stickerId: number }[] } | undefined;
  const assetStub = await startStubServer((_req, res) => {
    res.setHeader("Content-Type", "image/png");
    res.end(TINY_PNG);
  }, t);
  const gw = await startGatewayStub({}, t);
  const llm = await startLlmStub((req) => {
    if (req.messages.some((m) => Array.isArray(m.content))) {
      return chatReply("一只可爱的傲娇猫猫表情包，写着才不理你");
    }

    const rawUser = String(
      req.messages.findLast((m) => m.role === "user")?.content ?? "{}",
    );
    const jsonStart = rawUser.indexOf("{");

    if (jsonStart !== -1) {
      const payload = JSON.parse(rawUser.slice(jsonStart)) as {
        availableStickers?: { total: number; items: { stickerId: number }[] };
      };

      capturedAvailableStickers = payload.availableStickers;
    }

    const toolMsgs = req.messages.filter((m) => m.role === "tool");

    if (toolMsgs.length === 0) {
      return chatToolCalls([
        {
          id: "call-search-sticker",
          name: "search_stickers",
          args: { query: "傲娇" },
        },
      ]);
    }

    const out = JSON.parse(String(toolMsgs[0]?.content ?? "{}")) as {
      result?: { items: { stickerId: number }[] };
    };
    const stickerId = out.result?.items[0]?.stickerId;

    return chatReply({
      units: stickerId
        ? [
            { kind: "qq_reply", text: "哼" },
            { kind: "qq_image", stickerId },
          ]
        : [{ kind: "qq_reply", text: "没找到图" }],
    });
  }, t);

  const { app } = await createTestBerryApp(
    {
      devAuthBypass: true,
      devAuthName: "李周任",
      gatewayUrl: gw.url,
      gatewayAccount: "qq",
      gatewayToken: "gw-tok",
      mainBaseUrl: llm.v1Url,
    },
    {
      media: { autoAnalyzeImages: true },
      social: { stickerCollectEnabled: true, stickerAutoApprove: false },
    },
    t,
  );

  await app.store.chats.upsert({
    kind: "group",
    chatId: "654321",
    title: "斗图群",
    enabled: true,
    triggerMode: "mention_only",
  });
  await app.store.chats.upsert({
    kind: "private",
    chatId: "20009",
    title: "私聊测试",
    enabled: true,
    triggerMode: "smart_observe",
  });

  // 1) Group sticker auto-collected as pending; hidden from searchApproved until approved.
  const eventRes = await app.gatewayEvents.handleEvent({
    post_type: "message",
    message_type: "group",
    group_id: 654_321,
    user_id: 12_345,
    message_id: "ob-sticker-in-1",
    time: 1_700_000_100,
    message: [
      {
        type: "image",
        data: {
          url: `${assetStub.url}/sticker.png`,
          summary: "[动画表情]",
          sub_type: 1,
        },
      },
    ],
    sender: { card: "群友" },
  });

  await app.media.waitForMessages([eventRes.messageId!]);
  const admin = await createAdminClient(app);
  const listed = await admin.get<{
    items: {
      id: number;
      status: string;
      tags: string[];
      reviewedBy: string | null;
    }[];
  }>("/api/admin/stickers");

  assert.equal(listed.items.length, 1);
  const collected = listed.items[0]!;

  assert.equal(collected.status, "pending");
  assert.equal(collected.reviewedBy, null);
  assert.ok(collected.tags.includes("傲娇"));
  assert.equal((await app.store.stickers.searchApproved("傲娇")).total, 0);

  // 2) Approve records reviewer, preserves reviewer on metadata edit, supports reviewer search, clears on revert.
  const approved = await admin.patch<{
    status: string;
    reviewedBy: string | null;
    reviewedAt: number | null;
  }>(`/api/admin/stickers/${collected.id}`, {
    status: "approved",
    enabled: true,
  });

  assert.equal(approved.reviewedBy, "李周任");
  assert.ok(approved.reviewedAt);

  const edited = await app.store.stickers.update(collected.id, {
    meaning: "傲娇猫猫（改文案）",
    status: "approved",
    reviewedBy: "另一位管理员",
  });

  assert.equal(edited?.reviewedBy, "李周任");

  const byReviewer = await admin.get<{ items: { id: number }[] }>(
    `/api/admin/stickers?search=${encodeURIComponent("李周任")}`,
  );

  assert.deepEqual(
    byReviewer.items.map((i) => i.id),
    [collected.id],
  );

  const fileRes = await admin.raw(
    "GET",
    `/api/admin/stickers/${collected.id}/file`,
  );

  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get("content-type"), "image/png");

  // 3) Fuzzy CJK match & unmatched fallback candidates.
  assert.equal(
    (await app.store.stickers.searchApproved("猫猫", 6)).fallback,
    false,
  );
  const unmatched = await app.store.stickers.searchApproved("完全无关的词", 6);

  assert.equal(unmatched.total, 0);
  assert.equal(unmatched.fallback, true);
  assert.equal(unmatched.items[0]?.id, collected.id);

  // 4) Dialog receives transient availableStickers (not persisted in Tape) and sends base64 qq_image.
  const dm = await captureText(app, {
    kind: "private",
    chatId: "20009",
    id: "ob-dm-sticker-req",
    userId: "20009",
    senderName: "呆唯",
    text: "发个傲娇表情包看看",
  });

  await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:20009",
    kind: "private",
    chatId: "20009",
    triggerMessageIds: [dm.message.id],
    senderId: "20009",
    senderName: "呆唯",
  });
  assert.equal(capturedAvailableStickers?.total, 1);
  assert.equal(
    String(
      (
        await app.store.conversations.buildView({
          role: "admin",
          chatKey: "private:20009",
        })
      ).messages.find((m) => m.role === "user")?.content ?? "",
    ).includes("availableStickers"),
    false,
  );
  const sentDms = gw.calls.filter((c) => c.action === "send_private_msg_async");
  const imgSeg = (
    sentDms[1]?.body.message as {
      type: string;
      data: { file?: string; sub_type?: number };
    }[]
  )?.find((s) => s.type === "image");

  assert.ok(imgSeg?.data.file?.startsWith("base64://"));
  assert.equal(imgSeg?.data.sub_type, 1);
  assert.equal((await app.store.stickers.get(collected.id))?.useCount, 1);

  // 5) Admin upload validation + reviewer recording + revert clears reviewer.
  assert.equal(
    (
      await admin.raw("POST", "/api/admin/stickers/upload", {
        dataUrl: `data:text/plain;base64,${Buffer.from("bad").toString("base64")}`,
        filename: "bad.txt",
      })
    ).status,
    400,
  );
  const uploaded = await admin.post<{
    ok: boolean;
    created: boolean;
    item: { id: number; status: string; reviewedBy: string | null };
  }>("/api/admin/stickers/upload", {
    dataUrl: `data:image/gif;base64,${TINY_GIF.toString("base64")}`,
    filename: "回应了你的消息.gif",
    meaning: "回应了你的消息整活图",
    tags: ["回应", "整活"],
    status: "approved",
  });

  assert.equal(uploaded.created, true);
  assert.equal(uploaded.item.reviewedBy, "李周任");

  const reverted = await admin.patch<{ reviewedBy: string | null }>(
    `/api/admin/stickers/${collected.id}`,
    { status: "pending" },
  );

  assert.equal(reverted.reviewedBy, null);

  // 6) save_sticker admin-only guard, screenshot rejection + force override, 1-hop quote, and meaning dedup.
  const cachedAsset = (
    await app.store.assets.listForMessage(eventRes.messageId!)
  )[0]!;

  assert.equal(
    resolveTools(
      [saveStickerTool],
      makeToolContext(app, { chatKey: "group:654321", role: "member" }),
    ).length,
    0,
  );
  const adminSave = saveStickerTool.bind(
    makeToolContext(app, { chatKey: "group:654321", role: "admin" }),
  );

  await assert.rejects(
    () =>
      adminSave.execute({
        assetId: cachedAsset.id,
        meaning: "树莓娘AI工作流截图",
        tags: ["截图"],
      }),
    /不是表情包/,
  );
  const forced = (await adminSave.execute({
    assetId: cachedAsset.id,
    meaning: "树莓娘AI工作流截图",
    tags: ["强制收录"],
    force: true,
  })) as { ok: boolean; stickerId: number };

  assert.equal(forced.stickerId, collected.id);

  // 1-hop quote resolution.
  const imgMsgRow = (await app.store.messages.get(eventRes.messageId!))!;
  const replyToImg = await captureText(app, {
    kind: "group",
    chatId: "654321",
    id: "ob-reply-to-sticker-img",
    userId: "999999",
    senderName: "树莓娘",
    text: "哟，发了个震惊表情包",
    replyToMessageId: imgMsgRow.onebotMessageId,
    isBot: true,
  });
  const quoteIds = new ModelIds();
  const quotedSave = (await saveStickerTool
    .bind(
      makeToolContext(
        app,
        { chatKey: "group:654321", role: "admin" },
        quoteIds,
      ),
    )
    .execute({
      messageRef: quoteIds.messageRef(
        replyToImg.message.onebotMessageId,
        replyToImg.message.chatKey,
      ),
      meaning: "震惊表情包",
      tags: ["震惊"],
    })) as { stickerId: number };

  assert.equal(quotedSave.stickerId, collected.id);

  // Meaning dedup across different sha256.
  const dupPath = join(app.store.assetsDir, "images", "dup-reencoded.png");

  await writeFile(dupPath, TINY_PNG);
  const dupAsset = await app.store.assets.create({
    messageId: eventRes.messageId!,
    chatKey: "group:654321",
    kind: "image",
    rawUrl: "https://example.invalid/dup.png",
    filePath: dupPath,
    mimeType: "image/png",
    sha256: "different-sha256-after-qq-reencode",
    transcript: "树莓娘举牌表情包",
    status: "ready",
  });
  const countBefore = await app.store.stickers.count();
  const dedupRes = (await adminSave.execute({
    assetId: dupAsset.id,
    meaning: "回应了你的消息整活图",
    tags: ["回应"],
  })) as { created: boolean; stickerId: number };

  assert.equal(dedupRes.created, false);
  assert.equal(dedupRes.stickerId, uploaded.item.id);
  assert.equal(await app.store.stickers.count(), countBefore);
});

test("qq_image pre-dispatch validation self-corrects stale stickerId and large/HTTP-413 stickers fall back to HMAC-signed URL", async (t) => {
  const sentFiles: string[] = [];
  const plainSubTypes: (number | undefined)[] = [];
  let rejectBase64With413 = false;
  let llmRound = 0;

  const gw = await startGatewayStub(
    {
      send_group_msg_async: (body, _req, res) => {
        const segs = (body.message ?? []) as {
          type: string;
          data: { file?: string; sub_type?: number };
        }[];
        const img = segs.find((s) => s.type === "image");

        if (img) {
          const file = img.data.file ?? "";

          if (rejectBase64With413 && file.startsWith("base64://")) {
            sendJson(res, { message: "request body too large" }, 413);

            return undefined;
          }

          sentFiles.push(file);
          plainSubTypes.push(img.data.sub_type);
        }

        return {
          status: "ok",
          retcode: 0,
          data: { message_id: `grp-${sentFiles.length}` },
        };
      },
    },
    t,
  );

  const llm = await startLlmStub((req) => {
    llmRound++;
    if (llmRound === 1) {
      const userMsg = String(
        req.messages.findLast((m) => m.role === "user")?.content ?? "",
      );
      const groupRef = /"targetRef":"(g_[a-z0-9]+)"/.exec(userMsg)?.[1] ?? "";

      return chatReply({
        units: [
          { kind: "qq_image", stickerId: 1, targetRef: groupRef },
          {
            kind: "qq_reply",
            text: "我最喜欢这张回应了你的消息",
            targetRef: groupRef,
          },
        ],
      });
    }

    if (llmRound === 2) {
      assert.match(String(req.messages.at(-1)?.content ?? ""), /表情包 #1/);

      return chatToolCalls([
        {
          id: "call_search_live_sticker",
          name: "search_stickers",
          args: { query: "回应了你的消息" },
        },
      ]);
    }

    const toolRes = JSON.parse(
      String(req.messages.findLast((m) => m.role === "tool")?.content ?? "{}"),
    ) as { result?: { items?: { stickerId: number }[] } };
    const firstUser = String(
      req.messages.find((m) => m.role === "user")?.content ?? "",
    );
    const groupRef = /"targetRef":"(g_[a-z0-9]+)"/.exec(firstUser)?.[1] ?? "";

    return chatReply({
      units: [
        {
          kind: "qq_image",
          stickerId: toolRes.result?.items?.[0]?.stickerId,
          targetRef: groupRef,
        },
        {
          kind: "qq_reply",
          text: "我最喜欢这张回应了你的消息",
          targetRef: groupRef,
        },
      ],
    });
  }, t);

  const { app } = await createTestBerryApp(
    {
      publicUrl: "https://berry.example.test",
      gatewayUrl: gw.url,
      gatewayToken: "gw-hmac-secret",
      mainBaseUrl: llm.v1Url,
    },
    { policy: { adminQQs: ["10001"] } },
    t,
  );
  const { url } = await app.listen();

  await app.store.chats.upsert({
    kind: "group",
    chatId: "66001",
    title: "测试大群",
    enabled: true,
    triggerMode: "mention_only",
  });
  await app.store.chats.upsert({
    kind: "private",
    chatId: "10001",
    title: "管理员私聊",
    enabled: true,
    triggerMode: "smart_observe",
  });

  const stickerDir = join(app.store.assetsDir, "stickers");

  await mkdir(stickerDir, { recursive: true });
  const smallPath = join(stickerDir, "small.png");
  const bigPath = join(stickerDir, "big.png");

  await writeFile(smallPath, Buffer.from(TINY_PNG_BASE64, "base64"));
  await writeFile(bigPath, Buffer.alloc(600 * 1024, 0x42));

  // Delete #1 so live sticker gets id=2; verify stale #1 triggers self-correction.
  const deleted = await app.store.stickers.collectIfAbsent({
    sha256: "sha-del-1",
    filePath: smallPath,
    mimeType: "image/png",
    meaning: "旧重复图",
    tags: ["旧"],
    sourceChatKey: "group:66001",
    status: "approved",
    enabled: true,
  });

  await app.store.stickers.remove(deleted.record.id);

  const live = await app.store.stickers.collectIfAbsent({
    sha256: "sha-live-2",
    filePath: smallPath,
    mimeType: "image/png",
    meaning: "回应了你的消息（Q版举牌）",
    tags: ["回应", "树莓娘"],
    sourceChatKey: "group:66001",
    status: "approved",
    enabled: true,
  });
  const big = await app.store.stickers.collectIfAbsent({
    sha256: "sha-big-3",
    filePath: bigPath,
    mimeType: "image/png",
    meaning: "超大高清表情包",
    tags: ["高清"],
    sourceChatKey: "group:66001",
    status: "approved",
    enabled: true,
  });

  const dm = await captureText(app, {
    kind: "private",
    chatId: "10001",
    id: "ob-dm-cross-sticker",
    userId: "10001",
    senderName: "Kat",
    text: "到大群里发一个你最喜欢的表情包",
  });
  const res = await app.agent.invoke({
    source: "qq_batch",
    chatKey: "private:10001",
    kind: "private",
    chatId: "10001",
    triggerMessageIds: [dm.message.id],
    senderId: "10001",
    senderName: "Kat",
  });

  assert.equal(llmRound, 3);
  assert.equal(res.units.length, 2);
  assert.ok(sentFiles[0]?.startsWith("base64://"));
  assert.equal((await app.store.stickers.get(live.record.id))?.useCount, 1);

  // Large sticker (>512 KB) uses HMAC-signed URL directly.
  const bigDel = await app.gateway.dispatchUnit(
    "group:66001",
    {
      kind: "qq_image",
      stickerId: big.record.id,
      filePath: bigPath,
      summary: "高清",
    },
    "999000",
  );

  assert.equal(bigDel.status, "sent");
  assert.ok(
    sentFiles[1]?.startsWith(
      `https://berry.example.test/api/media/stickers/${big.record.id}?exp=`,
    ),
  );

  // Small sticker falls back to HMAC-signed URL on HTTP 413; endpoint checks signature/expiry/enabled.
  rejectBase64With413 = true;
  const small413 = await app.gateway.dispatchUnit(
    "group:66001",
    {
      kind: "qq_image",
      stickerId: live.record.id,
      filePath: smallPath,
      summary: "小图",
    },
    "999000",
  );

  assert.equal(small413.status, "sent");
  const signedUrl = sentFiles[2]!;
  const signedPath = new URL(signedUrl).pathname + new URL(signedUrl).search;
  const okRes = await fetch(`${url}${signedPath}`);

  assert.equal(okRes.status, 200);
  assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), TINY_PNG);
  assert.equal(
    (
      await fetch(
        `${url}/api/media/stickers/${live.record.id}?exp=${Date.now() + 60_000}&sig=tampered`,
      )
    ).status,
    403,
  );
  const expired = buildSignedStickerUrl({
    publicUrl: "https://berry.example.test",
    secret: "gw-hmac-secret",
    stickerId: live.record.id,
    ttlMs: -1000,
  })!;

  assert.equal(
    (
      await fetch(
        `${url}${new URL(expired).pathname}${new URL(expired).search}`,
      )
    ).status,
    403,
  );
  await app.store.stickers.update(live.record.id, { enabled: false });
  assert.equal((await fetch(`${url}${signedPath}`)).status, 404);

  // Plain non-sticker qq_image sends sub_type=0.
  rejectBase64With413 = false;
  const plainDel = await app.gateway.dispatchUnit(
    "group:66001",
    {
      kind: "qq_image",
      isSticker: false,
      filePath: smallPath,
      summary: "普通配图",
    },
    "999000",
  );

  assert.equal(plainDel.status, "sent");
  assert.equal(plainSubTypes.at(-1), 0);
});
