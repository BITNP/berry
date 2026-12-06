import { LRUCache } from "lru-cache";
import type { $Fetch, FetchResponse } from "ofetch";
import { FetchError, ofetch } from "ofetch";

import type { EnvConfig } from "../config/env.ts";
import { Logger } from "../utils/logger.ts";
import type { BerryPermissions } from "./permissions.ts";
import { permissionsFromRoles } from "./permissions.ts";

export interface DirectoryUser {
  subject: string;
  username: string;
  name: string;
  realName: string | null;
  qq: string | null;
  enabled: boolean;
  groups: string[];
  permissions: BerryPermissions;
}

export interface DirectoryLookupOptions {
  fresh?: boolean;
}

interface KeycloakUserRaw {
  id: string;
  username?: string;
  firstName?: string;
  lastName?: string;
  enabled?: boolean;
  attributes?: Record<string, string[]>;
}

const POSITIVE_TTL_MS = 60 * 1000;
const NEGATIVE_TTL_MS = 30 * 1000;
const SEARCH_HYDRATE_CONCURRENCY = 5;

export class IdentityDirectory {
  #adminUrl: string;
  #adminApi: $Fetch;
  #tokenUrl: string;
  #clientId: string;
  #clientSecret: string;
  #qqAttr: string;
  #logger = new Logger("identity:keycloak");
  #token = "";
  #tokenExpiresAt = 0;
  #inFlight = new Map<string, Promise<unknown>>();
  #bySubject = new LRUCache<string, { user: DirectoryUser | null }>({
    max: 2000,
    ttl: POSITIVE_TTL_MS,
  });

  #byQQ = new LRUCache<string, { user: DirectoryUser | null }>({
    max: 2000,
    ttl: POSITIVE_TTL_MS,
  });

  constructor(
    env: Pick<
      EnvConfig,
      | "keycloakAdminUrl"
      | "keycloakClientId"
      | "keycloakClientSecret"
      | "keycloakQqAttr"
      | "oidcIssuer"
    >,
  ) {
    this.#adminUrl = env.keycloakAdminUrl.replace(/\/+$/, "");
    this.#adminApi = ofetch.create({
      baseURL: this.#adminUrl,
      timeout: 10_000,
      retry: 0,
      headers: { Accept: "application/json" },
    });
    const issuerBase =
      env.oidcIssuer || this.#adminUrl.replace(/\/admin\/realms\//, "/realms/");

    this.#tokenUrl = issuerBase
      ? `${issuerBase.replace(/\/+$/, "")}/protocol/openid-connect/token`
      : "";
    this.#clientId = env.keycloakClientId;
    this.#clientSecret = env.keycloakClientSecret;
    this.#qqAttr = env.keycloakQqAttr || "qq_number";
  }

  public get enabled(): boolean {
    return Boolean(
      this.#adminUrl && this.#tokenUrl && this.#clientId && this.#clientSecret,
    );
  }

  public async bySubject(
    subject: string,
    options?: DirectoryLookupOptions,
  ): Promise<DirectoryUser | null> {
    if (!this.enabled || !subject) {
      return null;
    }

    if (!options?.fresh) {
      const cached = this.#bySubject.get(subject);

      if (cached !== undefined) {
        return cached.user;
      }
    }

    return this.#dedup(`sub:${subject}`, options?.fresh, async () => {
      const res = await this.#adminGet<KeycloakUserRaw>(
        `/users/${encodeURIComponent(subject)}`,
      );

      if (res.status === 404) {
        this.#cacheUser(this.#bySubject, subject, null);

        return null;
      }

      if (!res.ok || !res._data) {
        throw new Error(`Keycloak user lookup failed: HTTP ${res.status}`);
      }

      const resolved =
        res._data.enabled === false ? null : await this.#hydrateUser(res._data);

      this.#cacheUser(this.#bySubject, subject, resolved);
      if (options?.fresh && resolved?.qq) {
        // Invalidate QQ cache without bypassing byQQ()'s duplicate-binding check.
        this.#byQQ.delete(resolved.qq);
      }

      return resolved;
    });
  }

  public async byQQ(
    qq: string,
    options?: DirectoryLookupOptions,
  ): Promise<DirectoryUser | null> {
    const clean = qq.trim();

    if (!this.enabled || !/^\d+$/.test(clean)) {
      return null;
    }

    if (!options?.fresh) {
      const cached = this.#byQQ.get(clean);

      if (cached !== undefined) {
        return cached.user;
      }
    }

    return this.#dedup(`qq:${clean}`, options?.fresh, async () => {
      const res = await this.#adminGet<KeycloakUserRaw[]>("/users", {
        q: `${this.#qqAttr}:${clean}`,
        exact: "true",
        max: 5,
      });

      if (!res.ok) {
        throw new Error(`Keycloak QQ lookup failed: HTTP ${res.status}`);
      }

      const matchedRaws = (res._data ?? []).filter(
        (raw) => raw.enabled !== false && this.#extractQQ(raw) === clean,
      );

      if (matchedRaws.length > 1) {
        this.#logger.warn(
          "Ambiguous Keycloak QQ binding; refusing identity resolution",
          { matchCount: matchedRaws.length },
        );
        this.#cacheUser(this.#byQQ, clean, null);

        return null;
      }

      const matched =
        matchedRaws.length === 1
          ? await this.#hydrateUser(matchedRaws[0]!)
          : null;

      this.#cacheUser(this.#byQQ, clean, matched);
      if (matched) {
        this.#cacheUser(this.#bySubject, matched.subject, matched);
      }

      return matched;
    });
  }

  public async searchMembers(
    query: string,
    options?: DirectoryLookupOptions,
  ): Promise<DirectoryUser[]> {
    const trimmed = query.trim();

    if (!this.enabled || !trimmed) {
      return [];
    }

    if (/^\d{5,15}$/.test(trimmed)) {
      const exact = await this.byQQ(trimmed, options);

      if (exact) {
        return [exact];
      }
    }

    const res = await this.#adminGet<KeycloakUserRaw[]>("/users", {
      search: trimmed,
      max: 15,
    });

    if (!res.ok) {
      throw new Error(`Keycloak member search failed: HTTP ${res.status}`);
    }

    const enabledRows = (res._data ?? []).filter(
      (raw) => raw.enabled !== false,
    );
    const users: DirectoryUser[] = [];

    for (let i = 0; i < enabledRows.length; i += SEARCH_HYDRATE_CONCURRENCY) {
      const batch = await Promise.all(
        enabledRows
          .slice(i, i + SEARCH_HYDRATE_CONCURRENCY)
          .map((raw) => this.#hydrateUser(raw)),
      );

      for (const user of batch) {
        this.#cacheUser(this.#bySubject, user.subject, user);
        if (user.qq) {
          this.#byQQ.delete(user.qq);
        }

        users.push(user);
      }
    }

    return users;
  }

  #cacheUser(
    cache: LRUCache<string, { user: DirectoryUser | null }>,
    key: string,
    user: DirectoryUser | null,
  ): void {
    cache.set(key, { user }, { ttl: user ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS });
  }

  #dedup<T>(
    key: string,
    bypass: boolean | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!bypass) {
      const existing = this.#inFlight.get(key) as Promise<T> | undefined;

      if (existing) {
        return existing;
      }
    }

    const task = fn().finally(() => {
      if (this.#inFlight.get(key) === task) {
        this.#inFlight.delete(key);
      }
    });

    if (!bypass) {
      this.#inFlight.set(key, task);
    }

    return task;
  }

  async #hydrateUser(raw: KeycloakUserRaw): Promise<DirectoryUser> {
    const userPath = `/users/${encodeURIComponent(raw.id)}`;
    const [rolesRes, groupsRes] = await Promise.all([
      this.#adminGet<{ name: string }[]>(
        `${userPath}/role-mappings/realm/composite`,
      ),
      this.#adminGet<{ name?: string; path?: string }[]>(
        `${userPath}/groups`,
      ).catch(() => null),
    ]);

    if (!rolesRes.ok || !Array.isArray(rolesRes._data)) {
      throw new Error(
        `Keycloak role lookup failed for ${raw.id}: HTTP ${rolesRes.status}`,
      );
    }

    const groups =
      groupsRes?.ok && Array.isArray(groupsRes._data)
        ? groupsRes._data
            .map((g) => g.name?.trim() || g.path?.trim().replace(/^\/+/, ""))
            .filter((name): name is string => Boolean(name))
        : [];
    const fullName = [raw.firstName, raw.lastName]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(" ");

    return {
      subject: raw.id,
      username: raw.username?.trim() ?? raw.id,
      name: fullName || raw.username?.trim() || raw.id,
      realName: fullName || null,
      qq: this.#extractQQ(raw),
      enabled: raw.enabled !== false,
      groups,
      permissions: permissionsFromRoles(rolesRes._data.map((r) => r.name)),
    };
  }

  #extractQQ(raw: KeycloakUserRaw): string | null {
    const values = raw.attributes?.[this.#qqAttr];

    if (values?.length !== 1) {
      return null;
    }

    const text = values[0]!.trim();

    return /^\d+$/.test(text) ? text : null;
  }

  #accessToken(): Promise<string> {
    if (this.#token && Date.now() < this.#tokenExpiresAt) {
      return Promise.resolve(this.#token);
    }

    return this.#dedup("token", false, async () => {
      const credentials = Buffer.from(
        `${this.#clientId}:${this.#clientSecret}`,
      ).toString("base64");
      let body: { access_token: string; expires_in?: number };

      try {
        body = await ofetch<{ access_token: string; expires_in?: number }>(
          this.#tokenUrl,
          {
            method: "POST",
            timeout: 10_000,
            retry: 0,
            headers: {
              "Authorization": `Basic ${credentials}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ grant_type: "client_credentials" }),
          },
        );
      } catch (error) {
        if (error instanceof FetchError && error.statusCode) {
          throw new Error(
            `Keycloak token request failed: HTTP ${error.statusCode}`,
          );
        }

        throw error;
      }

      const ttlSec = Math.max(30, body.expires_in ?? 60);

      this.#token = body.access_token;
      this.#tokenExpiresAt =
        Date.now() + (ttlSec - Math.min(30, Math.floor(ttlSec / 2))) * 1000;

      return this.#token;
    });
  }

  async #adminGet<T>(
    path: string,
    query?: Record<string, string | number>,
  ): Promise<FetchResponse<T>> {
    const fetchOnce = async () =>
      this.#adminApi.raw<T>(path, {
        query,
        headers: { Authorization: `Bearer ${await this.#accessToken()}` },
        ignoreResponseError: true,
      });

    const res = await fetchOnce();

    if (res.status !== 401) {
      return res;
    }

    this.#token = "";
    this.#tokenExpiresAt = 0;

    return fetchOnce();
  }
}
