import type { EnvConfig } from "../config/env.ts";
import type { RuntimeSettings } from "../config/settings.ts";
import type { MessageGatewayClient } from "../gateway/client.ts";
import { notifySubjectByQQ } from "../gateway/client.ts";
import type { IdentityDirectory } from "../identity/keycloak.ts";
import type { Store } from "../store/index.ts";
import { Logger } from "../utils/logger.ts";
import { runSseLoop } from "../utils/sse.ts";
import type { BunkoClient } from "./client.ts";

const EVENT_CURSOR = "bunko_mention_event_cursor";

interface MentionEvent {
  id: number;
  notificationId: string;
  recipientSubject: string;
  documentId: string;
  documentTitle: string;
  senderName: string;
}

export class BunkoMentionNotifications {
  #apiUrl: string;
  #token: string;
  #bunko: BunkoClient;
  #store: Store;
  #directory: IdentityDirectory;
  #gateway: MessageGatewayClient;
  #getSettings: () => RuntimeSettings;
  #logger = new Logger("bunko:mentions");
  #controller: AbortController | null = null;
  #running: Promise<void> | null = null;

  constructor(
    env: Pick<EnvConfig, "bunkoApiUrl" | "bunkoNotificationToken">,
    bunko: BunkoClient,
    store: Store,
    directory: IdentityDirectory,
    gateway: MessageGatewayClient,
    getSettings: () => RuntimeSettings,
  ) {
    this.#apiUrl = env.bunkoApiUrl.replace(/\/+$/, "");
    this.#token = env.bunkoNotificationToken.trim();
    this.#bunko = bunko;
    this.#store = store;
    this.#directory = directory;
    this.#gateway = gateway;
    this.#getSettings = getSettings;
  }

  public start(): void {
    if (this.#running || !this.#apiUrl || !this.#token) {
      return;
    }

    if (!this.#directory.enabled || !this.#gateway.configured) {
      this.#logger.warn(
        "Bunko mention notifications require Keycloak directory and message gateway",
      );

      return;
    }

    const controller = new AbortController();

    this.#controller = controller;
    let after = 0;

    this.#running = runSseLoop({
      name: "Bunko",
      logger: this.#logger,
      signal: controller.signal,
      buildRequest: async () => {
        const saved = await this.#store.cursors.get(EVENT_CURSOR);

        after = saved ? Number(saved) : 0;

        return {
          url: `${this.#apiUrl}/api/v1/internal/mention-notifications/stream`,
          query: { after },
          headers: {
            "Authorization": `Bearer ${this.#token}`,
            "Last-Event-ID": String(after),
          },
        };
      },
      onEvent: async (frame) => {
        if (frame.event !== "mention.requested") {
          return;
        }

        let event: MentionEvent;

        try {
          event = JSON.parse(frame.data) as MentionEvent;
        } catch {
          this.#logger.warn("Ignored malformed Bunko SSE event", {
            event: frame.event,
          });

          return;
        }

        if (event.id <= after) {
          return;
        }

        const url = this.#bunko.docUrl(event.documentId);
        const sender = event.senderName.trim() || "有成员";
        const text = `${sender} 在《${event.documentTitle}》中提及了你。\n${url}`;
        const outcome = await notifySubjectByQQ({
          directory: this.#directory,
          gateway: this.#gateway,
          subject: event.recipientSubject,
          text,
          botQQ: this.#getSettings().bot.botQQ,
        });

        if (outcome.status === "skipped_no_qq") {
          this.#logger.info(
            "Skipped Bunko mention notification: no QQ binding",
            {
              notificationId: event.notificationId,
              subject: event.recipientSubject,
            },
          );
        } else if (
          outcome.status === "failed" ||
          outcome.status === "indeterminate"
        ) {
          this.#logger.warn(
            "Deferred Bunko mention notification after delivery failure",
            {
              notificationId: event.notificationId,
              subject: event.recipientSubject,
              outcome: outcome.status,
              error: outcome.error,
            },
          );

          throw new Error(
            `Bunko mention notification #${event.id} ${outcome.status}: ${outcome.error}`,
          );
        }

        await this.#store.cursors.set(EVENT_CURSOR, String(event.id));
        after = event.id;
      },
    });
  }

  public async stop(): Promise<void> {
    this.#controller?.abort();
    await this.#running;
    this.#controller = null;
    this.#running = null;
  }
}
