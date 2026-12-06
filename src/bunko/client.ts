import type { $Fetch } from "ofetch";
import { ofetch } from "ofetch";

import type { EnvConfig } from "../config/env.ts";

export interface BunkoFolderView {
  id: string;
  name: string;
  isPrivate: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface BunkoDocumentView {
  id: string;
  title: string;
  isPublic: boolean;
  isPrivate: boolean;
  folderId: string | null;
  updatedAt: string;
  version: number;
}

export interface BunkoCrumb {
  id: string | null;
  name: string;
}

export interface BunkoListing {
  folder: BunkoFolderView | null;
  breadcrumb: BunkoCrumb[];
  folders: BunkoFolderView[];
  documents: BunkoDocumentView[];
  aliases: {
    id: string;
    name: string;
    folderId: string;
    target: {
      documentId: string;
      title: string;
      targetDeleted: boolean;
      accessible: boolean;
      folderId: string | null;
    };
    updatedAt: string;
  }[];
}

export interface BunkoDocumentContent {
  markdown: string;
  materialized: boolean;
  version: number;
  headVersion: number;
  stale: boolean;
}

export interface BunkoDocumentAccess {
  custom: boolean;
  rules: {
    principalType: string;
    principalId: string;
    permission: string;
    label?: string;
  }[];
  isPublic: boolean;
  isPrivate: boolean;
  folderId: string | null;
}

export interface BunkoFolderSummary {
  id: string;
  name: string;
  path: string;
  isPrivate: boolean;
}

export class BunkoApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BunkoApiError";
    this.status = status;
    this.code = code;
  }
}

const FOLDER_BFS_CONCURRENCY = 6;

export class BunkoClient {
  #apiUrl: string;
  #apiKey: string;
  #publicUrl: string;
  #workspaceSlug: string;
  #api: $Fetch;

  constructor(
    env: Pick<
      EnvConfig,
      "bunkoApiUrl" | "bunkoApiKey" | "bunkoPublicUrl" | "bunkoWorkspaceSlug"
    >,
  ) {
    this.#apiUrl = env.bunkoApiUrl.replace(/\/+$/, "");
    this.#apiKey = env.bunkoApiKey.trim();
    this.#publicUrl = (env.bunkoPublicUrl || env.bunkoApiUrl).replace(
      /\/+$/,
      "",
    );
    this.#workspaceSlug = env.bunkoWorkspaceSlug.trim() || "bitnp";
    this.#api = ofetch.create({
      baseURL: this.#apiUrl ? `${this.#apiUrl}/api/v1` : "",
      timeout: 20_000,
      retry: 0,
      headers: {
        Accept: "application/json",
        ...(this.#apiKey ? { Authorization: `Bearer ${this.#apiKey}` } : {}),
      },
    });
  }

  public get enabled(): boolean {
    return Boolean(this.#apiUrl && this.#apiKey);
  }

  public docUrl(docId: string): string {
    return this.#publicUrl && docId
      ? `${this.#publicUrl}/${this.#workspaceSlug}/doc/${encodeURIComponent(docId)}`
      : "";
  }

  public workspaceUrl(): string {
    return this.#publicUrl ? `${this.#publicUrl}/${this.#workspaceSlug}` : "";
  }

  public async listTree(folderId?: string | null): Promise<BunkoListing> {
    const raw = await this.#request<Partial<BunkoListing>>("/tree", {
      query: folderId?.trim() ? { folderId: folderId.trim() } : undefined,
    });

    return {
      folder: raw.folder ?? null,
      breadcrumb: raw.breadcrumb ?? [],
      folders: raw.folders ?? [],
      documents: raw.documents ?? [],
      aliases: raw.aliases ?? [],
    };
  }

  public async listAllFolders(maxFolders = 200): Promise<BunkoFolderSummary[]> {
    const result: BunkoFolderSummary[] = [];
    let frontier: { id: string | null; prefix: string }[] = [
      { id: null, prefix: "" },
    ];

    while (frontier.length > 0 && result.length < maxFolders) {
      const nextFrontier: { id: string | null; prefix: string }[] = [];

      for (
        let i = 0;
        i < frontier.length && result.length < maxFolders;
        i += FOLDER_BFS_CONCURRENCY
      ) {
        const batch = frontier.slice(i, i + FOLDER_BFS_CONCURRENCY);
        const listings = await Promise.all(
          batch.map((item) => this.listTree(item.id)),
        );

        for (let j = 0; j < batch.length && result.length < maxFolders; j++) {
          const { prefix } = batch[j]!;

          for (const folder of listings[j]!.folders) {
            const path = prefix ? `${prefix}/${folder.name}` : folder.name;

            result.push({
              id: folder.id,
              name: folder.name,
              path,
              isPrivate: folder.isPrivate,
            });
            nextFrontier.push({ id: folder.id, prefix: path });
            if (result.length >= maxFolders) {
              break;
            }
          }
        }
      }

      frontier = nextFrontier;
    }

    return result;
  }

  public async getBreadcrumb(documentId: string): Promise<BunkoCrumb[]> {
    return (
      (
        await this.#request<{ breadcrumb?: BunkoCrumb[] }>("/tree/path", {
          query: { documentId },
        })
      ).breadcrumb ?? []
    );
  }

  public async getDocument(documentId: string): Promise<BunkoDocumentView> {
    return (
      await this.#request<{ document: BunkoDocumentView }>(
        `/documents/${encodeURIComponent(documentId)}`,
      )
    ).document;
  }

  public getContent(documentId: string): Promise<BunkoDocumentContent> {
    return this.#request(
      `/documents/${encodeURIComponent(documentId)}/content`,
    );
  }

  public getDocumentAccess(documentId: string): Promise<BunkoDocumentAccess> {
    return this.#request(`/documents/${encodeURIComponent(documentId)}/access`);
  }

  public async createDocument(input: {
    title: string;
    folderId?: string | null;
    markdown?: string;
  }): Promise<BunkoDocumentView> {
    const body: Record<string, unknown> = { title: input.title.trim() };

    if (input.folderId?.trim()) {
      body.folderId = input.folderId.trim();
    }

    if (input.markdown?.trim()) {
      body.markdown = input.markdown;
    }

    return (
      await this.#request<{ document: BunkoDocumentView }>("/documents", {
        method: "POST",
        body,
      })
    ).document;
  }

  public appendContent(
    documentId: string,
    markdown: string,
    idempotencyKey: string,
  ): Promise<{ version: number }> {
    return this.#request(
      `/documents/${encodeURIComponent(documentId)}/content/append`,
      {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey.trim() },
        body: { markdown },
      },
    );
  }

  public deleteDocument(
    documentId: string,
  ): Promise<{ deleted: boolean; hard: boolean }> {
    return this.#request(`/documents/${encodeURIComponent(documentId)}`, {
      method: "DELETE",
    });
  }

  public async canStandardUserRead(
    documentId: string,
    admitted: boolean,
  ): Promise<boolean> {
    const access = await this.getDocumentAccess(documentId);

    if (access.isPublic) {
      return true;
    }

    if (!admitted || access.isPrivate) {
      return false;
    }

    if (access.custom) {
      const rules = access.rules.filter(
        (r) => r.principalType === "member" && r.principalId === "all",
      );

      return rules.length > 0 && !rules.some((r) => r.permission === "deny");
    }

    const folderIds = (await this.getBreadcrumb(documentId))
      .map((c) => c.id)
      .filter((id): id is string => Boolean(id));
    const folders = await Promise.all(folderIds.map((id) => this.listTree(id)));

    return !folders.some((listing) => listing.folder?.isPrivate);
  }

  public async publishOrAppend(input: {
    title: string;
    folderId?: string | null;
    markdown: string;
    idempotencyKey: string;
  }): Promise<{
    documentId: string;
    title: string;
    url: string;
    created: boolean;
    version: number;
  }> {
    const folderId = input.folderId?.trim() || null;

    try {
      const created = await this.createDocument({
        title: input.title,
        folderId,
        markdown: input.markdown,
      });

      return {
        documentId: created.id,
        title: created.title,
        url: this.docUrl(created.id),
        created: true,
        version: created.version,
      };
    } catch (error) {
      if (!(error instanceof BunkoApiError) || error.status !== 409) {
        throw error;
      }

      const needle = input.title.trim().toLowerCase();
      const existing = (await this.listTree(folderId)).documents.find(
        (doc) => doc.title.trim().toLowerCase() === needle,
      );

      if (!existing) {
        throw error;
      }

      const appended = await this.appendContent(
        existing.id,
        input.markdown,
        input.idempotencyKey,
      );

      return {
        documentId: existing.id,
        title: existing.title,
        url: this.docUrl(existing.id),
        created: false,
        version: appended.version,
      };
    }
  }

  async #request<T>(
    path: string,
    options: {
      method?: string;
      query?: Record<string, string>;
      headers?: Record<string, string>;
      body?: Record<string, unknown>;
    } = {},
  ): Promise<T> {
    if (!this.enabled) {
      throw new Error(
        "Bunko 云文档未配置（BERRY_BUNKO_API_URL / BERRY_BUNKO_API_KEY）",
      );
    }

    const res = await this.#api.raw<T>(path, {
      method: options.method ?? "GET",
      query: options.query,
      headers: options.headers,
      body: options.body,
      ignoreResponseError: true,
    });

    if (!res.ok) {
      const errBody = res._data as
        { code?: string; message?: string; error?: string } | undefined;

      throw new BunkoApiError(
        res.status,
        errBody?.code ?? `http_${res.status}`,
        errBody?.message ?? errBody?.error ?? `Bunko API HTTP ${res.status}`,
      );
    }

    return res._data as T;
  }
}
