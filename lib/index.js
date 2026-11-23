import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { SessionId } from "@deepseek-ai/dsh-session";
import { extname, isAbsolute, relative, sep } from "node:path";
import { HarnessError, createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
// src/state/schema.ts
const memberRoles = [
	"commander",
	"explorer",
	"executor",
	"reviewer"
];
const memberRoleSchema = z.enum(memberRoles);
const id = z.string().min(1);
const handoffKinds = [
	"work",
	"supplement",
	"ask",
	"reply",
	"report",
	"blocked"
];
z.enum(handoffKinds);
const specialistRoles = [
	"explorer",
	"executor",
	"reviewer"
];
const workSchema = z.strictObject({
	workId: id,
	startedAt: z.int(),
	endedAt: z.int().optional()
});
const interactionSchema = z.strictObject({
	interactionId: id,
	workId: id,
	senderSessionId: id,
	targetSessionId: id,
	kind: z.enum([
		...handoffKinds,
		"delegate",
		"question",
		"result",
		"failure",
		"member_reply"
	]),
	content: id,
	createdAt: z.int(),
	callId: id,
	parentInteractionId: id.optional(),
	replyToInteractionId: id.optional(),
	attemptId: id,
	messageId: id.optional(),
	deliveryState: z.enum([
		"dispatching",
		"accepted",
		"failed",
		"unknown",
		"recorded"
	]),
	error: z.string().optional()
});
const listenerSchema = z.strictObject({
	listenerId: id,
	sessionId: id,
	workId: id,
	interactionId: id,
	peerSessionId: id,
	until: z.enum([
		"handoff",
		"reply",
		"member_outcome",
		"user_request"
	]),
	registeredTurn: z.int().positive(),
	registeredAfter: z.int().nonnegative(),
	status: z.enum([
		"active",
		"triggered",
		"cancelled"
	]),
	triggerReason: z.string().optional(),
	triggeredAt: z.int().optional(),
	messageId: id.optional(),
	consumedAt: z.int().optional(),
	cancelledAt: z.int().optional()
});
const userRequestSchema = z.strictObject({
	requestId: id,
	question: id,
	workId: id.optional(),
	parentInteractionId: id.optional(),
	registeredTurn: z.int().positive(),
	answer: id.optional(),
	userMessageId: id.optional()
});
const recoverySchema = z.strictObject({
	recoveryId: id,
	listenerId: id.optional(),
	workId: id,
	interactionId: id,
	ownerSessionId: id,
	targetSessionId: id,
	targetTurn: z.int().nonnegative(),
	reason: id,
	createdAt: z.int(),
	purpose: z.enum([
		"deliver",
		"resume",
		"failure",
		"member_reply"
	]).optional(),
	messageId: id.optional(),
	error: z.string().optional()
});
const plannedMember = z.strictObject({ childId: id });
const readyMember = plannedMember.extend({ messageId: id });
const initializingTeam = z.strictObject({
	state: z.literal("initializing"),
	members: z.partialRecord(memberRoleSchema, z.union([readyMember, plannedMember])),
	lastError: z.string().min(1).optional()
});
const readyTeam = z.strictObject({
	state: z.literal("ready"),
	members: z.record(memberRoleSchema, readyMember)
});
const base = z.strictObject({
	schemaVersion: z.literal(1),
	revision: z.int().positive(),
	rootSessionId: id,
	sessionId: id,
	interactions: z.array(interactionSchema).optional(),
	listeners: z.array(listenerSchema).optional(),
	received: z.array(id).optional()
});
const snapshotSchema = z.union([base.extend({
	role: z.literal("architect"),
	team: z.discriminatedUnion("state", [initializingTeam, readyTeam]),
	works: z.array(workSchema).optional(),
	userRequests: z.array(userRequestSchema).optional(),
	recoveries: z.array(recoverySchema).optional()
}), base.extend({ role: memberRoleSchema })]).superRefine((state, context) => {
	for (const interaction of state.interactions ?? []) if (interaction.senderSessionId !== state.sessionId || interaction.targetSessionId === state.sessionId) context.addIssue({
		code: "custom",
		path: ["interactions"],
		message: `Invalid owner for ${interaction.interactionId}`
	});
	for (const listener of state.listeners ?? []) if (listener.sessionId !== state.sessionId) context.addIssue({
		code: "custom",
		path: ["listeners"],
		message: `Listener ${listener.listenerId} belongs to another Session`
	});
	for (const [field, ids] of [
		["interactions", state.interactions?.map((record) => record.interactionId)],
		["listeners", state.listeners?.map((record) => record.listenerId)],
		["received", state.received]
	]) if (ids && new Set(ids).size !== ids.length) context.addIssue({
		code: "custom",
		path: [field],
		message: "Duplicate identifier"
	});
	if (state.role === "architect") {
		const childIds = /* @__PURE__ */ new Set([state.sessionId]);
		for (const entry of Object.values(state.team.members)) {
			if (childIds.has(entry.childId)) context.addIssue({
				code: "custom",
				path: ["team", "members"],
				message: `Duplicate member Session ${entry.childId}`
			});
			childIds.add(entry.childId);
		}
	}
	if (state.role === "architect" !== (state.sessionId === state.rootSessionId)) context.addIssue({
		code: "custom",
		path: ["rootSessionId"],
		message: "Session does not match its team role"
	});
});
const archTeamDomainSpec = defineDomain({
	name: "arch_team",
	version: 1,
	layout: "per-record",
	tables: { sessions: domainTable(snapshotSchema) }
});
// src/state/store.ts
function sessionIdOf(session) {
	return typeof session === "string" ? session : session.id;
}
var StateStore = class StateStore {
	domain;
	table;
	locks = /* @__PURE__ */ new Map();
	constructor(domain, table) {
		this.domain = domain;
		this.table = table;
	}
	static async open(ctx) {
		const domain = await ctx.storageDomain.open(archTeamDomainSpec);
		return new StateStore(domain, domain.table("sessions"));
	}
	withTeamLock(rootId, run) {
		const result = (this.locks.get(rootId) ?? Promise.resolve()).then(() => run({
			read: (session) => this.read(session),
			update: (session, change) => this.update(rootId, session, change)
		}));
		const settled = result.then(() => void 0, () => void 0);
		this.locks.set(rootId, settled);
		settled.then(() => {
			if (this.locks.get(rootId) === settled) this.locks.delete(rootId);
		});
		return result;
	}
	read(session) {
		return this.table.get(sessionIdOf(session)) ?? null;
	}
	async readStored(id) {
		return this.read(id);
	}
	entries() {
		return this.table.entries();
	}
	async close() {
		await this.domain.close();
	}
	async update(rootId, session, change) {
		const sessionId = sessionIdOf(session);
		const previous = this.read(sessionId);
		const next = snapshotSchema.parse(change(previous));
		if (next.rootSessionId !== rootId || next.sessionId !== sessionId || next.revision !== (previous?.revision ?? 0) + 1 || previous && (previous.rootSessionId !== rootId || previous.role !== next.role)) throw new Error(`Session ${sessionId}: invalid arch-team identity or revision`);
		await this.table.put(sessionId, next);
		return next;
	}
};
// src/roles.ts
const professional = [
	"explorer",
	"executor",
	"reviewer"
];
const fileTools = [
	"read",
	"glob",
	"grep",
	"write",
	"edit"
];
function permitsWrite(role, workspace, target) {
	const path = relative(workspace, target).split(sep).join("/");
	if (!path || path === ".." || path.startsWith("../") || isAbsolute(path) || path.split("/").includes(".git")) return false;
	const document = [
		".md",
		".mdx",
		".rst",
		".adoc",
		".txt"
	].includes(extname(path).toLowerCase());
	const functional = /(^|\/)(e2e|integration|functional|acceptance)(\/|$)|\.(e2e|integration|functional|acceptance)\./i.test(path);
	switch (role) {
		case "explorer": return document;
		case "executor": return !document && !functional;
		case "reviewer": return !document && functional;
		default: return false;
	}
}
const instructions = {
	architect: "你是架构师。你通过当前会话和用户沟通，理解需求，并判断何时继续澄清、何时回答。需要团队处理时，由指挥官组织工作，你负责判断汇总的结果是否足以回答用户。",
	commander: "你是指挥官。你和架构师协作，按文档、代码和功能测试的职责向专业成员组织工作，收集问题、交付和失败，再独立判断下一步。",
	explorer: "你是探索者。你接受指挥官给出的文档工作，阅读、调查并编辑文档。遇到需要澄清的指令，向指挥官报告问题。",
	executor: "你是执行者。你接受指挥官给出的代码和单元测试工作，验证程序可执行。就指令中的疑问向指挥官提问，完成后提交代码交付和单元测试结果。",
	reviewer: "你是审查官。你接受指挥官给出的功能测试和交付审查工作，提交功能测试及发现的问题。"
};
function presetId(role) {
	return `arch-team-${role}`;
}
function roleForPreset(preset) {
	return ["architect", ...memberRoles].find((role) => presetId(role) === preset);
}
function installRole(agent, role) {
	const isProfessional = professional.some((value) => value === role);
	const allow = isProfessional ? fileTools.filter((name) => agent.ctx.tools.get(name, agent) !== void 0) : [];
	const removeRestriction = agent.ctx.tools.restrict({ allow });
	const removeWriteGuard = isProfessional ? agent.ctx.on("tools/execute", async (execution, next) => {
		if (execution.agent !== agent || !["write", "edit"].includes(execution.name)) return next();
		const args = execution.arguments;
		if (!args || typeof args !== "object" || !("file_path" in args) || typeof args.file_path !== "string") throw new HarnessError("A file path is required for a workspace edit", "ARCH_INVALID_WRITE");
		const fs = agent.ctx.get("fs");
		const workingDirectory = agent.ctx.get("workingDirectory");
		const root = agent.session.header.cwd;
		if (!fs || !workingDirectory || !root) throw new HarnessError("Workspace filesystem is unavailable", "ARCH_WORKSPACE_UNAVAILABLE");
		const { signal } = execution;
		const cwd = await workingDirectory.ensure(agent, signal);
		const [workspace, file] = await Promise.all([fs.resolve(root, { signal }), fs.resolve(args.file_path, {
			cwd,
			signal
		})]);
		if (!permitsWrite(role, fs.processPath(workspace), fs.processPath(file))) throw new HarnessError(`${role} cannot edit ${file.displayPath} in this workspace`, "ARCH_ROLE_WRITE_SCOPE");
		return next();
	}) : void 0;
	const removePrompt = agent.ctx.systemPrompt.section({
		name: "arch-team-role",
		order: 9e3,
		interpolate: false,
		text: instructions[role]
	});
	return () => {
		removePrompt();
		removeWriteGuard?.();
		removeRestriction();
	};
}
// src/team.ts
const readyMessage = "The member session is ready for instructions from the commander.";
var TeamService = class {
	ctx;
	store;
	initializing = /* @__PURE__ */ new Map();
	starting = /* @__PURE__ */ new Map();
	verified = /* @__PURE__ */ new WeakSet();
	constructor(ctx, store) {
		this.ctx = ctx;
		this.store = store;
	}
	async bindCreatedMember(agent, role) {
		const parentId = agent.session.header.parentSession;
		const start = this.starting.get(agent.id);
		if (agent.session.header.origin !== "subagent" || parentId === void 0) throw new Error(`Preset ${presetId(role)} belongs to a fixed arch-team member`);
		if (!start) {
			const prior = this.store.read(agent.session);
			if (prior?.role !== role || prior.rootSessionId !== parentId) throw new Error(`Session ${agent.id}: missing or inconsistent ${role} identity`);
			return;
		}
		if (start.role !== role || start.rootId !== parentId) throw new Error(`Session ${agent.id}: incorrect parent or preset`);
		await this.store.withTeamLock(parentId, (tx) => tx.update(agent.session, () => ({
			schemaVersion: 1,
			revision: 1,
			rootSessionId: parentId,
			sessionId: agent.id,
			role
		})));
	}
	isInitializingMember(id) {
		return this.starting.has(id);
	}
	async read(id) {
		const live = this.ctx.agents.get(id);
		return live ? this.store.read(live.session) : this.store.readStored(id);
	}
	rootIdOf(agent) {
		const { origin, parentSession } = agent.session.header;
		if (origin !== "subagent") return agent.id;
		if (!parentSession) throw new Error(`Session ${agent.id}: missing team parent`);
		return parentSession;
	}
	async contextOf(agent) {
		if (this.ctx.agents.get(agent.id) !== agent) throw new Error(`Session ${agent.id}: calling Agent is inactive`);
		const state = this.store.read(agent.session);
		if (!state || this.ctx.agentPresets.composedPreset(agent.ctx) !== presetId(state.role)) throw new Error(`Session ${agent.id}: arch-team role is unavailable`);
		const rootId = SessionId(state.rootSessionId);
		const root = state.role === "architect" ? state : await this.read(rootId);
		if (root?.role !== "architect" || root.team.state !== "ready" || this.ctx.subagents.rootOf(agent).id !== rootId || state.role !== "architect" && root.team.members[state.role].childId !== agent.id) throw new Error(`Session ${agent.id}: fixed team membership could not be confirmed`);
		return {
			role: state.role,
			rootId,
			root,
			members: root.team.members
		};
	}
	ensureTeam(root, signal) {
		if (this.verified.has(root)) return Promise.resolve();
		const running = this.initializing.get(root.id);
		if (running) return running;
		const initialized = this.initialize(root, signal).then(() => {
			this.verified.add(root);
		}).finally(() => this.initializing.delete(root.id));
		this.initializing.set(root.id, initialized);
		return initialized;
	}
	rootSnapshot(root) {
		const current = this.store.read(root.session);
		if (current?.role !== "architect") throw new Error(`Session ${root.id}: missing arch-team root state`);
		return current;
	}
	async initialize(root, signal) {
		if (this.ctx.agentPresets.composedPreset(root.ctx) !== presetId("architect") || this.ctx.subagents.rootOf(root) !== root) throw new Error(`Session ${root.id}: arch-team requires the live architect root`);
		if (this.store.read(root.session) === null) {
			await this.ctx.agentTeams.setEnabled(root, true, signal);
			await this.store.withTeamLock(root.id, (tx) => tx.update(root.session, () => ({
				schemaVersion: 1,
				revision: 1,
				rootSessionId: root.id,
				sessionId: root.id,
				role: "architect",
				team: {
					state: "initializing",
					members: {}
				}
			})));
		}
		const team = this.rootSnapshot(root).team;
		if (team.state === "ready") {
			for (const role of memberRoles) await this.verifyMember(root, role, team.members[role], signal);
			return;
		}
		for (const role of memberRoles) {
			signal.throwIfAborted();
			await this.ensureMember(root, role, signal);
		}
		await this.store.withTeamLock(root.id, (tx) => tx.update(root.session, (previous) => {
			if (previous?.role !== "architect") throw new Error(`Session ${root.id}: missing initialization state`);
			const { commander, explorer, executor, reviewer } = previous.team.members;
			const members = {
				commander: this.complete(commander),
				explorer: this.complete(explorer),
				executor: this.complete(executor),
				reviewer: this.complete(reviewer)
			};
			return {
				...previous,
				revision: previous.revision + 1,
				team: {
					state: "ready",
					members
				}
			};
		}));
	}
	complete(member) {
		if (!member?.messageId) throw new Error("A fixed member is missing its initialization receipt");
		return {
			childId: member.childId,
			messageId: member.messageId
		};
	}
	async ensureMember(root, role, signal) {
		const existing = this.rootSnapshot(root).team.members[role];
		if (existing && "messageId" in existing) {
			await this.verifyMember(root, role, existing, signal);
			return;
		}
		const childId = SessionId(existing?.childId ?? `session-${randomUUID()}`);
		if (!existing) await this.saveMember(root, role, { childId });
		const matching = await this.findMember(root, role, childId, signal);
		if (matching !== (await this.ctx.sessionPersistence.stat(childId, { signal }) !== void 0)) throw new Error(`Session ${root.id}: incomplete ${role} catalog and Session for ${childId}`);
		let messageId;
		if (matching) {
			using observation = await this.ctx.sessionQuery.observeSession(childId, { signal });
			const initial = observation.events.find((event) => event.type === "agent/inbox/spliced" && event.data.target === "next-turn" && event.data.inserted.some((message) => message.content.length === 1 && message.content[0]?.type === "text" && message.content[0].text === "The member session is ready for instructions from the commander."));
			if (initial?.type !== "agent/inbox/spliced" || initial.data.inserted.length !== 1) throw new Error(`Session ${childId}: missing ${role} initialization input`);
			messageId = initial.data.inserted[0].id;
		} else {
			this.starting.set(childId, {
				rootId: root.id,
				role
			});
			try {
				const activation = await this.ctx.subagents.startActivation({
					provider: "spawn",
					childId,
					name: role,
					label: role,
					agentPreset: presetId(role),
					parent: root,
					delivery: "caller",
					prompt: [{
						type: "text",
						text: readyMessage
					}],
					signal
				});
				const result = await activation.result;
				if (result.stopReason !== "completed") throw new Error(`Session ${childId}: ${role} initialization stopped: ${result.stopReason}`);
				messageId = activation.messageId;
			} finally {
				this.starting.delete(childId);
			}
			if (!await this.ctx.sessions.flush(root.session)) throw new Error(`Session ${root.id}: member catalog durability unavailable`);
		}
		const member = {
			childId,
			messageId
		};
		await this.verifyMember(root, role, member, signal);
		await this.saveMember(root, role, member);
	}
	async findMember(root, role, childId, signal) {
		const matches = (await this.ctx.subagents.listDescendants(root.id, signal)).filter((row) => row.id === childId || row.parentId === root.id && row.path === role);
		if (matches.length === 0) return false;
		const [candidate] = matches;
		if (matches.length !== 1 || candidate?.kind !== "child" || candidate.mode !== "continuable" || candidate.parentId !== root.id || candidate.id !== childId || candidate.name !== role) throw new Error(`Session ${root.id}: inconsistent ${role} member ${childId}`);
		return true;
	}
	async verifyMember(root, role, member, signal) {
		const childId = SessionId(member.childId);
		if (!await this.findMember(root, role, childId, signal)) throw new Error(`Session ${root.id}: missing ${role} catalog entry ${childId}`);
		const stored = await this.store.readStored(childId);
		using observation = await this.ctx.sessionQuery.observeSession(childId, { signal });
		if (stored?.rootSessionId !== root.id || stored.role !== role || observation.header.parentSession !== root.id || observation.projections?.values.agentPreset !== presetId(role) || !observation.events.some((event) => event.type === "agent/inbox/spliced" && event.data.inserted.some((message) => message.id === member.messageId))) throw new Error(`Session ${childId}: could not confirm persisted ${role} identity and initialization`);
	}
	async saveMember(root, role, member) {
		await this.store.withTeamLock(root.id, (tx) => tx.update(root.session, (previous) => {
			if (previous?.role !== "architect" || previous.team.state !== "initializing") throw new Error(`Session ${root.id}: team initialization is not active`);
			return {
				...previous,
				revision: previous.revision + 1,
				team: {
					...previous.team,
					members: {
						...previous.team.members,
						[role]: member
					}
				}
			};
		}));
	}
};
// src/transport.ts
const prefix = "arch-team/v1 ";
const referenceSchema = z.strictObject({
	rootId: z.string(),
	workId: z.string(),
	interactionId: z.string(),
	attemptId: z.string()
});
const recoveryPrefix = "arch-team/recovery/v2 ";
function readRecovery(message) {
	const source = message.source;
	if (source.kind !== "agent-message" && source.kind !== "arch-team-recovery") return void 0;
	const block = message.content[source.kind === "agent-message" ? 1 : 0];
	if (block?.type !== "text" || !block.text.startsWith(recoveryPrefix)) return void 0;
	return {
		...z.strictObject({
			recoveryId: z.string(),
			workId: z.string(),
			listenerId: z.string()
		}).parse(JSON.parse(block.text.slice(22))),
		rootId: source.kind === "agent-message" ? source.senderSessionId : source.rootId
	};
}
function readReference(message) {
	const block = message.content.length === 2 ? message.content[1] : void 0;
	if (message.source.kind !== "agent-message" || block?.type !== "text" || !block.text.startsWith(prefix)) return void 0;
	return {
		...referenceSchema.parse(JSON.parse(block.text.slice(13))),
		senderId: message.source.senderSessionId
	};
}
function receivedMessageIds(agent) {
	return new Set(agent.session.snapshotEvents().flatMap((event) => event.type === "user/message" ? [event.data.id] : []));
}
const readyWaitSchema = z.object({
	state: z.literal("ready"),
	interactionId: z.string()
});
function readyWaitResults(events) {
	const calls = /* @__PURE__ */ new Set();
	const outcomes = /* @__PURE__ */ new Map();
	for (const event of events) {
		if (event.type === "tool/call" && event.data.name === "wait_for") calls.add(event.data.callId);
		if (event.type !== "tool/result" || event.data.message.isError || !calls.has(event.data.message.toolCallId)) continue;
		const block = event.data.message.content[0];
		if (block?.type !== "text") continue;
		let value;
		try {
			value = JSON.parse(block.text);
		} catch {
			continue;
		}
		const ready = readyWaitSchema.safeParse(value);
		if (ready.success) outcomes.set(event.data.message.toolCallId, ready.data.interactionId);
	}
	return outcomes;
}
function renderInteraction(message, interaction) {
	const relation = interaction.replyToInteractionId ?? interaction.parentInteractionId;
	return {
		...message,
		content: [{
			type: "text",
			text: [
				`Team ${interaction.kind} (${interaction.interactionId})`,
				`workId: ${interaction.workId}`,
				...relation ? [`Related interaction: ${relation}`] : [],
				"",
				interaction.content
			].join("\n")
		}]
	};
}
var TeamDeliveryReceiptError = class extends Error {};
var Transport = class {
	ctx;
	constructor(ctx) {
		this.ctx = ctx;
	}
	async recover(root, recovery, signal) {
		signal.throwIfAborted();
		const content = [{
			type: "text",
			text: recoveryPrefix + JSON.stringify({
				recoveryId: recovery.recoveryId,
				workId: recovery.workId,
				listenerId: recovery.listenerId ?? recovery.interactionId
			})
		}];
		const targetId = SessionId(recovery.targetSessionId);
		if (targetId !== root.id) {
			const messageId = await this.ctx.subagents.sendMessage(root, targetId, content, { signal });
			await this.confirmReceipt(targetId, messageId);
			return messageId;
		}
		const message = createUserMessage({
			source: {
				kind: "arch-team-recovery",
				rootId: root.id
			},
			content
		});
		root.followup(message);
		await this.confirmReceipt(targetId, message.id);
		return message.id;
	}
	async send(agent, rootId, interaction, signal) {
		const text = prefix + JSON.stringify({
			rootId,
			workId: interaction.workId,
			interactionId: interaction.interactionId,
			attemptId: interaction.attemptId
		});
		const targetId = SessionId(interaction.targetSessionId);
		const messageId = await this.ctx.subagents.sendMessage(agent, targetId, [{
			type: "text",
			text
		}], { signal });
		await this.confirmReceipt(targetId, messageId);
		return messageId;
	}
	async confirmReceipt(targetId, messageId) {
		try {
			const target = this.ctx.agents.get(targetId);
			if (target && !await this.ctx.sessions.flush(target.session)) throw new Error(`Session ${targetId}: no inbox durability listener`);
			const handle = await this.ctx.sessionPersistence.open(targetId, "read");
			try {
				const { events } = await handle.read();
				if (!events.some((event) => event.type === "agent/inbox/spliced" && event.data.inserted.some((message) => message.id === messageId))) throw new Error(`Session ${targetId}: inbox receipt ${messageId} is unconfirmed`);
			} finally {
				await handle.close();
			}
		} catch (cause) {
			throw new TeamDeliveryReceiptError(`Session ${targetId}: could not confirm accepted inbox message ${messageId}`, { cause });
		}
	}
};
// src/interaction.ts
var TeamError = class extends HarnessError {};
function requireWork(team, workId, active = true) {
	const work = team.root.works?.find((work) => work.workId === workId);
	if (!work) throw new TeamError(`Unknown team work ${workId ?? "(missing workId)"}`, "ARCH_WORK_NOT_FOUND");
	if (active && work.endedAt !== void 0) throw new TeamError(`Team work ${work.workId} has ended`, "ARCH_WORK_ENDED");
	return work;
}
function requireRole(caller, ...roles) {
	if (!roles.includes(caller.team.role)) throw new TeamError(`Operation is unavailable to ${caller.team.role}`, "ARCH_ROLE_MISMATCH");
}
function requiredState(state) {
	if (!state) throw new TeamError("Missing team Session state", "ARCH_STATE_MISSING");
	return state;
}
const isReport = (record) => record.kind === "result" || record.kind === "failure";
var Interactions = class {
	ctx;
	store;
	teams;
	transport;
	questions = /* @__PURE__ */ new Map();
	constructor(ctx, store, teams) {
		this.ctx = ctx;
		this.store = store;
		this.teams = teams;
		this.transport = new Transport(ctx);
	}
	async handoff(exec, input) {
		const receipt = await this.sendAfterCommit(exec, async (caller) => {
			const { role, rootId, members } = caller.team;
			requireRole(caller, "architect", "commander");
			if (!(role === "architect" ? [
				"work",
				"supplement",
				"ask",
				"reply"
			] : [
				"ask",
				"reply",
				"report",
				"blocked"
			]).includes(input.kind)) throw new TeamError(`${role} cannot send ${input.kind}`, "ARCH_ROLE_MISMATCH");
			const targetSessionId = role === "architect" ? members.commander.childId : rootId;
			const workId = input.kind === "work" ? randomUUID() : requireWork(caller.team, input.workId).workId;
			if (input.kind === "work" && input.workId !== void 0) throw new TeamError("New work receives a new workId", "ARCH_BAD_REFERENCE");
			const draft = {
				workId,
				targetSessionId,
				kind: input.kind,
				content: input.content
			};
			await this.validateParent(caller, workId, input.parentInteractionId);
			if (input.parentInteractionId !== void 0) draft.parentInteractionId = input.parentInteractionId;
			if (input.kind === "reply") {
				const ask = await this.find(targetSessionId, input.replyToInteractionId);
				if (ask.kind !== "ask" || ask.targetSessionId !== caller.agent.id || ask.workId !== workId) throw new TeamError(`Question ${ask.interactionId} does not belong to this handoff`, "ARCH_BAD_REFERENCE");
				this.assertOutstanding(caller, ask.interactionId);
				draft.replyToInteractionId = ask.interactionId;
			} else if (input.replyToInteractionId !== void 0) throw new TeamError("replyToInteractionId identifies a question being answered", "ARCH_BAD_REFERENCE");
			return draft;
		});
		await this.triggerListeners(exec, receipt.workId, receipt.interactionId);
		return receipt;
	}
	async delegate(exec, input) {
		const receipt = await this.sendAfterCommit(exec, async (caller) => {
			requireRole(caller, "commander");
			const workId = requireWork(caller.team, input.workId).workId;
			await this.validateParent(caller, workId, input.parentInteractionId);
			return {
				workId,
				kind: "delegate",
				targetSessionId: caller.team.members[input.target].childId,
				content: input.work,
				parentInteractionId: input.parentInteractionId
			};
		});
		await this.triggerListeners(exec, receipt.workId, receipt.interactionId);
		return receipt;
	}
	async report(exec, input) {
		const questionId = randomUUID();
		const waiter = input.kind === "question" ? Promise.withResolvers() : void 0;
		if (waiter) waiter.promise.catch(() => void 0);
		const abort = () => waiter?.reject(exec.signal.reason);
		exec.signal.addEventListener("abort", abort, { once: true });
		try {
			const receipt = await this.sendAfterCommit(exec, async (caller) => {
				requireRole(caller, "explorer", "executor", "reviewer");
				const targetSessionId = caller.team.members.commander.childId;
				const original = await this.find(targetSessionId, input.interactionId);
				if (original.kind !== "delegate" || original.targetSessionId !== caller.agent.id) throw new TeamError(`Delegation ${input.interactionId} belongs to a different member`, "ARCH_BAD_REFERENCE");
				const work = requireWork(caller.team, original.workId, input.kind === "question");
				if ((caller.team.role === "architect" ? [] : this.store.read(caller.agent.session)?.interactions ?? []).some((record) => isReport(record) && record.parentInteractionId === original.interactionId)) throw new TeamError(`Delegation ${input.interactionId} already has a report`, "ARCH_DUPLICATE_RESULT");
				if (waiter) this.questions.set(questionId, {
					workId: work.workId,
					waiter
				});
				return {
					workId: work.workId,
					kind: input.kind,
					targetSessionId,
					content: input.content,
					parentInteractionId: original.interactionId
				};
			}, questionId);
			await this.triggerListeners(exec, receipt.workId, receipt.interactionId);
			if (!waiter) return {
				accepted: true,
				reportInteractionId: receipt.interactionId
			};
			exec.signal.throwIfAborted();
			return await waiter.promise;
		} finally {
			this.questions.delete(questionId);
			exec.signal.removeEventListener("abort", abort);
		}
	}
	async replyToMember(exec, input) {
		const { value } = await this.locked(exec, async (caller, tx) => {
			requireRole(caller, "commander");
			const question = (await this.peerRecords(caller)).find((record) => record.interactionId === input.interactionId);
			if (question?.kind !== "question") throw new TeamError(`Unknown member question ${input.interactionId}`, "ARCH_BAD_REFERENCE");
			const work = requireWork(caller.team, question.workId, false);
			this.assertOutstanding(caller, question.interactionId);
			const record = this.build(caller, {
				workId: question.workId,
				targetSessionId: question.senderSessionId,
				kind: "member_reply",
				content: input.content,
				replyToInteractionId: question.interactionId
			}, randomUUID(), "recorded");
			await tx.update(caller.agent.session, (state) => this.append(requiredState(state), record));
			return {
				record,
				active: work.endedAt === void 0
			};
		});
		if (value.active) {
			const question = this.questions.get(input.interactionId);
			if (question) question.waiter.resolve({
				questionInteractionId: input.interactionId,
				content: input.content
			});
		}
		await this.triggerListeners(exec, value.record.workId, value.record.interactionId);
		return {
			accepted: true,
			interactionId: value.record.interactionId
		};
	}
	async wait(exec, input) {
		const { value } = await this.locked(exec, async (caller, tx) => {
			requireRole(caller, "architect", "commander");
			requireWork(caller.team, input.workId);
			const state = requiredState(tx.read(caller.agent.session));
			const original = state.interactions?.find((record) => record.interactionId === input.interactionId && record.workId === input.workId);
			if (!original || input.until === "reply" && original.kind !== "ask" || input.until === "member_outcome" !== (original.kind === "delegate")) throw new TeamError(`Invalid wait for ${input.interactionId}`, "ARCH_BAD_REFERENCE");
			if (original.deliveryState === "failed" || original.deliveryState === "unknown") throw new TeamError(`Delivery for ${original.interactionId}: ${original.error}`, "ARCH_DELIVERY_UNCONFIRMED");
			const existing = state.listeners?.find((listener) => listener.interactionId === original.interactionId && listener.until === input.until && listener.status === "active");
			const listener = existing ?? {
				...input,
				listenerId: randomUUID(),
				sessionId: caller.agent.id,
				peerSessionId: original.targetSessionId,
				registeredTurn: this.currentTurn(caller.agent),
				registeredAfter: original.createdAt,
				status: "active"
			};
			const peer = await this.teams.read(SessionId(listener.peerSessionId));
			if (!peer) throw new TeamError(`Missing team peer ${listener.peerSessionId}`, "ARCH_STATE_MISSING");
			const outcome = peer.interactions?.find((record) => this.matches(listener, record, caller.agent.id) && (!state.received?.includes(record.interactionId) || listener.until !== "handoff"));
			if (outcome) {
				if (!existing) await tx.update(caller.agent.session, () => ({
					...state,
					revision: state.revision + 1,
					listeners: [...state.listeners ?? [], {
						...listener,
						status: "triggered",
						triggerReason: `Matched existing ${outcome.kind} ${outcome.interactionId}`,
						triggeredAt: Date.now(),
						...outcome.messageId === void 0 ? {} : { messageId: outcome.messageId }
					}]
				}));
				return {
					state: "ready",
					interactionId: outcome.interactionId,
					listenerId: listener.listenerId,
					outcome: {
						kind: outcome.kind,
						content: outcome.content
					}
				};
			}
			if (!existing) await tx.update(caller.agent.session, () => ({
				...state,
				revision: state.revision + 1,
				listeners: [...state.listeners ?? [], listener]
			}));
			return {
				state: "waiting",
				listenerId: listener.listenerId
			};
		});
		if (value.state === "waiting") exec.concludeTurn();
		return value;
	}
	async requestUser(exec, input) {
		const { value } = await this.locked(exec, async (caller, tx) => {
			requireRole(caller, "architect");
			if (input.workId) requireWork(caller.team, input.workId);
			await this.validateParent(caller, input.workId, input.parentInteractionId);
			const request = {
				question: input.question,
				requestId: randomUUID(),
				registeredTurn: this.currentTurn(caller.agent),
				...input.workId !== void 0 ? { workId: input.workId } : {},
				...input.parentInteractionId !== void 0 ? { parentInteractionId: input.parentInteractionId } : {}
			};
			await tx.update(caller.agent.session, (state) => {
				if (state?.role !== "architect") throw new TeamError("Missing architect state", "ARCH_STATE_MISSING");
				return {
					...state,
					revision: state.revision + 1,
					userRequests: [...state.userRequests ?? [], request],
					listeners: [...state.listeners ?? [], {
						listenerId: randomUUID(),
						sessionId: caller.agent.id,
						workId: input.workId ?? request.requestId,
						interactionId: request.requestId,
						peerSessionId: caller.agent.id,
						until: "user_request",
						registeredTurn: request.registeredTurn,
						registeredAfter: Date.now(),
						status: "active"
					}]
				};
			});
			return request;
		});
		exec.concludeTurn();
		return {
			state: "waiting_user",
			requestId: value.requestId,
			question: value.question
		};
	}
	async recordUserReply(exec, input) {
		await this.locked(exec, async (caller, tx) => {
			requireRole(caller, "architect");
			const request = caller.team.root.userRequests?.find((request) => request.requestId === input.requestId);
			if (!request || request.answer !== void 0) throw new TeamError(`Unknown or answered request ${input.requestId}`, "ARCH_BAD_REFERENCE");
			if (request.workId) requireWork(caller.team, request.workId);
			const { openTurnStartSeq, lastTurn } = this.ctx.agents.turnBoundaryOf(caller.agent.session);
			const messages = caller.agent.session.snapshotEvents().flatMap((event) => event.type === "user/message" && openTurnStartSeq !== null && event.seq > openTurnStartSeq && event.data.source.kind === "user" && (input.userMessageId === void 0 || event.data.id === input.userMessageId) ? [event.data] : []);
			if (lastTurn <= request.registeredTurn || messages.length !== 1 || !messages[0]) throw new TeamError(`Request ${input.requestId} requires one identifiable user reply in this turn`, "ARCH_BAD_REFERENCE");
			const userMessageId = messages[0].id;
			await tx.update(caller.agent.session, (state) => {
				if (state?.role !== "architect") throw new TeamError("Missing architect state", "ARCH_STATE_MISSING");
				const userRequests = state.userRequests?.map((item) => item.requestId === input.requestId ? {
					...item,
					answer: input.answer,
					userMessageId
				} : item) ?? [];
				return {
					...state,
					revision: state.revision + 1,
					userRequests,
					listeners: (state.listeners ?? []).map((listener) => listener.until === "user_request" && listener.interactionId === input.requestId && listener.status === "active" ? {
						...listener,
						status: "triggered",
						triggerReason: `Matched user reply ${userMessageId}`,
						triggeredAt: Date.now(),
						messageId: userMessageId,
						consumedAt: Date.now()
					} : listener)
				};
			});
		});
		return {
			state: "answered",
			requestId: input.requestId
		};
	}
	async finish(exec, workId) {
		const { caller } = await this.locked(exec, async (caller, tx) => {
			requireRole(caller, "architect");
			requireWork(caller.team, workId);
			await tx.update(caller.agent.session, (state) => {
				if (state?.role !== "architect") throw new TeamError("Missing architect state", "ARCH_STATE_MISSING");
				return {
					...state,
					revision: state.revision + 1,
					works: state.works?.map((work) => work.workId === workId ? {
						...work,
						endedAt: Date.now()
					} : work) ?? []
				};
			});
		});
		for (const question of this.questions.values()) if (question.workId === workId) question.waiter.reject(new TeamError(`Team work ${workId} has ended`, "ARCH_WORK_ENDED"));
		for (const id of [caller.team.rootId, ...Object.values(caller.team.members).map((member) => member.childId)]) {
			const agent = this.ctx.agents.get(SessionId(id));
			if (!agent) continue;
			for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
				const reference = readReference(message) ?? readRecovery(message);
				if (reference?.rootId === caller.team.rootId && reference.workId === workId) agent.inbox.remove(message.id);
			}
		}
		return {
			accepted: true,
			workId
		};
	}
	async status(exec, workId) {
		const { value } = await this.locked(exec, async (caller) => {
			const interactions = [...this.store.read(caller.agent.session)?.interactions ?? [], ...await this.peerRecords(caller)].filter((record) => !workId || record.workId === workId).map((record) => ({
				workId: record.workId,
				interactionId: record.interactionId,
				kind: record.kind,
				content: record.content,
				deliveryState: record.deliveryState,
				...record.error ? { error: record.error } : {}
			}));
			const visible = new Set(interactions.map((record) => record.workId));
			const coordination = caller.team.role === "architect" || caller.team.role === "commander";
			const works = (caller.team.root.works ?? []).filter((work) => (!workId || workId === work.workId) && (coordination || visible.has(work.workId))).map(({ workId, startedAt, endedAt }) => ({
				workId,
				startedAt,
				endedAt: endedAt ?? null
			}));
			const userRequests = caller.team.role === "architect" ? (caller.team.root.userRequests ?? []).filter((request) => !workId || request.workId === workId).map(({ requestId, question, workId, parentInteractionId, answer }) => ({
				requestId,
				question,
				workId: workId ?? null,
				parentInteractionId: parentInteractionId ?? null,
				answer: answer ?? null,
				state: answer !== void 0 ? "answered" : works.some((work) => work.workId === workId && work.endedAt !== null) ? "cancelled" : "pending"
			})) : [];
			return {
				works,
				interactions,
				members: Object.entries(caller.team.members).map(([role, member]) => ({
					role,
					sessionId: member.childId,
					status: this.ctx.agents.get(SessionId(member.childId))?.status ?? "inactive"
				})),
				userRequests,
				listeners: (this.store.read(caller.agent.session)?.listeners ?? []).filter((listener) => works.some((work) => work.workId === listener.workId && work.endedAt === null)).map((listener) => ({
					listenerId: listener.listenerId,
					workId: listener.workId,
					interactionId: listener.interactionId,
					until: listener.until,
					status: listener.status,
					triggeredAt: listener.triggeredAt ?? null
				}))
			};
		});
		return value;
	}
	async admit(agent, messages) {
		if (!messages.some((message) => readReference(message) || readRecovery(message) || message.source.kind === "subagent-settled")) return messages;
		const rootId = this.teams.rootIdOf(agent);
		return this.store.withTeamLock(rootId, async (tx) => {
			const team = await this.teams.contextOf(agent);
			const state = requiredState(tx.read(agent.session));
			const seenMessages = receivedMessageIds(agent);
			const waitResults = new Set(readyWaitResults(agent.session.snapshotEvents()).values());
			const accepted = [];
			const recoveryKeys = /* @__PURE__ */ new Set();
			for (const event of agent.session.snapshotEvents()) {
				if (event.type !== "agent/inbox/spliced") continue;
				for (const input of event.data.inserted) {
					if (!seenMessages.has(input.id)) continue;
					const reference = readRecovery(input);
					const notice = team.root.recoveries?.find((notice) => notice.recoveryId === reference?.recoveryId);
					if (notice) recoveryKeys.add(`${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`);
				}
			}
			for (const message of messages) {
				const source = message.source;
				if (source.kind === "subagent-settled" && Object.values(team.members).some((member) => member.childId === source.senderSessionId)) continue;
				const recovery = readRecovery(message);
				if (recovery) {
					const notice = team.root.recoveries?.find((notice) => notice.recoveryId === recovery.recoveryId && notice.workId === recovery.workId);
					if (recovery.rootId !== rootId || notice?.targetSessionId !== agent.id || notice.messageId && notice.messageId !== message.id) throw new TeamError(`Invalid recovery notice ${recovery.recoveryId}`, "ARCH_BAD_REFERENCE");
					if (requireWork(team, notice.workId, false).endedAt !== void 0 || seenMessages.has(message.id)) continue;
					const original = await this.find(notice.ownerSessionId, notice.interactionId);
					const recoveryKey = `${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`;
					if (recoveryKeys.has(recoveryKey)) continue;
					if (notice.purpose === "deliver" && (state.received?.includes(original.interactionId) || waitResults.has(original.interactionId))) continue;
					if (messages.some((input) => readReference(input)?.interactionId === notice.interactionId)) continue;
					recoveryKeys.add(recoveryKey);
					accepted.push({
						...message,
						content: [{
							type: "text",
							text: `Team recovery for workId: ${notice.workId}\nInteraction: ${notice.interactionId} (${original.kind})\n${notice.reason}\n\n${original.content}`
						}]
					});
					continue;
				}
				const reference = readReference(message);
				if (!reference) {
					accepted.push(message);
					continue;
				}
				if (reference.rootId !== rootId) throw new TeamError("Cross-team input", "ARCH_BAD_REFERENCE");
				const record = await this.find(reference.senderId, reference.interactionId);
				if (record.targetSessionId !== agent.id || record.workId !== reference.workId || record.attemptId !== reference.attemptId || record.messageId && record.messageId !== message.id) throw new TeamError(`Invalid delivery for ${record.interactionId}`, "ARCH_BAD_REFERENCE");
				if (requireWork(team, record.workId, false).endedAt !== void 0 || seenMessages.has(message.id) || waitResults.has(record.interactionId) || state.received?.includes(record.interactionId)) continue;
				accepted.push(renderInteraction(message, record));
			}
			return accepted;
		});
	}
	async observeInput(agent, message) {
		if (message.source.kind !== "agent-message" && message.source.kind !== "arch-team-recovery") return;
		const insertion = agent.session.snapshotEvents().flatMap((event) => event.type === "agent/inbox/spliced" ? event.data.inserted : []).find((input) => input.id === message.id);
		const reference = insertion && readReference(insertion);
		if (reference) {
			await this.observeReceipt(agent, SessionId(reference.rootId), reference.interactionId, reference.senderId);
			return;
		}
		const recovered = insertion && readRecovery(insertion);
		if (!recovered) return;
		const root = await this.store.withTeamLock(recovered.rootId, () => this.teams.read(recovered.rootId));
		const notice = root?.role === "architect" ? root.recoveries?.find((notice) => notice.recoveryId === recovered.recoveryId) : void 0;
		if (!notice || notice.targetSessionId !== agent.id) return;
		const record = await this.store.withTeamLock(recovered.rootId, () => this.find(notice.ownerSessionId, notice.interactionId));
		if (record.targetSessionId === agent.id) await this.observeReceipt(agent, recovered.rootId, record.interactionId, record.senderSessionId);
	}
	async observeWaitResult(agent, callId) {
		const id = readyWaitResults(agent.session.snapshotEvents()).get(callId);
		if (id === void 0 || this.ctx.agents.get(agent.id) !== agent) return;
		const rootId = this.teams.rootIdOf(agent);
		const peer = await this.store.withTeamLock(rootId, async () => {
			const team = await this.teams.contextOf(agent);
			return (await this.peerRecords({
				agent,
				team
			})).find((record) => record.interactionId === id)?.senderSessionId;
		});
		if (peer === void 0) throw new TeamError(`Missing source for wait outcome ${id}`, "ARCH_BAD_REFERENCE");
		await this.observeReceipt(agent, rootId, id, peer);
	}
	async observeReceipt(agent, rootId, id, senderId) {
		await this.store.withTeamLock(rootId, async (tx) => {
			if (this.ctx.agents.get(agent.id) !== agent) return;
			const state = requiredState(tx.read(agent.session));
			if (state.received?.includes(id)) return;
			const record = await this.find(senderId, id);
			await tx.update(agent.session, () => ({
				...state,
				revision: state.revision + 1,
				received: [...state.received ?? [], record.interactionId],
				listeners: (state.listeners ?? []).map((listener) => listener.status === "active" && (listener.until === "user_request" ? listener.interactionId === record.replyToInteractionId : this.matches(listener, record, agent.id)) ? {
					...listener,
					status: "triggered",
					triggerReason: `Matched ${record.kind} ${record.interactionId}`,
					triggeredAt: Date.now(),
					...record.messageId === void 0 ? {} : { messageId: record.messageId }
				} : listener)
			}));
		});
	}
	dispose() {
		for (const question of this.questions.values()) question.waiter.reject(new TeamError("Team plugin unloaded", "ARCH_STOPPED"));
		this.questions.clear();
	}
	hasQuestionWaiter(id) {
		return this.questions.has(id);
	}
	async triggerListeners(exec, workId, interactionId) {
		const agent = exec.agent;
		if (!agent) throw new TeamError("Tool call has no Agent", "ARCH_BAD_CALL");
		const rootId = this.teams.rootIdOf(agent);
		await this.store.withTeamLock(rootId, async (tx) => {
			const record = await this.findByInteraction(workId, interactionId);
			const targetId = SessionId(record.targetSessionId);
			const state = requiredState(tx.read(targetId));
			if (state.role !== "architect" && state.role !== "commander") return;
			const matches = (state.listeners ?? []).filter((listener) => listener.status === "active" && this.matches(listener, record, record.targetSessionId));
			if (matches.length === 0) return;
			if (matches.length > 1) throw new TeamError(`Multiple active listeners match ${record.interactionId}`, "ARCH_LISTENER_CONFLICT");
			const listener = matches[0];
			await tx.update(targetId, (current) => {
				const found = requiredState(current);
				return {
					...found,
					revision: found.revision + 1,
					listeners: (found.listeners ?? []).map((item) => item.listenerId === listener.listenerId ? {
						...item,
						status: "triggered",
						triggerReason: `Matched ${record.kind} ${record.interactionId}`,
						triggeredAt: Date.now(),
						...record.messageId === void 0 ? {} : { messageId: record.messageId }
					} : item)
				};
			});
		});
	}
	async findByInteraction(workId, interactionId) {
		for (const [, state] of this.store.entries()) {
			const record = state.interactions?.find((item) => item.workId === workId && item.interactionId === interactionId);
			if (record) return record;
		}
		throw new TeamError(`Unknown interaction ${interactionId}`, "ARCH_BAD_REFERENCE");
	}
	currentTurn(agent) {
		const turn = this.ctx.agents.turnBoundaryOf(agent.session);
		if (turn.openTurnStartSeq === null) throw new TeamError("Tool must execute in a team turn", "ARCH_BAD_CALL");
		return turn.lastTurn;
	}
	async locked(exec, run) {
		const { agent } = exec;
		if (!agent) throw new TeamError("Tool call has no Agent", "ARCH_BAD_CALL");
		const rootId = this.teams.rootIdOf(agent);
		return this.store.withTeamLock(rootId, async (tx) => {
			exec.signal.throwIfAborted();
			const caller = {
				agent,
				team: await this.teams.contextOf(agent),
				exec
			};
			return {
				caller,
				value: await run(caller, tx)
			};
		});
	}
	async sendAfterCommit(exec, prepare, id = randomUUID()) {
		const { caller, value } = await this.locked(exec, async (caller, tx) => {
			const draft = await prepare(caller);
			const ended = caller.team.root.works?.some((work) => work.workId === draft.workId && work.endedAt !== void 0) === true;
			const record = this.build(caller, draft, id, ended ? "recorded" : "dispatching");
			await tx.update(caller.agent.session, (state) => this.append(requiredState(state), record));
			return record;
		});
		const { agent, team } = caller;
		if (value.deliveryState === "dispatching") {
			let messageId;
			try {
				if (requireWork(await this.store.withTeamLock(team.rootId, () => this.teams.contextOf(agent)), value.workId, false).endedAt !== void 0) {
					await this.recordDelivery(agent, team.rootId, value.interactionId, { deliveryState: "recorded" });
					return {
						workId: value.workId,
						interactionId: value.interactionId
					};
				}
				messageId = await this.transport.send(agent, team.rootId, value, exec.signal);
			} catch (cause) {
				const failure = cause instanceof Error ? cause.message : String(cause);
				const unknown = cause instanceof TeamDeliveryReceiptError;
				await this.recordDelivery(agent, team.rootId, value.interactionId, {
					deliveryState: unknown ? "unknown" : "failed",
					error: failure
				});
				throw new TeamError(`Work ${value.workId}, interaction ${value.interactionId}: ${failure}`, unknown ? "ARCH_DELIVERY_UNCONFIRMED" : "ARCH_DELIVERY_FAILED", { cause });
			}
			await this.recordDelivery(agent, team.rootId, value.interactionId, {
				deliveryState: "accepted",
				messageId
			});
		}
		return {
			workId: value.workId,
			interactionId: value.interactionId
		};
	}
	recordDelivery(agent, rootId, id, patch) {
		return this.store.withTeamLock(rootId, (tx) => tx.update(agent.session, (previous) => {
			const state = requiredState(previous);
			return {
				...state,
				revision: state.revision + 1,
				interactions: state.interactions?.map((record) => record.interactionId === id ? {
					...record,
					...patch
				} : record) ?? []
			};
		}));
	}
	build(caller, draft, interactionId, deliveryState) {
		if (!draft.content.trim()) throw new TeamError("Interaction content is required", "ARCH_BAD_CALL");
		const { parentInteractionId, replyToInteractionId, ...required } = draft;
		return {
			...required,
			...parentInteractionId !== void 0 ? { parentInteractionId } : {},
			...replyToInteractionId !== void 0 ? { replyToInteractionId } : {},
			interactionId,
			callId: caller.exec.callId,
			senderSessionId: caller.agent.id,
			attemptId: randomUUID(),
			createdAt: Date.now(),
			deliveryState
		};
	}
	append(state, record) {
		const update = {
			revision: state.revision + 1,
			interactions: [...state.interactions ?? [], record]
		};
		if (state.role === "architect" && record.kind === "work") return {
			...state,
			...update,
			works: [...state.works ?? [], {
				workId: record.workId,
				startedAt: record.createdAt
			}]
		};
		return {
			...state,
			...update
		};
	}
	async find(sessionId, interactionId) {
		const record = (await this.teams.read(SessionId(sessionId)))?.interactions?.find((record) => record.interactionId === interactionId);
		if (!record) throw new TeamError(`Unknown interaction ${interactionId ?? "(missing interactionId)"} in Session ${sessionId}`, "ARCH_BAD_REFERENCE");
		return record;
	}
	async peerRecords(caller) {
		const ids = caller.team.role === "commander" ? [caller.team.rootId, ...Object.values(caller.team.members).map((member) => member.childId)] : [caller.team.members.commander.childId];
		return (await Promise.all(ids.filter((id) => id !== caller.agent.id).map((id) => this.teams.read(SessionId(id))))).flatMap((state) => state?.interactions?.filter((record) => record.targetSessionId === caller.agent.id) ?? []);
	}
	assertOutstanding(caller, interactionId) {
		if (this.store.read(caller.agent.session)?.interactions?.some((record) => record.replyToInteractionId === interactionId)) throw new TeamError(`Question ${interactionId} already has a reply`, "ARCH_DUPLICATE_RESULT");
	}
	async validateParent(caller, workId, parent) {
		if (parent === void 0) return;
		if (![...this.store.read(caller.agent.session)?.interactions ?? [], ...await this.peerRecords(caller)].some((record) => record.interactionId === parent && record.workId === workId)) throw new TeamError(`Interaction ${parent} does not belong to work ${workId}`, "ARCH_BAD_REFERENCE");
	}
	matches(listener, record, receiver) {
		if (record.workId !== listener.workId || record.senderSessionId !== listener.peerSessionId || record.targetSessionId !== receiver) return false;
		if (listener.until === "reply") return record.kind === "reply" && record.replyToInteractionId === listener.interactionId;
		if (listener.until === "member_outcome") return isReport(record) && record.parentInteractionId === listener.interactionId;
		return [
			"work",
			"supplement",
			"ask",
			"reply",
			"report",
			"blocked"
		].includes(record.kind) && record.createdAt >= listener.registeredAfter;
	}
};
// src/tools.ts
const text = {
	type: "string",
	required: true
};
const optionalText = { type: "string" };
const receipt = {
	type: "object",
	properties: {
		workId: text,
		interactionId: text
	},
	additionalProperties: false
};
const json = (value) => [{
	type: "text",
	text: JSON.stringify(value)
}];
function installTeamTools(agent, role, interactions) {
	const tools = [];
	if (role === "architect" || role === "commander") tools.push(defineTool({
		name: "team_handoff",
		description: role === "architect" ? "与指挥官异步交接。首次用 work，后续沿用 workId。可补充要求、提问或回复指定问题。" : "向架构师异步提问、回复问题、报告交付或说明阻塞。沿用原 workId。",
		parameters: {
			kind: {
				...text,
				enum: handoffKinds
			},
			content: text,
			workId: optionalText,
			replyToInteractionId: optionalText,
			parentInteractionId: optionalText
		},
		output: {
			schema: receipt,
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.handoff(exec, args)
	}), defineTool({
		name: "wait_for",
		description: "等待指定交接、原问题的回复或指定分派的显式结果。登记后结束当前 turn，匹配输入到达时继续。",
		parameters: {
			workId: text,
			interactionId: text,
			until: {
				...text,
				enum: [
					"handoff",
					"reply",
					"member_outcome"
				]
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					state: {
						...text,
						enum: ["ready", "waiting"]
					},
					interactionId: optionalText,
					listenerId: optionalText,
					outcome: {
						type: "object",
						properties: {
							kind: text,
							content: text
						},
						additionalProperties: false
					}
				}
			},
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.wait(exec, args)
	}));
	if (role === "architect") tools.push(defineTool({
		name: "team_finish",
		description: "你判断工作已结束时，关闭该 workId 的推进与等待。",
		parameters: { workId: text },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					accepted: {
						type: "boolean",
						required: true
					},
					workId: text
				}
			},
			render: (_args, value) => json(value)
		},
		execute: ({ workId }, exec) => interactions.finish(exec, workId)
	}), defineTool({
		name: "wait_for_user",
		description: "在当前会话向用户提出具体问题，登记待答请求，并结束当前 turn。",
		parameters: {
			question: text,
			workId: optionalText,
			parentInteractionId: optionalText
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					state: text,
					requestId: text,
					question: text
				}
			},
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.requestUser(exec, args)
	}), defineTool({
		name: "record_user_reply",
		description: "当用户明确回答一个待答问题时，把本轮真实用户输入关联到指定 requestId。",
		parameters: {
			requestId: text,
			answer: text,
			userMessageId: optionalText
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					state: text,
					requestId: text
				}
			},
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.recordUserReply(exec, args)
	}));
	else if (role === "commander") tools.push(defineTool({
		name: "delegate",
		description: "给一个固定专业成员分派一片工作。正文写明目标、范围、依据、约束和交付。",
		parameters: {
			workId: text,
			target: {
				...text,
				enum: specialistRoles
			},
			work: text,
			parentInteractionId: optionalText
		},
		output: {
			schema: receipt,
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.delegate(exec, args)
	}), defineTool({
		name: "member_reply",
		description: "按独立的问题 interactionId 回复成员。答复返回成员的原工具调用。",
		parameters: {
			interactionId: text,
			content: text
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					accepted: {
						type: "boolean",
						required: true
					},
					interactionId: text
				}
			},
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.replyToMember(exec, args)
	}));
	else tools.push(defineTool({
		name: "member_report",
		description: "按原分派 interactionId 向指挥官同步提问，或明确提交这片工作的交付或失败。",
		parameters: {
			interactionId: text,
			kind: {
				...text,
				enum: [
					"question",
					"result",
					"failure"
				]
			},
			content: text
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					questionInteractionId: optionalText,
					content: optionalText,
					accepted: { type: "boolean" },
					reportInteractionId: optionalText
				}
			},
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.report(exec, args)
	}));
	if (role === "executor" || role === "reviewer") tools.push(defineTool({
		name: "run_checks",
		description: role === "executor" ? "在只读工作区运行构建检查或单元测试命令，返回退出码和输出。" : "在只读工作区运行功能测试命令，返回退出码和输出。",
		parameters: { command: text },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					exitCode: {
						type: "integer",
						required: true
					},
					stdout: text,
					stderr: text,
					truncated: {
						type: "boolean",
						required: true
					}
				}
			},
			render: (_args, value) => json(value)
		},
		async execute({ command }, exec) {
			const shell = agent.ctx.get("shell");
			const workspaceRoot = agent.session.header.cwd;
			if (exec.agent !== agent || !shell?.sandboxMode || !workspaceRoot) throw new HarnessError("Checks require a sandboxed workspace shell", "ARCH_CHECKS_UNAVAILABLE");
			if (!command.trim()) throw new HarnessError("Check command is empty", "ARCH_BAD_CALL");
			const result = await (await shell.execute(shell.resolve({
				command,
				workdir: workspaceRoot,
				signal: exec.signal,
				sandboxPolicy: {
					mode: "read-only",
					workspaceRoot,
					sessionId: agent.id
				}
			}))).result();
			if (result.sandbox?.mode !== "read-only" || result.sandbox.enforcement !== "full" || result.sandbox.runnerFailed || result.sandbox.denied || result.timedOut || result.aborted || result.exitCode === null) throw new HarnessError(`Check did not complete under the read-only workspace policy: ${result.stderr.text}`, "ARCH_CHECK_FAILED");
			return {
				exitCode: result.exitCode,
				stdout: result.stdout.text,
				stderr: result.stderr.text,
				truncated: result.stdout.truncated || result.stderr.truncated
			};
		}
	}));
	tools.push(defineTool({
		name: "team_status",
		description: "读取本团队当前工作、交互、待答问题与有效等待。",
		parameters: { workId: optionalText },
		output: {
			schema: {
				type: "object",
				additionalProperties: true,
				properties: {}
			},
			render: (_args, value) => json(value)
		},
		execute: ({ workId }, exec) => interactions.status(exec, workId)
	}));
	const disposers = tools.map((tool) => agent.ctx.tools.register(tool));
	return () => {
		for (const dispose of disposers.reverse()) dispose();
	};
}
// src/supervisor.ts
function triggeredListeners(views, workId) {
	return views.flatMap((view) => view.snapshot.role === "architect" ? [] : (view.snapshot.listeners ?? []).filter((listener) => listener.workId === workId && listener.status === "triggered").map((listener) => ({
		targetId: view.snapshot.sessionId,
		listener,
		reason: listener.triggerReason ?? `Listener ${listener.listenerId} triggered`
	})));
}
var Supervisor = class {
	ctx;
	store;
	interactions;
	intervalMs;
	controller = new AbortController();
	roots = /* @__PURE__ */ new Set();
	acquired = /* @__PURE__ */ new Map();
	stalledSince = /* @__PURE__ */ new Map();
	transport;
	scanning;
	timer;
	constructor(ctx, store, interactions, intervalMs = 5e3) {
		this.ctx = ctx;
		this.store = store;
		this.interactions = interactions;
		this.intervalMs = intervalMs;
		this.transport = new Transport(ctx);
	}
	track(rootId) {
		this.roots.add(rootId);
	}
	onIdle() {
		this.scan(false);
	}
	start() {
		queueMicrotask(() => this.scan(true));
		this.timer = setInterval(() => this.scan(false), this.intervalMs);
		this.timer.unref();
	}
	async dispose() {
		if (this.timer) clearInterval(this.timer);
		this.controller.abort(/* @__PURE__ */ new Error("Arch-team supervisor stopped"));
		await this.scanning;
		await Promise.all([...this.acquired.values()].map((handle) => handle.dispose()));
		this.acquired.clear();
	}
	scan(discover) {
		if (this.scanning || this.controller.signal.aborted) return;
		this.scanning = this.inspectAll(discover).catch((error) => {
			if (!this.controller.signal.aborted) this.ctx.logger.error(error);
		}).finally(() => {
			this.scanning = void 0;
		});
	}
	async inspectAll(discover) {
		const signal = this.controller.signal;
		if (discover) for (const [id, state] of this.store.entries()) {
			signal.throwIfAborted();
			if (state.role === "architect" && state.sessionId === id) this.track(id);
		}
		for (const id of this.roots) {
			signal.throwIfAborted();
			try {
				await this.inspect(id);
			} catch (error) {
				if (!signal.aborted) this.ctx.logger.error(error);
			}
		}
	}
	async inspect(rootId) {
		const signal = this.controller.signal;
		const { root, views } = await this.store.withTeamLock(rootId, async () => {
			const live = this.ctx.agents.get(rootId);
			const root = live ? this.store.read(live.session) ?? await this.store.readStored(rootId) : await this.store.readStored(rootId);
			if (root?.role !== "architect" || root.team.state !== "ready" || !root.works?.some((work) => work.endedAt === void 0)) return {
				root,
				views: []
			};
			const ids = [rootId, ...Object.values(root.team.members).map((member) => SessionId(member.childId))];
			const views = [];
			for (const id of ids) {
				const agent = this.ctx.agents.get(id);
				const snapshot = id === rootId ? root : agent ? this.store.read(agent.session) ?? await this.store.readStored(id) : await this.store.readStored(id);
				if (!snapshot || snapshot.rootSessionId !== rootId) throw new Error(`Could not recover Session ${id} under ${rootId}`);
				using observation = await this.ctx.sessionQuery.observeSession(id, { signal });
				views.push({
					snapshot,
					events: observation.events
				});
			}
			return {
				root,
				views
			};
		});
		if (views.length === 0 || root?.role !== "architect") return;
		for (const work of root.works ?? []) {
			if (work.endedAt !== void 0) continue;
			for (const pending of triggeredListeners(views, work.workId)) {
				signal.throwIfAborted();
				if (!views.find((view) => view.snapshot.sessionId === pending.listener.peerSessionId)) throw new Error(`Missing recovery target ${pending.targetId}`);
				if (this.ctx.agents.get(SessionId(pending.listener.sessionId))?.status === "running") continue;
				const liveTarget = this.ctx.agents.get(SessionId(pending.listener.sessionId));
				const targetTurn = liveTarget ? this.ctx.agents.turnBoundaryOf(liveTarget.session).lastTurn : 0;
				if (!(root.recoveries?.some((item) => item.listenerId === pending.listener.listenerId) ?? false)) await this.wake(rootId, pending.listener, pending.listener.sessionId, targetTurn, pending.reason);
			}
			for (const view of views) for (const listener of view.snapshot.listeners ?? []) {
				if (listener.workId !== work.workId || listener.status !== "active") continue;
				const target = this.ctx.agents.get(SessionId(listener.sessionId));
				if (target?.status === "running") continue;
				const turn = target ? this.ctx.agents.turnBoundaryOf(target.session) : void 0;
				if (turn && turn.openTurnStartSeq !== null) continue;
				this.stalledSince.set(listener.listenerId, this.stalledSince.get(listener.listenerId) ?? Date.now());
				if (Date.now() - this.stalledSince.get(listener.listenerId) < this.intervalMs * 2) continue;
				this.ctx.logger.warn(`Session ${listener.sessionId}: active listener ${listener.listenerId} has not been triggered`);
			}
		}
	}
	async wake(rootId, listener, targetId, targetTurn, reason) {
		const signal = this.controller.signal;
		const root = await this.rootAgent(rootId);
		const recovery = await this.store.withTeamLock(rootId, async (tx) => {
			const state = tx.read(root.session);
			if (!(state?.role === "architect" && state.works?.some((work) => work.workId === listener.workId && work.endedAt === void 0))) return void 0;
			const record = {
				recoveryId: randomUUID(),
				listenerId: listener.listenerId,
				workId: listener.workId,
				interactionId: listener.interactionId,
				ownerSessionId: listener.peerSessionId,
				targetSessionId: targetId,
				targetTurn: targetTurn ?? 0,
				reason,
				purpose: "deliver",
				createdAt: Date.now()
			};
			await tx.update(root.session, (current) => {
				if (current?.role !== "architect") throw new Error(`Missing architect state for ${rootId}`);
				return {
					...current,
					revision: current.revision + 1,
					recoveries: [...current.recoveries ?? [], record]
				};
			});
			return record;
		});
		if (!recovery) return;
		let messageId;
		try {
			messageId = await this.transport.recover(root, recovery, signal);
		} catch (error) {
			await this.recordRecovery(root, recovery.recoveryId, { error: error instanceof Error ? error.message : String(error) });
			throw error;
		}
		await this.recordRecovery(root, recovery.recoveryId, { messageId });
	}
	recordRecovery(root, id, result) {
		return this.store.withTeamLock(root.id, (tx) => tx.update(root.session, (current) => {
			if (current?.role !== "architect") throw new Error(`Missing architect state for ${root.id}`);
			return {
				...current,
				revision: current.revision + 1,
				recoveries: current.recoveries?.map((item) => item.recoveryId === id ? {
					...item,
					...result
				} : item) ?? []
			};
		}));
	}
	async rootAgent(id) {
		const live = this.ctx.agents.get(id);
		if (live) return live;
		using observed = await this.ctx.sessionQuery.observeSession(id, { signal: this.controller.signal });
		if (observed.projections?.values.agentPreset !== presetId("architect")) throw new Error(`Session ${id} has an unexpected preset`);
		const header = observed.events.findLast((event) => event.type === "request/header")?.data.header;
		if (!header) throw new Error(`Session ${id} has no recorded model route`);
		try {
			const handle = await this.ctx.agents.resume({
				resumeSessionId: id,
				signal: this.controller.signal,
				agentOptions: { ...header.config },
				setup: async (agentCtx) => {
					installModelSelection(agentCtx);
					await this.ctx.agentPresets.mount(agentCtx, presetId("architect"));
				}
			});
			this.acquired.set(id, handle);
			return handle.agent;
		} catch (error) {
			const published = this.ctx.agents.get(id);
			if (published && error instanceof Error && error.name === "SessionAlreadyOwnedError") return published;
			throw error;
		}
	}
};
// src/index.ts
const name = "arch-team";
const inject = [
	"agents",
	"agentPresets",
	"agentTeams",
	"sessionPersistence",
	"sessionQuery",
	"sessions",
	"storageDomain",
	"subagents",
	"systemPrompt",
	"tools"
];
async function apply(ctx, config = {}) {
	if (config.supervisorIntervalMs !== void 0 && (!Number.isSafeInteger(config.supervisorIntervalMs) || config.supervisorIntervalMs < 1)) throw new Error("supervisorIntervalMs must be a positive integer");
	const store = await StateStore.open(ctx);
	const team = new TeamService(ctx, store);
	const interactions = new Interactions(ctx, store, team);
	const supervisor = new Supervisor(ctx, store, interactions, config.supervisorIntervalMs);
	const disposers = /* @__PURE__ */ new Map();
	function configure(agent) {
		const role = roleForPreset(ctx.agentPresets.composedPreset(agent.ctx));
		disposers.get(agent)?.();
		disposers.delete(agent);
		if (role) {
			const removeRole = installRole(agent, role);
			const removeTools = installTeamTools(agent, role, interactions);
			disposers.set(agent, () => {
				removeTools();
				removeRole();
			});
		}
		return role;
	}
	ctx.on("agent/created", async ({ agent }) => {
		const role = configure(agent);
		if (role && role !== "architect") await team.bindCreatedMember(agent, role);
	});
	ctx.on("agent/disposed", ({ agent }) => {
		disposers.get(agent)?.();
		disposers.delete(agent);
	});
	ctx.on("agent-preset/selected", (sessionId) => {
		const agent = ctx.agents.get(sessionId);
		if (agent) configure(agent);
	});
	ctx.on("agent/status", ({ agent, status }) => {
		if (status === "idle" && disposers.has(agent)) supervisor.onIdle();
	});
	ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
		const role = roleForPreset(ctx.agentPresets.composedPreset(agent.ctx));
		if (role === "architect" && messages.some((message) => message.source.kind === "user")) {
			await team.ensureTeam(agent, signal);
			supervisor.track(agent.id);
		} else if (role && role !== "architect" && team.isInitializingMember(agent.id)) {
			const inputs = messages.filter((message) => String(message.source.kind) !== "working-directory");
			const message = inputs[0];
			const block = message?.content[0];
			if (inputs.length === 1 && message?.source.kind === "user" && message.content.length === 1 && block?.type === "text" && block.text === "The member session is ready for instructions from the commander.") return {
				kind: "enter",
				messages: []
			};
		}
		const prepared = await next();
		if (!role || prepared.kind !== "enter") return prepared;
		const admitted = await interactions.admit(agent, prepared.messages);
		if (messages.length > 0 && admitted.length !== prepared.messages.length && admitted.every((message) => String(message.source.kind) === "runtime-context")) return {
			...prepared,
			messages: []
		};
		return {
			...prepared,
			messages: admitted
		};
	});
	ctx.on("session/event", (session, event) => {
		if (event.type !== "user/message" && event.type !== "tool/result") return;
		const agent = ctx.agents.get(session.id);
		if (!agent || !disposers.has(agent)) return;
		const observe = event.type === "user/message" ? () => interactions.observeInput(agent, event.data) : () => interactions.observeWaitResult(agent, event.data.message.toolCallId);
		queueMicrotask(() => {
			observe().catch((error) => ctx.logger.error(error));
		});
	});
	ctx.effect(() => async () => {
		interactions.dispose();
		await supervisor.dispose();
		await store.close();
		for (const dispose of disposers.values()) dispose();
		disposers.clear();
	});
	supervisor.start();
	ctx.logger.info("archTeam storage domain opened");
}
export { apply, inject, name };
