import type { AgentTool } from "../agent/loop.ts";
import type { SubagentRegistry } from "../agent/subagents/registry.ts";
import { bunkoReadTool, bunkoWriteTool } from "./bunko.ts";
import { chatHistoryTool } from "./chat.ts";
import { defineToolProvider } from "./define.ts";
import { guildReadTool, guildWriteTool } from "./guild.ts";
import { inspectMediaTool } from "./media.ts";
import { memoryManageTool } from "./memory.ts";
import {
  qqDirectoryTool,
  recallMessageTool,
  searchQqEmojisTool,
  shortenUrlTool,
} from "./qq.ts";
import { ToolRegistry } from "./registry.ts";
import { scheduleManageTool } from "./schedule.ts";
import { saveStickerTool, searchStickersTool } from "./stickers.ts";
import { isAdmin } from "./types.ts";

export { memoryManageTool } from "./memory.ts";
export { ToolRegistry } from "./registry.ts";
export type { AgentServices } from "./types.ts";

const mcpToolProvider = defineToolProvider({
  id: "mcp",
  describe: (services) =>
    services.mcp.tools.length > 0
      ? [
          `- 外部 MCP 工具（仅管理员可用）：${services.mcp.tools.map((t) => t.exposedName).join("、")}`,
        ]
      : [],
  resolve: (ctx) =>
    isAdmin(ctx.actor)
      ? ctx.services.mcp.tools.map<AgentTool>((remote) => ({
          name: remote.exposedName,
          description: remote.description,
          parameters: remote.inputSchema,
          mutating: true,
          execute: (args) => ctx.services.mcp.call(remote.exposedName, args),
        }))
      : [],
});

export const createDefaultMainToolRegistry = (
  subagents: SubagentRegistry,
): ToolRegistry =>
  new ToolRegistry().register(
    chatHistoryTool,
    qqDirectoryTool,
    memoryManageTool,
    scheduleManageTool,
    inspectMediaTool,
    searchQqEmojisTool,
    recallMessageTool,
    searchStickersTool,
    saveStickerTool,
    shortenUrlTool,
    guildReadTool,
    guildWriteTool,
    bunkoReadTool,
    bunkoWriteTool,
    mcpToolProvider,
    subagents.asDelegateToolProvider(),
  );
