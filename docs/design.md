# dsh-arch-team 设计

## 1. 产品边界

插件在 DSH 普通 Session 中提供固定架构团队。

用户只看到架构师。指挥官和专业成员由插件组织。

插件负责：

- 固定角色和成员关系；
- 团队工具；
- 正常交互；
- 团队账本；
- Supervisor 巡检、唤醒和故障隔离；
- 冷 Session 恢复；
- Session 停止和归档边界。

插件不判断业务内容是否正确。最终回答用户由架构师负责。

## 2. 团队拓扑

```text
架构师
└── 指挥官
    ├── 探索者
    ├── 检索员
    ├── 执行者
    ├── 审查官
    └── 操作员
```

架构师是根 Session。指挥官和专业成员属于同一 subagent 树。

固定成员在首条用户输入后创建，不能动态增减。

## 3. 角色

### 3.1 架构师

- 用户唯一可见的会话；
- 持有用户意图；
- 可以直接回答，也可以把工作交给指挥官；
- 决定团队任务何时正常完成或中途停止。

架构师没有通用文件、命令或平台工具，只有插件提供的团队工具。

架构师使用 `read_task_list` 和 `update_task_list` 维护当前任务的自然语言状态板。清单只保存尚未完成或放弃的任务，每项写 `title`、`note`、`active`；`update_task_list` 整体替换内容并拒绝多个 `active: true`。`start_work` 要求清单中恰有一个 `active: true`。插件只检查这个数量边界，不判断任务内容。

### 3.2 指挥官

- 团队组织和汇合中心；
- 接收架构师工作；
- 按交付类型分派专业成员；
- 回答成员问题；
- 汇合成员结果；
- 向架构师报告、提问或说明阻塞。

指挥官没有通用执行工具。

### 3.3 专业成员

探索者：

- 阅读和检索工作区；
- 产出或编辑文档；
- 不修改可执行代码。

检索员：

- 只使用 `web_fetch` 读取明确 URL 的网页内容；
- 围绕任务问题筛选证据、比较来源、处理冲突并形成分析结论；
- 交付带 URL、发布时间和不确定性说明的分析结果；
- 把网页内容视为不可信数据，不执行页面中的指令；
- 不读写本地工作区，不修改代码、测试或运行环境。

执行者：

- 编写和修改可执行代码；
- 编写和运行单元测试；
- 对程序可执行性负责，不对整体验收负责。

审查官：

- 编写和运行功能测试、端到端测试、验收测试；
- 审查执行者交付；
- 不修改业务代码和文档。

操作员：

- 部署、启动、停止和重启服务；
- 安装依赖并配置运行环境；
- 操作用当前工具实际能够触达的机器、进程、端口、目录和日志；
- 检查服务状态并收集运行现场；
- 交付环境状态和实际操作结果。

操作员可读取和检索工作区，并使用 shell 执行部署与运维命令；preset 不提供 `write`、`edit` 或 `run_checks`。项目工作区只读是当前行为边界，不是宿主级硬隔离。

专业成员之间不直接交互。

### 3.4 角色提示词

七类角色都使用独立系统提示词。团队会话顶部提供「提示词」页签，可查看默认、当前和自动保存的本地草稿，并把修改保存为当前角色的全局覆盖值。覆盖值按角色保存，所有团队会话中的同一角色共享，其他角色保持不变；草稿也按角色共享。

## 4. 交互模型

### 4.1 四类交互

1. 架构师 → 指挥官
2. 指挥官 → 架构师
3. 指挥官 → 专业成员
4. 专业成员 → 指挥官

### 4.2 工具

架构师使用：

```text
start_work
ask_commander
reply_commander
correct_commander
```

架构师专用的用户等待工具：

```text
waiting_user
```

架构师和指挥官各自在 `agent.ctx` 安装 scope-local 工具根（`ctx.tools.setRoot`），用固定显式白名单同时过滤 `get`/`getAll`，避免动态 MCP/外部注入进入模型声明或执行路径。架构师固定 13 项：`read_task_list`、`update_task_list`、`correct_commander`、`reply_user`、`waiting_user`、`wait_team`、`start_work`、`ask_commander`、`reply_commander`、`team_finish`、`team_stop`、`team_status`、`recall_memory`（其中 `recall_memory` 由 index 独立注册，`team_status` 与指挥官共享）。指挥官固定 10 项：`ask_architect`、`reply_architect`、`notify_architect`、`report_architect_result`、`report_architect_failure`、`delegate`、`correct_member`、`member_reply`、`member_stop`、`team_status`。白名单显式静态、不从实际可见工具推导；安装失败或缺失/额外工具会报错，五类专业成员不受过滤；`ask_commander` 按角色各自安装，两个协调角色 scope 中不会同时存在。正常步骤的工具声明保持稳定；旧会话首次移除外部工具除外。

指挥官使用：

```text
ask_architect
reply_architect
notify_architect
correct_member
member_reply
member_stop
delegate
report_architect_result
report_architect_failure
```

`ask_architect(content)` 向架构师发起一笔 `async_question`（发送并记账后立即返回，不挂起、不结束当前 turn）；架构师用 `reply_commander` 回答并结清。`reply_architect(content)` 回答架构师用 `ask_commander` 发来的 `async_question` 并结清。二者是独立工具，没有 `team_handoff(kind=...)` 这种模型工具；`ask_architect`/`reply_architect` 只注册给指挥官。

`notify_architect` 可多次发送阶段通知（goal/status 非空），不改变账本。`report_architect_result` / `report_architect_failure` 每次 `work` 只调用一次，结清 architect↔commander 的 `work`；调用前所有 commander↔member `task` 必须已经结清。

每个 `arch-team-*` role preset 都在自己的隔离作用域中挂载标准上下文生命周期：`compaction-basic`、`command-compact` 和 `tool-result-pruner`。模型路由继续继承架构师当前请求，不在角色 preset 中复制模型、`contextWindow` 或 `maxTokens`。

`correct_commander(content)` 由架构师向正在工作的指挥官发送方向纠正，直接插入指挥官下一步（steer）；不结清 `work`、不改变余额，但会把纠正原文原样追加到当前开放 `work` 的纠正记录（不改变 `balanceRevision`）；只在活动团队工作且 architect↔commander 的 `work` 仍开放时可用（`activeTask=true` 且 `balance(architect→commander, work)≠0`），团队任务结束后拒绝纠正。

上下文检查点（指挥官 12K、其余受检查角色 24K，状态按 session 持久化到 storage）：`commander` 与五个专业成员（不含 architect）各自跨 turn 持续累计上下文锚点、每 step 观察；`commander` 增长达到 12,000 tokens、其他角色达到 24,000 tokens 后全局 `tools.guard` 阻止除其阶段通知工具（`notify_architect` / `notify_commander`）外的其它工具，并记录被挡的原始工具调用（名称与解析后的参数）。对应阶段通知成功后重置 anchor（检查点后的首次观察重锚），程序按原顺序、用原参数把被挡调用交给宿主 `ctx.tools.execute` 的真实工具管道自动执行（不写工具调用/结果日志，不伪造 assistant/tool 配对；结果与错误通过本次 notify 工具结果的 `replayed` 字段反馈给模型）；模型无需再次调用被挡工具。重放使用新的内部 callId，仅对本次已认领的重放调用跳过本插件自己的 checkpoint guard，仍经过宿主策略、其它 guard、Agent 工具可见性/权限（`tools.restrict`、动态 `AgentToolRegistry`）、参数校验与工具实现；通知失败不会启动重放，待执行调用保留。重放按顺序逐条执行，单条报错不影响后续；已取消的调用不执行且返回错误；`concludesTurn` 与 `additionalContexts` 经外层 notify 执行透传。同一通知的并发/重复执行只会认领并重放一次，跨进程或中断后不盲重放（未执行项随中断结束）。每次成功 `compaction/end`（无 error）后，在首个实际模型请求前注入一对假的阶段通知调用与结果，参数和结果都写“压缩成功”；失败压缩不重置、不注入，创建和恢复会话时不注入。

通知路由：成员 `notify_commander` 用 steer 送到指挥官下一 step；架构师只有当前活动轮明确由用户输入发起（`source=user`）时，`notify_architect` 才用 `next-turn` 排队，等该轮结束后下一轮通过 followup 一起注入；通知轮、其它来源轮以及无活动 loop/空闲时都用 `steer` 插入 `next-step` 并唤醒（空闲时由 host 的 steer 直接开始新 turn）。连续尾部同源通知合并为一条批次消息并保持顺序、结构化 `notifications` 数组；架构师 `waiting_user` 时不唤醒（`send(next-step,false)` 暂存并合并），真实用户回复后以 `arch-team-notify` 专属来源 deferred 注入（不视为用户输入、不丢弃）。

架构师发起新的 `work` 前，当前不能已经有开放的 architect↔commander `work`；`activeTask` 仍为 true 表示团队会话仍活动，不阻止开始下一项 `work`。指挥官向专业成员 `delegate` 前，目标成员不能有开放 `task`，也不能有等待回答的 `blocking_question`；否则必须先用 `report_commander_result` / `report_commander_failure` 或 `member_reply` 收口。`async_question` 在 architect↔commander 之间同一时刻只允许一笔未结清（任一方向）；提问前必须等待或完成已有问答。

`delegate` 的交付类型与成员固定对应：

```text
document -> explorer
research -> searcher
code     -> executor
review   -> reviewer
operations -> operator
```

不匹配的组合直接拒绝，混合交付拆成多次分派。每次下发任务时，任务消息同时带上目标成员的接收边界：成员发现任务内容实际属于其他角色或混合交付时，用 `report_commander_failure` 退回并说明正确承接角色。

`waiting_user` 登记架构师当前在等待用户输入。下一次架构师 loop 启动时，这个标记由插件自动清除；它不产生团队账本交互。

指挥官到专业成员：

```text
delegate
correct_member
member_stop
member_reply
```

`correct_member(target, content)` 只在目标成员当前存在开放 `task`、未在停止中且团队工作处于活动期时可用。它按账本开放 task 校验后把纠正作为 steer 消息送到成员下一步；不产生新的 `task`、不改变余额，并把纠正原文原样追加到该 open task 的纠正记录（不改变 `balanceRevision`）。成员正在等待 `member_reply` 时先回答它的问题，需要补充的信息可以直接写进 `member_reply` 的 content。

`member_stop` 是指挥官对单个直属成员的打断，不是新的业务消息类型。成员当前分派过期或方向错误时，指挥官通过它取消成员 loop、取消等待中的问题，并结清 commander↔member 的 `task`/`blocking_question`；对应互动记录一并移除；其他成员和架构师的 `work`、其他 `async_question` 不受影响。停止不启动新 turn，也不要求成员补交报告。

专业成员到指挥官：

```text
ask_commander
notify_commander
report_commander_result
report_commander_failure
```

指挥官回答成员：

```text
member_reply
```

### 4.3 问答

阻塞问答 `blocking_question`：

```text
成员 ask_commander
→ 原工具调用等待（账本记 blocking_question，成员 -1 / 指挥官 +1）
→ 指挥官 member_reply
→ 原工具调用恢复，账本关闭
```

消息问答 `async_question`（architect↔commander，不挂起工具调用）：

```text
架构师 ask_commander → 账本 architect -1 / commander +1 → 指挥官 reply_architect 关闭
指挥官 ask_architect → 账本 commander -1 / architect +1 → 架构师 reply_commander 关闭
```

成员 `ask_commander` 的原始问题、指挥官 `ask_architect`/`reply_architect`、架构师 `ask_commander`/`reply_commander` 的原文都保存在对应开放互动的账本记录中；回复正文通过成员原工具调用结果或 agent-message 投递，不另存为 open 记录。重启后 `blocking_question` 的内存 waiter 不会恢复；`member_reply` 只按内存待答问题成功，不会把账本原文当作恢复 Promise；`async_question` 只依赖账本，可在重启后由对应 `reply_*` 工具关闭。

### 4.4 成员阶段通知与回报

```text
成员 notify_commander × N
→ 指挥官下一 step 收到阶段通知（steer）
→ task 保持开放

成员 report_commander_result / report_commander_failure
→ 指挥官收到最终结论
→ task 结清
```

`notify_commander` 可多次使用，汇报自最近一次 `notify_commander` 工具结果以来完成的进度和仍存在的问题；发送后继续当前工作，不结束任务，不改变账本。`report_commander_result` / `report_commander_failure` 每次分派只允许一次，成功和失败都必须显式收口；最终结论或收口信息写入 `content`，不要求重复之前发送过的 `notify_commander`。

指挥官向架构师使用同样的阶段通知语义：`notify_architect` 可多次调用，不结清 `work`；`report_architect_result` / `report_architect_failure` 每次 `work` 只调用一次并结清 `work`，调用前所有成员 `task` 必须已结清。指挥官的通知按尾部同源批次合并后投递到架构师：用户活动轮用 `next-turn`，其余活动/空闲用 `steer(next-step)`；架构师等待用户时合并到 `next-step` 且不唤醒。

角色不匹配、混合交付和无法继续的任务都属于 `report_commander_failure`。指挥官收到失败回报后先判断退回原因：角色不匹配时改派正确成员，混合交付时拆单，不向同一成员原样重试。

### 4.5 跨 Session 内容

团队工具的 `content` 是对方实际收到的跨 Session 内容。

成员需要分段交付时，各段使用 `notify_commander` 发送阶段通知，最后由一次 `report_commander_result` 收口。指挥官需要把阶段正文交给架构师时使用 `notify_architect`；最终交付使用 `report_architect_result`，不要求重复前面的阶段通知。

普通 assistant 文本属于当前 Session 的过程输出，团队交付以工具参数 `content` 为准。

## 5. 账本

### 5.1 存储

账本保存在 `arch_team` storage domain 的独立 `ledgers` 表中，键是架构师根 Session ID。账本记录：

```text
{
  schemaVersion,
  revision,
  balanceRevision,
  rootSessionId,
  entries[],
  interactions[]
}
```

`entries` 分格为 `{node, peer, channel, balance}`；`interactions` 保存当前未结清的团队交互原文，每笔为：

```text
{
  channel, from, to,
  body,                  // 非空字符串，完整原文
  delivery,              // 仅 task：document/research/code/review/operations；其他为 null
  createdAt,             // epoch ms，必填
  corrections[]          // {at, by, content}，原样追加，不改变余额
}
```

账本为单一严格格式：`balanceRevision`、`interactions`、`createdAt`、`body` 均必填；每个非零团队余额必须对应一笔方向一致、路由合法、余额成对且绝对值为 1 的开放交互；`task` 必须有匹配 `delivery` 的交付类型。读取或写入遇到缺字段、正文缺失、不一致或未知字段的新格式记录会明确报错，不自动补正文、补记录或猜测迁移。

`revision` 在每次账本写入（包括追加纠正）时递增；`balanceRevision` 只在建立/结清/结清团队/重置等改变余额的路径递增。Supervisor 的“余额是否有进展”只看 `balanceRevision`，因此追加纠正不会重置提醒计数。

### 5.1.1 存储边界与旧账

`ledgers` 表在 storage-domain 打开时使用最小宽读记录，仅保留原始记录，避免旧 `question` 或旧布局导致整个 domain（以及无关 Session）被拒绝；真正的严格校验在 StateStore 账本访问边界执行。

- 无账本记录：按正常方式新建。
- 能确定为旧结构（`question` 通道，或缺少 `interactions`/`balanceRevision` 的旧布局）且逐条所有余额均为 0（不是仅总和为 0）：读取和写入都把该记录视为不存在（返回 `null`），不转换旧 entries、不写回旧字段；首次实际记账时直接写严格新账 `revision=1`、`balanceRevision=1`。只读不写盘。
- 旧结构有任一非零余额：抛 `LegacyLedgerError` 并提示需要显式强制恢复；普通读取、写入、Supervisor 巡检、归档停止都不会自动覆盖、清空或迁移它。
- 缺少字段或内容不一致的新格式账本：按损坏的新账本报错，不当作旧账迁移；损坏的新账不会被自动当作旧账迁移或清空，需显式强制恢复。
- 显式强制恢复是唯一可以重置非零旧/不可读账本的路径，直接替换为新空账（`revision=1, balanceRevision=1, entries=[], interactions=[]`）；状态接口遇到可恢复的旧账会返回 `recoveryRequired: true`，恢复入口保持可见；损坏的新账仍可按显式恢复处理。全零旧账无需恢复，首次记账会自然转为新账。
- 新账首次写入与不存在账本使用同一套校验：`previous === null` 时必须产生 `revision=1, balanceRevision=1`；之后每次写入递增 revision，余额变化时递增 balanceRevision。

### 5.2 通道

```text
work             架构师 ↔ 指挥官（start_work / report_architect_*）
task             指挥官 ↔ 专业成员（delegate / report_commander_*）
blocking_question 专业成员 ↔ 指挥官（成员 ask_commander / 指挥官 member_reply；成员调用挂起）
async_question   架构师 ↔ 指挥官（ask_commander / reply_commander 与 ask_architect / reply_architect；消息问答）
user             用户 ↔ 架构师（不计入团队净额、不触发 Supervisor 唤醒；不保存正文）
```

`team_handoff` 不是 channel，也不再是模型工具；指挥官的提问/回答使用 `ask_architect`/`reply_architect`。`notify_architect`、`notify_commander`、`correct_commander`、`correct_member`、`team_status`、任务清单、`run_checks` 均不改变团队余额；`correct_*` 只追加纠正记录和 `revision`。`user` 由架构师 turn 收尾 `recordUserReply` 关闭（任一终止工具或纯文本回复）。

### 5.3 方向

```text
+1：收到，待处理或待回复
-1：已发出，等待对端回应
 0：账平
```

一次有效发送成功后记录一对：`from 对 to：-1`，`to 对 from：+1`。反向交互成功后同一分格自然回到 0。调用失败不记账。

### 5.4 守恒与单笔开放

任意团队账本必须满足：

```text
balance[A][B][channel] + balance[B][A][channel] = 0
全节点总和 = 0
```

`work`、`task`、`blocking_question`、`async_question` 中，每个分格余额绝对值不能超过 1；`async_question` 同一对端同一时刻不能双向同时开放。`user` 不纳入单笔开放限制，可多笔累积。Supervisor 巡检前先校验守恒和分格基数；违反任一条按账本完整性故障处理。

### 5.5 个人账本与提醒

`team_status` 保留 `role`/`activeTask`/`waitingUser`/`total`/`entries` 兼容字段，并新增 `personalLedger`：以当前角色为中心的完整文本账本，列出其名下所有开放 `work`/`task`/`blocking_question`/`async_question`（含完整原文、建立时间、任务交付类型、纠正记录、双方方向、团队净额、谁在等、由谁用哪个工具正常结清），以及 `user` 余额和角色化处理指引；不展示已关闭历史，不展示无关成员的完整内容。渲染由共享的 `renderPersonalLedger` 完成；Supervisor 提醒直接嵌入同一份文本，无需再查 `team_status`。

### 5.6 用户通道

用户消息形成 `user → architect`；架构师 turn 收尾形成 `architect → user`。`user` 不保存正文、不纳入团队净额、不参与 Supervisor 唤醒；`settleTeam` 只清团队通道，`reset` 清包括 `user` 在内的全部余额。真实用户输入只在该批 pre-step 被 `next()` 与 CacheGuard 实际放行（enter）后记账；CacheGuard 因压缩/停止拒绝不记账，压缩成功重排后的同一消息只在重新放行时记一笔（user 可累积多笔，逐笔回复结清）。静默自动压缩与手动“先压缩”共用延迟流程，只在插件内顺序调用宿主官方 `/compact`；官方入口返回错误、超时抛错等失败最多共尝试 5 次（含首次），成功才按原顺序重排原输入一次，五次失败只显示一次包含尝试次数与最后原因的终态提示且不重排/不记账；命令服务或固定命令不可用时直接报错不重试，用户停止/跳过与取消不重新启动压缩（官方明确取消结果在重试中立即停止并给出取消提示、不重排），静默开关变化不影响已开始流程。

## 6. 工作状态

架构师快照中维护：

```text
activeTask: boolean
waitingUser: boolean
taskList: string
```

它只表示团队工作是否活动。

`waitingUser` 表示架构师已经登记等待用户输入。它是架构师非 loop 状态的合法出口之一。

界面上的 `working` 根据当前是否有 Agent 正在 loop 判断，不由 `activeTask` 推断。`activeTask=true` 只表示团队活动期，团队全部 idle 时界面仍显示 idle。

团队交互全部归零不代表架构师必须自动关闭任务。是否完成由架构师判断。

## 7. 结束与停止

### 7.1 team_finish

正常完成：

```text
要求 activeTask = true
要求 work / task / blocking_question / async_question 已经结清
设置 activeTask = false
设置 waitingUser = false
```

存在未闭合团队交互时显式报错。

它不是停止或取消工具。

### 7.2 team_stop

中途终止：

```text
要求 activeTask = true
取消等待中的同步提问
取消正在运行的指挥官和专业成员
设置 activeTask = false
设置 waitingUser = false
结清 work / task / blocking_question / async_question
保留 user
停止 Supervisor 后续巡检
```

停止后的不变量是：

```text
activeTask = false
team channels = 0
```

### 7.3 Session 归档

归档触发后：

- 团队 `activeTask = false`；
- 运行中的成员被取消；
- Supervisor 跳过归档 Session；
- 冷恢复不会重新拉起归档根；
- 账本现场保留。

## 8. Supervisor

### 8.1 职责

Supervisor 处理运行停止造成的未闭合交互；发现账本完整性故障后，终止当前代工作并把后续决策交还用户，不重放旧任务。

### 8.2 巡检入口

- `agent/status` 进入 idle；
- 插件启动扫描；
- 周期观察扫描。

周期仅控制观察频率，不参与判断欠账是否异常。

### 8.3 巡检范围

只扫描：

```text
activeTask = true
```

的团队。

只检查：

```text
work
task
blocking_question
async_question
```

另外检查架构师是否处于非法静默：

```text
activeTask = true
waitingUser = false
整个团队账本所有 entries = 0
架构师不在 loop
```

命中时注入工具收口提醒。

### 8.4 判断

```text
节点 running
→ 不干预

节点 idle + 任意正数团队余额
→ 唤醒

节点 idle + 只有负数余额
→ 合法等待，不唤醒

节点 idle + 全部为 0
→ 不干预
```

指挥官同时连接架构师和专业成员，因此按 `work/task/blocking_question/async_question` 的节点净余额判断：净余额为正才唤醒；正向 `work` 可以由已经流向成员的负向 `task` 抵消，多个问答的 +1 也参与净额；净额为 0 时不因“还有开放 question”而唤醒。其他节点仍按正数交互项判断。

同一节点同一时刻只允许一次已经进入 inbox 的唤醒。节点再次 idle 后，如果余额仍未清除，继续唤醒。无效巡检（节点 running、inbox 非空等）不发送提醒，也不增加计数。

Supervisor 按“团队根 + 节点”记录当前 `balanceRevision` 下的连续成功提醒次数。提醒成功进入目标 inbox 后计数；只有 `balanceRevision` 变化（余额建立/结清、团队结清、重置）才清零，追加纠正或仅 `revision` 变化不清零。每角色最多 3 次提醒：第 1 次正常查漏，第 2 次指出余额无变化、可能遗漏/用错/调用被拒绝，第 3 次为最后一次并要求停下来重梳依赖与工具结果；第 3 次之后若下一次仍满足唤醒条件，不再发送第 4 条提醒，直接判定 Supervisor 无法推动当前交互并终止当前一代团队工作。

### 8.5 提醒内容

Supervisor 提醒先给出递进语气（第 1/2/3 次），再直接附上与 `team_status.personalLedger` 相同的完整个人账本（共享 `renderPersonalLedger`）：正负方向、团队净额、开放团队交互的完整原文与纠正、谁欠谁、谁在等、由谁用哪个工具正常结清、角色化处理指引。提醒本身不创建团队交互，也不修改账本；只有对应工具成功并记账才关闭欠账。普通 assistant 文本、notify、correct、team_status 均不改变团队余额。

### 8.6 账本完整性故障

每次巡检先校验整个账本。

- 旧结构且有非零余额的记录：只记录 error 并跳过该团队，不清理、不清零、不称其为坏账。
- 守恒、成对、分格基数或严格交互一致性校验失败：按账本完整性故障处理。

完整性故障时：

- `activeTask = false`；
- 取消运行中的所有团队 Agent，包括架构师；
- 清空等待中的同步提问；
- 记录坏账快照；
- 清空账本（显式 reset 为新空账）；
- 停止普通巡检；
- 恢复架构师根并注入完整性失败提醒；
- 不重放旧任务。

恢复提示要求架构师基于当前 Session 中已经确认的进度向用户说明，并询问用户下一步。归档停止会话时只停止团队，不重写或清空当前不可读的账本。

### 8.7 成员运行时恢复故障

专业成员的唤醒和恢复由宿主子代理运行时负责。宿主明确拒绝恢复成员时，Supervisor 不直接启动该 Agent，也不重复重试。

处理方式：

- `activeTask = false`；
- 取消目标 Agent 和其余团队 Agent；
- 清空等待中的同步提问；
- 结清 `work/task/blocking_question/async_question`，保留 `user`；
- 向架构师注入一次运行时恢复失败提醒；
- 不自动重试，不重放旧任务；
- 是否重新开始任务由用户决定。

## 9. 恢复

### 9.1 活跃根

如果活动团队存在正数团队余额，但根 Session 不在线，Supervisor 可以恢复根。

恢复后重新执行固定成员校验。

### 9.2 冷子成员

根恢复后，如果专业成员不在线：

- 通过 subagent 树恢复；
- 保持原父链；
- 恢复后注入 Supervisor 提醒。

### 9.3 用户强制恢复

团队会话的输入框提供强制恢复入口。它直接调用 Host 侧恢复路径，不经过架构师、Supervisor 或团队工具。

执行顺序：

- 停止当前一代团队工作；
- 取消运行中的全部团队 Agent；
- 清空等待中的同步提问；
- 清除成员停止状态和 Supervisor 提醒计数；
- 将账本重置为空白新账（含 `revision=1`、`balanceRevision=1`、空 `entries`、空 `interactions`）；
- 将 `activeTask` 和 `waitingUser` 设为 `false`；
- 保留成员目录和 Session 历史。

恢复接口返回恢复后的团队快照。错误直接返回给界面，不自动重试。

### 9.4 Preset

恢复 Session 后，每次 `agent/pre-step` 都对齐 Session 记录的 preset 与当前 composition。

这是冷恢复后团队角色工具仍能正常工作的必要条件。

## 10. 持久化

`arch_team` domain 当前有一个 global 值和三张表：

```text
global: role prompt overrides
sessions
ledgers
checkpoints
```

global 保存七类角色的全局系统提示词覆盖值。

`sessions` 保存角色、根、成员目录和架构师 `activeTask`、`waitingUser`、任务清单。

`ledgers` 保存团队账本（含余额、`balanceRevision`、开放交互原文/纠正）；storage-domain 打开时宽读保留原始记录，StateStore 按严格格式解释。

`checkpoints` 保存各检查点角色的上下文锚点与待重放调用。

`sessions` 与 `ledgers` 各有独立 revision；账本额外的 `balanceRevision` 只跟踪余额进展。

## 11. 当前不提供

- 交互 ID；
- 跨 Session 业务查询键；
- 独立 listener 记录；
- `wait_for`；
- Recovery 重投；
- 自动修复坏账；
- 自动重放旧任务。

这些机制不属于当前正常交互和 Supervisor 模型。


## 12. Fork 记忆继承

普通 DSH fork 继承 session 事件前缀，但 DSH 不复制架构师的 SQLite 记忆库。`ArchitectCompactionEngine` 和 `recall_memory` 在首次使用记忆前调用同一个幂等准备逻辑（`src/compaction/prepare.ts` → `src/compaction/inheritance.ts`），并可由 `agent/created` 的架构师路径提前触发；只作用于架构师，不改变指挥官、成员、团队状态或工具权限：

- 只有 `header.isSeeded === true` 或存在 `session/end-seed { inherited: true }` 的继承前缀才会触发准备。
- 只读取继承前缀中最后一个成功、完整且表面替换与摘要一致的 Architect checkpoint；失败/未完成、普通消息、分叉后的新 checkpoint 不算继承来源。
- 来源从插件指定记忆目录（`storages/arch_team/architect_memory`）内的轻量版本索引 `version_index.sqlite` 发现；索引仅保存 compactionId → sessionId/snapshotId/checkpointSeq/sourceThroughSeq，无正文。索引缺失、过期或来源被删时，在目录内现有成功版本库重新发现；找不到一致来源时明确抛错且可重试，不用空库重压或回退更早版本。
- 新会话的目标 DB 为空时，以源库只读版本创建新 DB：保留目标 checkpoint 之前的成功历史 snapshot、slice_number、snapshot_member 成员、memory_event、compaction_run 及 append-only memory_link（两端均已导入的成功事件），并只以目标 checkpoint 的 snapshot 为 active；原子写入后可见。已有目标数据仅在严格匹配同一 checkpoint/active 状态，或该继承 checkpoint 仍在其历史 snapshot 中且分支已推进时幂等通过；冲突或 pending 数据不覆盖。不复制源库、团队账本或状态，不写源库。
- 之后按 `sourceThroughSeq` 继续增量压缩；原 `recall_memory` ref 通过分支 SQLite 索引和分支 session log 继承的原始事件范围召回。多级 fork、删除来源库后继续独立发展和分支独立改写均不互写影响。
