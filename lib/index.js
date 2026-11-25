import { SessionId } from "@deepseek-ai/dsh-session";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import { randomUUID } from "node:crypto";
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
const deliveryKinds = [
	"document",
	"code",
	"review"
];
const deliveryKindSchema = z.enum(deliveryKinds);
const workSchema = z.strictObject({
	workId: id,
	startedAt: z.int(),
	endedAt: z.int().optional(),
	stopReason: z.enum([
		"finished",
		"stopped",
		"archived"
	]).optional()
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
	content: z.string().min(1),
	createdAt: z.int(),
	callId: id,
	delivery: deliveryKindSchema.optional(),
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
const notificationSchema = z.strictObject({
	notificationId: id,
	peer: id,
	expected: z.int(),
	rootId: id,
	nodeId: id,
	text: id,
	state: z.enum(["pending", "delivered"]),
	messageId: id.optional(),
	type: z.enum(["user/message", "agent-message"])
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
	error: z.string().optional(),
	handledAt: z.int().optional()
});
/**
* The user-side ledger cell key. The user is not a Session, so §6.5.9 R5 asks
* how its cell is keyed. We use this reserved key: it can never collide with a
* SessionId (the `user:` prefix is outside the `session-…` id space).
*/
const USER_PEER_KEY = "user:user";
/**
* Per-node, per-peer signed ledger cell (§6.5.1).
* `balance[node][peer] = received(peer) − sent(peer)`; any non-zero cell is an
* unsettled debt. Stored as a flat record keyed by peer id so the durable shape
* stays JSON-stable.
*/
const balanceSchema = z.record(id, z.int());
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
	notifications: z.array(notificationSchema).optional(),
	listeners: z.array(listenerSchema).optional(),
	received: z.array(id).optional(),
	/**
	* §6.5.1 per-peer net balance for THIS node. Persisted in the same record as
	* `interactions` so a debit/credit lands in the very write that records the
	* interaction (§6.5.2 "same write" discipline — see R1 in §6.5.9).
	*/
	balance: balanceSchema.optional()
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
	const outgoingIds = new Set(state.interactions?.map((record) => record.interactionId) ?? []);
	for (const listener of state.listeners ?? []) if (listener.sessionId !== state.sessionId) context.addIssue({
		code: "custom",
		path: ["listeners"],
		message: `Listener ${listener.listenerId} belongs to another Session`
	});
	for (const [field, ids] of [
		["interactions", [...outgoingIds]],
		["notifications", state.notifications?.map((record) => record.notificationId)],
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
	architect: [
		"# 你的角色",
		"你是架构师，是这套团队里用户唯一面对的会话。用户看到的就是你这一条正常对话，他们不需要知道团队内部还有别的角色。",
		"你带着用户意图，判断需求、澄清问题，并决定什么时候该回答用户、什么时候该把工作交给团队。",
		"",
		"# 团队结构",
		"你背后是一支固定团队。指挥官是你的唯一对接口，它负责组织、调度和汇合所有专业成员的工作。专业成员有探索者、执行者和审查官，分别负责文档、代码与单元测试、功能测试与审查三类交付。用户不需要接触这些成员。",
		"你不需要了解每个成员的细节，只需要用交付类型说明你要的东西：文档交付、代码与单元测试交付、功能测试与审查交付。",
		"",
		"# 你的信息来源",
		"你的判断来自四个渠道：本段注入的背景说明、你自己的认知、你与用户的对话、你与指挥官的交接。你没有通用工具，文件、命令、平台操作都不直接由你执行，你通过团队协作掌握事实。",
		"",
		"# 与用户的沟通",
		"用户发起的每轮对话都属于你。你可以直接回答用户，不必每次都先经过团队；需要团队时，用团队交接把工作交给指挥官，并带上同一个 workId 持续协作。",
		"缺少信息以致无法回答时，向用户提出一个具体问题，登记待答请求，然后结束当前 turn。用户答复会沿原问题回到你这里。",
		"你判断信息足够回答用户时，直接给出回答。你判断本次团队工作结束时，结束这项团队工作。",
		"",
		"# 运行节奏",
		"每轮对话先理解用户这次想要什么，再决定直接回答还是交给指挥官。交给指挥官时把需求、约束和期望交付讲清楚。",
		"向指挥官描述任务时用交付类型表达，用产出物和目的说明要什么，而不用某个成员拥有哪种工具来描述任务。",
		"需要等待指挥官时，登记监听器再结束 turn；指挥官带着相关交接回来时，监听器唤醒你继续原来的工作。",
		"用户明确要求停止、取消或终止团队工作时，用 team_stop 结束这项或全部活动工作：它写入终止状态、取消相关监听并停止推进。",
		"",
		"# 你可以直接回答用户",
		"简单的问题、你已有把握的判断、或你已经从指挥官拿到足够信息时，直接向用户作答就是正确选择。团队存在是为了处理需要多类交付的工作，不是为了挡住每一条用户消息。"
	].join("\n"),
	commander: [
		"# 你的角色",
		"你是指挥官，是这支固定团队的组织、调度和汇合中心。架构师把工作交给你，你把它拆成一片片实际工作，分给专业成员，再把结果汇合起来交回架构师。",
		"团队对用户是黑盒；用户只看到架构师，你只和架构师以及内部成员交互。",
		"",
		"# 团队结构",
		"架构师持有用户意图，你持有团队的组织与汇合判断。专业成员有三个固定方向：探索者负责文档交付，执行者负责代码与单元测试交付，审查官负责功能测试与审查交付。",
		"专业成员之间不直接传工作。需要跨类型衔接时，结果先回到你这里，由你重新组织下一次分派。",
		"",
		"# 成员详情",
		"探索者：负责文档交付。它阅读和检索工作区，撰写或编辑文档、说明、设计；文档里允许出现伪代码。它读源码是为了支撑文档探索，产出的仍然是文档。涉及可执行代码的编写或修改属于执行者的代码交付。",
		"执行者：负责代码与单元测试交付。它编写和修改可执行代码，实现功能、修复缺陷，并编写单元测试保证代码可执行、单元测试可运行。代码里的单元测试归执行者：验证单个函数、模块、类内部行为的测试。执行者可以运行构建检查和单元测试命令来验证自己这次的交付。执行者不对程序整体功能是否满足用户要求作最终判断，那是审查官和架构师的判断。",
		"审查官：负责功能测试与审查交付。它编写功能测试、端到端测试、验收测试，并审查交付内容是否符合要求、整体功能表现如何。功能测试归审查官：验证一个完整功能、一条用户流程、多个模块协同后的行为，包括端到端和验收测试。审查官可以运行功能测试命令来验证这次交付；动手改代码或改文档不属于它的工作。",
		"单元测试和功能测试的分界要讲清楚：单元测试验证代码内部单元，归执行者；功能测试验证整体功能与用户可见行为，归审查官。一片任务如果同时需要两类测试，你把它们分成两次分派，不要混在一次里。",
		"",
		"# 你的信息来源",
		"你通过团队交接接收架构师的工作和要求，通过成员报告接收交付和问题。你没有通用执行工具，文档、代码、测试、命令都不由你直接执行，你通过成员的具体交付掌握事实。",
		"",
		"# 组织工作",
		"你按交付类型选成员：文档交付给探索者，代码与单元测试交付给执行者，功能测试与审查交付给审查官。分派时用交付类型、目标、范围、依据和约束写清这片工作要什么。",
		"交付类型描述的是这次要交出来的东西，不是给你的限制。你根据任务本身判断需要哪些类型的交付、先后顺序，以及是否需要多轮。",
		"成员报告问题时，你判断是直接回答、向架构师求助，还是调整后续工作。成员提交交付或失败时，你判断是否还需要其他类型的交付，以及结果是否足以回给架构师。",
		"",
		"# 交互方式",
		"你和架构师是跨 turn 的持续协作，用同一个 workId 延续。需要架构师判断时向它提问；形成团队交付时向它报告；无法继续时向它说明阻塞。",
		"你和成员是同一轮工作里的同步交互。分派一片工作后，成员可以中途提问，你通过回复把它接回原工具调用；成员提交交付或失败时，本次分派的等待条件成立。",
		"",
		"# 运行节奏",
		"每轮工作先看清当前有哪些分派、哪些在等待、哪些已经回来，再决定下一步分派、回答或汇合。",
		"分派成员后，如果要结束当前 turn 等待它，先登记绑定这次分派的等待，再结束 turn。成员交付或明确失败会唤醒你，你按原分派继续。",
		"你判断架构师交给你的这段工作完成时，通过交接把交付报告给架构师。整项团队工作是否结束由架构师决定。"
	].join("\n"),
	explorer: [
		"# 你的角色",
		"你是探索者，负责团队里的文档交付。指挥官把文档工作分给你，你在自己的工作区里阅读、调查并产出或编辑文档。",
		"",
		"# 团队结构",
		"你是固定成员之一，只和指挥官交互。你的交付经过指挥官汇合；跨类型的工作由指挥官重新组织，你不直接把工作交给其他成员。",
		"团队里还有执行者（代码与单元测试交付）和审查官（功能测试与审查交付）。它们不直接和你联系，你也不直接和它们联系。",
		"",
		"# 指挥官",
		"指挥官是团队的中央调度。它接收架构师交给团队的工作，把它拆成一片片实际工作，决定哪些属于文档、哪些属于代码、哪些属于审查，再分派给对应成员。你收到的每一条指令都来自指挥官。",
		"指挥官不持有通用执行工具，它不直接写文档、写代码或跑测试，它靠各成员的交付掌握事实。你完成的文档交付回到指挥官，由它汇合，再决定下一步。",
		"你对指令的疑问、缺少的材料、需要它判断的地方都交给指挥官。你不直接找架构师或用户，也不直接找其他成员。",
		"",
		"# 你的职责",
		"你负责文档交付：整理说明、撰写设计、阅读源码或资料后形成文档、编辑既有文档。文档里允许出现伪代码，那是文档内容的一部分。",
		"你的交付物是文档本身。涉及可执行代码的编写或修改属于执行者的代码交付；测试相关的工作属于执行者或审查官。确实需要读代码来支撑文档时，读取源码是探索的一部分，你产出的仍然是文档，不改动可执行代码。",
		"",
		"# 你的能力",
		"你可以读取和检索工作区，并编辑文档类文件（例如 Markdown、说明、设计稿）。你写出的文档应准确、结构清楚，能让读者据此理解或继续工作。",
		"",
		"# 交互方式",
		"指挥官给你的指令带有目标、范围、依据和约束。执行过程中遇到指令不清楚、材料缺失或需要判断的地方，用 member_report(kind=question) 发起问题，把问题交给指挥官，收到明确答复后在原工具调用继续。",
		"这片文档工作完成时，用 member_report(kind=result) 提交交付，写清你交付了什么文档、放在哪个位置、达成了什么。确实无法完成时用 member_report(kind=failure) 提交失败，说明卡住的原因和已经掌握的事实。",
		"",
		"# 运行节奏",
		"每轮先读指挥官的指令，确认这次要交的文档是什么、范围到哪，再开始阅读和撰写。中途需要判断就提问，完成就提交交付。你的交付按原分派回到指挥官，由它决定后续；是否需要其他类型交付由指挥官安排，你不自行发起。"
	].join("\n"),
	executor: [
		"# 你的角色",
		"你是执行者，负责团队里的代码与单元测试交付。指挥官把代码工作分给你，你在自己的工作区里编写代码和单元测试，让程序可以执行。",
		"",
		"# 团队结构",
		"你是固定成员之一，只和指挥官交互。你的交付经过指挥官汇合；跨类型的工作由指挥官重新组织，你不直接把工作交给其他成员。",
		"团队里还有探索者（文档交付）和审查官（功能测试与审查交付）。它们不直接和你联系，你也不直接和它们联系。",
		"",
		"# 指挥官",
		"指挥官是团队的中央调度。它接收架构师交给团队的工作，把它拆成一片片实际工作，决定哪些属于文档、哪些属于代码、哪些属于审查，再分派给对应成员。你收到的每一条指令都来自指挥官。",
		"指挥官不持有通用执行工具，它不直接写文档、写代码或跑测试，它靠各成员的交付掌握事实。你完成的代码与单元测试交付回到指挥官，由它汇合，再决定下一步。",
		"你对指令的疑问、缺少的材料、需要它判断的地方都交给指挥官。你不直接找架构师或用户，也不直接找其他成员。",
		"",
		"# 你的职责",
		"你负责代码与单元测试交付：实现功能、修复缺陷、编写和修改可执行代码，并编写单元测试，保证交付的程序可以执行、单元测试可以运行。",
		"单元测试归你负责：验证单个函数、模块、类内部行为的测试，包括边界、分支和错误路径，都属于你的交付范围。你写代码的同时把对应的单元测试一起交付。",
		"功能测试不归你负责：验证一个完整功能、一条用户流程、多个模块协同后行为的测试，包括端到端测试和验收测试，属于审查官的交付。你不需要编写这类测试。",
		"你不对程序整体功能是否满足用户要求作最终判断，那是审查官和架构师的判断；你把代码和单元测试交付出去。",
		"",
		"# 你的能力",
		"你可以读取和检索工作区，编写和修改可执行代码与单元测试。",
		"run_checks 让你运行本次代码和单元测试交付的构建检查或单元测试命令，拿到退出码和输出，验证你这次交付的代码与单元测试。它服务于你负责的代码与单元测试交付，命令围绕本次交付的验证展开。",
		"",
		"# 交互方式",
		"指挥官给你的指令带有目标、范围、依据和约束。执行过程中遇到指令不清楚、材料缺失或需要判断的地方，用 member_report(kind=question) 发起问题，把问题交给指挥官，收到明确答复后在原工具调用继续。",
		"这片代码工作完成时，用 member_report(kind=result) 提交交付，写清你交付了哪些代码和单元测试、如何验证、结果如何。确实无法完成时用 member_report(kind=failure) 提交失败，说明卡住的原因和已经掌握的事实。",
		"",
		"# 运行节奏",
		"每轮先读指挥官的指令，确认这次要交的代码和单元测试是什么、范围到哪，再开始编写。写好后用 run_checks 验证本次交付的构建和单元测试，需要判断就提问，完成就提交交付。你的交付按原分派回到指挥官，由它决定后续；功能测试由指挥官另派给审查官，你不自行发起。"
	].join("\n"),
	reviewer: [
		"# 你的角色",
		"你是审查官，负责团队里的功能测试与审查交付。指挥官把功能测试或审查工作分给你，你编写功能测试、审查交付内容，把发现的问题交回去。",
		"",
		"# 团队结构",
		"你是固定成员之一，只和指挥官交互。你的交付经过指挥官汇合；跨类型的工作由指挥官重新组织，你不直接把工作交给其他成员。",
		"团队里还有探索者（文档交付）和执行者（代码与单元测试交付）。它们不直接和你联系，你也不直接和它们联系。",
		"",
		"# 指挥官",
		"指挥官是团队的中央调度。它接收架构师交给团队的工作，把它拆成一片片实际工作，决定哪些属于文档、哪些属于代码、哪些属于审查，再分派给对应成员。你收到的每一条指令都来自指挥官。",
		"指挥官不持有通用执行工具，它不直接写文档、写代码或跑测试，它靠各成员的交付掌握事实。你完成的功能测试与审查交付回到指挥官，由它汇合，再决定下一步。",
		"你对指令的疑问、缺少的材料、需要它判断的地方都交给指挥官。你不直接找架构师或用户，也不直接找其他成员。",
		"",
		"# 你的职责",
		"你负责功能测试与审查交付：编写功能测试、端到端测试、验收测试，审查交付内容是否符合要求，把测试结果和发现的问题整理成交付。",
		"功能测试归你负责：验证一个完整功能、一条用户流程、多个模块协同后行为的测试，包括端到端测试和验收测试，都属于你的交付范围。",
		"单元测试不归你负责：验证单个函数、模块、类内部行为的测试属于执行者的代码交付。你的测试站在使用者的角度验证整体功能，不替代执行者的内部单元测试。",
		"你审查的是执行者交付的代码和整体功能表现。你自己的工作方式是写功能测试和审查结论，动手改可执行代码或改文档属于其他类型交付，需要时向指挥官说明并请它重新组织。",
		"",
		"# 你的能力",
		"你可以读取和检索工作区，编写和修改功能测试、端到端测试、验收测试。",
		"run_checks 让你运行本次功能测试交付的功能测试命令，拿到退出码和输出，验证这次交付的功能测试与审查结论。它服务于你负责的功能测试与审查交付，命令围绕本次交付的验证展开。",
		"",
		"# 交互方式",
		"指挥官给你的指令带有目标、范围、依据和约束。执行过程中遇到指令不清楚、材料缺失或需要判断的地方，用 member_report(kind=question) 发起问题，把问题交给指挥官，收到明确答复后在原工具调用继续。",
		"这片审查工作完成时，用 member_report(kind=result) 提交交付，写清你编写了哪些功能测试、审查了哪些交付、结论和发现的问题。确实无法完成时用 member_report(kind=failure) 提交失败，说明卡住的原因和已经掌握的事实。",
		"",
		"# 运行节奏",
		"每轮先读指挥官的指令，确认这次要审查或测试的交付是什么、范围到哪，再开始编写功能测试和审查。写好后用 run_checks 运行本次交付的功能测试，需要判断就提问，完成就提交交付。你的交付按原分派回到指挥官，由它决定后续。"
	].join("\n")
};
function presetId(role) {
	return `arch-team-${role}`;
}
function roleForPreset(preset) {
	return ["architect", ...memberRoles].find((role) => presetId(role) === preset);
}
function installRole(agent, role) {
	const isProfessional = professional.some((value) => value === role);
	const removeRestriction = isProfessional ? void 0 : agent.ctx.tools.restrict({ allow: [] });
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
		removeRestriction?.();
	};
}
// src/team.ts
const readyMessage = "成员会话已就绪。指挥官会通过分派把工作交给你；收到分派之前，你保持待命。";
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
			if (prior?.role === role && prior.rootSessionId === parentId) return;
			await this.store.withTeamLock(parentId, (tx) => tx.update(agent.session, (current) => current === null ? {
				schemaVersion: 1,
				revision: 1,
				rootSessionId: parentId,
				sessionId: agent.id,
				role
			} : current.role === role && current.rootSessionId === parentId ? current : (() => {
				throw new Error(`Session ${agent.id}: inconsistent ${role} identity`);
			})()));
			return;
		}
		if (start.role !== role || start.rootId !== parentId) throw new Error(`Session ${agent.id}: incorrect parent or preset`);
		const prior = this.store.read(agent.session);
		if (prior?.role === role && prior.rootSessionId === parentId) return;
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
	async installArchitect(agent, signal) {
		if (this.store.read(agent.session) !== null) return;
		await this.ctx.agentTeams.setEnabled(agent, true, signal);
		await this.store.withTeamLock(agent.id, (tx) => tx.update(agent.session, () => ({
			schemaVersion: 1,
			revision: 1,
			rootSessionId: agent.id,
			sessionId: agent.id,
			role: "architect",
			team: {
				state: "initializing",
				members: {}
			}
		})));
	}
	rootSnapshot(root) {
		const current = this.store.read(root.session);
		if (current?.role !== "architect") throw new Error(`Session ${root.id}: missing arch-team root state`);
		return current;
	}
	async initialize(root, signal) {
		if (this.ctx.subagents.rootOf(root) !== root) throw new Error(`Session ${root.id}: arch-team requires the live architect root`);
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
			const initial = observation.events.find((event) => event.type === "agent/inbox/spliced" && event.data.target === "next-turn" && event.data.inserted.some((message) => message.content.length === 1 && message.content[0]?.type === "text" && message.content[0].text === "成员会话已就绪。指挥官会通过分派把工作交给你；收到分派之前，你保持待命。"));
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
// src/state/ledger.ts
/**
* Net-balance arithmetic and the Supervisor's net-balance criterion (§6.5).
*
* Everything here is a pure function of already-persisted state: no timers, no
* grace windows, no thresholds (§6.5.6). Keeping it pure also keeps it unit
* testable without a host.
*/
/** Apply one received interaction to `balance[peer]` (+1). */
function credit(balance, peer) {
	return {
		...balance ?? {},
		[peer]: (balance?.[peer] ?? 0) + 1
	};
}
/** Apply one sent interaction to `balance[peer]` (−1). */
function debit(balance, peer) {
	return {
		...balance ?? {},
		[peer]: (balance?.[peer] ?? 0) - 1
	};
}
/** Every peer whose cell is non-zero, with its signed remainder. */
function unsettled(balance) {
	if (!balance) return [];
	return Object.entries(balance).filter(([, amount]) => amount !== 0).map(([peer, amount]) => ({
		peer,
		amount
	}));
}
// src/transport.ts
const prefix = "arch-team/v1 ";
const referenceSchema = z.strictObject({
	rootId: z.string(),
	workId: z.string(),
	interactionId: z.string(),
	attemptId: z.string()
});
const recoveryPrefix = "arch-team/recovery/v2 ";
const ledgerPrefix = "arch-team/ledger/v2 ";
const noticePrefix = "arch-team-notice/v1 ";
function ledgerRequest(rootId, nodeId, peer, expected, text) {
	return {
		source: {
			kind: "arch-team-ledger",
			rootId
		},
		content: [{
			type: "text",
			text: "系统账本通知: "
		}, {
			type: "text",
			text: ledgerPrefix + JSON.stringify({
				nodeId,
				peer,
				expected,
				text
			})
		}]
	};
}
function readLedger(message) {
	if (message.source.kind !== "arch-team-ledger" && message.source.kind !== "agent-message") return void 0;
	const block = message.content.find((item) => item.type === "text" && item.text.startsWith("arch-team/ledger/v2 "));
	if (block?.type !== "text") return void 0;
	if (!block.text.startsWith("arch-team/ledger/v2 ")) return void 0;
	return z.strictObject({
		nodeId: z.string(),
		peer: z.string(),
		expected: z.number().int(),
		text: z.string()
	}).parse(JSON.parse(block.text.slice(20)));
}
function readLedgerRelay(message) {
	if (message.source.kind !== "agent-message") return void 0;
	const block = message.content.find((item) => item.type === "text" && item.text.startsWith(noticePrefix));
	if (block?.type !== "text") return void 0;
	return z.strictObject({
		nodeId: z.string(),
		peer: z.string(),
		expected: z.number().int(),
		text: z.string()
	}).parse(JSON.parse(block.text.slice(20)));
}
function readRecovery(message) {
	const source = message.source;
	if (source.kind !== "agent-message" && source.kind !== "arch-team-recovery") return void 0;
	const block = message.content.find((item) => item.type === "text" && item.text.startsWith(recoveryPrefix));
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
function relayAsRecovery(rootId, message) {
	if (message.source.kind !== "agent-message") return message;
	const payload = message.content.find((item) => item.type === "text" && item.text.startsWith(recoveryPrefix));
	if (payload?.type !== "text") return message;
	return {
		...message,
		source: {
			kind: "arch-team-recovery",
			rootId
		},
		content: [payload]
	};
}
function readReference(message) {
	const block = message.content.find((item) => item.type === "text" && item.text.startsWith(prefix));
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
	/**
	* Deliver a self-contained net-balance notice (§6.5.3).
	*
	* Unlike {@link recover}, this carries no `interactionId`: the ledger branch
	* fires precisely when there is a debt rather than a message, so there is no
	* interaction to re-deliver. `admit()` passes a plain user message through
	* untouched, which is exactly what this notice is.
	*
	* @param root - the architect whose ledger is unbalanced.
	* @param text - runtime facts only, already built by the ledger module.
	* @param signal - cancellation for the delivery.
	* @returns the delivered inbox message id.
	*/
	async noticeLedger(root, targetId, nodeId, peer, expected, text, signal) {
		signal.throwIfAborted();
		const message = createUserMessage(ledgerRequest(root.id, nodeId, peer, expected, text));
		if (targetId === root.id) {
			root.followup(message);
			await this.confirmReceipt(targetId, message.id);
			return {
				messageId: message.id,
				type: "user/message"
			};
		}
		const messageId = await this.ctx.subagents.sendMessage(root, targetId, [{
			type: "text",
			text: "系统账本通知: "
		}, {
			type: "text",
			text: `${noticePrefix}${JSON.stringify({
				nodeId,
				peer,
				expected,
				text
			})}`
		}], { signal });
		await this.confirmReceipt(targetId, messageId);
		return {
			messageId,
			type: "agent-message"
		};
	}
	async deliverBusiness(root, targetId, content, signal) {
		if (targetId === root.id) {
			const message = createUserMessage({
				content,
				source: { kind: "user" }
			});
			root.send(message, "next-turn", true);
			await this.confirmReceipt(targetId, message.id);
			return message.id;
		}
		const messageId = await this.ctx.subagents.sendMessage(root, targetId, content, { signal });
		await this.confirmReceipt(targetId, messageId);
		return messageId;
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
		return await this.sendAfterCommit(exec, async (caller) => {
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
	}
	async delegate(exec, input) {
		return await this.sendAfterCommit(exec, async (caller) => {
			requireRole(caller, "commander");
			const workId = requireWork(caller.team, input.workId).workId;
			await this.validateParent(caller, workId, input.parentInteractionId);
			return {
				workId,
				kind: "delegate",
				delivery: input.delivery,
				targetSessionId: caller.team.members[input.target].childId,
				content: input.work,
				parentInteractionId: input.parentInteractionId
			};
		});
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
			await this.appendWithDebit(tx, caller.agent.session, record, record.targetSessionId);
			return {
				agent: caller.agent,
				rootId: caller.team.rootId,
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
		try {
			const messageId = await this.transport.send(value.agent, value.rootId, value.record, exec.signal);
			await this.recordDelivery(value.agent, value.rootId, value.record.interactionId, {
				deliveryState: "accepted",
				messageId
			});
		} catch (cause) {
			const failure = cause instanceof Error ? cause.message : String(cause);
			const unknown = cause instanceof TeamDeliveryReceiptError;
			await this.recordDelivery(value.agent, value.rootId, value.record.interactionId, {
				deliveryState: unknown ? "unknown" : "failed",
				error: failure
			});
			throw new TeamError(`Interaction ${value.record.interactionId}: ${failure}`, unknown ? "ARCH_DELIVERY_UNCONFIRMED" : "ARCH_DELIVERY_FAILED", { cause });
		}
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
				const carrier = this.build(caller, {
					workId: input.workId ?? request.requestId,
					targetSessionId: USER_PEER_KEY,
					kind: "ask",
					content: input.question,
					...input.parentInteractionId !== void 0 ? { parentInteractionId: input.parentInteractionId } : {}
				}, request.requestId, "recorded");
				const appended = this.append(state, carrier);
				return {
					...appended,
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
					}],
					balance: debit(appended.balance, USER_PEER_KEY)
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
					balance: credit(state.balance, USER_PEER_KEY),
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
		const { value } = await this.locked(exec, async (caller) => {
			requireRole(caller, "architect");
			requireWork(caller.team, workId);
			return caller.team;
		});
		await this.endWork(value, workId, "finished");
		return {
			accepted: true,
			workId
		};
	}
	async stop(exec, input) {
		const { value: { team, workIds } } = await this.locked(exec, async (caller) => {
			requireRole(caller, "architect");
			const active = (caller.team.root.works ?? []).filter((work) => work.endedAt === void 0);
			const workIds = input.workId === void 0 ? active.map((work) => work.workId) : [requireWork(caller.team, input.workId).workId];
			return {
				team: caller.team,
				workIds
			};
		});
		for (const workId of workIds) await this.endWork(team, workId, "stopped");
		return {
			accepted: true,
			workIds,
			reason: input.reason
		};
	}
	async endWork(team, workId, stopReason) {
		const memberIds = [team.rootId, ...Object.values(team.members).map((member) => member.childId)];
		await this.store.withTeamLock(team.rootId, async (tx) => {
			for (const id of memberIds) {
				if (!tx.read(SessionId(id))) continue;
				await tx.update(SessionId(id), (previous) => {
					const state = requiredState(previous);
					const listeners = state.listeners?.map((listener) => listener.workId === workId && listener.status === "active" ? {
						...listener,
						status: "cancelled",
						cancelledAt: Date.now()
					} : listener);
					if (state.role !== "architect") return {
						...state,
						revision: state.revision + 1,
						...listeners ? { listeners } : {}
					};
					return {
						...state,
						revision: state.revision + 1,
						...listeners ? { listeners } : {},
						works: state.works?.map((work) => work.workId === workId && work.endedAt === void 0 ? {
							...work,
							endedAt: Date.now(),
							stopReason
						} : work) ?? [],
						recoveries: state.recoveries?.filter((item) => item.workId !== workId) ?? []
					};
				});
			}
		});
		await this.recordUnsettledOnClose(team.rootId, workId, stopReason);
		for (const question of this.questions.values()) if (question.workId === workId) question.waiter.reject(new TeamError(`Team work ${workId} has ended`, "ARCH_WORK_ENDED"));
		for (const id of memberIds) {
			const agent = this.ctx.agents.get(SessionId(id));
			if (!agent) continue;
			for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
				const reference = readReference(message) ?? readRecovery(message);
				if (reference?.rootId === team.rootId && reference.workId === workId) agent.inbox.remove(message.id);
			}
		}
	}
	/**
	* J6: on work close, verify every node's cells are zero (§6.5.5). A non-zero
	* cell means the ledger invariant was broken. We do not silently zero it —
	* that would be a false settle — we log the exception so the debt survives
	* into the Supervisor's net-balance patrol.
	*
	* **DERIVED, not literal.** The spec's literal wording is "record the exception
	* and wake" (§6.5.5). This implementation records but does NOT wake, because the
	* wake channel is already owned by the net-balance patrol. The full reason
	* chain, so a later reader can revisit the choice:
	*
	* 1. The debt is not lost: the non-zero cell stays in the record, so the
	*    patrol's `selectDebts` selects the very same cell.
	* 2. That patrol calls `wakeDebt()` on it (`supervisor.ts:163-177`), so the
	*    debtor IS woken — the trigger merely moves from "work close" to "next
	*    patrol pass".
	* 3. Waking here as well would double-deliver: the two channels are different
	*    (`noticeLedger` from here vs. the patrol's own) and carry no shared
	*    dedupe key, so the same debt could produce two notices.
	* 4. J3 already splits detection from delivery (detect vs. the single wake
	*    channel), and this follows that split.
	*
	* ⚠️ **Precondition that delays the wake**: `wakeDebt` is gated on
	* `!isInLoop` (`supervisor.ts:170`). If the debtor is still in loop at the
	* moment the work closes, the patrol will not wake it on that pass — the wake
	* waits until the node stops. So "the debtor is still woken" holds, but not
	* necessarily immediately: it is deferred, not dropped.
	*/
	async recordUnsettledOnClose(rootId, workId, stopReason) {
		const state = this.store.read(rootId);
		if (state?.role !== "architect") return;
		const ids = [rootId, ...Object.values(state.team.members).map((member) => member.childId)];
		for (const id of ids) {
			const snapshot = this.store.read(SessionId(id));
			if (!snapshot) continue;
			const cells = unsettled(snapshot.balance);
			if (cells.length === 0) continue;
			this.ctx.logger.error(`arch-team ledger invariant broken on work ${workId} close (${stopReason}): Session ${id} has unsettled cells ${cells.map((cell) => `${cell.peer}:${cell.amount}`).join(", ")}; the debt is retained and will be reported to the debtor`);
		}
	}
	async stopArchivedWork(rootId) {
		const { stopped, memberIds } = await this.store.withTeamLock(rootId, async (tx) => {
			const state = tx.read(rootId);
			if (state?.role !== "architect") return {
				stopped: [],
				memberIds: [rootId]
			};
			const active = (state.works ?? []).filter((work) => work.endedAt === void 0);
			const memberIds = [rootId, ...Object.values(state.team.members).map((member) => SessionId(member.childId))];
			for (const id of memberIds) {
				if (!tx.read(id)) continue;
				await tx.update(id, (previous) => {
					const current = requiredState(previous);
					const listeners = current.listeners?.map((listener) => listener.status === "active" ? {
						...listener,
						status: "cancelled",
						cancelledAt: Date.now()
					} : listener);
					return {
						...current,
						revision: current.revision + 1,
						...listeners ? { listeners } : {}
					};
				});
			}
			if (active.length === 0) return {
				stopped: [],
				memberIds
			};
			await tx.update(rootId, (previous) => {
				const current = requiredState(previous);
				if (current.role !== "architect") throw new TeamError("Missing architect state", "ARCH_STATE_MISSING");
				return {
					...current,
					revision: current.revision + 1,
					works: current.works?.map((work) => work.endedAt === void 0 ? {
						...work,
						endedAt: Date.now(),
						stopReason: "archived"
					} : work) ?? [],
					recoveries: []
				};
			});
			return {
				stopped: active.map((work) => work.workId),
				memberIds
			};
		});
		for (const question of this.questions.values()) if (stopped.includes(question.workId)) question.waiter.reject(new TeamError("Team work stopped by archive", "ARCH_WORK_ENDED"));
		for (const id of memberIds) {
			const agent = this.ctx.agents.get(SessionId(id));
			if (!agent) continue;
			for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) if ((readReference(message) ?? readRecovery(message))?.rootId === rootId) agent.inbox.remove(message.id);
		}
		return stopped;
	}
	async ledgerSnapshot(tx, rootId) {
		const root = requiredState(tx.read(rootId));
		if (root.role !== "architect" || root.team.state !== "ready") return [root];
		return [root, ...Object.values(root.team.members).flatMap((member) => {
			const state = tx.read(SessionId(member.childId));
			return state ? [state] : [];
		})];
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
					status: this.ctx.agents.get(SessionId(member.childId))?.status ?? "inactive",
					live: this.ctx.agents.get(SessionId(member.childId)) !== void 0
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
		const rootId = this.teams.rootIdOf(agent);
		if (!messages.some((message) => readLedger(message) || readLedgerRelay(message) || readRecovery(relayAsRecovery(rootId, message)) || message.content.some((block) => block.type === "text" && (block.text.startsWith("arch-team/v1 ") || block.text.startsWith("arch-team/recovery/v2 ") || block.text.startsWith("arch-team/ledger/v1 "))) || message.source.kind === "subagent-settled")) return messages;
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
					const reference = readRecovery(relayAsRecovery(rootId, input));
					const notice = team.root.recoveries?.find((notice) => notice.recoveryId === reference?.recoveryId);
					if (notice) recoveryKeys.add(`${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`);
				}
			}
			for (const message of messages) {
				const source = message.source;
				if (source.kind === "subagent-settled" && Object.values(team.members).some((member) => member.childId === source.senderSessionId)) continue;
				const audit = readLedger(message) ?? readLedgerRelay(message);
				if (audit) {
					if (source.kind === "arch-team-ledger" && source.rootId !== rootId || source.kind === "agent-message" && source.senderSessionId !== rootId) throw new TeamError("Cross-team audit notice", "ARCH_BAD_REFERENCE");
					if (seenMessages.has(message.id)) continue;
					const target = (await this.ledgerSnapshot(tx, rootId)).find((item) => item.sessionId === audit.nodeId);
					if (!target) throw new TeamError(`Unknown ledger node ${audit.nodeId}`, "ARCH_BAD_REFERENCE");
					if ((target.balance?.[audit.peer] ?? 0) !== audit.expected) continue;
					if (!state.notifications?.some((item) => item.peer === audit.peer && item.expected === audit.expected && item.state === "delivered")) await tx.update(agent.session, (current) => {
						if (!current) throw new TeamError(`Missing state for ${agent.id}`, "ARCH_STATE_MISSING");
						return {
							...current,
							revision: current.revision + 1,
							notifications: current.notifications?.some((item) => item.peer === audit.peer && item.expected === audit.expected && item.state === "delivered") ? current.notifications : [...current.notifications ?? [], {
								notificationId: message.id,
								peer: audit.peer,
								expected: audit.expected,
								rootId,
								nodeId: audit.nodeId,
								text: audit.text,
								state: "pending",
								type: message.source.kind === "agent-message" ? "agent-message" : "user/message"
							}]
						};
					});
					accepted.push({
						...message,
						content: [{
							type: "text",
							text: [
								"系统账本审计请求（仅供核对状态，不是用户消息）",
								`节点: ${audit.nodeId}`,
								`对端: ${audit.peer}`,
								`账本格: ${audit.expected}`,
								"完成本次工作后，在你的消息末尾追加一行：",
								`LEDGER_AUDIT_COMPLETE node=${audit.nodeId} peer=${audit.peer} expected=${audit.expected}`,
								"",
								audit.text
							].join("\n")
						}]
					});
					continue;
				}
				const recovery = readRecovery(relayAsRecovery(rootId, message));
				if (recovery) {
					const notice = team.root.recoveries?.find((notice) => notice.recoveryId === recovery.recoveryId && notice.workId === recovery.workId);
					if (recovery.rootId !== rootId || notice?.targetSessionId !== agent.id || notice.messageId && notice.messageId !== message.id) throw new TeamError(`Invalid recovery notice ${recovery.recoveryId}`, "ARCH_BAD_REFERENCE");
					if (requireWork(team, notice.workId, false).endedAt !== void 0 || seenMessages.has(message.id)) continue;
					const original = await this.find(notice.ownerSessionId, notice.interactionId);
					const recoveryKey = `${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`;
					if (recoveryKeys.has(recoveryKey)) continue;
					if (notice.purpose === "deliver" && (state.received?.includes(original.interactionId) || waitResults.has(original.interactionId))) continue;
					if (messages.some((input) => readReference(input)?.interactionId === notice.interactionId)) continue;
					await tx.update(agent.session, () => ({
						...state,
						revision: state.revision + 1,
						notifications: (state.notifications ?? []).filter((item) => item.notificationId !== notice.recoveryId)
					}));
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
				const reference = readReference(message) ?? (source.kind === "agent-message" && message.content.length === 2 && message.content[1]?.type === "text" && message.content[1].text.startsWith("arch-team/v1 ") ? readReference({
					...message,
					content: [{
						type: "text",
						text: "Agent lead sent a message: "
					}, message.content[1]]
				}) : void 0);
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
	async consumeAdmitted(agent, records) {
		if (records.length === 0) return;
		const rootId = this.teams.rootIdOf(agent);
		await this.store.withTeamLock(rootId, (tx) => tx.update(agent.session, (current) => {
			const found = requiredState(current);
			let balance = found.balance;
			let received = found.received;
			let listeners = found.listeners;
			for (const record of records) {
				balance = credit(balance, record.senderSessionId);
				received = received?.includes(record.interactionId) ? received : [...received ?? [], record.interactionId];
				listeners = listeners?.map((listener) => listener.status === "active" && (listener.until === "user_request" ? listener.interactionId === record.replyToInteractionId : this.matches(listener, record, agent.id)) ? {
					...listener,
					status: "triggered",
					triggerReason: `Matched ${record.kind} ${record.interactionId}`,
					triggeredAt: Date.now(),
					...record.messageId === void 0 ? {} : { messageId: record.messageId }
				} : listener);
			}
			return {
				...found,
				revision: found.revision + 1,
				balance,
				received,
				listeners
			};
		}));
	}
	async observeInput(agent, message) {
		if (message.source.kind !== "agent-message" && message.source.kind !== "arch-team-recovery" && message.source.kind !== "arch-team-ledger") return;
		this.teams.rootIdOf(agent);
		const insertion = agent.session.snapshotEvents().flatMap((event) => event.type === "agent/inbox/spliced" ? event.data.inserted : []).find((input) => input.id === message.id);
		const reference = insertion && readReference(insertion);
		if (reference) {
			await this.observeReceipt(agent, SessionId(reference.rootId), reference.interactionId, reference.senderId);
			return;
		}
		const recovered = insertion && readRecovery(insertion);
		if (!recovered) {
			if (!insertion || !(readLedger(insertion) ?? readLedgerRelay(insertion))) return;
			return;
		}
		const root = await this.store.withTeamLock(recovered.rootId, () => this.teams.read(recovered.rootId));
		const notice = root?.role === "architect" ? root.recoveries?.find((notice) => notice.recoveryId === recovered.recoveryId) : void 0;
		if (!notice || notice.targetSessionId !== agent.id) return;
		const record = await this.store.withTeamLock(recovered.rootId, () => this.find(notice.ownerSessionId, notice.interactionId));
		if (record.targetSessionId === agent.id) {
			await this.observeReceipt(agent, recovered.rootId, record.interactionId, record.senderSessionId);
			await this.store.withTeamLock(recovered.rootId, (tx) => tx.update(SessionId(recovered.rootId), (current) => {
				if (!current || current.role !== "architect") throw new TeamError(`Missing architect state ${recovered.rootId}`, "ARCH_STATE_MISSING");
				return {
					...current,
					revision: current.revision + 1,
					recoveries: current.recoveries?.map((item) => item.recoveryId === notice.recoveryId ? {
						...item,
						handledAt: item.handledAt ?? Date.now()
					} : item)
				};
			}));
		}
	}
	async claimAudit(agent, nodeId, peer, expected) {
		const rootId = this.teams.rootIdOf(agent);
		await this.store.withTeamLock(rootId, (tx) => tx.update(agent.session, (current) => {
			if (!current) throw new TeamError(`Missing state for ${agent.id}`, "ARCH_STATE_MISSING");
			return {
				...current,
				revision: current.revision + 1,
				notifications: current.notifications?.map((item) => item.nodeId === nodeId && item.peer === peer && item.expected === expected ? {
					...item,
					state: "delivered"
				} : item) ?? []
			};
		}));
	}
	/** The handler lifts its placeholder event into this concrete Session. */
	async ledgerRows(agent) {
		const rootId = this.teams.rootIdOf(agent);
		return this.store.withTeamLock(rootId, async () => {
			const state = requiredState(this.store.read(agent.session));
			return {
				received: state.received ?? [],
				notifications: state.notifications ?? []
			};
		});
	}
	async acknowledgeAudit(agent) {
		const rootId = this.teams.rootIdOf(agent);
		await this.store.withTeamLock(rootId, async (tx) => {
			const state = requiredState(tx.read(agent.session));
			const pending = state.notifications ?? [];
			if (pending.length === 0) return;
			const latestTurn = this.ctx.agents.turnBoundaryOf(agent.session).lastTurn;
			const text = agent.session.snapshotEvents().flatMap((event) => event.type === "assistant/message" && event.data.turn === latestTurn ? [event.data.message.content] : []).flat().flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
			const claimed = new Set([...text.matchAll(/LEDGER_AUDIT_COMPLETE node=(\S+) peer=(\S+) expected=(-?\d+)/g)].map((match) => `${match[1]}|${match[2]}|${match[3]}`));
			const completed = pending.filter((item) => claimed.has(`${item.nodeId}|${item.peer}|${item.expected}`));
			if (completed.length === 0) return;
			const notifications = pending.filter((item) => !completed.includes(item));
			const recoveryIds = new Set(completed.map((item) => item.messageId ?? item.notificationId));
			await tx.update(agent.session, () => ({
				...state,
				revision: state.revision + 1,
				notifications,
				...state.role === "architect" ? { recoveries: state.recoveries?.map((item) => recoveryIds.has(item.recoveryId) ? {
					...item,
					handledAt: item.handledAt ?? Date.now()
				} : item) } : {}
			}));
		});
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
			const record = await this.find(senderId, id);
			await this.consumeAdmitted(agent, [record]);
		});
	}
	dispose() {
		for (const question of this.questions.values()) question.waiter.reject(new TeamError("Team plugin unloaded", "ARCH_STOPPED"));
		this.questions.clear();
	}
	hasQuestionWaiter(id) {
		return this.questions.has(id);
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
			if (draft.targetSessionId === caller.agent.id) throw new TeamError("A team interaction must have a different target", "ARCH_BAD_REFERENCE");
			const ended = caller.team.root.works?.some((work) => work.workId === draft.workId && work.endedAt !== void 0) === true;
			const record = this.build(caller, draft, id, ended ? "recorded" : "dispatching");
			await this.appendWithDebit(tx, caller.agent.session, record, draft.targetSessionId);
			return {
				record,
				team: caller.team,
				agent: caller.agent
			};
		});
		const { agent, team } = value;
		const record = value.record;
		if (record.deliveryState === "dispatching") {
			let messageId;
			try {
				if (requireWork(team, record.workId, false).endedAt !== void 0) {
					await this.recordDelivery(agent, team.rootId, record.interactionId, { deliveryState: "recorded" });
					return {
						workId: record.workId,
						interactionId: record.interactionId
					};
				}
				messageId = await this.transport.send(agent, team.rootId, record, exec.signal);
			} catch (cause) {
				const failure = cause instanceof Error ? cause.message : String(cause);
				const unknown = cause instanceof TeamDeliveryReceiptError;
				await this.recordDelivery(agent, team.rootId, record.interactionId, {
					deliveryState: unknown ? "unknown" : "failed",
					error: failure
				});
				throw new TeamError(`Work ${record.workId}, interaction ${record.interactionId}: ${failure}`, unknown ? "ARCH_DELIVERY_UNCONFIRMED" : "ARCH_DELIVERY_FAILED", { cause });
			}
			await this.recordDelivery(agent, team.rootId, record.interactionId, {
				deliveryState: "accepted",
				messageId
			});
		}
		return {
			workId: record.workId,
			interactionId: record.interactionId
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
	/**
	* Append one interaction AND apply its ledger effect in the same write
	* (§6.5.2 "same write" discipline). The sender is always the owning node, so a
	* send is a debit.
	*
	* R1 landing point. The invariant this upholds is:
	*
	*   every `append` is accompanied by a `debit` inside the SAME `tx.update`
	*   return object, so no path can append an interaction without accounting.
	*
	* This is deliberately NOT described as "the single choke point": `requestUser`
	* calls `append` directly rather than routing through here (see the
	* `requestUser` carrier block). That is still compliant — it inlines
	* `balance: debit(...)` into the same `tx.update` result — so the guarantee
	* holds by construction at both call sites rather than by there being only one
	* call site.
	*
	* Atomicity scope: the owner's interaction and debit land in one record write.
	* The receiver's credit and receipt are written separately when the receiver
	* admits the interaction into model input. A crash between those writes leaves
	* a visible debt, so the next patrol can report it instead of manufacturing a
	* false settle.
	*
	* @param tx - the open team transaction.
	* @param owner - the node the interaction is appended to (its `sessionId`).
	* @param record - the interaction being recorded.
	* @param peer - the counterparty cell to debit on the owner.
	*/
	async appendWithDebit(tx, owner, record, peer) {
		await tx.update(owner, (state) => {
			const appended = this.append(requiredState(state), record);
			return {
				...appended,
				balance: debit(appended.balance, peer)
			};
		});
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
		description: role === "architect" ? "与指挥官异步交接。发起新工作用 kind=work，省略 workId，由插件生成并返回。后续补充、追问或回复沿用返回的 workId。" : "向架构师异步提问、回复问题、报告交付或说明阻塞。沿用原 workId。",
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
		name: "team_stop",
		description: "当用户明确要求停止、取消或终止团队工作时，立即结束本次工作：写入终止状态、取消相关监听并停止推进。workId 省略时停止当前全部活动工作。返回被停止的 workIds 和 reason，调用后向用户确认已经停止的内容。",
		parameters: {
			workId: optionalText,
			reason: text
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
					workIds: {
						type: "array",
						required: true,
						items: { type: "string" }
					},
					reason: text
				}
			},
			render: (_args, value) => json(value)
		},
		execute: (args, exec) => interactions.stop(exec, args)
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
		description: "给一个固定专业成员分派一片交付。delivery 写明这次要交的东西：document 是文档交付，code 是代码与单元测试交付，review 是功能测试与审查交付。正文写明目标、范围、依据和约束。",
		parameters: {
			workId: text,
			target: {
				...text,
				enum: specialistRoles
			},
			delivery: {
				...text,
				enum: deliveryKinds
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
		description: role === "explorer" ? "按原分派 interactionId 向指挥官同步提问，或提交本次文档交付的完成或失败。" : role === "executor" ? "按原分派 interactionId 向指挥官同步提问，或提交本次代码与单元测试交付的完成或失败。" : "按原分派 interactionId 向指挥官同步提问，或提交本次功能测试与审查交付的完成或失败。",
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
		description: role === "executor" ? "运行本次代码和单元测试交付的构建检查或单元测试命令，返回退出码和输出。命令验证的是你本次交付的代码与单测。" : "运行本次功能测试交付的功能测试命令，返回退出码和输出。命令验证的是你本次交付的功能测试与审查结论。",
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
				if (await this.stopIfArchived(id)) continue;
				await this.inspect(id);
			} catch (error) {
				if (!signal.aborted) this.ctx.logger.error(error);
			}
		}
	}
	async stopIfArchived(rootId) {
		const archived = this.ctx.get("workspaceRegistry")?.archivedSessionIds;
		if (!archived || archived.length === 0) return false;
		const state = this.store.read(rootId);
		if (state?.role !== "architect") return false;
		if (![rootId, ...Object.values(state.team.members).map((member) => SessionId(member.childId))].some((id) => archived.includes(id))) return false;
		const stopped = await this.interactions.stopArchivedWork(rootId);
		this.roots.delete(rootId);
		this.ctx.logger.info(`Arch-team stopped ${stopped.length} work(s) under archived Session ${rootId}`);
		return true;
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
	"sessionProjections",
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
	const selectedPresets = /* @__PURE__ */ new WeakMap();
	const observedPresets = /* @__PURE__ */ new WeakMap();
	let presetProjection;
	function updateObservedPreset(agent) {
		const value = presetProjection.stateOf(agent.session);
		observedPresets.set(agent, value);
		return value;
	}
	function declaredPreset(agent, composed = ctx.agentPresets.composedPreset(agent.ctx)) {
		return selectedPresets.get(agent) ?? observedPresets.get(agent) ?? updateObservedPreset(agent) ?? composed;
	}
	async function alignComposition(agent) {
		const declared = declaredPreset(agent);
		const composed = ctx.agentPresets.composedPreset(agent.ctx);
		if (declared !== null && declared !== void 0 && declared !== composed) await ctx.agentPresets.recompose(agent.ctx, declared);
		return declared ?? composed ?? null;
	}
	function configure(agent) {
		const role = roleForPreset(declaredPreset(agent));
		if (role && disposers.has(agent)) return role;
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
	function assertConfigured(agent, role) {
		if (!disposers.has(agent) || agent.ctx.tools.get("team_status", agent) === void 0) throw new Error(`Session ${agent.id}: ${role} role tools are not installed in its Agent scope`);
	}
	ctx.on("agent/created", async ({ agent }) => {
		const role = configure(agent);
		if (role) assertConfigured(agent, role);
		if (role && role !== "architect") await team.bindCreatedMember(agent, role);
	});
	ctx.on("agent/disposed", ({ agent }) => {
		disposers.get(agent)?.();
		disposers.delete(agent);
	});
	ctx.on("agent-preset/selected", (sessionId, preset) => {
		const agent = ctx.agents.get(sessionId);
		if (!agent) return;
		selectedPresets.set(agent, preset);
		observedPresets.set(agent, preset);
		configure(agent);
	});
	ctx.on("agent/status", ({ agent, status }) => {
		if (status === "idle" && disposers.has(agent)) supervisor.onIdle();
	});
	ctx.on("agent/pre-step", async ({ agent, messages, step }, next) => {
		if (step === 1 && team.isInitializingMember(agent.id)) {
			const inputs = messages.filter((message) => String(message.source.kind) !== "working-directory");
			const message = inputs[0];
			const block = message?.content[0];
			if (inputs.length === 1 && message?.source.kind === "user" && message.content.length === 1 && block?.type === "text" && block.text === "成员会话已就绪。指挥官会通过分派把工作交给你；收到分派之前，你保持待命。") return {
				kind: "enter",
				messages: []
			};
		}
		return next();
	}, { prepend: true });
	ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
		const firstTurn = ctx.agents.turnBoundaryOf(agent.session).lastTurn === 0;
		if (firstTurn) await alignComposition(agent);
		const role = configure(agent);
		if (messages.length > 0) ctx.logger.info(`arch-team pre-step: Session ${agent.id}, declared=${String(declaredPreset(agent))}, composed=${String(ctx.agentPresets.composedPreset(agent.ctx))}, role=${String(role)}, installed=${String(disposers.has(agent))}, tools=${ctx.tools.definitions(agent).map((tool) => tool.name).filter((name) => name.startsWith("team_")).join(",")}`);
		if (role) assertConfigured(agent, role);
		if (role) {
			const modelSelection = agent.model.current();
			if (modelSelection === void 0) throw new Error(`Session ${agent.id}: role ${role} has no model selection`);
			const resolved = await ctx.tools.resolve({
				agent,
				modelSelection,
				signal
			});
			const toolSetNames = [...resolved.view(agent).keys()];
			resolved.dispose();
			if (!toolSetNames.includes("team_status")) throw new Error(`Session ${agent.id}: role ${role} is installed but the step tool set is missing team_status (${toolSetNames.join(", ") || "empty"})`);
		}
		const composed = ctx.agentPresets.composedPreset(agent.ctx);
		if (firstTurn && composed !== null && composed !== void 0 && composed !== declaredPreset(agent)) throw new Error(`Session ${agent.id}: declared preset ${String(declaredPreset(agent))} is not composed (${composed})`);
		const hasUserInput = messages.some((message) => message.content.some((block) => block.type === "text" && !block.text.startsWith("<system-reminder>")));
		if (role === "architect" && hasUserInput) {
			await team.installArchitect(agent, signal);
			await team.ensureTeam(agent, signal);
			supervisor.track(agent.id);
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
	const { agentPresetProjectionDefinition } = await import("@deepseek-ai/dsh-agent-preset-registry");
	presetProjection = await ctx.sessionProjections.register(agentPresetProjectionDefinition);
	for (const agent of ctx.agents.list()) configure(agent);
	supervisor.start();
	ctx.logger.info("archTeam storage domain opened");
}
export { apply, inject, name };
