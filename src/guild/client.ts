import { LRUCache } from "lru-cache";
import type { $Fetch } from "ofetch";
import { FetchError, ofetch } from "ofetch";

import type { EnvConfig } from "../config/env.ts";
import type { SseRequestOptions } from "../utils/sse.ts";

export interface GuildNodeSummary {
  id: number;
  parentId: number | null;
  title: string;
  dueAt: string | null;
  completedAt: string | null;
  tags: string[];
  sortOrder: number;
  childCount: number;
  commentCount: number;
  myRelation: "leader" | "member" | null;
  updatedAt: string;
}

export interface GuildNodeTreeItem {
  id: number;
  title: string;
  completed: boolean;
  dueAt: string | null;
  tags: string[];
  childCount: number;
  commentCount: number;
  url: string;
  children: GuildNodeTreeItem[];
}

export interface GuildUserSummary {
  subject: string;
  userName: string;
}

export interface GuildNodeDetail extends GuildNodeSummary {
  description: string;
  createdBySubject: string;
  breadcrumb: { id: number; title: string }[];
  directLeaders: GuildUserSummary[];
  directMembers: GuildUserSummary[];
  permissions: {
    canEdit: boolean;
    canDelete: boolean;
    canComment: boolean;
    canManageMembers: boolean;
    canAddChild: boolean;
  };
  children: GuildNodeSummary[];
}

export interface GuildProgressList {
  items: (
    | {
        kind: "comment";
        comment: {
          id: number;
          nodeId: number;
          author: GuildUserSummary;
          body: string;
          createdAt: string;
          reactions: { emoji: string; count: number; reactedByMe: boolean }[];
        };
      }
    | {
        kind: "description_change";
        descriptionChange: {
          id: number;
          nodeId: number;
          author: GuildUserSummary;
          before: string;
          after: string;
          createdAt: string;
        };
      }
  )[];
  hasMore: boolean;
  nextBefore: { createdAt: string; kind: string; id: number } | null;
}

export interface GuildEvent {
  id: number;
  kind: string;
  nodeId: number | null;
  actorSubject: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface GuildActivitySummary {
  start: string;
  end: string;
  snapshotAt: string;
  createdCount: number;
  completedCount: number;
  commentCount: number;
  openCount: number;
  overdueCount: number;
  createdNodes: { id: number; title: string }[];
  completedNodes: { id: number; title: string }[];
  recentComments: { nodeId: number; nodeTitle: string; bodyPreview: string }[];
  overdueNodes: { id: number; title: string; dueAt: string | null }[];
}

export class GuildInternalClient {
  #apiUrl: string;
  #token: string;
  #publicUrl: string;
  #api: $Fetch;
  #nodeListCache = new LRUCache<string, GuildNodeSummary[]>({
    max: 64,
    ttl: 15_000,
  });

  #nodeListInFlight = new Map<string, Promise<GuildNodeSummary[]>>();

  constructor(
    env: Pick<
      EnvConfig,
      "guildApiUrl" | "guildInternalToken" | "guildPublicUrl"
    >,
  ) {
    this.#apiUrl = env.guildApiUrl.replace(/\/+$/, "");
    this.#token = env.guildInternalToken;
    this.#publicUrl = env.guildPublicUrl.replace(/\/+$/, "");
    this.#api = ofetch.create({
      baseURL: this.#apiUrl,
      timeout: 15_000,
      retry: 0,
      headers: { Authorization: `Bearer ${this.#token}` },
    });
  }

  public get enabled(): boolean {
    return Boolean(this.#apiUrl && this.#token);
  }

  public assertEnabled(): void {
    if (!this.enabled) {
      throw new Error(
        "Guild 内部服务接口未配置（BERRY_GUILD_API_URL / BERRY_GUILD_INTERNAL_TOKEN）",
      );
    }
  }

  public nodeUrl(nodeId: number): string {
    return this.#publicUrl
      ? `${this.#publicUrl}/nodes/${nodeId}`
      : `/nodes/${nodeId}`;
  }

  public eventStreamRequest(after: number): SseRequestOptions {
    this.assertEnabled();

    return {
      url: `${this.#apiUrl}/api/internal/events/stream`,
      query: { after },
      headers: {
        "Authorization": `Bearer ${this.#token}`,
        "Last-Event-ID": String(after),
      },
    };
  }

  public async listNodes(actorSubject: string): Promise<GuildNodeSummary[]> {
    const cached = this.#nodeListCache.get(actorSubject);

    if (cached) {
      return cached;
    }

    const pending = this.#nodeListInFlight.get(actorSubject);

    if (pending) {
      return pending;
    }

    const task = this.#request<GuildNodeSummary[]>(
      "GET",
      "/api/internal/nodes",
      actorSubject,
    )
      .then((nodes) => {
        this.#nodeListCache.set(actorSubject, nodes);

        return nodes;
      })
      .finally(() => {
        if (this.#nodeListInFlight.get(actorSubject) === task) {
          this.#nodeListInFlight.delete(actorSubject);
        }
      });

    this.#nodeListInFlight.set(actorSubject, task);

    return task;
  }

  public async listNodeTree(
    actorSubject: string,
    options: { rootId?: number; maxDepth?: number } = {},
  ): Promise<{
    totalNodes: number;
    rootCount: number;
    roots: GuildNodeTreeItem[];
  }> {
    const all = await this.listNodes(actorSubject);
    const byParent = new Map<number | null, GuildNodeSummary[]>();

    for (const node of all) {
      const siblings = byParent.get(node.parentId) ?? [];

      siblings.push(node);
      byParent.set(node.parentId, siblings);
    }

    for (const siblings of byParent.values()) {
      siblings.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
    }

    const maxDepth = options.maxDepth ?? 6;
    const buildNode = (
      node: GuildNodeSummary,
      depth: number,
    ): GuildNodeTreeItem => ({
      id: node.id,
      title: node.title,
      completed: Boolean(node.completedAt),
      dueAt: node.dueAt,
      tags: node.tags,
      childCount: node.childCount,
      commentCount: node.commentCount,
      url: this.nodeUrl(node.id),
      children:
        depth < maxDepth
          ? (byParent.get(node.id) ?? []).map((c) => buildNode(c, depth + 1))
          : [],
    });

    const topNodes =
      options.rootId === undefined
        ? (byParent.get(null) ?? [])
        : all.filter((n) => n.id === options.rootId);

    return {
      totalNodes: all.length,
      rootCount: (byParent.get(null) ?? []).length,
      roots: topNodes.map((root) => buildNode(root, 1)),
    };
  }

  public async searchNodes(
    actorSubject: string,
    query: string,
    limit = 100,
  ): Promise<(GuildNodeSummary & { pathTitles: string[]; url: string })[]> {
    const all = await this.listNodes(actorSubject);
    const byId = new Map(all.map((n) => [n.id, n]));
    const needle = query.trim().toLowerCase();
    const pathOf = (node: GuildNodeSummary): string[] => {
      const chain: string[] = [];
      const seen = new Set<number>();
      let cur: GuildNodeSummary | undefined = node;

      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        chain.push(cur.title);
        cur = cur.parentId === null ? undefined : byId.get(cur.parentId);
      }

      return chain.reverse();
    };

    const matches = needle
      ? all.filter(
          (n) =>
            String(n.id) === needle ||
            n.title.toLowerCase().includes(needle) ||
            n.tags.some((t) => t.toLowerCase().includes(needle)),
        )
      : all;

    return matches.slice(0, limit).map((node) => ({
      ...node,
      pathTitles: pathOf(node),
      url: this.nodeUrl(node.id),
    }));
  }

  public getNode(
    actorSubject: string,
    nodeId: number,
  ): Promise<GuildNodeDetail & { url: string }> {
    return this.#nodeRequest(
      "GET",
      `/api/internal/nodes/${nodeId}`,
      actorSubject,
    );
  }

  public listProgress(
    actorSubject: string,
    nodeId: number,
    limit = 20,
  ): Promise<GuildProgressList> {
    return this.#request<GuildProgressList>(
      "GET",
      `/api/internal/nodes/${nodeId}/progress?limit=${limit}`,
      actorSubject,
    );
  }

  public async getCommentMentionContext(
    recipientSubject: string,
    nodeId: number,
    commentId: number,
    signal: AbortSignal,
  ): Promise<{ nodeTitle: string; senderName: string } | null> {
    this.assertEnabled();
    try {
      return await this.#api<{ nodeTitle: string; senderName: string }>(
        `/api/internal/nodes/${nodeId}/comments/${commentId}/mention`,
        { headers: { "X-Act-As-Subject": recipientSubject }, signal },
      );
    } catch (error) {
      if (
        error instanceof FetchError &&
        (error.statusCode === 403 ||
          (error.statusCode === 404 &&
            error.data?.error === "MENTION_SOURCE_NOT_FOUND"))
      ) {
        return null;
      }

      throw error;
    }
  }

  public createNode(
    actorSubject: string,
    input: {
      parentId: number | null;
      title: string;
      description?: string;
      dueAt?: string | null;
      tags?: string[];
      leaderSubjects?: string[];
      memberSubjects?: string[];
    },
  ): Promise<GuildNodeDetail & { url: string }> {
    return this.#nodeRequest(
      "POST",
      "/api/internal/nodes",
      actorSubject,
      input,
    );
  }

  public updateNode(
    actorSubject: string,
    nodeId: number,
    input: {
      title: string;
      description: string;
      dueAt: string | null;
      tags: string[];
      completed: boolean;
    },
  ): Promise<GuildNodeDetail & { url: string }> {
    return this.#nodeRequest(
      "PUT",
      `/api/internal/nodes/${nodeId}`,
      actorSubject,
      input,
    );
  }

  public addComment(
    actorSubject: string,
    nodeId: number,
    body: string,
  ): Promise<{ id: number; body: string; createdAt: string }> {
    return this.#request(
      "POST",
      `/api/internal/nodes/${nodeId}/comments`,
      actorSubject,
      { body, attachmentIds: [] },
    );
  }

  public moveNode(
    actorSubject: string,
    nodeId: number,
    parentId: number | null,
  ): Promise<GuildNodeDetail & { url: string }> {
    return this.#nodeRequest(
      "PUT",
      `/api/internal/nodes/${nodeId}/move`,
      actorSubject,
      { parentId },
    );
  }

  public replaceMembers(
    actorSubject: string,
    nodeId: number,
    input: { leaders: string[]; members: string[] },
  ): Promise<GuildNodeDetail & { url: string }> {
    return this.#nodeRequest(
      "PUT",
      `/api/internal/nodes/${nodeId}/members`,
      actorSubject,
      input,
    );
  }

  public listEvents(
    after = 0,
    limit = 50,
  ): Promise<{
    items: GuildEvent[];
    hasMore: boolean;
    nextAfter: number;
    latestId: number;
    serverTime: string;
  }> {
    return this.#fetchJson("GET", "/api/internal/events", {
      query: { after, limit },
    });
  }

  public listDueNodes(
    query: {
      since?: string;
      advanceHours?: number;
      dueAfter?: string;
      dueBefore?: string;
      includeOverdue?: boolean;
      limit?: number;
    } = {},
  ): Promise<{
    items: {
      id: number;
      parentId: number | null;
      title: string;
      dueAt: string;
      leaders: string[];
      members: string[];
      overdue: boolean;
    }[];
    serverTime: string;
  }> {
    return this.#fetchJson("GET", "/api/internal/due-nodes", {
      query: Object.fromEntries(
        Object.entries(query).filter(([, value]) => value !== undefined),
      ),
    });
  }

  public getActivitySummary(
    start?: string,
    end?: string,
  ): Promise<GuildActivitySummary> {
    return this.#fetchJson("GET", "/api/internal/activity-summary", {
      query: { ...(start ? { start } : {}), ...(end ? { end } : {}) },
    });
  }

  async #nodeRequest(
    method: string,
    path: string,
    actorSubject: string,
    body?: unknown,
  ): Promise<GuildNodeDetail & { url: string }> {
    const detail = await this.#request<GuildNodeDetail>(
      method,
      path,
      actorSubject,
      body,
    );

    if (method !== "GET") {
      this.#nodeListCache.clear();
    }

    return { ...detail, url: this.nodeUrl(detail.id) };
  }

  #request<T>(
    method: string,
    path: string,
    actorSubject: string,
    body?: unknown,
  ): Promise<T> {
    return this.#fetchJson<T>(method, path, {
      headers: { "X-Act-As-Subject": actorSubject },
      body,
    });
  }

  async #fetchJson<T>(
    method: string,
    path: string,
    options: {
      query?: Record<string, string | number | boolean>;
      headers?: Record<string, string>;
      body?: unknown;
    } = {},
  ): Promise<T> {
    this.assertEnabled();

    try {
      return await this.#api<T>(path, {
        method,
        query: options.query,
        headers: options.headers,
        body: options.body === undefined ? undefined : (options.body as object),
      });
    } catch (error) {
      if (error instanceof FetchError && error.statusCode) {
        const data = error.data as { message?: string; error?: string } | null;

        throw new Error(
          data?.message || data?.error || `Guild API HTTP ${error.statusCode}`,
        );
      }

      throw error;
    }
  }
}
