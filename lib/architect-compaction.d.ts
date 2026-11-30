import { SessionSeq } from "@deepseek-ai/dsh-session";
import z from "@deepseek-ai/schemastery";
import { CompactionResult, CompactionTrigger } from "@deepseek-ai/dsh-compaction";
import { BasicCompactionConfig, BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { Context } from "@deepseek-ai/cordis";
import { Agent } from "@deepseek-ai/dsh-agent";
interface ArchitectCompactionConfig extends BasicCompactionConfig {
  readonly dedupWindow?: number;
}
declare class ArchitectCompactionEngine extends BasicCompactionEngine {
  static inject: string[];
  static Config: z<ArchitectCompactionConfig>;
  private readonly stores;
  private readonly dedupWindow;
  constructor(ctx: Context, config?: ArchitectCompactionConfig);
  compactIfNeeded(agent: Agent, trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null>;
  compactRegion(start: SessionSeq, end: SessionSeq, agent: Agent, signal?: AbortSignal): Promise<CompactionResult>;
  compactNow(agent: Agent, signal: AbortSignal, sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2]): Promise<CompactionResult | null>;
  private store;
  private llm;
  private targetOf;
  private recoverPending;
  private assertCheckpointConsistency;
  private includeVisibleSegments;
  private prepareMemory;
  private runCompaction;
}
export { ArchitectCompactionEngine, ArchitectCompactionEngine as default };