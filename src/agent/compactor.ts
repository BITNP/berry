import { Type } from "typebox";

import type { RuntimeSettings } from "../config/settings.ts";
import type { Store } from "../store/index.ts";
import { Logger } from "../utils/logger.ts";
import { errorMessage } from "../utils/time.ts";
import { completeJson } from "./llm.ts";

const compactionOutputSchema = Type.Object(
  {
    summary: Type.String({ minLength: 1 }),
    confirmedFacts: Type.Optional(Type.Array(Type.String())),
    openTasks: Type.Optional(Type.Array(Type.String())),
    pendingFollowups: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

export class ConversationCompactor {
  #store: Store;
  #logger = new Logger("agent:compactor");
  #compacting = false;

  constructor(store: Store) {
    this.#store = store;
  }

  public schedule(settings: RuntimeSettings, lastPromptTokens: number): void {
    void this.maybeCompact(settings, lastPromptTokens);
  }

  public async maybeCompact(
    settings: RuntimeSettings,
    lastPromptTokens: number,
  ): Promise<void> {
    if (this.#compacting) {
      return;
    }

    this.#compacting = true;

    try {
      const conversation = await this.#store.conversations.get();

      if (!conversation?.entries.length) {
        return;
      }

      const msgEntries = conversation.entries.filter(
        (e) => e.kind === "message",
      );
      const budget =
        settings.mainModel.contextTokens -
        settings.mainModel.maxOutputTokens -
        4096;
      const overTokenBudget = lastPromptTokens >= budget * 0.75;

      if (!overTokenBudget && msgEntries.length < 100) {
        return;
      }

      const userIndices = msgEntries.flatMap((e, i) =>
        e.role === "user" ? [i] : [],
      );

      if (userIndices.length <= 1) {
        return;
      }

      const keepTurns = overTokenBudget
        ? Math.max(
            1,
            Math.min(
              12,
              Math.floor(
                (userIndices.length * 0.3 * budget) / lastPromptTokens,
              ),
            ),
          )
        : Math.min(12, userIndices.length - 1);
      const archived = msgEntries.slice(
        0,
        userIndices[Math.max(1, userIndices.length - keepTurns)],
      );
      const cutoffEntryId = archived.at(-1)?.id;

      if (!cutoffEntryId) {
        return;
      }

      const value = await completeJson({
        settings,
        store: this.#store,
        purpose: "compaction",
        schema: compactionOutputSchema,
        systemPrompt:
          '你是会话历史压缩器。将已有交接摘要（previousHandoff）和即将归档的 Tape 条目整理为紧凑中文结构化交接契约（Handoff）。只输出 JSON：{"summary":"总览","confirmedFacts":["已确认事实"],"openTasks":["未完成任务"],"pendingFollowups":["待跟进事项"]}',
        userContent: JSON.stringify({
          previousHandoff: conversation.handoff,
          archivedEntries: archived.map((e) => ({
            entryId: e.id,
            chatKey: e.chatKey,
            role: e.role,
            message: e.message,
          })),
        }),
      });
      const summary = value.summary.trim();

      if (!summary) {
        throw new Error("必须返回非空字符串 summary");
      }

      const anchor = await this.#store.conversations.appendCompactAnchor(
        conversation.sessionId,
        cutoffEntryId,
        {
          summary,
          confirmedFacts: (value.confirmedFacts ?? []).filter(Boolean),
          openTasks: (value.openTasks ?? []).filter(Boolean),
          pendingFollowups: (value.pendingFollowups ?? []).filter(Boolean),
          sourceEntryIds: archived.map((e) => e.id),
        },
      );

      if (anchor) {
        this.#logger.info("Conversation compacted", {
          anchorEntryId: anchor.id,
          consumedEntries: archived.length,
          lastPromptTokens,
        });
      }
    } catch (error) {
      this.#logger.warn("Conversation compaction failed", {
        error: errorMessage(error),
      });
    } finally {
      this.#compacting = false;
    }
  }
}
