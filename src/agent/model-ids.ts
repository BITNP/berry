import { createHash } from "node:crypto";

import type { ChatConfig, ChatKey } from "../types.ts";
import { makeChatKey } from "../utils/chat-key.ts";

const slugCache = new Map<string, string>();

function computeSlug(key: string): string {
  let slug = slugCache.get(key);

  if (!slug) {
    const hex = createHash("sha256").update(key).digest("hex");

    slug = BigInt(`0x${hex.slice(0, 16)}`)
      .toString(36)
      .padStart(12, "0");
    if (slugCache.size >= 4096) {
      slugCache.delete(slugCache.keys().next().value!);
    }

    slugCache.set(key, slug);
  }

  return slug;
}

interface RefEntry {
  kind: "user" | "group" | "msg";
  rawId: string;
  chatKey?: ChatKey;
}

export class ModelIds {
  #toRef = new Map<string, string>();
  #fromRef = new Map<string, RefEntry>();

  public seedChats(
    chats: readonly Pick<ChatConfig, "kind" | "chatId">[],
  ): this {
    for (const c of chats) {
      if (c.kind === "group") {
        this.groupRef(c.chatId);
      } else {
        this.userRef(c.chatId);
      }
    }

    return this;
  }

  public seedUsers(userIds: readonly string[]): this {
    for (const id of userIds) {
      this.userRef(id);
    }

    return this;
  }

  public userRef(rawUserId: string): string {
    return this.#register("user", "u", rawUserId);
  }

  public groupRef(rawGroupId: string): string {
    return this.#register("group", "g", rawGroupId);
  }

  public messageRef(rawOnebotMessageId: string, chatKey?: ChatKey): string {
    return this.#register("msg", "m", rawOnebotMessageId, chatKey);
  }

  public resolveUser(ref: string): string {
    return this.#resolve("user", ref).rawId;
  }

  public resolveMessageMeta(ref: string): { rawId: string; chatKey?: ChatKey } {
    const { rawId, chatKey } = this.#resolve("msg", ref);

    return { rawId, chatKey };
  }

  public resolveTargetChatKey(ref: string): ChatKey {
    const entry = this.#fromRef.get(ref.trim());

    if (!entry) {
      throw new Error(`Unknown target reference: ${ref}`);
    }

    if (entry.kind === "msg") {
      throw new Error(`Reference ${ref} is a message ref, expected g_* or u_*`);
    }

    return makeChatKey(
      entry.kind === "group" ? "group" : "private",
      entry.rawId,
    );
  }

  #register(
    kind: RefEntry["kind"],
    prefix: string,
    rawId: string,
    chatKey?: ChatKey,
  ): string {
    const clean = rawId.trim();

    if (!clean) {
      return "";
    }

    const key =
      kind === "msg" && chatKey
        ? `${kind}:${chatKey}:${clean}`
        : `${kind}:${clean}`;
    const existing = this.#toRef.get(key);

    if (existing) {
      const stored = this.#fromRef.get(existing);

      if (stored && chatKey && !stored.chatKey) {
        stored.chatKey = chatKey;
      }

      return existing;
    }

    const slug = computeSlug(key);
    let len = 6;
    let ref = `${prefix}_${slug.slice(0, len)}`;

    while (this.#fromRef.has(ref)) {
      len++;
      ref =
        len <= slug.length
          ? `${prefix}_${slug.slice(0, len)}`
          : `${prefix}_${slug}_${len}`;
    }

    this.#toRef.set(key, ref);
    this.#fromRef.set(ref, {
      kind,
      rawId: clean,
      ...(chatKey ? { chatKey } : {}),
    });

    return ref;
  }

  #resolve(expected: RefEntry["kind"], ref: string): RefEntry {
    const entry = this.#fromRef.get(ref.trim());

    if (!entry) {
      throw new Error(`Unknown ${expected} reference: ${ref}`);
    }

    if (entry.kind !== expected) {
      throw new Error(
        `Reference ${ref} has kind ${entry.kind}, expected ${expected}`,
      );
    }

    return entry;
  }
}
