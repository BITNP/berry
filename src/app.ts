import type { Server } from "node:http";
import { createServer } from "node:http";
import { resolve } from "node:path";

import { toNodeListener } from "h3";

import { BerryAgent } from "./agent/runner.ts";
import { SocialDistiller } from "./agent/social-distiller.ts";
import type { SubagentRegistry } from "./agent/subagents/index.ts";
import { createDefaultSubagentRegistry } from "./agent/subagents/index.ts";
import { BunkoClient } from "./bunko/client.ts";
import { BunkoMentionNotifications } from "./bunko/mention-notifications.ts";
import type { EnvConfig } from "./config/env.ts";
import type { RuntimeSettings } from "./config/settings.ts";
import { SmallModelClassifier } from "./gate/classifier.ts";
import { MessageGate } from "./gate/gate.ts";
import { MessageGatewayClient } from "./gateway/client.ts";
import { GatewayEventSubscriber } from "./gateway/events.ts";
import { GuildAutomationRunner } from "./guild/automation.ts";
import { GuildInternalClient } from "./guild/client.ts";
import { GuildMentionNotifications } from "./guild/mention-notifications.ts";
import { IdentityDirectory } from "./identity/keycloak.ts";
import type { JobCatalog } from "./jobs.ts";
import { createJobCatalog } from "./jobs.ts";
import { McpHub } from "./mcp/hub.ts";
import { MediaProcessor } from "./media/processor.ts";
import { ScheduleRunner } from "./scheduler/runner.ts";
import { AdminAuthService } from "./server/auth.ts";
import { AvatarCache } from "./server/avatars.ts";
import { createHttpApp } from "./server/routes/index.ts";
import { Store } from "./store/index.ts";
import type { AgentServices, ToolRegistry } from "./tools/index.ts";
import { createDefaultMainToolRegistry } from "./tools/index.ts";
import { EventBus, LogHub, Logger } from "./utils/logger.ts";
import { ShortLinkClient } from "./utils/shortlink.ts";
import { JobWorker } from "./worker.ts";

export class BerryApp {
  public readonly env: EnvConfig;
  public readonly events: EventBus;
  public readonly logs: LogHub;
  public readonly store: Store;
  public readonly gateway: MessageGatewayClient;
  public readonly media: MediaProcessor;
  public readonly avatars: AvatarCache;
  public readonly directory: IdentityDirectory;
  public readonly guild: GuildInternalClient;
  public readonly guildMentions: GuildMentionNotifications;
  public readonly bunko: BunkoClient;
  public readonly bunkoMentions: BunkoMentionNotifications;
  public readonly shortlink: ShortLinkClient;
  public readonly mcp: McpHub;
  public readonly classifier: SmallModelClassifier;
  public readonly gate: MessageGate;
  public readonly gatewayEvents: GatewayEventSubscriber;
  public readonly subagents: SubagentRegistry;
  public readonly mainTools: ToolRegistry;
  public readonly agent: BerryAgent;
  public readonly social: SocialDistiller;
  public readonly services: AgentServices;
  public readonly scheduler: ScheduleRunner;
  public readonly guildAutomation: GuildAutomationRunner;
  public readonly jobs: JobCatalog;
  public readonly worker: JobWorker;
  public readonly auth: AdminAuthService;
  public settings: RuntimeSettings;

  #server: Server | null = null;
  #logger = new Logger("berry");

  private constructor(
    env: EnvConfig,
    events: EventBus,
    logs: LogHub,
    store: Store,
    settings: RuntimeSettings,
  ) {
    this.env = env;
    this.events = events;
    this.logs = logs;
    this.store = store;
    this.settings = settings;

    const getSettings = () => this.settings;
    const wakeWorker = () => this.worker.wake();

    this.gateway = new MessageGatewayClient(env, store, { getSettings });
    this.avatars = new AvatarCache(store);
    this.directory = new IdentityDirectory(env);
    this.guild = new GuildInternalClient(env);
    this.guildMentions = new GuildMentionNotifications({
      guild: this.guild,
      store,
      directory: this.directory,
      gateway: this.gateway,
      getSettings,
    });
    this.bunko = new BunkoClient(env);
    this.bunkoMentions = new BunkoMentionNotifications(
      env,
      this.bunko,
      store,
      this.directory,
      this.gateway,
      getSettings,
    );
    this.shortlink = new ShortLinkClient(env.shortlinkOrigin);
    this.mcp = new McpHub();
    this.classifier = new SmallModelClassifier(store);
    this.media = new MediaProcessor(store, this.gateway, getSettings);

    logs.setSecretProvider(() => [
      env.gatewayToken,
      env.guildInternalToken,
      env.bunkoApiKey,
      env.bunkoNotificationToken,
      env.oidcClientSecret,
      env.keycloakClientSecret,
      this.settings.mainModel.apiKey,
      this.settings.gateModel.apiKey,
      this.settings.media.visionApiKey,
      this.settings.media.audioApiKey,
    ]);

    this.services = {
      store,
      gateway: this.gateway,
      media: this.media,
      bunko: this.bunko,
      shortlink: this.shortlink,
      directory: this.directory,
      guild: this.guild,
      mcp: this.mcp,
      getSettings,
      wakeWorker,
    };

    this.subagents = createDefaultSubagentRegistry();
    this.mainTools = createDefaultMainToolRegistry(this.subagents);
    this.agent = new BerryAgent(this.services, {
      subagents: this.subagents,
      mainTools: this.mainTools,
    });
    this.social = new SocialDistiller(
      store,
      this.directory,
      this.gateway,
      getSettings,
    );
    this.gate = new MessageGate(
      store,
      this.classifier,
      this.gateway,
      this.media,
      this.directory,
      getSettings,
      wakeWorker,
    );
    this.gatewayEvents = new GatewayEventSubscriber(
      env,
      store,
      this.gateway,
      this.gate,
      this.media,
      getSettings,
      () => {
        this.gateway.clearLoginInfoCache();
        void this.gateway.backfillEmptyChatTitles().catch(() => {});
      },
    );
    this.scheduler = new ScheduleRunner(
      this.services,
      this.subagents,
      wakeWorker,
    );
    this.guildAutomation = new GuildAutomationRunner(
      env,
      this.guild,
      store,
      this.directory,
      this.gateway,
      this.bunko,
      this.shortlink,
      getSettings,
    );
    this.jobs = createJobCatalog({
      gate: this.gate,
      agent: this.agent,
      social: this.social,
      subagents: this.subagents,
      services: this.services,
      scheduler: this.scheduler,
      guildAutomation: this.guildAutomation,
    });
    this.worker = new JobWorker(store, this.jobs);
    this.auth = new AdminAuthService(env, store);
  }

  public static async create(
    env: EnvConfig,
    options: { startBackground?: boolean } = {},
  ): Promise<BerryApp> {
    const events = new EventBus();
    const logs = new LogHub(events);
    const store = await Store.open(env.dataDir, events);
    const settings = await store.settings.loadOrSeed(env);

    await store.jobs.recoverOnStartup();

    const instance = new BerryApp(env, events, logs, store, settings);

    if (options.startBackground !== false) {
      await instance.mcp.sync(settings.mcpServers);
      instance.gatewayEvents.start();
      instance.worker.start();
      instance.scheduler.start();
      instance.guildAutomation.start();
      instance.guildMentions.start();
      instance.bunkoMentions.start();
    }

    return instance;
  }

  public async updateSettings(next: RuntimeSettings): Promise<RuntimeSettings> {
    const saved = await this.store.settings.save(next);

    this.settings = saved;
    await this.mcp.sync(saved.mcpServers);
    this.guildAutomation.syncState();

    return saved;
  }

  public async listen(
    webDistDir = resolve(import.meta.dirname, "../dist/web"),
  ): Promise<{ port: number; url: string }> {
    const server = createServer(
      toNodeListener(createHttpApp(this, webDistDir)),
    );

    await new Promise<void>((_resolve, _reject) => {
      server.once("error", _reject);
      server.listen(this.env.port, this.env.host, () => {
        server.off("error", _reject);
        _resolve();
      });
    });

    this.#server = server;
    const addr = server.address();
    const port = addr && typeof addr === "object" ? addr.port : this.env.port;
    const url = `http://${this.env.host}:${port}`;

    this.#logger.info("berry listening", { url, dataDir: this.env.dataDir });

    return { port, url };
  }

  public async close(): Promise<void> {
    await this.gatewayEvents.stop();
    this.scheduler.stop();
    await this.guildAutomation.stop();
    await this.guildMentions.stop();
    await this.bunkoMentions.stop();
    await this.worker.stop();
    await this.media.close();
    await this.gateway.close();
    await this.mcp.close();
    this.logs.close();

    if (this.#server) {
      const srv = this.#server;

      this.#server = null;
      await new Promise<void>((_resolve) => {
        srv.close(() => _resolve());
        srv.closeAllConnections();
      });
    }

    await this.store.close();
  }
}
