# dsh-arch-team 开发计划

> 设计随实现演进。本计划按当前设计安排交付与验收。阶段顺序和接入细节可以根据实测调整，发现偏差时先核对概念与设计，再更新受影响的计划。

用户在 DSH 中打开一个正常的架构师会话。首句触发固定成员初始化，架构师按需要与指挥官协作，指挥官组织探索、执行和审查。插件负责交互归属、等待监听器、一次触发唤醒和结束记录，业务判断由对应 Agent 作出。 [概念文档](./cognition.md) · [设计文档](./design.md)

## 开工入口

以本地 `deepseek-harness` 作为开发和测试参考。插件已经采用 DSH 的独立 `storage-domain` 保存团队快照，宿主只需要提供该领域服务和后端。阶段 1、2 交付首句建队和架构师与指挥官双向交接。阶段 3 先用探索者验证分派和问答，阶段 4 补齐等待监听器、用户等待和 Supervisor，阶段 5 将同一条交互路径接到其他专业成员。

本文给出首版实现的文件、字段、工具名和测试切点。具体接口以本地宿主的探针结果校准。成员物理挂载、待答呈现、冷恢复通知和专业工具范围各有对应的实测决策。每个决定落到相应的实现文件与验收用例。

### 当前可用的 DSH 接口

- 通过 `package.json` 的 `dsh.bundle.patch` 声明 `cordis.patch.yml`。外部插件通过 `dsh plugin --profile <profile> add .` 安装。构建产物包括宿主入口和声明文件，Cordis 及使用的 DSH 服务包列为 peer 依赖，开发验证使用对应宿主版本。 [本地插件发布说明](../../deepseek-harness/docs/user/develop/basic/publish.md)
- 用 `@deepseek-ai/dsh-agent-preset` 声明角色 preset，并从 `ctx.agentPresets.presetForSession(session)` 读取持久选择。团队根 Session 用 `ctx.agentTeams.setEnabled(root, true, signal)` 启用 Team。角色工具在 Agent scope 注册，`agent.ctx.tools.restrict({ allow: [] })` 可屏蔽该 scope 的全局工具，同时保留局部注册。 [Preset Registry](../../deepseek-harness/packages/preset/agent-preset-registry/src/index.ts) · [Team 服务](../../deepseek-harness/packages/team/agent-team/src/index.ts) · [工具注册](../../deepseek-harness/packages/core/tools/src/index.ts)
- `ctx.subagents.startActivation` 创建可续接成员，`listDescendants(rootSessionId, signal)` 查已有成员。成员间用 `sendMessage(sender, targetSessionId, content, { signal })`，调用方是当前进程中真实的 Agent 实例。`messageId` 只对应收件箱接受。证据源是 `agent-message.senderSessionId`，工作归属由插件交互记录提供。冷恢复子 Session 要有活动的所属根。 [Subagent 接口](../../deepseek-harness/packages/subagent/subagent/src/index.ts) · [投递实现](../../deepseek-harness/packages/subagent/subagent/src/manager.ts) · [成员来源](../../deepseek-harness/packages/subagent/subagent/src/continuation-messages.ts)
- `agent/created` 在首条排队输入开始处理前执行，适合装角色能力。`agent/pre-step` 可按已领取的输入判定首句或替换将进入模型的消息。该 hook 在工具解析与系统提示组装之后运行，首轮需要的工具和角色提示应在阶段 1 提前装好。`execution.concludeTurn()` 标记成功工具结果为 turn 结束点。已进入 `next-step` 的输入仍会被处理，等待期间主动恢复原调用时要验证实际 turn 边界。 [Agent Hooks](../../deepseek-harness/packages/core/agent/src/runtime-types.ts) · [Loop 实现](../../deepseek-harness/packages/core/agent-loop/src/agent.ts) · [工具上下文](../../deepseek-harness/packages/core/tools/src/contracts.ts)
- `ctx.storageDomain.open(archTeamDomainSpec)` 打开插件自己的 `arch_team` 领域。领域的 `sessions` 表按 `sessionId` 保存完整团队快照，写入完成后才返回。`ctx.sessionQuery.observeSession()` 读取 DSH 原生 Session 事件和投影。根冷恢复由 `ctx.agents.resume()` 取得原 Session 的写者，由调用者通过 `setup` 装配原 preset 和模型选择。子 Session 沿 Subagent 的续接链路恢复。 [存储领域](../../deepseek-harness/packages/storage/storage-domain/README.zh.md) · [Session 落盘](../../deepseek-harness/packages/core/session/src/index.ts) · [存储接口](../../deepseek-harness/packages/session/session-persistence/src/index.ts) · [会话查询](../../deepseek-harness/packages/session-query/session-query/src/index.ts) · [正常会话的恢复装配](../../deepseek-harness/packages/api/session-controller/src/agent.ts)

### 独立状态存储

团队快照由 `src/state/schema.ts` 的 `archTeamDomainSpec` 声明，并由 `src/state/store.ts` 打开 `arch_team` 领域。`sessions` 表以 `sessionId` 为键保存完整快照，采用 `per-record` 布局。`withTeamLock` 负责同一根团队内的串行更新，领域写入负责后端持久化和全局写入顺序。插件关闭时释放领域句柄，重新启动时从领域表发现活动架构师团队。

Session persistence 和 `sessionQuery` 继续用于读取 DSH 原生会话事实，例如收件箱、实际入模、工具结果、停止原因和 Agent preset。它们不再保存或重建插件团队快照。插件不要求宿主提供 `Session.appendExtensionEvent`，也不修改 DSH 宿主源码。

## 文件与职责

下列路径是本计划采用的首版布局。模块职责按表述落地，文件可随实现合并。

| 路径 | 首版职责 |
| --- | --- |
| `package.json`、`cordis.patch.yml`、`tsconfig.json`、`tsdown.config.ts` | ESM 宿主插件包、构建脚本、角色 preset 和宿主服务依赖。 |
| `src/index.ts` | 装配 store、团队、交互和 Supervisor，按依赖顺序注册 hooks，释放订阅、定时器和插件持有的 Agent handle。 |
| `src/roles.ts` | 固定角色、preset、系统提示和每个 Agent scope 的工具安装。 |
| `src/team.ts` | `ensureTeam`、`loadTeam`、`resolveCaller`。首句建队、目录与 preset 对照、固定角色到真实 Session 的解析。 |
| `src/state/schema.ts` | 声明 `arch_team` 存储域、`sessions` 表和快照 schema。 |
| `src/state/store.ts` | `withTeamLock`、`readStored`。统一领域读取、锁内更新和领域句柄生命周期。 |
| `src/transport.ts` | `dispatch`、`observeInput`、`wake`。发送稳定输入引用、核对实际入模、恢复原 Session 和执行投递准入。 |
| `src/interaction.ts` | `handoff`、`delegate`、`memberReport`、`memberReply`、`finish`。确定来源、目的与关联记录，持久保存报告和答复。 |
| `src/state/schema.ts`、`src/waiting.ts` | listener 记录、`wait_for` 登记、事件触发、一次唤醒、取消与消费。 |
| `src/user-requests.ts` | `requestUser`、`recordUserReply`。在根 Session 记录问题、呈现和答复归属。 |
| `src/supervisor.ts` | 检查活动工作的 listener，触发到期条件；停止且无 active listener 时提醒补齐唤醒路径。 |
| `src/tools.ts` | DSH 工具 schema、输入校验、调用方解析、服务绑定与结果呈现。 |
| `tests/` | 按阶段组织纯逻辑测试、DSH 集成测试和小范围可实测场景。 |

`src/tools.ts` 从 `execution.agent` 取得调用者，并读取 `execution.callId` 和 `execution.signal`。`execution.agent` 缺失时抛出调用身份错误。`team.ts` 从真实 Agent 和成员目录解析 `rootSessionId`、角色及 Session 身份。`interaction.ts` 接受解析后的调用上下文和业务参数，校验工作和交互引用。`transport.ts` 接受真实 Agent、已解析的物理目标及已持久的交互引用。测试可以按这三个边界分别注入身份、存储和传输夹具。

## 持久记录

每个参与 Session 在 `arch_team/sessions/<sessionId>` 保存自己的版本化快照。快照有 `schemaVersion: 1`、本 Session 单调递增的 `revision`、`rootSessionId`、`sessionId`、`role` 和按下表分组的记录。所有标识在持久或工具边界用非空字符串表示，解析 DSH Session 和工具身份时采用宿主类型。

| 记录 | 首版字段和归属 |
| --- | --- |
| 团队初始化 | 根 Session 先为每个固定角色登记计划使用的 `childId`，再记录宿主返回的初始 `messageId`、失败或就绪事实。核验目录的 `parentId`、子 Session 和持久 preset。成员快照绑定自身会话和根。 |
| 工作 | 根 Session 保存 `workId`、`startedAt` 和可选 `endedAt`、`endedBySessionId`。结束时间缺省表示活动工作。 |
| 交互 | 发起 Session 保存 `interactionId`、`workId`、四个 `direction` 之一、`kind`、`senderSessionId`、`targetSessionId`、`content`、`createdAt`、`initiatorToolCallId`。`parentInteractionId` 引用上游或原分派，`replyToInteractionId` 引用原问题。 |
| 交付或答复 | 提交者 Session 保存报告或答复自身的 `interactionId`、`workId`、关联问题或分派、`kind`、`content` 和 `createdAt`。`resultBoundarySeq` 来自首次写入该事实的信封。原分派或问题对照结果身份、所属 Session 与该事件序号引用结果。 |
| 投递与接回 | 交互所属 Session 保存 `deliveryState`、`attemptId`、原生 `messageId`、`sourceKind` 及错误。目标 `user/message` 的 `seq` 和 `turn` 作为入模边界保存或重建。结果接回另存接收方、事实引用和时间。 |
| 等待监听器 | 等待者 Session 保存 `listenerId`、`workId`、`interactionId`、`until`、`registeredTurn`、`registeredAfter`、`status`，另存触发原因、触发时间、`messageId`、消费时间与取消时间。 |
| 成员原调用 | 成员 Session 保存问题 `interactionId`、原分派、`toolCallId`、`turn`、`createdAt`，另存答复引用、已接回或中断及冷恢复事实。进程内 waiter 对应一个实际工具执行。 |
| 用户请求 | 根 Session 保存 `requestId`、`question`、可选 `workId` 与上游问题、`pending` / `answered` / `cancelled`、创建和更新时间。答复保存原用户消息引用与回答正文。 |
| 唤醒记录 | 每次 listener 触发保存 `listenerId`、目标 Session、触发原因、目标 `messageId` 与消费边界。`triggered` listener 不再产生第二次唤醒。 |

`store.withTeamLock(rootId, async (tx) => ...)` 提供按根串行的读取与提交。`tx.update(session, change)` 从最新快照计算下一版、校验并通过领域表持久写入，领域写入完成后才返回。Session persistence 和 `sessionQuery` 负责读取 DSH 原生会话事实。跨 Session 的两次提交通过原身份对账，已提交报告引用可以从插件状态和 Session 事实共同确认。调用 DSH 生命周期操作、等待模型或工具答复前先释放状态锁。`session/event` 回调收集观察并异步提交下一次更新。

实时读使用领域内存状态，冷启动时由领域后端加载并按 schema 校验所有记录。校验快照版本、连续 revision、唯一键和跨 Session 归属。新的初始化以首次用户输入和真实目录为依据。已记录成员或工作对应的快照缺失时，返回对应 Session 和记录身份的错误。把只读重放与实际写者分开，活 Session 始终由同一个 DSH Agent owner 持有。

跨 Session 写入以提交方的报告或答复为准。若进程在报告落盘后、原分派接收引用落盘前结束，启动时按 `workId` 和原分派或问题引用重建接收索引。先核对接收方日志中的接回证据，再决定补记接回还是发出待接续结果。相同原问题或分派已持久化对应结果时，后续调用按已有交付或答复校验。根 Session 上的结束事实优先决定该结果是否还参与推进。

### 进度语义

- `deliveryState` 描述原生投递。`awaitingDispatch` 表示请求已保存，`dispatching` 表示尝试已登记，`accepted` 表示持久回执，`claimed` 表示同一 `messageId` 已写入目标 turn 的 `user/message`。`failed` 保存确定失败，`unknown` 保存调用结果未能核实的情况。收到越过中间状态的确切目标日志时，补写已有事实。验证模型实际收到哪些消息时读取请求快照或测试模型的输入。
- `result_ready` 表示明确答复、报告或明确交互错误已经持久。`resumed` 以接收方的结果输入或成员 `tool/result` 边界确认。Agent idle、activation 自然结算和原生回执分别保存，留给接收方一起参考。
- 写入后读回失败时抛出持久化未确认，保留原引用。已开始投递但缺回执时，从原目标日志查输入引用、真实来源和实际消息身份。无法核实则记录 `unknown` 并把错误关联到原交互，供对应 Agent 判断。
- `team_finish` 由架构师对指定活动工作提交。根上的持久结束决定生效后，该工作在投递、入模及巡检中成为历史。成员停止原因和明确交付各自保留。

## 角色工具与参数

表中名称和字段是首版编码约定。使用 DSH `defineTool`，每个参数 schema 用一个普通对象和字段枚举。跨字段关系在 handler 校验。标识和正文均须非空，`target` 从确定的角色枚举选择。工具执行返回结构化 JSON，每个定义同时配置 `output.schema` 与 `output.render`，分别验证成功回执与生成模型可读结果。底层 `messageId`、dispatch 证据和运行 handle 用于内部关联。 [工具定义契约](../../deepseek-harness/packages/core/tools/src/contracts.ts)

| 工具与角色 | 输入 | 成功结果 |
| --- | --- | --- |
| `team_handoff`，架构师与指挥官 | `kind`、`content`、`workId?`、`replyToInteractionId?` | `{ workId, interactionId }`。 |
| `delegate`，指挥官 | `workId`、`target`、`delivery: document / code / review`、`work`（目标、范围、依据与约束的正文）、`parentInteractionId?` | `{ workId, interactionId }`。 |
| `wait_for`，架构师与指挥官 | `workId`、`interactionId`、`until: handoff / reply / member_outcome` | `{ state: ready, interactionId, outcome }`，或 `{ state: waiting, waitId }` 并结束 turn。`outcome` 含所匹配事实的身份、类型和正文。 |
| `member_report`，专业成员 | 原分派 `interactionId`、`kind: question / result / failure`、`content` | 问答 `{ questionInteractionId, content }`，交付或失败 `{ accepted: true, reportInteractionId }`。 |
| `member_reply`，指挥官 | 问题 `interactionId`、`content` | `{ accepted: true, interactionId }`，其中 `interactionId` 为答复记录身份。 |
| `wait_for_user`，架构师 | `question`、`workId?`、`parentInteractionId?` | `{ state: waiting_user, requestId }` 并结束 turn。 |
| `record_user_reply`，架构师 | `requestId`、`answer`，`userMessageId?` 用于显式选定原用户输入 | `{ requestId, state: answered }`。 |
| `team_finish`，架构师 | `workId` | `{ accepted: true, workId }`。 |
| `team_status`，团队 Agent | `workId?` | `works`、`interactions`、`userRequests`、`members`、`pending`。按角色与工作范围返回运行事实和可接回的明确报告。 |

- 首次 `work` 由架构师调用并生成 `workId`。`supplement`、`ask`、`reply`、`report` 和 `blocked` 引用已有活动工作。`supplement` 属于架构师，`report` 与 `blocked` 属于指挥官。双方都可发 `ask` 或 `reply`，`reply` 以 `replyToInteractionId` 引用同一工作中对方发起的待答 `ask`。
- `target` 为 `explorer`、`executor` 或 `reviewer`。上游引用存在时校验同一团队与同一工作。成员报告前确认原分派的目标就是调用者。`member_reply` 校验自身为该问题的接收指挥官、问题待答及其分派有效。
- `member_outcome` 绑定指挥官发出的原分派，匹配该分派的交付、明确失败或确定的交互错误。`reply` 绑定调用方发出的具体问题。`handoff` 绑定同 `workId`、同一对方及当前交接边界之后的交接。登记时持久保存匹配范围和已处理边界，并检查边界后的已有事实。普通用户消息走架构师对话，问题答复由 `requestId` 匹配。
- `team_status` 在架构师和指挥官 scope 提供本团队运行索引，成员只看到自己参与的工作、分派、问答和相关交付。条目给出角色、Session 身份、对应工作和交互、运行或等待状态、结果、错误。正文范围限于已授权的交互数据，诊断引用由服务生成。
- 失败走 DSH 工具错误。用稳定原因标识区分调用身份、角色、工作已结束、引用错误、重复答复或交付、投递失败、投递结果未知和持久化未确认。可定位的错误附 `workId`、`interactionId` 或 `requestId`，内部记录保留宿主错误原因。

## 编码流程

### 首句建队

1. `src/index.ts` 等待投影注册后挂载 hook。`roles.ts` 随 preset 组合安装角色提示和工具。`agent/created` 核对 preset 绑定，固定成员身份的确认放在父目录登记之后。新子 Agent 的 `agent/created` 发生在 `startActivation` 写入父目录之前。架构师工具在首步按 preset 启用，工具执行时再校验团队已就绪，因为 `ensureTeam` 在工具解析之后的 `agent/pre-step` 运行。 [Preset 切换](../../deepseek-harness/packages/preset/agent-preset-registry/src/index.ts) · [成员创建顺序](../../deepseek-harness/packages/subagent/subagent/src/manager.ts)
2. 架构师根首次收到真实用户输入，`ensureTeam` 按 `root.id` 合并并发初始化。通过 `ctx.agentTeams.setEnabled(root, true, signal)` 保存 Team 模式，写入根初始化事实。根先读取目录，逐个核对固定名称、所属根、可续接 Session 和持久 preset。首次实测候选是四个成员都挂在架构师根下。插件仍让专业成员只和指挥官交互。
3. 对需要创建的角色，先持久登记 `childId`，再调用 `startActivation({ provider: 'spawn', childId, name, label, agentPreset, parent, delivery: 'caller', prompt, signal })`。`label` 使用角色名称，`prompt` 内容是就绪说明。把 activation 的 `result` 与异常接到插件观察。按返回的 `childId`、`messageId` 核对父目录和子 Session 落盘。用阶段 1 测试确定就绪以初始输入持久接收还是就绪 turn 停止为边界。 [Activation 参数](../../deepseek-harness/packages/subagent/subagent/src/types.ts)
4. 四个核心成员就绪后，将原用户输入交回 `pre-step` 的后续处理。根持有唯一用户意图。初始化的 prompt 和收尾由成员父子目录与创建记录解释。`workId` 在架构师主动调用 `team_handoff(kind=work)` 时独立生成。
5. 再次初始化时按已登记的 `childId` 核对目录及 `sessionPersistence.stat`。目录和子 Session 已成立则确认同一个成员。二者均缺时沿已登记身份创建。仅存在一侧、名称或 preset 有冲突时显式报出原角色、子 Session id 和缺失的事实。重新打开已就绪的根时复用原 `sessionId`，重建角色索引。 [成员目录字段](../../deepseek-harness/packages/subagent/subagent/src/list-children.ts)

### 正常投递与接收

1. `interaction.ts` 在团队锁内保存已校验的工作、来源、目标、正文和交互。`transport.dispatch` 将原生尝试记为 `dispatching` 后释放锁，调用 `ctx.subagents.sendMessage(callingAgent, targetId, blocks, { signal })`。返回时将 `messageId` 写回同一尝试。当前工具成功即表示已保存交互且原生接受事实已确认。跨 turn 的等待由 `wait_for` 创建独立 listener；工具只登记 listener，不再把“未看到 result”解释为恢复理由。
2. 首版传输内容用结构化文本引用，包含版本、根和 `workId`、`interactionId`、本次投递尝试身份。目标 `pre-step` 先按源和引用选出插件输入，再从发送方持久记录取正文。校验收件 Session、工作仍活动、尝试存在且 `agent-message.senderSessionId` 对应真实发送方。`dispatching` 且收据稍后写入时，依据已登记的尝试和真实目标输入可准入，后续观察补齐证据。
3. 在 `pre-step` 的 `enter` 决策中替换对应消息内容，保留原 `message.id`、来源及宿主附加输入。用工作和交互引用呈现正文。`agent/inbox/claimed` 作为实时线索。持久确认取 `agent/inbox/spliced` 的精确消息和同 ID 的 `user/message` 所属 `turn/start`。输入因中断只有移除而未形成 `user/message` 时，保留领取和未入模差异，由恢复检查原交互。
4. 一个 step 可能处理多条输入。按 `interactionId` 与投递用途识别已确认输入，相同交互的重复入队记录归档为重送证据。混合批次保留其他活动工作和普通用户输入。旧交互进入恢复检查时先查持久输入边界，再决定是否需要恢复提醒。
5. 原发送方退出后的继续推进使用 listener 触发通知。通知带 `listenerId`、原交互引用、触发原因和当前输入边界；工作内容和原始发起方仍从已持久的交互解释。阶段 0 验证根使用带插件来源的 `followup`，以及活动根通过原生路由进入冷成员时的来源校验。已接受但收据未知的原投递用对应日志对账。通知只要求处理一次已触发 listener，不自行重发原交办。

### 第 1、2 类双向交接

1. **第 1 类**由架构师调用 `team_handoff`，目标从团队目录解析为指挥官。首次 `kind=work` 将工作和首条交接一起写入根快照。后续 `supplement`、`ask` 或 `reply` 沿原 `workId` 增加交接记录，每条记录有新 `interactionId`。指挥官从正常收件箱接收，在自己的 loop 处理。架构师可以继续对话，或调用 `wait_for(handoff)` 登记 listener 后结束 turn。
2. **第 2 类**由指挥官主动发送 `ask`、`reply`、`report` 或 `blocked`。写入指挥官 Session，再送往原架构师。架构师空闲时被唤醒，运行时接入正常 step。提交 `report` 时保留报告事实。接回之后由架构师判断继续组织、询问用户或结束工作。
3. 两个方向的 `ask` 均产生独立问题身份。`reply` 引用对方的 `ask`，做一对一配对并形成新的交接。`wait_for(reply)` 创建的 listener 只由这一事实触发。`wait_for(handoff)` 按同一 `workId`、对方 Session 和当前交接边界匹配。该交接可以是对方主动开启的后续输入。listener 的触发只产生一次接续，状态转为 `triggered`；工作保持活动直到架构师显式结束。
4. 同一架构师或指挥官 Session 可能处理多项工作。向目标呈现本次的 `workId` 和关联问题，依据各交互选择 listener。交错输入与答复可用两项独立工作、一个指挥官 Session 的测试复现。

### 第 3 类分派与第 4 类成员问答

1. **第 3 类**由指挥官调用 `delegate`。将 `target` 解析为固定成员 Session，保存本片输入及原 `workId`，按正常投递发给成员后返回分派身份。指挥官可继续安排工作，准备暂停时按本片登记 `wait_for(member_outcome)`。
2. **第 4 类提问**由成员调用 `member_report(question)`。生成独立的问题身份 `Q`，引用原分派 `D`，记住成员原 `toolCallId`。先为 `Q` 注册进程内 waiter，再持久保存问题及调用边界。释放团队锁后发送 `Q`，成员工具调用同步等待明确答复。投递、持久化错误与中止均注销内存 waiter，并按已确认事实保存错误或中断原因。
3. 指挥官若正在等待 `D`，`Q` 可以唤醒它。`Q` 成为指挥官的一条具体输入，`D` 的结果等待仍有效。指挥官可立即回答，也可用第 2 类向架构师询问。`member_reply(Q)` 先持久保存答复与原问题引用，再在锁外兑现对应 waiter。用原 `toolCallId` 的成功结果确认接回。若宿主最终写了中断或工具错误，保留答复并走原问题的恢复流程。
4. **第 4 类报告**由成员提交 `member_report(result | failure)`。保存引用 `D` 的显式报告和报告边界，按 `D` 接回指挥官。成员之后停止时另记 `turn/end` 或 activation 的原因。指挥官结合明确报告和停止事实作下一步判断。成员先停止且交付为空时，Supervisor 按 `D` 的 listener 判断是合法休眠还是缺少唤醒路径。
5. `member_outcome` listener 只由引用 `D` 的显式 result/failure 触发。目标 turn 自然结束、assistant 输出、subagent settlement 或 idle 都不会触发它。目标没有提交显式结果就结束且 listener 仍 active 时，它是“等待中的分派”；Supervisor 不把原分派再投递一次。需要恢复成员 work 时由显式策略或用户动作发起，并在原 listener 上记录一次唤醒。

### 等待与结果到达的顺序

1. `wait_for` 在团队锁内校验调用者、工作、交互和等待类型，查找同一等待的现有 listener。已有一个 `active` listener 时复用它，不创建第二条。需要登记时写入唯一 `listenerId`、`registeredTurn`、`registeredAfter` 与 `status: active`，领域写入完成后调用 `execution.concludeTurn()`，工具返回 listener 回执。
2. 结果、交接、答复或显式成员报告到达时，在同一根团队锁内查找匹配的 `active` listener，把它改为 `triggered`，记录 `triggerReason`、`triggeredAt` 和目标 `messageId`。已经是 `triggered` 或 `cancelled` 的 listener 不再产生新的触发。
3. listener 登记与触发使用同一团队锁。结果先到时创建 listener 即完成触发；listener 先到时等后续结果触发。两种顺序最终都只形成一条 `triggered` listener 和一次唤醒。
4. listener 触发后，`resumeReady` 按 `listenerId` 登记一次唤醒。原结果已经进入目标 Agent loop 时，以原 `user/message` 为消费证据；需要续接时投递带 listener 引用的恢复输入，以目标消息 claim 和 `user/message` 为消费证据，完成 `consumedAt`。重读同一触发事实不能再投递第二条输入。
5. `concludeTurn()` 是宿主成功工具结果上的标记。原 turn 若仍消费已在 `next-step` 的普通交接或成员问题，记录相应输入边界。`wait_for` 返回事实时，准入层按 listener 引用识别随后到达的同一消息，不重复投递。第 3 类显式报告只按原分派 listener 接回一次，第 4 类同步答复以原 `toolCallId` 为准。

### 用户答复

1. 需要用户信息时，指挥官用第 2 类提出具体问题。架构师决定怎么问。`wait_for_user` 将问题、对应 `workId` 和指挥官原问题写到根 Session，确认后结束 turn。问题呈现在正常会话中。阶段 4 比较架构师发问消息与插件工具呈现在客户端重连时的可见性，确定与持久记录一致的入口。
2. 用户继续发普通消息时，架构师判断语义。确认是回答时用 `record_user_reply` 将答复绑定待答 `requestId`，记录实际用户输入身份。显式回复入口沿同一接口提交具体 `requestId` 和根 Session。两条路径共用校验，按根会话核对实际用户来源和待答状态。普通用户消息仍可开启独立工作。
3. 架构师用第 1 类 `reply` 引用指挥官原问题传回用户信息。指挥官再通过独立的 `member_reply(Q)` 回答成员。`requestId`、指挥官发给架构师的问题、成员发给指挥官的 `Q` 和原分派 `D` 各有自己的身份与引用链。

### 生命周期检查与冷恢复

1. `supervisor.ts` 在插件启动后恢复架构师根和对应成员目录。先从 live Agent、Session 列表及持久 preset 识别候选根，再读取根快照和固定成员的已确认投影。由活动 `workId` 重建索引。冷读用于扫描。确需唤醒时，通过 Agent 注册表和子 Session 续接取得原运行所有者。
2. 从 `agent/status`、`session/event` 下的 `turn/end` 和成员运行观察补充事实。周期检查与事件触发共用同一个 `inspect(workId, listenerId, responsibleSessionId)`。依次检查持久结束决定、triggered listener、当前运行及 active listener、原会话的推进缺口。确认报告后转向接收方的待处理交接。报告和后续停止原因按各自到达顺序更新。
3. 目标停止时，先核对 triggered listener、active listener、待答问题或已接受且将被消费的输入。有 active listener 表示合法休眠；触发条件到达时只唤醒一次。没有 listener 且需要推进时，提醒原 Session 读取现场并登记 listener、交付或明确失败。同一 listener 的重复检查复用消费边界，不生成新的等待事实。
4. 冷恢复扫描 `dispatching`、已触发 listener 或接回中断的记录时，用持久收件箱 splice、目标输入及结果回程对账。确认原消息身份就补原回执。证据无法核实时记录 `unknown`。接收方已释放且确需继续时，先查 `ctx.agents.get(rootId)`，再按根合并冷恢复，读原根投影中的 `agentPreset`。调用 `ctx.agents.resume`，在 `setup` 中执行 `installModelSelection(agentCtx)` 和 `ctx.agentPresets.mount(agentCtx, presetId)`，按正常会话选用宿主模型配置。与客户端同时打开时用宿主的写者归属保护同一 Session，确认已发布的原 Agent 后复用，其他错误按原交互呈现。最后按 listener 的消费边界唤醒。 [根会话恢复](../../deepseek-harness/packages/api/session-controller/src/agent.ts) · [Agent 写者与装配](../../deepseek-harness/packages/core/agent-loop/src/index.ts)
5. 第 4 类工具等待跨进程时记录原 `toolCallId` 已中断。问题和已保存答复仍归属于原分派。如果原答复已到，向成员原 Session 发带 `Q`、`D` 和答复引用的接续输入。如果问题仍待答，则保留指挥官的答复路径，答复落盘后再接续成员。通过新的恢复输入及对应 turn 记录恢复，原调用的中断保持可见。

### 结束工作

1. `team_finish` 从根校验本次工作，并在同一持久写入中记录结束事实、把该工作全部 active listener 转为 cancelled。运行中的交互依托该事实关闭后续推进，取消相应待答请求，仍在等答案的工具调用收到明确的工作已结束结果。成员 Session 可在其他工作中继续复用。
2. 投递前、目标 `pre-step` 及 Supervisor 唤醒前都核对根的结束决定。新的推进请求收到工作已结束错误。已在途且能核实原归属的交接、报告和答复归入原工作历史，回执说明该工作已经结束。活动 Session 按已核验的 `messageId` 对待处理队列做定点清理，`pre-step` 处理已经被领取的批次，保留有效输入原顺序。当前 DSH 把空首步作为本次 driver 收尾，后面的 `next-turn` 可能因此留在队列。阶段 4 用只含已结束工作和其后仍活动工作的连续输入验证可用的队列清理与继续推进方式。 [原生收件箱操作](../../deepseek-harness/packages/core/agent/src/runtime-types.ts) · [空首步处理](../../deepseek-harness/packages/core/agent-loop/src/agent.ts)
3. 用户主动中止当前推进时，记录确切的停止边界。有可对应的成员 activation 时按 DSH 的 `keepInbox` 中止语义验收原输入的停驻与续接。保留已持久的明确报告及 active listener。工作结束来自架构师的独立决定。

## 开发阶段

以下步骤和验收项可独立执行。纯逻辑测试用固定输入及可控时序。宿主集成测试使用真实 DSH Agent loop、临时 JSONL 和能固定生成工具调用的测试模型。会话实测使用独立 DSH profile，每阶段验证一个可以单独运行的场景。

### 0. 宿主验证与开发入口

涉及 `package.json`、`cordis.patch.yml`、`tsconfig.json`、`tsdown.config.ts`、`src/index.ts`、`src/state/schema.ts`、`src/state/store.ts`、`tests/host-contract.test.ts`。

1. 建包并声明 `dsh.bundle.patch`，入口导出 Cordis `name`、服务依赖与 `apply`。配置 `pnpm typecheck`、`pnpm build`、`pnpm test`。构建入口和类型声明输出到 `lib/`，包声明运行参考版本的 `engines.dsh` 或对等的 peer 版本范围。核对独立 profile 的存储领域、Session 查询、preset、Team、模型选择和 `spawn` provider。安装测试确认插件与宿主解析到同一套 Cordis 和 DSH 服务实例。 [宿主基础配置](../../deepseek-harness/packages/bundle/base/cordis.patch.yml)
2. 打开 `arch_team` 存储领域，写入根快照和成员快照，验证 schema、`revision`、`rootSessionId` 与 Session 身份校验。用共享后端重开领域，确认快照可被冷启动读取，领域写入失败时调用方得到原始错误。
3. 验证 `withTeamLock` 的同根串行更新和跨根并行读取。确认一次领域写入完成后，投递、listener 触发或唤醒记录才继续执行。角色定义、参数校验和交互单测可以使用各自夹具先行，状态集成以真实领域往返为准。
4. 准备小范围传输探针。创建根和两个同级无业务成员。分别向运行中、空闲及已释放的目标发引用，对比真实 `agent-message` 来源、原生回执、持久收件箱和目标入模。释放整个 Context 后仅恢复原根，测试根带插件来源的 `followup`、根到冷成员的恢复通知以及 `ctx.agents.resume` handle 的生命周期。

| 验收项 | 输入与预期证据 |
| --- | --- |
| 0.1 加载 | 在独立 profile 安装已构建插件。`--dump-config` 有一份对应 bundle 层，运行日志确认入口被装配、依赖服务来自宿主。 |
| 0.2 真实持久化 | 根和成员快照分别写入 `arch_team/sessions/<sessionId>`，重建 Context 后领域返回相同快照。 |
| 0.3 明确失败 | 领域后端不可用、写入失败、损坏或不受支持的状态版本分别产生可定位错误。 |
| 0.4 宿主传输 | 目标原有或冷恢复后的 Session id 相同，记录保留真实 sender。按 messageId 分开观察接受、入模和工具报告。恢复通知在模型和历史中有可辨认的插件归属。 |
| 0.5 未确认的提交 | 在领域写入失败时，内存快照和后续交互都保留旧版本，调用方收到明确错误。重试成功后只产生一个新的 revision。 |

阶段输出记录实际宿主版本、包安装方式、正式写入入口与可用恢复通知路径。接口缺口记录其源码位置、所需语义和相关用例。已有探针提供历史唤醒证据。当前 checkout 的正式事件和真实 sender 由本阶段的新用例核验。 [异步交接探针](../prototypes/031-interaction-handoff.test.ts)

### 1. 架构师模式与固定成员

依据阶段 0 的插件入口与状态接口，实现 `src/roles.ts`、`src/team.ts`、`src/index.ts`、`cordis.patch.yml`、`tests/team.test.ts`、`tests/first-turn.test.ts`。

1. 声明架构师和四个核心成员的 preset。给每个角色准备系统提示，说明职责、交互及报告方式。架构师和指挥官用 scoped restriction 将可用集合收敛到本插件注册的工具。专业成员通过各自 scope 接受具体指令。验证首步实际的工具集合和模型看到的 header。
2. 从选定 preset、Agent 来源和根目录识别根及成员。架构师空 Session 可以在首条用户消息前完成工具安装。用户消息触发 `ensureTeam`，按首句顺序建四个固定角色并记录实际可验证的 member Session 持久边界。普通根沿用宿主行为。
3. 实现 `loadTeam` 的只读路径，校验根模式、目录、角色和 preset，以 Session id 作为成员引用。冷恢复时先加载原目录，再恢复角色 scope。初始化过程中断后，通过原记录和真实目录核对已完成项，按原初始化续接。
4. 验证同级挂载下架构师与指挥官、指挥官与成员两组往返。记录 `rootOf`、目录 `parentId`、`name` 和 `senderSessionId`。若实际挂载需调整，修改 `team.ts` 的创建方和目录校验，插件交互关系沿四类接口校验。

| 验收项 | 输入与预期证据 |
| --- | --- |
| 1.1 首句 | 选架构师模式，发送“你好”。首次根模型请求前四个 Session 已可核验，原句进入首个模型请求，架构师直接回复，`works` 为空。 |
| 1.2 重开 | 释放并重开同一根。核对原四个 Session id、preset 和目录，初始化输入各一次。再验证下一句正常对话。 |
| 1.3 初始化错误 | 第三个角色启动报错。用户看到实际错误，首轮停在模型请求之前，已确认的两名成员仍可定位。再次显式接续初始化时创建尚缺的角色。 |
| 1.4 角色工具 | 核对选择架构师 preset 后的首个模型请求及冷恢复后的请求工具集合。架构师首轮可以用已接入的交接工具。架构师和指挥官使用本插件工具，专业成员使用当阶段配置的角色能力。 |
| 1.5 部分创建 | 分别准备父目录和子 Session 已成立但根就绪记录尚未写入、只有持久的子 Session 两种情况。前者核对后复用原 `childId`，后者显式报告目录缺口，日志可定位原身份。 |

### 2. 第 1、2 类双向交接

依赖已可定位的架构师根和指挥官 Session。实现 `src/interaction.ts`、`src/transport.ts`、`src/waiting.ts`、`src/tools.ts`，并扩展 `src/state/schema.ts` 的 listener 记录。增加 `tests/handoff.test.ts`、`tests/input-observation.test.ts`、`tests/listener.test.ts`。

1. 实现 `team_handoff`、两侧的 `wait_for(handoff | reply)` 与 `team_status` 的最小读取。建立 `workId`、交接、问题和 listener 索引。`wait_for` 生成唯一 `listenerId`，以 `active` 持久写入，重复调用对同一等待返回现有 listener 而不是新建。先做角色、方向和引用校验，再接 DSH。给 `turn/end`、`session/event` 观察补 `messageId` 到 `user/message` 的持久证据。
2. 依次接 `work`、`report`，再接两侧 `ask` 与 `reply` 以及 `supplement`、`blocked`。对应事实到达时，只把仍为 `active` 的匹配 listener 转为 `triggered`。调用方得到登记回执，需要跨 turn 时登记 listener。两侧在独立 loop 中继续。
3. 写重放用例。给相同目标发两条引用，分别观察同一 turn 批量消费和多个 turn 消费。模拟有收件且发送工具尚未回写收据，用 `attemptId` 和目标日志补证据。目标被中断时核对 queued、claimed、`user/message` 三处，按 messageId 关联。
4. 接 `team_finish` 的根记录和投递准入。阶段 4 再接退出巡检、取消待答和排队输入筛选。在同一个普通会话依次演示直接回答、发起工作、接回结果。

| 验收项 | 输入与预期证据 |
| --- | --- |
| 2.1 原工作接回 | 架构师发 `work` 后登记 handoff listener 并结束 turn，指挥官在另一个 turn 提交 `report`。listener 转为 triggered，原架构师 Session 接回同 `workId` 的报告一次，能继续追问或结束。 |
| 2.2 双向主动提问 | 架构师追问，指挥官回复，再反转方向。让另一项工作的回复交错到达，两组答复按 `replyToInteractionId` 精确匹配，归属错误得到工具错误。 |
| 2.3 工作隔离 | 架构师依次发 A、B，指挥官先报告 B 再报告 A。核对两个 `workId`、各自的 `interactionId`、listenerId、真实 sender 和输入边界。B 接回时 A 的 active listener 仍有效。 |
| 2.4 投递失败 | 分别注入目标身份错误、宿主接受前拒绝、接受后回执写入异常。前两类给出明确错误，最后一类持久对账或标记结果未知。错误对应原交互与目标。 |
| 2.5 交接接回 | 分别让原回复先入模，以及让 `wait_for` 先返回已保存的回复。通过模型请求、工具结果和 listener 状态核对，同一回复只触发一次，重复确认不再次唤醒。 |

### 3. 第 3、4 类单成员交互

复用阶段 2 的交互配对、投递和等待。修改 `src/interaction.ts`、`src/waiting.ts`、`src/tools.ts`、`src/roles.ts`，增加 `tests/member-interaction.test.ts`、`tests/waiting-races.test.ts`。

1. 先接探索者。`delegate` 生成分派，`member_report(result | failure)` 提交原分派的显式结果，`wait_for(member_outcome)` 接回。用一份 Markdown 夹具和一项明确文档交付，先用测试模型控制时序。
2. 实现成员 `question` 和指挥官 `member_reply`。按 `Q` 注册与注销进程内 waiter，覆盖投递前失败、`execution.signal` 中止、明确答复和工作结束。用同一个问题的持久答复及成员 `tool/result` 核验接回原调用。
3. 补齐报告在等待之前、等待登记到 turn 收尾之间、turn 结束后到达的三种路径。用事件或测试 promise 控制窗口，分别检查报告落盘和实际唤醒。加入已排队的 `next-step` 输入，观察 `concludeTurn()` 后原 turn 的实际推进。
4. 用真实 Agent loop 跑 `delegate(D)`、`wait_for(D)`、`member_report(question Q)`、`member_reply(Q)`、`member_report(result D)`。记录指挥官的两次接续及成员原工具调用的 turn。先用成员问题唤醒，再核对相同的分派等待匹配真正交付。
5. 补“执行者没有 member_report 就结束”的回归：活动 listener 保持 active，Supervisor 不重投 `D`，目标 turn 数不再增长。用户显式恢复或取消后才发生下一次动作。用原 `interactionId`、`listenerId` 和 turn 数作证据。

| 验收项 | 输入与预期证据 |
| --- | --- |
| 3.1 中途问答 | 指挥官等 `D` 时探索者提问 `Q`。指挥官收到 `Q` 后，`D` 仍在等待。`member_reply(Q)` 回到成员原 `toolCallId`、原 turn。之后 `D` 的明确交付接回指挥官。 |
| 3.2 到达顺序 | 在结果先到、等待先到、turn 收尾窗口分别提交交付。每次都只形成一个 `triggered` listener，并通过当前 `wait_for` 或对应接续输入接回一次。 |
| 3.3 分派失败 | 成员提交 `failure`，指挥官收到该分派的失败原因并自行决定下一步。普通文本和 Agent 停止分别保留为观察。 |
| 3.4 问题归属 | 两个问题交错答复，各自完成原 waiter。重复答复、给其他成员的分派提交报告，以及跨工作引用均显示具体错误。 |

### 4. 用户答复、Supervisor 与等待监听器

依赖前三阶段的交互事实和接回边界。实现 `src/user-requests.ts`、`src/supervisor.ts`，接到 `src/transport.ts`、`src/waiting.ts`、`src/interaction.ts`。增加 `tests/user-requests.test.ts`、`tests/supervisor.test.ts`、`tests/restart.test.ts`、`tests/finish.test.ts`。

1. 在正常架构师会话接 `wait_for_user`。先让测试模型登记一个问题，确认同一根重开能读到原 `requestId`、问题和状态。按实际客户端呈现选定提问入口。`record_user_reply` 绑定当前根会话的实际用户输入。当前 turn 有多个可选输入时，以明确的消息引用核对归属。显式回复入口也走同一保存流程。
2. 实现 Supervisor 启动扫描、事件检查和周期检查。`inspect` 输入从活动工作、负责 Session 和 listener 表得出。给出 agent 运行状态与 listener 状态的组合判定：运行、active 休眠、无 listener stalled、triggered 待消费、cancelled 或 work ended。巡检间隔与停滞宽限在本地运行后确定，测试按状态推进。Supervisor 不读取“是否存在未交付 interaction”来重投原分派。
3. 接 listener 触发的热路径与冷路径。按冷恢复流程取得原根，并为现场加载的根恢复原 preset 和模型选择，再由宿主续接成员。跟踪触发消息的接受、claim 与入模，完成一次 `consumedAt`。插件持有的恢复 handle 在活动、等待和交接完成的各边界按阶段 0 的实测处理。
4. 按临时 JSONL 测进程边界。正常关闭用 Context 释放后再打开验证。测丢失活跃工具和半提交时，在独立测试进程的指定位置模拟异常退出，由新进程读取实际写入前缀。覆盖已接受待处理、已登记等待、结果已落盘但接回未登记、成员原工具尚未返回。用 `Q` 和 `D` 接回原成员 Session，分别验证尚待答、已持久答复，以及宿主已写成功工具结果三种情况。
5. 完成 `team_finish` 的后续处理。构造先结束再投递、结束前已接受、重启后恢复三种输入。检查混合批次，以及旧 A 先被领取、有效 B 仍在 `next-turn` 的连续队列。先验证按消息身份清理仍 pending 的 A，已领取输入由 `pre-step` 校验。如果宿主在 A 筛选为空后留下 B，记录消费空首步后继续原队列所需的宿主接入。模型请求数和 B 的原消息身份共同作为验收证据。
6. 用真实架构师会话走完整问题回程。成员 `Q` 交给指挥官，指挥官问架构师，架构师问用户。用户先发独立消息，再回答具体问题，随后指挥官接回成员原问答。对照整条引用链和同一个用户入口。

| 验收项 | 输入与预期证据 |
| --- | --- |
| 4.1 用户回答 | 用户先发一句无关话，再回原问题。第一句处理后 `userRequest` 仍待答。第二句明确关联原请求、上游问题、`workId`、`Q` 和 `D`，成员接到原答复。 |
| 4.2 客户端重连 | 问题显示后断开客户端并重连，原记录可定位，用户正常回答。 |
| 4.3 成员停止 | 在明确报告前与报告后分别停止成员。报告前，active listener 保留且 Supervisor 不重投；报告后，listener 转为 triggered 并一次接回指挥官。 |
| 4.4 listener 去重 | 同一 active listener 连续巡检不产生第二次唤醒；转为 triggered 后只投递一次；消费后重读同一触发事实不再投递。两个监听器与零监听器分别给出显式诊断。 |
| 4.5 服务重启 | 四个位置逐一重启。比对 `workId`、`interactionId`、`listenerId`、listener 状态、Session 和输入边界。已触发 listener 只恢复一次唤醒，不把同一事实再次投递。 |
| 4.6 已结束工作 | A 结束后分别模拟晚到、队列中和重启恢复。A 的事实可查询，模型只收到仍有效输入，B 能正常接回。全批次被筛掉时，对照模型调用次数和后续队列推进。 |
| 4.7 日志不一致 | 丢失成员关系或投递证据时，诊断给出对应根、Session、原交互和原因。存在可靠证据时补记原事实。 |
| 4.8 冷恢复装配 | Supervisor 按 triggered listener 恢复原根，同时由客户端尝试打开同一会话。运行记录只出现该 Session 的一个写者，首个请求使用原架构师 preset、角色工具和原模型选择。 |

### 5. 其余专业成员与完整会话

以单成员闭环及恢复验收为输入，补齐 `src/roles.ts`、`cordis.patch.yml`、`src/tools.ts`，增加 `tests/role-tools.test.ts`、`tests/team-scenario.test.ts`。

1. 把分派和问答接入执行者、审查官。用 `tool-fs` 提供的 `read`、`write`、`edit` 或 `apply_patch` 作为文件能力候选。探索者获得文档能力，执行者获得代码和单元测试能力，审查官获得功能测试和审查能力。指挥官给出交付类型、文件范围和要求。角色提示和 scope 采用设计文档的职责。 [DSH 文件工具](../../deepseek-harness/packages/fs/tool-fs/src/index.ts)
2. 用小型工程夹具，分别提供文档、源文件、单元测试与功能测试目录。对照各角色的真实模型工具集合和操作效果，在文件及命令工具的接入处验证可操作的范围。实测后在角色 preset 中记录选定的能力及范围，程序按接口与路径校验，交付内容由相应 Agent 判断。
3. 让指挥官组织分片。先发两片独立工作，再发需要利用前一片交付的工作。以可控完成顺序让交付交错。用多个已有 `delegate` 回执验证对应交互可以同时活动。交付按分派身份汇合，保持 DSH 工具调用的原调度方式。
4. `team_status` 补齐各分项。用户在正常架构师会话接收处理状态、问题和最后回答。需要报告错误时，架构师获得对应运行事实。调试时能沿工作、交互、报告和等待查看原生边界。架构师结束工作后，仍可在同一会话处理新请求。

| 验收项 | 输入与预期证据 |
| --- | --- |
| 5.1 三类交付 | 探索者提交文档，执行者根据指挥官整理的说明提交代码和单测，审查官提交功能测试和评估。三个结果沿各自分派回到指挥官，由其综合交给架构师。 |
| 5.2 按需分派 | 只需要文档的请求只产生指挥官选择的探索分派。两片可独立完成的工作由第二片先报告，结果保留在各自交互。 |
| 5.3 路由与工具 | 专业成员可用的插件交互目标只有指挥官。检查角色的真实工具范围、对应夹具的文件变化及跨类型衔接。 |
| 5.4 用户会话 | 在架构师会话提任务、答复团队问题并收到最终回答。核对用户输入和架构师输出的来源，以及内部记录的工作和交互归属。 |

### 6. 修补匠旁路

核心团队验收后，以“只调整指定按钮的字号”为验收输入。接入时确定它从指挥官取得明确范围和报告的入口，在 `src/roles.ts` 注册独立 preset，在 `src/team.ts` 登记成员身份。复用已验收的来源、工作关联和结果记录。验收核对指定位置的变更、报告归属，以及既有四类交互在旁路接入后的结果。具体编排在核心团队实测后写入本阶段。

验收 6.1 检查修补工作只修改指定位置，交付关联原指令。让一项核心团队工作与修补交错，核对核心成员身份、分派与等待仍各自归属原工作。

## 实测决策与验收记录

| 实测决定 | 观察证据 | 影响文件 |
| --- | --- | --- |
| 独立状态存储（阶段 0） | `arch_team` 领域的打开、快照写入、失败传播和重启读取。 | `src/state/store.ts`、`src/state/schema.ts`、Desktop profile 的存储后端。 |
| 成员挂载与就绪（阶段 0、1） | DSH 目录、父子关系、真实 sender、首个用户请求前的成员就绪边界。 | `src/team.ts`、`src/roles.ts`。 |
| 原生输入与恢复（阶段 0、2、4） | 原 sender、恢复通知来源、收件箱接受、claim 与模型输入，以及全部 Context 释放后的续接。 | `src/transport.ts`、`src/supervisor.ts`。 |
| turn 结束与接回（阶段 3、4） | `concludeTurn` 后收尾、已有结果、冷恢复接续、成员原 `tool/result`，以及结束工作与其他输入混排。 | `src/waiting.ts`、`src/interaction.ts`、`src/transport.ts`。 |
| 用户问题呈现（阶段 4） | 普通会话的提问与答复，重连和重启后的同一 `requestId` 及原问题。 | `src/user-requests.ts`、`src/tools.ts`，选中的宿主会话入口。 |
| 专业能力组合（阶段 3、5） | 实际模型工具列表、样例工程里的操作范围、各角色实际报告。 | `src/roles.ts`、`cordis.patch.yml`。 |

实现时用下列命令检查构建和宿主安装。`tests/` 文件及脚本随对应阶段生成。用参考版本的 DSH 启动带常规会话界面的独立 profile，选择架构师 preset 验收对应场景。

```sh
pnpm typecheck
pnpm test
pnpm build
dsh plugin --profile arch-team-dev add .
dsh --profile arch-team-dev --dump-config
```

每条记录包含用例编号、宿主及插件版本、执行命令或普通会话输入、预期、实际结果和宿主事件位置。异步用例保留 `workId`、`interactionId`、`messageId`、`toolCallId` 与 turn 或事件 `seq`。重启前后的边界分别记录，用户操作保留待答问题和实际答复引用。根据实际结果修订受影响的接口、顺序和验收项。

设计验收映射为 §12.1 → 1.1、1.2，§12.2 → 2.3，§12.3 → 2.1、2.2，§12.4 → 3.1、4.3，§12.5 → 4.1、4.2，§12.6 → 4.6，§12.7 → 1.3、2.4、3.4、4.7，§12.8 → 4.5。 [设计文档第 11、12 章](./design.md#11-实现顺序建议)
