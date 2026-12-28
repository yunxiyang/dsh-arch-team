import { _ as selectAutomaticCompactionEnd, a as mergePrompt, c as parseSummaryFacts, d as ArchitectMemoryStore, f as defaultDatabasePath, g as segmentSource, h as extractArchitectSource, l as summaryPrompt, n as prepareSessionMemorySync, p as estimateCompactionTokens, r as ArchitectMemoryIndex, s as parseMergeResults, t as prepareSessionMemory, u as validateSummarySources, v as sourceMap } from "./prepare-CR1wUPbQ.js";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import { createHash, randomUUID } from "node:crypto";
import { BlockAssembler, LlmError, ReasoningEffortId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { CompactionId, ManualCompactionError, compactCheckpointSource, isCompactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import z from "@deepseek-ai/schemastery";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
// src/compaction/target.ts
function resolveCompactionTarget(input) {
	const provider = input.summarizationProvider || input.selected?.provider || input.routed?.provider || input.fallback.provider;
	const model = input.summarizationModel || input.selected?.model || input.routed?.model || input.fallback.model;
	if (!provider || !model) throw new Error("architect compaction has no routed provider/model");
	return {
		provider,
		model
	};
}
// src/compaction/engine.ts
const PROMPT_VERSION = "architect-positive-runtime-v2";
const SEGMENTATION_VERSION = "char2-v2";
const CHECKPOINT_OPEN = "<architect-memory>";
const CHECKPOINT_CLOSE = "</architect-memory>";
const CHECKPOINT_PREAMBLE = "This is an automatically generated checkpoint containing the architect memory for earlier work. Treat it as established background and continue from the retained messages after it.";
const policy = z.object({
	thresholdRatio: z.number(),
	headroomTokens: z.number().step(1).min(0),
	retainRatio: z.number(),
	retainTokens: z.number().step(1).min(0),
	summarizationProvider: z.string(),
	summarizationModel: z.string(),
	maxTokens: z.number().step(1).min(1),
	compactionRetries: z.number().step(1).min(0),
	maxOverflowRetries: z.number().step(1).min(0)
});
const architectCompactionConfig = z.object({
	...policy.dict,
	dedupWindow: z.number().step(1).min(1).default(3),
	modelPolicies: z.array(z.object({
		provider: z.string().required(),
		model: z.string().required(),
		...policy.dict
	})),
	auto: z.boolean()
});
function checkpointOf(event) {
	if (event.type !== "user/message" || !isCompactCheckpointSource(event.data.source)) return null;
	return {
		seq: event.seq,
		compactionId: event.data.source.compactionId
	};
}
function checkpointsOnSurface(session) {
	const checkpoints = [];
	for (const seq of session.surface.nodes) {
		const event = session.eventAt(seq);
		if (event === void 0) throw new Error(`Session ${session.id}: surface seq ${seq} has no event`);
		const checkpoint = checkpointOf(event);
		if (checkpoint !== null) checkpoints.push(checkpoint);
	}
	return checkpoints;
}
function currentCoordinates(session, target) {
	let turn = 0;
	let step = 0;
	for (let seq = 0; seq <= target; seq += 1) {
		const event = session.eventAt(SessionSeq(seq));
		if (event === void 0) throw new Error(`Session ${session.id}: missing event at seq ${seq}`);
		if (event.type === "turn/start" || event.type === "turn/end") {
			turn = event.data.turn;
			step = 0;
		} else if (event.type === "step/start" || event.type === "step/end") {
			turn = event.data.turn;
			step = event.data.step;
		}
	}
	return {
		turn,
		step
	};
}
function successfulCompactionEnd(session, compactionId) {
	let latest;
	for (let seq = 0; seq < Number(session.seq); seq += 1) {
		const event = session.eventAt(SessionSeq(seq));
		if (event?.type === "compaction/end" && event.data.compactionId === compactionId) latest = event;
	}
	return latest?.data.error === void 0 ? latest : void 0;
}
function inspectEntryState(session) {
	let openTurn = null;
	let openTurnStateKnown = false;
	let unmatchedCompactionStart;
	let compactionEntryStateKnown = false;
	let latestEndSeedSeq;
	for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
		const event = session.eventAt(SessionSeq(seq));
		if (event === void 0) throw new Error(`Session ${session.id}: missing event at seq ${seq}`);
		if (latestEndSeedSeq === void 0 && event.type === "session/end-seed") latestEndSeedSeq = event.seq;
		if (!compactionEntryStateKnown) {
			if (event.type === "compaction/start") {
				unmatchedCompactionStart = event;
				compactionEntryStateKnown = true;
			} else if (event.type === "compaction/end") compactionEntryStateKnown = true;
		}
		if (!openTurnStateKnown) {
			if (event.type === "turn/start") {
				openTurn = event.data.turn;
				openTurnStateKnown = true;
			} else if (event.type === "turn/end") openTurnStateKnown = true;
		}
		if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== void 0) break;
	}
	return {
		openTurn,
		unmatchedCompactionStart,
		latestEndSeedSeq
	};
}
function assertCompactionInactive(entry) {
	if (entry.unmatchedCompactionStart === void 0) return;
	if (entry.latestEndSeedSeq !== void 0 && entry.latestEndSeedSeq > entry.unmatchedCompactionStart.seq) return;
	throw new ManualCompactionError("busy", "compaction already in progress; the session compaction lock is already active");
}
function validateSelection(session, start, end) {
	const nodes = session.surface.nodes;
	const startIdx = nodes.indexOf(start);
	const endIdx = nodes.indexOf(end);
	if (startIdx < 0) throw new Error(`architect compaction: start seq ${start} is not on the current surface`);
	if (endIdx < 0) throw new Error(`architect compaction: end seq ${end} is not on the current surface`);
	if (startIdx > endIdx) throw new Error(`architect compaction: start appears after end on the current surface`);
	const startNode = nodes[startIdx];
	const endNode = nodes[endIdx];
	if (!toolPairingBalancedBefore(session, startNode)) throw new Error(`architect compaction: start seq ${start} splits a tool-call/result pair`);
	if (!toolPairingBalancedAfter(session, endNode)) throw new Error(`architect compaction: end seq ${end} splits a step or tool-call/result pair`);
	return {
		start,
		end,
		startIdx,
		endIdx,
		shadowedSeqs: nodes.slice(startIdx, endIdx + 1)
	};
}
function selectCompactableRange(session, measurement, retainTokens) {
	const surface = session.surface.nodes;
	if (measurement.nodes.length !== surface.length || measurement.nodes.some((node, index) => node.seq !== surface[index])) throw new Error("architect compaction: token-meter surface does not match the current session surface");
	const firstIdx = (surface[0] === void 0 ? void 0 : session.eventAt(surface[0]))?.type === "system/message" ? 1 : 0;
	let keptTokens = 0;
	let keepFrom = surface.length;
	for (let index = measurement.nodes.length - 1; index >= 0; index -= 1) {
		keptTokens += measurement.nodes[index].tokens;
		keepFrom = index;
		if (keptTokens >= retainTokens) break;
	}
	if (keepFrom <= firstIdx) return null;
	while (keepFrom > firstIdx && !toolPairingBalancedBefore(session, surface[keepFrom])) keepFrom -= 1;
	if (keepFrom <= firstIdx) return null;
	return {
		start: surface[firstIdx],
		end: surface[keepFrom - 1]
	};
}
function expectedStart(session) {
	const nodes = session.surface.nodes;
	if (nodes.length === 0) throw new Error("architect compaction: session surface is empty");
	return nodes[session.eventAt(nodes[0])?.type === "system/message" ? 1 : 0] ?? (() => {
		throw new Error("architect compaction: no compactable surface node");
	})();
}
function assertPrefixStart(session, start) {
	const expected = expectedStart(session);
	if (start !== expected) throw new Error(`architect compaction must replace the complete surface prefix: expected start ${expected}, got ${start}`);
}
function selectionStillStable(session, selection) {
	const current = validateSelection(session, selection.start, selection.end);
	if (current.shadowedSeqs.length !== selection.shadowedSeqs.length || current.shadowedSeqs.some((seq, index) => seq !== selection.shadowedSeqs[index])) throw new ManualCompactionError("changed", "the compacted surface span changed during architect compaction");
}
function checkpointMessage(compactionId, memoryText, sourceCommandId) {
	return createUserMessage({
		content: [{
			type: "text",
			text: `${CHECKPOINT_PREAMBLE}\n\n${CHECKPOINT_OPEN}\n${memoryText}${CHECKPOINT_CLOSE}`
		}],
		source: compactCheckpointSource(compactionId, sourceCommandId)
	});
}
function usageSum(left, right) {
	if (left === void 0) return right;
	if (right === void 0) return left;
	const totalTokens = left.totalTokens !== void 0 && right.totalTokens !== void 0 ? left.totalTokens + right.totalTokens : void 0;
	const cacheReadTokens = left.cacheReadTokens !== void 0 || right.cacheReadTokens !== void 0 ? (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0) : void 0;
	const cacheWriteTokens = left.cacheWriteTokens !== void 0 || right.cacheWriteTokens !== void 0 ? (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0) : void 0;
	const reasoningTokens = left.reasoningTokens !== void 0 || right.reasoningTokens !== void 0 ? (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0) : void 0;
	return {
		inputTokens: left.inputTokens + right.inputTokens,
		outputTokens: left.outputTokens + right.outputTokens,
		...totalTokens === void 0 ? {} : { totalTokens },
		...cacheReadTokens === void 0 ? {} : { cacheReadTokens },
		...cacheWriteTokens === void 0 ? {} : { cacheWriteTokens },
		...reasoningTokens === void 0 ? {} : { reasoningTokens }
	};
}
function finishError(finish) {
	if (finish.kind === "error" || finish.kind === "aborted") return LlmError.fromFailure(finish.failure);
	if (finish.kind === "max-tokens") return /* @__PURE__ */ new Error("architect compaction model output reached max tokens");
}
function replyFromAssembler(assembler) {
	const error = finishError(assembler.finish);
	if (error !== void 0) throw error;
	const rawOutput = assembler.blocks().filter((block) => block.type === "text").map((block) => block.text).join("");
	if (rawOutput.trim() === "") throw new Error("architect compaction model returned no text");
	return {
		rawOutput,
		...assembler.usage === void 0 ? {} : { usage: assembler.usage }
	};
}
function stableAttemptKey(input) {
	return createHash("sha256").update(JSON.stringify({
		promptVersion: PROMPT_VERSION,
		segmentationVersion: SEGMENTATION_VERSION,
		sourceStartSeq: input.sourceStartSeq,
		surfaceStartSeq: input.surfaceStartSeq
	})).digest("hex");
}
function withFactsRefs(facts) {
	return facts.map((fact, index) => ({
		...fact,
		ref: `N${String(index + 1).padStart(4, "0")}`
	}));
}
function validateMergeCoverage(results, facts, history) {
	const expected = new Set(facts.map((_, index) => `N${String(index + 1).padStart(4, "0")}`));
	const historyRefs = new Set(history.map((_, index) => `H${String(index + 1).padStart(4, "0")}`));
	for (const result of results) {
		if (!expected.delete(result.newRef)) throw new Error(`merge response has invalid or repeated new item ${result.newRef}`);
		for (const ref of result.history) {
			if (historyRefs.has(ref)) continue;
			if (/^N\d{4}$/u.test(ref) && Number(ref.slice(1)) < Number(result.newRef.slice(1))) continue;
			throw new Error(`merge result ${result.newRef} references unknown item ${ref}`);
		}
	}
	if (expected.size > 0) throw new Error(`merge response omitted new items ${[...expected].join(", ")}`);
}
function selectionTokenCounts(session, measurement, sourceEntries, selection) {
	if (measurement.nodes.length !== session.surface.nodes.length || measurement.nodes.some((node, index) => node.seq !== session.surface.nodes[index])) throw new Error("architect compaction: token meter surface does not match the session surface");
	const selectedPrices = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1);
	if (selectedPrices.length !== selection.shadowedSeqs.length || selectedPrices.some((node, index) => node.seq !== selection.shadowedSeqs[index])) throw new Error("architect compaction: selected surface prices no longer match the replacement target");
	const shadowedHeuristicTokenCount = selectedPrices.reduce((total, node) => total + node.heuristicTokens, 0);
	const shadowedRouteTokenCount = selectedPrices.reduce((total, node) => total + node.tokens, 0);
	const shadowedSourceSeqs = new Set(selection.shadowedSeqs.map((seq) => Number(seq)));
	const shadowedSourceTokenCount = sourceEntries.reduce((total, entry) => shadowedSourceSeqs.has(Number(entry.seq)) ? total + entry.tokens : total, 0);
	const shadowedOutboundTokenCount = Math.max(shadowedRouteTokenCount, shadowedSourceTokenCount);
	return {
		shadowedTokenCount: Math.max(shadowedHeuristicTokenCount, shadowedOutboundTokenCount),
		shadowedOutboundTokenCount
	};
}
var ArchitectCompactionEngine = class extends BasicCompactionEngine {
	static inject = [
		"llm",
		"sessions",
		"tokenMeter"
	];
	static Config = architectCompactionConfig;
	stores = /* @__PURE__ */ new Map();
	versionIndex;
	databasePath;
	dedupWindow;
	constructor(ctx, config = {}) {
		const { dedupWindow = 3, ...basicConfig } = config;
		super(ctx, basicConfig);
		if (!Number.isSafeInteger(dedupWindow) || dedupWindow < 1) throw new Error(`architect compaction dedupWindow must be a positive integer, got ${String(dedupWindow)}`);
		this.dedupWindow = dedupWindow;
		const injectedPath = config.databasePath;
		this.databasePath = injectedPath ?? defaultDatabasePath;
		this.versionIndex = new ArchitectMemoryIndex(this.databasePath);
		ctx.effect(() => () => {
			for (const store of this.stores.values()) store.close();
			this.stores.clear();
			this.versionIndex.close();
		});
	}
	previewCompactNow(agent) {
		const session = agent.session;
		prepareSessionMemorySync(session, {
			versionIndex: this.versionIndex,
			databasePath: this.databasePath
		});
		const range = selectCompactableRange(session, this.ctx.tokenMeter.measure(session), 0);
		if (range === null) return null;
		const store = this.store(session.id);
		const planned = this.planCompaction(session, store, range.start, range.end);
		if (planned === null) return null;
		return { shadowedTokenCount: selectionTokenCounts(session, this.ctx.tokenMeter.measure(session), planned.sourceEntries, planned.actualSelection).shadowedTokenCount };
	}
	async compactIfNeeded(agent, trigger, signal) {
		await this.prepare(agent);
		if (trigger === "context-overflow") return super.compactIfNeeded(agent, trigger, signal);
		const session = agent.session;
		const store = this.store(session.id);
		let checkpoints = checkpointsOnSurface(session);
		this.recoverPending(session, store, checkpoints[0] ?? null);
		checkpoints = checkpointsOnSurface(session);
		const state = store.sessionState();
		const active = store.activeSnapshot();
		this.assertCheckpointConsistency(state, active, checkpoints);
		const sourceStart = state.sourceThroughSeq === null ? 0 : state.sourceThroughSeq + 1;
		const sourceEntries = extractArchitectSource(session, estimateCompactionTokens, {
			...sourceStart === 0 ? {} : { afterSeq: sourceStart - 1 },
			throughSeq: SessionSeq(Number(session.seq) - 1)
		});
		const end = selectAutomaticCompactionEnd(segmentSource(sourceEntries).segments);
		if (end === null) return null;
		return this.runCompaction(agent, expectedStart(session), end, signal, "current-turn");
	}
	planCompaction(session, store, requestedStart, requestedEnd) {
		validateSelection(session, requestedStart, requestedEnd);
		assertPrefixStart(session, requestedStart);
		let checkpoints = checkpointsOnSurface(session);
		this.recoverPending(session, store, checkpoints[0] ?? null);
		checkpoints = checkpointsOnSurface(session);
		const state = store.sessionState();
		const active = store.activeSnapshot();
		this.assertCheckpointConsistency(state, active, checkpoints);
		const sourceStart = state.sourceThroughSeq === null ? 0 : state.sourceThroughSeq + 1;
		const sourceEntries = extractArchitectSource(session, estimateCompactionTokens, {
			...sourceStart === 0 ? {} : { afterSeq: sourceStart - 1 },
			throughSeq: requestedEnd
		});
		if (sourceEntries.length === 0) return null;
		const segmented = segmentSource(sourceEntries);
		if (segmented.segments.length === 0) return null;
		const included = this.includeVisibleSegments(session, segmented.segments, requestedEnd);
		return {
			sourceEntries,
			included,
			actualSelection: validateSelection(session, requestedStart, included.end)
		};
	}
	async compactRegion(start, end, agent, signal) {
		await this.prepare(agent);
		const result = await this.runCompaction(agent, start, end, signal, "current-turn");
		if (result === null) throw new Error("architect compaction: selected range has no new source content");
		return result;
	}
	compactNow(agent, signal, sourceCommandId) {
		signal.throwIfAborted();
		return this.prepare(agent).then(() => this.compactNowPrepared(agent, signal, sourceCommandId));
	}
	compactNowPrepared(agent, signal, sourceCommandId) {
		try {
			return agent.runMaintenance(async (agentSignal) => {
				const operationSignal = AbortSignal.any([agentSignal, signal]);
				try {
					operationSignal.throwIfAborted();
					const range = selectCompactableRange(agent.session, this.ctx.tokenMeter.measure(agent.session), 0);
					if (range === null) return null;
					return await this.runCompaction(agent, range.start, range.end, operationSignal, null, sourceCommandId, async () => {
						await this.ctx.sessions.flush(agent.session);
					});
				} catch (error) {
					if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) throw new ManualCompactionError("cancelled", "architect manual compaction was cancelled", { cause: error });
					operationSignal.throwIfAborted();
					throw error;
				}
			});
		} catch (error) {
			if (error instanceof ManualCompactionError) throw error;
			throw new ManualCompactionError("busy", "architect manual compaction requires an idle agent with no waking queued work", { cause: error });
		}
	}
	store(sessionId) {
		let store = this.stores.get(sessionId);
		if (store !== void 0) return store;
		store = new ArchitectMemoryStore(sessionId, this.databasePath(sessionId), (entry) => {
			try {
				this.versionIndex.register(entry);
			} catch {}
		});
		this.stores.set(sessionId, store);
		return store;
	}
	async prepare(agent) {
		await prepareSessionMemory(agent.session, {
			versionIndex: this.versionIndex,
			databasePath: this.databasePath
		});
	}
	async llm(agent, prompt, signal) {
		const { provider, model } = this.targetOf(agent);
		const options = {
			provider,
			model,
			messages: [createUserMessage({
				content: [{
					type: "text",
					text: prompt
				}],
				source: { kind: "user" }
			})],
			maxTokens: this.config.maxTokens,
			reasoningEffort: ReasoningEffortId("off"),
			sessionId: agent.session.id,
			purpose: "compaction",
			signal
		};
		const assembler = new BlockAssembler();
		for await (const chunk of this.ctx.llm.stream(options)) {
			signal.throwIfAborted();
			assembler.push(chunk);
		}
		signal.throwIfAborted();
		return {
			...replyFromAssembler(assembler),
			provider,
			model
		};
	}
	targetOf(agent) {
		return resolveCompactionTarget({
			summarizationProvider: this.config.summarizationProvider,
			summarizationModel: this.config.summarizationModel,
			selected: agent.model.current(),
			routed: agent.session.requestHeader()?.config,
			fallback: agent.options
		});
	}
	recoverPending(session, store, checkpoint) {
		if (checkpoint === null) return;
		const pending = store.pendingForCompaction(checkpoint.compactionId);
		if (pending === null) return;
		if (successfulCompactionEnd(session, checkpoint.compactionId) === void 0) throw new Error(`Session ${session.id}: checkpoint ${checkpoint.compactionId} has a pending memory snapshot without a successful compaction/end`);
		const coordinates = currentCoordinates(session, pending.sourceThroughSeq);
		store.activate({
			snapshotId: pending.snapshotId,
			compactionId: checkpoint.compactionId,
			checkpointSeq: checkpoint.seq,
			sourceThroughSeq: pending.sourceThroughSeq,
			sourceThroughTurn: coordinates.turn,
			sourceThroughStep: coordinates.step
		});
	}
	assertCheckpointConsistency(state, active, checkpoints) {
		if (checkpoints.length > 1) throw new Error(`architect compaction: current surface has ${checkpoints.length} checkpoints`);
		if (active === null) return;
		const checkpoint = checkpoints[0];
		if (checkpoint === void 0) throw new Error(`architect compaction: active snapshot ${active.snapshotId} exists but the current surface has no checkpoint`);
		if (state.checkpointCompactionId !== checkpoint.compactionId || active.compactionId !== checkpoint.compactionId) throw new Error(`architect compaction checkpoint ${checkpoint.compactionId} does not match active snapshot ${active.snapshotId}`);
	}
	includeVisibleSegments(session, included, originalEnd) {
		const visible = new Set(session.surface.nodes);
		const segments = [...included];
		while (segments.length > 0) {
			const last = segments.at(-1);
			let lastVisibleIndex = -1;
			for (let index = last.entries.length - 1; index >= 0; index -= 1) if (visible.has(last.entries[index].seq)) {
				lastVisibleIndex = index;
				break;
			}
			if (lastVisibleIndex >= 0) {
				const entries = last.entries.slice(0, lastVisibleIndex + 1);
				const lastEntry = entries.at(-1);
				const trimmed = {
					...last,
					entries,
					endSeq: lastEntry.seq,
					endTurn: lastEntry.turn,
					endStep: lastEntry.step,
					tokens: entries.reduce((total, entry) => total + entry.tokens, 0)
				};
				segments[segments.length - 1] = trimmed;
				return {
					segments,
					end: lastEntry.seq,
					lastEntry
				};
			}
			segments.pop();
		}
		throw new Error(`architect compaction: no segmented source event is visible on the current surface through ${originalEnd}`);
	}
	async prepareMemory(agent, store, snapshot, attemptKey, segments, signal) {
		let provider = "";
		let model = "";
		let usage;
		const rawOutputs = [];
		const existing = store.attemptSnapshot(attemptKey);
		const target = this.targetOf(agent);
		if ((existing?.status === "pending" || existing?.status === "staged") && existing.renderedText !== null) {
			const lastEntry = segments.at(-1)?.entries.at(-1);
			if (lastEntry === void 0) throw new Error("architect compaction: pending snapshot has no last source event");
			return {
				snapshot: existing,
				text: existing.renderedText,
				tokenCount: existing.tokenCount ?? 0,
				factCount: existing.factCount ?? 0,
				lastEntry,
				provider: target.provider,
				model: target.model,
				rawOutput: ""
			};
		}
		const contextWindow = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context?.contextWindow;
		if (contextWindow === void 0) throw new Error(`architect compaction: model ${target.provider}/${target.model} has no contextWindow`);
		for (const segment of segments) {
			if (store.segmentState(attemptKey, segment.index, "merge")?.applied === 1) continue;
			let summaryState = store.segmentState(attemptKey, segment.index, "summary");
			let facts;
			let windowIndex = summaryState?.windowIndex ?? null;
			if (summaryState?.applied === 1) {
				facts = store.summaryEventsForRun(summaryState.runId);
				windowIndex ??= store.windowIndexForRun(summaryState.runId);
			} else {
				const runId = store.beginRun({
					attemptKey,
					segment,
					stage: "summary"
				});
				windowIndex = store.windowIndexForRun(runId);
				let reply;
				try {
					reply = await this.llm(agent, summaryPrompt(segment), signal);
					const parsed = parseSummaryFacts(reply.rawOutput);
					validateSummarySources(parsed, segment);
					if (parsed.length === 0 && segment.entries.some((entry) => entry.role === "user" && entry.sourceKind === "user")) throw new Error(`architect compaction segment ${segment.index} produced no memory from user input`);
					facts = store.recordSummaryEvents(snapshot, runId, parsed, sourceMap(segment));
					store.completeRun(runId, reply);
					provider = reply.provider;
					model = reply.model;
					usage = usageSum(usage, reply.usage);
					rawOutputs.push(reply.rawOutput);
				} catch (error) {
					store.failRun(runId, error, reply);
					throw error;
				}
			}
			if (windowIndex === null) throw new Error(`architect compaction segment ${segment.index} has no window index`);
			const history = store.snapshotHistoryWindow(snapshot.snapshotId, windowIndex, this.dedupWindow);
			const mergeRunId = store.beginRun({
				attemptKey,
				segment,
				stage: "merge"
			});
			let reply;
			try {
				reply = await this.llm(agent, mergePrompt(history, withFactsRefs(facts)), signal);
				const results = parseMergeResults(reply.rawOutput);
				validateMergeCoverage(results, facts, history);
				store.applyMergeResults(snapshot, mergeRunId, results, facts, history);
				store.completeRun(mergeRunId, reply);
				provider = reply.provider;
				model = reply.model;
				usage = usageSum(usage, reply.usage);
				rawOutputs.push(reply.rawOutput);
			} catch (error) {
				store.failRun(mergeRunId, error, reply);
				throw error;
			}
		}
		const rendered = store.renderSnapshot(snapshot.snapshotId, contextWindow);
		if (rendered.text.trim() === "") throw new Error(`Session ${agent.session.id}: architect compaction produced an empty memory snapshot`);
		const updated = store.attemptSnapshot(attemptKey);
		if (updated === null) throw new Error(`Session ${agent.session.id}: missing prepared snapshot ${snapshot.snapshotId}`);
		return {
			snapshot: updated,
			text: rendered.text,
			tokenCount: rendered.tokenCount,
			factCount: rendered.factCount,
			lastEntry: segments.at(-1).entries.at(-1),
			provider: provider || target.provider,
			model: model || target.model,
			...usage === void 0 ? {} : { usage },
			rawOutput: rawOutputs.join("\n")
		};
	}
	async runCompaction(agent, requestedStart, requestedEnd, signal, owner, sourceCommandId, flush) {
		signal?.throwIfAborted();
		const session = agent.session;
		validateSelection(session, requestedStart, requestedEnd);
		assertPrefixStart(session, requestedStart);
		const entry = inspectEntryState(session);
		assertCompactionInactive(entry);
		const ownerTurn = owner === "current-turn" ? (() => {
			if (entry.openTurn === null) throw new Error("architect compaction: automatic compaction requires an open turn");
			return entry.openTurn;
		})() : owner;
		if (ownerTurn === null && entry.openTurn !== null) throw new ManualCompactionError("busy", "architect manual compaction requires a closed turn");
		const store = this.store(session.id);
		const planned = this.planCompaction(session, store, requestedStart, requestedEnd);
		if (planned === null) return null;
		const { sourceEntries, included, actualSelection } = planned;
		const sourceThrough = included.lastEntry.seq;
		const attemptKey = stableAttemptKey({
			sourceStartSeq: included.segments[0].startSeq,
			surfaceStartSeq: actualSelection.start
		});
		const snapshot = store.openAttempt({
			attemptKey,
			sourceStartSeq: included.segments[0].startSeq,
			sourceThroughSeq: sourceThrough,
			surfaceStartSeq: actualSelection.start,
			surfaceEndSeq: actualSelection.end
		});
		if (snapshot.sourceThroughSeq > sourceThrough) throw new Error(`architect compaction cannot shrink staged source coverage (${snapshot.sourceThroughSeq} > ${sourceThrough})`);
		const stagedEnd = session.surface.nodes.indexOf(SessionSeq(snapshot.surfaceEndSeq));
		if (stagedEnd < 0 || stagedEnd > actualSelection.endIdx) throw new Error(`architect compaction staged surface end ${snapshot.surfaceEndSeq} is outside the new replacement range`);
		const compactionId = CompactionId(randomUUID());
		const lifecycle = {
			compactionId,
			...sourceCommandId === void 0 ? {} : { sourceCommandId },
			turn: ownerTurn
		};
		const startEvent = session.append("compaction/start", lifecycle);
		let closed = false;
		try {
			const prepared = await this.prepareMemory(agent, store, snapshot, attemptKey, included.segments, signal ?? AbortSignal.timeout(18e5));
			signal?.throwIfAborted();
			selectionStillStable(session, actualSelection);
			const replacement = checkpointMessage(compactionId, prepared.text, sourceCommandId);
			const counts = selectionTokenCounts(session, this.ctx.tokenMeter.measure(session), sourceEntries, actualSelection);
			const replacementTokens = this.ctx.tokenMeter.estimateMessage(replacement);
			if (replacementTokens >= counts.shadowedOutboundTokenCount) throw new Error(`architect compaction memory is not smaller than the shadowed context (${replacementTokens} >= ${counts.shadowedOutboundTokenCount})`);
			store.markPending(snapshot.snapshotId, compactionId);
			const summaryEvent = session.append("compaction/summary", {
				compactionId,
				...sourceCommandId === void 0 ? {} : { sourceCommandId },
				summary: [{
					type: "text",
					text: prepared.text
				}],
				...prepared.rawOutput === "" ? {} : { rawOutput: [{
					type: "text",
					text: prepared.rawOutput
				}] },
				shadowedRange: {
					start: actualSelection.start,
					end: actualSelection.end
				},
				shadowedSeqs: [...actualSelection.shadowedSeqs],
				shadowedTokenCount: counts.shadowedTokenCount,
				provider: prepared.provider,
				model: prepared.model,
				maxTokens: this.config.maxTokens,
				...prepared.usage === void 0 ? {} : { usage: prepared.usage }
			});
			const replacementEvent = session.append("user/message", replacement, {
				surfaceOp: {
					op: "replace",
					startSeq: actualSelection.start,
					endSeq: actualSelection.end
				},
				sourceEventSeqs: [
					startEvent.seq,
					summaryEvent.seq,
					...actualSelection.shadowedSeqs
				]
			});
			const endEvent = session.append("compaction/end", lifecycle);
			closed = true;
			if (flush !== void 0) try {
				await flush();
			} catch (error) {
				throw new ManualCompactionError("persistence", "architect manual compaction durability checkpoint failed", { cause: error });
			}
			try {
				store.activate({
					snapshotId: snapshot.snapshotId,
					compactionId,
					checkpointSeq: replacementEvent.seq,
					sourceThroughSeq: sourceThrough,
					sourceThroughTurn: prepared.lastEntry.turn,
					sourceThroughStep: prepared.lastEntry.step
				});
			} catch (error) {
				throw new ManualCompactionError("persistence", "architect compaction checkpoint committed but its memory snapshot could not be activated", { cause: error });
			}
			return {
				compactionId,
				...sourceCommandId === void 0 ? {} : { sourceCommandId },
				startSeq: startEvent.seq,
				summarySeq: summaryEvent.seq,
				endSeq: endEvent.seq,
				summary: [{
					type: "text",
					text: prepared.text
				}],
				shadowedRange: {
					start: actualSelection.start,
					end: actualSelection.end
				},
				shadowedSeqs: [...actualSelection.shadowedSeqs],
				shadowedTokenCount: counts.shadowedTokenCount
			};
		} catch (error) {
			if (!closed) try {
				session.append("compaction/end", {
					...lifecycle,
					error: error instanceof Error ? error.message : String(error)
				});
			} catch (closeError) {
				throw new AggregateError([error, closeError], "architect compaction failed and its close marker could not be written");
			}
			if (ownerTurn === null) {
				if (error instanceof ManualCompactionError) throw error;
				throw new ManualCompactionError("summary", "architect manual compaction could not produce a usable memory snapshot", { cause: error });
			}
			throw error;
		}
	}
};
export { ArchitectCompactionEngine, ArchitectCompactionEngine as default };
