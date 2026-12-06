import type { EventBus } from "../utils/logger.ts";
import { ConversationsStore } from "./conversations.ts";
import { BerryDatabase } from "./db.ts";
import { GateDecisionsStore } from "./gate.ts";
import { JobsStore } from "./jobs.ts";
import { ImpressionsStore, JargonStore, MemoriesStore } from "./knowledge.ts";
import { MaintenanceStore } from "./maintenance.ts";
import { AssetsStore, ReactionsStore } from "./media.ts";
import { MessagesStore } from "./messages.ts";
import { DeliveriesStore, GuildAuditStore } from "./ops.ts";
import { SchedulesStore } from "./schedules.ts";
import {
  AdminSessionsStore,
  ChatsStore,
  CursorsStore,
  SettingsStore,
} from "./state.ts";
import { StickersStore } from "./stickers.ts";
import { UsageStore } from "./usage.ts";

export type { AdminPermissions, AdminSession } from "./state.ts";

export class Store {
  public readonly database: BerryDatabase;
  public readonly settings: SettingsStore;
  public readonly chats: ChatsStore;
  public readonly messages: MessagesStore;
  public readonly assets: AssetsStore;
  public readonly reactions: ReactionsStore;
  public readonly gate: GateDecisionsStore;
  public readonly conversations: ConversationsStore;
  public readonly memories: MemoriesStore;
  public readonly jargon: JargonStore;
  public readonly impressions: ImpressionsStore;
  public readonly stickers: StickersStore;
  public readonly jobs: JobsStore;
  public readonly deliveries: DeliveriesStore;
  public readonly schedules: SchedulesStore;
  public readonly cursors: CursorsStore;
  public readonly guildAudit: GuildAuditStore;
  public readonly usage: UsageStore;
  public readonly maintenance: MaintenanceStore;
  public readonly sessions: AdminSessionsStore;

  private constructor(database: BerryDatabase, events: EventBus) {
    this.database = database;
    this.settings = new SettingsStore(database);
    this.chats = new ChatsStore(database);
    this.messages = new MessagesStore(database, events);
    this.assets = new AssetsStore(database);
    this.reactions = new ReactionsStore(database);
    this.gate = new GateDecisionsStore(database, events);
    this.conversations = new ConversationsStore(database, events);
    this.memories = new MemoriesStore(database, events);
    this.jargon = new JargonStore(database);
    this.impressions = new ImpressionsStore(database);
    this.stickers = new StickersStore(database);
    this.jobs = new JobsStore(database, events);
    this.deliveries = new DeliveriesStore(database, events);
    this.schedules = new SchedulesStore(database, events);
    this.cursors = new CursorsStore(database);
    this.guildAudit = new GuildAuditStore(database, events);
    this.usage = new UsageStore(database, events);
    this.maintenance = new MaintenanceStore(database);
    this.sessions = new AdminSessionsStore(database);
  }

  public static async open(dataDir: string, events: EventBus): Promise<Store> {
    return new Store(BerryDatabase.open(dataDir), events);
  }

  public get assetsDir(): string {
    return this.database.assetsDir;
  }

  public get avatarsDir(): string {
    return this.database.avatarsDir;
  }

  public async close(): Promise<void> {
    this.database.close();
  }
}
