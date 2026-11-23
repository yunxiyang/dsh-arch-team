import { Context } from "@deepseek-ai/cordis";
declare const name = "arch-team";
declare const inject: string[];
declare function apply(ctx: Context, config?: {
  supervisorIntervalMs?: number;
}): Promise<void>;
export { apply, inject, name };