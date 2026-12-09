import { SessionSeq, isAppendSurfaceEvent } from "@deepseek-ai/dsh-session";
import { isCompactCheckpointSource } from "@deepseek-ai/dsh-compaction";
const replayStateCharacterCache = /* @__PURE__ */ new WeakMap();
function replayStateCharacters(message) {
	if (message.role !== "assistant" || message.source.kind !== "model") return 0;
	const replayState = message.source.replayState;
	if (replayState === void 0) return 0;
	if (typeof replayState === "object" && replayState !== null) {
		const cached = replayStateCharacterCache.get(replayState);
		if (cached !== void 0) return cached;
	}
	const serialized = JSON.stringify(replayState);
	if (serialized === void 0) throw new Error(`assistant message ${message.id}: replay state is not JSON-serializable`);
	if (typeof replayState === "object" && replayState !== null) replayStateCharacterCache.set(replayState, serialized.length);
	return serialized.length;
}
function estimateReplayStateTokens(message) {
	const characters = replayStateCharacters(message);
	return characters === 0 ? 0 : Math.ceil(characters / 2) + 8;
}
function estimateCompactionTokens(message) {
	let characters = replayStateCharacters(message);
	for (const block of message.content) switch (block.type) {
		case "text":
		case "reasoning":
			characters += block.text.length;
			break;
		case "tool-call":
			characters += block.name.length + block.arguments.length;
			break;
		default: characters += JSON.stringify(block).length;
	}
	return Math.ceil(characters / 2) + 8;
}
function contentText(block) {
	switch (block.type) {
		case "text":
		case "reasoning": return block.text.trim();
		case "tool-call": return `[调用工具 ${block.name}]\n${block.arguments}`;
		case "image": return `[图片附件] ${JSON.stringify(block.attachment)}`;
		case "file": return `[文件附件] ${JSON.stringify(block.attachment)}`;
		case "tool-addition": return `[增加工具 ${block.toolName}]`;
		case "tool-removal": return `[移除工具 ${block.toolName}]`;
		default: return "";
	}
}
function messageText(message) {
	return message.content.map(contentText).filter((text) => text !== "").join("\n");
}
function trackedCoordinates(event, current) {
	switch (event.type) {
		case "turn/start":
		case "turn/end": return {
			turn: event.data.turn,
			step: 0
		};
		case "step/start":
		case "step/end": return {
			turn: event.data.turn,
			step: event.data.step
		};
		case "system/message":
		case "developer/message":
		case "assistant/message":
		case "tool/result": return {
			turn: event.data.turn ?? current.turn,
			step: event.data.step ?? current.step
		};
		default: return current;
	}
}
function isSourceEvent(event) {
	return isAppendSurfaceEvent(event) && (event.type === "user/message" || event.type === "developer/message" || event.type === "assistant/message" || event.type === "tool/result");
}
function isPriorCheckpoint(event) {
	return event.type === "user/message" && isCompactCheckpointSource(event.data.source);
}
function extractArchitectSource(session, estimateMessage, options) {
	const entries = [];
	let coordinates = {
		turn: 0,
		step: 0
	};
	const throughSeq = Math.min(options.throughSeq, Number(session.seq) - 1);
	for (let rawSeq = 0; rawSeq <= throughSeq; rawSeq += 1) {
		const seq = SessionSeq(rawSeq);
		const event = session.eventAt(seq);
		if (event === void 0) throw new Error(`Session ${session.id}: missing event at seq ${rawSeq}`);
		coordinates = trackedCoordinates(event, coordinates);
		if (!isSourceEvent(event) || isPriorCheckpoint(event)) continue;
		if (options.afterSeq !== void 0 && rawSeq <= options.afterSeq) continue;
		const message = session.deriveEventMessage(event);
		if (message === null) continue;
		const text = messageText(message);
		const tokens = estimateMessage(message);
		if (text === "" && tokens <= 8) continue;
		if (!Number.isFinite(tokens) || tokens <= 0) throw new Error(`Session ${session.id}: event ${rawSeq} has invalid token price ${tokens}`);
		entries.push({
			seq,
			time: event.time,
			turn: coordinates.turn,
			step: coordinates.step,
			role: message.role,
			sourceKind: message.source.kind,
			text,
			tokens
		});
	}
	return entries;
}
function contiguousTurns(entries) {
	const turns = [];
	for (const entry of entries) {
		const tail = turns.at(-1);
		if (tail?.turn === entry.turn) {
			tail.entries.push(entry);
			continue;
		}
		turns.push({
			turn: entry.turn,
			entries: [entry],
			tokens: 0
		});
	}
	for (const turn of turns) turn.tokens = turn.entries.reduce((total, entry) => total + entry.tokens, 0);
	return turns;
}
function contiguousSteps(turn) {
	const steps = [];
	for (const entry of turn.entries) {
		const tail = steps.at(-1);
		if (tail?.step === entry.step) {
			tail.entries.push(entry);
			continue;
		}
		steps.push({
			step: entry.step,
			entries: [entry],
			tokens: 0
		});
	}
	for (const step of steps) step.tokens = step.entries.reduce((total, entry) => total + entry.tokens, 0);
	return steps;
}
function oversizedTurnParts(turn) {
	const parts = [];
	let pending = [];
	let pendingTokens = 0;
	for (const step of contiguousSteps(turn)) {
		pending.push(step);
		pendingTokens += step.tokens;
		if (pendingTokens > 65536) {
			parts.push({
				turn: turn.turn,
				entries: pending.flatMap((part) => part.entries),
				tokens: pendingTokens
			});
			pending = [];
			pendingTokens = 0;
		}
	}
	if (pending.length > 0) parts.push({
		turn: turn.turn,
		entries: pending.flatMap((part) => part.entries),
		tokens: pendingTokens
	});
	return parts;
}
function segmentSource(entries) {
	const segments = [];
	let pending = [];
	let pendingTokens = 0;
	const flush = () => {
		if (pending.length === 0) return;
		const first = pending[0];
		const last = pending.at(-1);
		segments.push({
			index: segments.length,
			entries: pending,
			startSeq: first.seq,
			endSeq: last.seq,
			startTurn: first.turn,
			endTurn: last.turn,
			startStep: first.step,
			endStep: last.step,
			tokens: pendingTokens
		});
		pending = [];
		pendingTokens = 0;
	};
	for (const turn of contiguousTurns(entries)) {
		if (pendingTokens > 0 && pendingTokens + turn.tokens > 81920) flush();
		if (turn.tokens > 81920) {
			flush();
			for (const part of oversizedTurnParts(turn)) {
				if (pendingTokens > 0 && pendingTokens + part.tokens > 81920) flush();
				pending.push(...part.entries);
				pendingTokens += part.tokens;
				if (pendingTokens >= 49152) flush();
			}
			continue;
		}
		pending.push(...turn.entries);
		pendingTokens += turn.tokens;
		if (pendingTokens >= 49152) flush();
	}
	const tail = pendingTokens >= 49152 ? [] : pending;
	if (pendingTokens >= 49152) flush();
	return {
		segments,
		tail
	};
}
function selectAutomaticCompactionEnd(segments) {
	if (segments.length < 6) return null;
	return segments[segments.length - 3].endSeq;
}
function renderSourceSegment(segment) {
	return segment.entries.map((entry, index) => {
		return [`[${`E${String(index + 1).padStart(4, "0")}`}] time=${new Date(entry.time).toISOString()} turn=${entry.turn} step=${entry.step} role=${entry.role} source=${entry.sourceKind} seq=${entry.seq}`, entry.text].join("\n");
	}).join("\n\n");
}
function sourceMap(segment) {
	return new Map(segment.entries.map((entry, index) => [`E${String(index + 1).padStart(4, "0")}`, entry]));
}
export { segmentSource as a, renderSourceSegment as i, estimateReplayStateTokens as n, selectAutomaticCompactionEnd as o, extractArchitectSource as r, sourceMap as s, estimateCompactionTokens as t };
