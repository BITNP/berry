import type { RuntimeSettings } from "../config/settings.ts";
import type { MessageGatewayClient } from "../gateway/client.ts";
import { notifySubjectByQQ } from "../gateway/client.ts";
import type { IdentityDirectory } from "../identity/keycloak.ts";
import type { Store } from "../store/index.ts";
import { Logger } from "../utils/logger.ts";
import { runSseLoop } from "../utils/sse.ts";
import type { GuildEvent, GuildInternalClient } from "./client.ts";

const EVENT_CURSOR = "guild_mention_event_cursor";

interface Dependencies {
  guild: GuildInternalClient;
  store: Store;
  directory: IdentityDirectory;
  gateway: MessageGatewayClient;
  getSettings: () => RuntimeSettings;
}

export class GuildMentionNotifications {
  #deps: Dependencies;
  #logger = new Logger("guild:mentions");
  #controller: AbortController | null = null;
  #running: Promise<void> | null = null;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  public start(): void {
    const { guild, store, directory, gateway } = this.#deps;

    if (this.#running || !guild.enabled) {
      return;
    }

    if (
      !directory.enabled ||
      !gateway.configured ||
      !/^https?:\/\//i.test(guild.nodeUrl(1)) ||
      !URL.canParse(guild.nodeUrl(1))
    ) {
      this.#logger.warn(
        "Guild mention notifications require Keycloak directory, message gateway and BERRY_GUILD_PUBLIC_URL",
      );

      return;
    }

    const controller = new AbortController();
    let after = 0;

    this.#controller = controller;
    this.#running = runSseLoop({
      name: "Guild mentions",
      logger: this.#logger,
      signal: controller.signal,
      buildRequest: async () => {
        after = Number(await store.cursors.get(EVENT_CURSOR));

        return guild.eventStreamRequest(after);
      },
      onEvent: async (frame) => {
        const id = Number(frame.id);

        if (!Number.isSafeInteger(id) || id <= after) {
          return;
        }

        if (frame.event === "mention.requested") {
          const event = parseMentionEvent(frame.data, id);

          if (event) {
            await this.#deliver(event, controller.signal);
          } else {
            this.#logger.warn("Skipped malformed Guild mention", { id });
          }
        }

        await store.cursors.set(EVENT_CURSOR, String(id));
        after = id;
      },
    });
  }

  public async stop(): Promise<void> {
    this.#controller?.abort();
    await this.#running;
    this.#controller = null;
    this.#running = null;
  }

  async #deliver(event: MentionEvent, signal: AbortSignal): Promise<void> {
    const { guild, directory, gateway, getSettings } = this.#deps;
    const { id, nodeId, commentId, recipient } = event;
    const source = await guild.getCommentMentionContext(
      recipient,
      nodeId,
      commentId,
      signal,
    );

    signal.throwIfAborted();
    if (!source) {
      return;
    }

    const sender = source.senderName.trim() || "有成员";
    const outcome = await notifySubjectByQQ({
      directory,
      gateway,
      subject: recipient,
      text: `${sender} 在《${source.nodeTitle}》的进展中提及了你。\n${guild.nodeUrl(nodeId)}`,
      botQQ: getSettings().bot.botQQ,
      fresh: true,
    });

    if (outcome.status === "indeterminate" && outcome.stage === "directory") {
      throw new Error(`Guild mention #${id}: ${outcome.error}`);
    }

    if (outcome.status === "failed" || outcome.status === "indeterminate") {
      // A timeout may mean the gateway accepted the request but lost its reply.
      this.#logger.warn("Guild mention delivery was not confirmed", {
        id,
        error: outcome.error,
        outcome: outcome.status,
      });
    } else if (outcome.status === "skipped_no_qq") {
      this.#logger.info("Skipped Guild mention: no QQ binding", { id });
    }
  }
}

interface MentionEvent {
  id: number;
  nodeId: number;
  commentId: number;
  recipient: string;
}

function parseMentionEvent(data: string, id: number): MentionEvent | null {
  try {
    const event = JSON.parse(data) as GuildEvent;
    const nodeId = event.nodeId;
    const { commentId, recipientSubject } = event.payload;

    if (
      event.id === id &&
      event.kind === "mention.requested" &&
      typeof nodeId === "number" &&
      Number.isSafeInteger(nodeId) &&
      nodeId > 0 &&
      typeof commentId === "number" &&
      Number.isSafeInteger(commentId) &&
      commentId > 0 &&
      typeof recipientSubject === "string" &&
      recipientSubject &&
      recipientSubject !== event.actorSubject
    ) {
      return { id, nodeId, commentId, recipient: recipientSubject };
    }
  } catch {
    // A malformed event should not prevent delivery of later events.
  }

  return null;
}
