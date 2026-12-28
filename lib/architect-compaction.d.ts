import { SessionSeq } from "@deepseek-ai/dsh-session";
import { Agent } from "@deepseek-ai/dsh-agent";
import { CompactionResult, CompactionTrigger } from "@deepseek-ai/dsh-compaction";
import z from "@deepseek-ai/schemastery";
import { BasicCompactionConfig, BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { Context } from "@deepseek-ai/cordis";
interface ArchitectCompactionPreview {
  readonly shadowedTokenCount: number;
}
interface ArchitectCompactionConfig extends BasicCompactionConfig {
  readonly dedupWindow?: number;
}
declare class ArchitectCompactionEngine extends BasicCompactionEngine {
  static inject: string[];
  static Config: z<ArchitectCompactionConfig>;
  private readonly stores;
  private readonly versionIndex;
  private readonly databasePath;
  private readonly dedupWindow;
  constructor(ctx: Context, config?: ArchitectCompactionConfig);
  previewCompactNow(agent: Agent): ArchitectCompactionPreview | null;
  compactIfNeeded(agent: Agent, trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null>;
  private planCompaction;
  compactRegion(start: SessionSeq, end: SessionSeq, agent: Agent, signal?: AbortSignal): Promise<CompactionResult>;
  compactNow(agent: Agent, signal: AbortSignal, sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2]): Promise<CompactionResult | null>;
  private compactNowPrepared;
  private store;
  private prepare;
  private llm;
  private targetOf;
  private recoverPending;
  private assertCheckpointConsistency;
  private includeVisibleSegments;
  private prepareMemory;
  private runCompaction;
}
export { ArchitectCompactionEngine, ArchitectCompactionEngine as default };