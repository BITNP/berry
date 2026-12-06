import { SubagentRegistry, chatAnalystDefinition } from "./registry.ts";

export type { SubagentDefinition, SubagentResult } from "./registry.ts";
export {
  ASYNC_SUBAGENT_MAX_DURATION_MS,
  SubagentRegistry,
} from "./registry.ts";

export const createDefaultSubagentRegistry = (): SubagentRegistry =>
  new SubagentRegistry().register(chatAnalystDefinition);
