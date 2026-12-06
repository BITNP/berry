import { setTimeout as delay } from "node:timers/promises";

import type { EventSourceMessage } from "eventsource-parser";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { ofetch } from "ofetch";

import type { Logger } from "./logger.ts";
import { errorMessage } from "./time.ts";

export interface SseRequestOptions {
  url: string;
  query?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
}

export interface SseLoopOptions {
  name: string;
  logger: Logger;
  signal: AbortSignal;
  shouldContinue?: () => boolean;
  buildRequest: () => Promise<SseRequestOptions> | SseRequestOptions;
  onEvent: (frame: EventSourceMessage) => Promise<void> | void;
  onConnected?: () => void;
  onDisconnected?: () => void;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

export async function runSseLoop(options: SseLoopOptions): Promise<void> {
  const initialBackoffMs = options.initialBackoffMs ?? 2000;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  let backoffMs = initialBackoffMs;

  while (
    !options.signal.aborted &&
    (!options.shouldContinue || options.shouldContinue())
  ) {
    const openedAt = Date.now();
    let streamError: unknown = null;

    try {
      const req = await options.buildRequest();
      const response = await ofetch.raw(req.url, {
        query: req.query,
        headers: {
          Accept: "text/event-stream",
          ...req.headers,
        },
        responseType: "stream",
        retry: 0,
        signal: options.signal,
      });

      if (!response.body) {
        throw new Error(`${options.name} SSE response body is empty`);
      }

      options.onConnected?.();

      const stream = response.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream());

      for await (const frame of stream) {
        if (options.signal.aborted) {
          break;
        }

        await options.onEvent(frame);
      }
    } catch (error) {
      streamError = error;
    } finally {
      options.onDisconnected?.();
    }

    if (
      options.signal.aborted ||
      (options.shouldContinue && !options.shouldContinue())
    ) {
      break;
    }

    if (Date.now() - openedAt > 60_000) {
      backoffMs = initialBackoffMs;
    }

    options.logger.warn(`${options.name} SSE stream disconnected`, {
      ...(streamError ? { error: errorMessage(streamError) } : {}),
      retryInMs: backoffMs,
    });

    await delay(backoffMs, undefined, {
      signal: options.signal,
      ref: false,
    }).catch(() => undefined);
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
  }
}
