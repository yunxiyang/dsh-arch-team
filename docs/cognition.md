# dsh-arch-team

## 定位

dsh-arch-team 是一个运行在 DeepSeek Harness 上的固定团队插件。

用户在普通会话里只面对架构师。团队内部的指挥官、探索者、检索员、执行者、审查官和操作员对用户是黑盒。

## 团队

```text
架构师
└── 指挥官
    ├── 探索者
    ├── 检索员
    ├── 执行者
    ├── 审查官
    └── 操作员
```

固定职责：

- 架构师：面对用户，决定何时直接回答、何时交给团队、何时结束团队任务。
- 指挥官：组织、分派和汇合团队工作。
- 探索者：文档交付。
- 检索员：基于给定 URL 的网页资料分析交付。
- 执行者：代码与单元测试交付。
- 审查官：功能测试与审查交付。
- 操作员：部署、服务生命周期、运行环境检查和实际机器操作。

专业成员之间不直接传工作。跨类型衔接先回到指挥官，由指挥官重新组织。

## 四类交互

1. 架构师 → 指挥官：`start_work`、`ask_commander`、`reply_commander`、`correct_commander`
2. 指挥官 → 架构师：
   - `ask_architect` / `reply_architect`（消息问答 `async_question`）
   - `notify_architect`（阶段通知，可重复，不记账）
   - `report_architect_result` / `report_architect_failure`（最终收口，结清 work）
3. 指挥官 → 专业成员：`delegate`、`correct_member`、`member_stop`、`member_reply`
4. 专业成员 → 指挥官：
   - `ask_commander`
   - `notify_commander`（阶段通知，可重复，不记账）
   - `report_commander_result` / `report_commander_failure`（最终收口，结清 task）

`notify_architect` 与 `notify_commander` 只发送阶段通知（goal/status 非空），汇报自最近一次工具结果以来完成的进度和仍存在的问题；它们不结束当前工作、不修改任务清单、不改变账本。架构师只有当前活动轮明确由用户输入发起时，`notify_architect` 才用 `next-turn` 排队等下一轮一起注入；通知轮、其它来源轮和无活动 loop/空闲时都用 `steer` 插入 `next-step` 并唤醒（空闲时由 host 的 steer 开始新 turn）。连续尾部的同源通知合并为一批并保持顺序；架构师 `waiting_user` 时不唤醒并暂存 `next-step`，真实用户回复后作为 `arch-team-notify` 专属来源注入。

`correct_member(target, content)` 由指挥官向当前存在开放 task 的直属专业成员发送方向纠正；`correct_commander(content)` 由架构师向当前工作中的指挥官发送方向纠正。两者都直接插入目标的下一步（steer），不改变余额、不结清 work/task，但会把纠正原文追加到对应开放 work/task 的纠正记录；不改变 `balanceRevision`，因此不影响 Supervisor 的余额无进展提醒计数。纠正动作限定在活动团队工作内，`correct_member` 在发送前校验目标成员开放 task，`correct_commander` 在发送前校验当前 `work` 仍开放。

指挥官可以用 `member_stop(target, reason)` 打断一个直属成员。它不创建新的业务交互，只取消该成员当前执行并结清 commander↔member 的 `task/blocking_question`，对应开放原文/纠正记录一并移除；work 与其他成员的交互不受影响。

新的 work 只要求当前没有开放的 work；`activeTask=true` 表示团队会话仍活动，不阻止开始下一项 work。指挥官向成员分派前，目标成员必须没有开放 task，也没有等待中的 blocking_question。architect↔commander 的 async_question 同一时刻只允许一笔开放（任一方向）。

工程师/指挥官和六类被检查点角色（commander 与五个专业成员）另有上下文检查点（指挥官 12K、其他角色 24K，状态按 session 持久化到 storage）：上下文锚点跨 turn 持续累计、每 step 观察，增长达到对应阈值后工具 guard 阻止除其阶段通知工具（`notify_architect` 或 `notify_commander`）外的工具并记录被挡调用；通知成功后重置锚点，由程序按原顺序用原参数通过宿主真实工具管道自动执行这些被挡调用，并把真实结果/错误作为本次通知结果的一部分反馈给模型（无需模型补调；通知失败不重放并保留待执行调用；重复/并发通知只执行一次）。重放遵循宿主工具可见性、权限和其它 guard，不写入伪造的会话工具调用/结果配对；已取消或不再可用的调用不会执行并返回错误。每次成功 compaction 后会注入一对假的阶段通知调用与结果，内容为“压缩成功”；失败压缩不注入新边界。

`delegate` 的交付类型与成员固定对应：document 给探索者，research 给检索员，code 给执行者，review 给审查官，operations 给操作员。混合交付拆成多次分派。成员收到与职责不符的任务时，用 `report_commander_failure` 退回并说明正确承接角色；指挥官据此重新路由。

架构师需要用户回答时，用 `waiting_user` 登记等待；下一次架构师 loop 启动时插件自动清除这个标记。

成员中途提问是阻塞工具调用（`blocking_question`）：成员 `ask_commander` 等待指挥官 `member_reply`，随后原调用继续。架构师与指挥官之间的 `async_question` 不挂起工具调用：架构师 `ask_commander` / 指挥官 `reply_architect`，或指挥官 `ask_architect` / 架构师 `reply_commander`；均由账本记录谁欠谁。

成员可以多次发送阶段通知：

- `notify_commander(goal, status)`：汇报自最近一次 notify_commander 工具结果以来完成的进度和仍存在的问题；发送后继续当前工作，不结束 task，不改变账本，以 steer 送到指挥官下一 step。

成员结束一片工作时只收口一次：

- `report_commander_result`
- `report_commander_failure`

失败和阻塞是正常事实，不伪装成成功。
`report_commander_result.content` 承载最终结论或收口信息，不要求重复之前的 `notify_commander`。

指挥官对架构师也使用同类语义：`notify_architect(goal, status)` 可多次发送阶段通知，不改变 `work`；`report_architect_result` / `report_architect_failure` 每次 `work` 只调用一次，结清 architect↔commander 的 `work`。收口前必须确认所有 commander↔member `task` 已结清。

跨 Session 的团队交付以工具参数 `content` 为准。普通 assistant 文本属于当前 Session 的过程输出。

## 账本

团队账本按以下维度分格：

```text
balance[节点][对端][channel]
```

当前通道：

- `work`：架构师与指挥官的工作交接（`start_work` / `report_architect_*`）
- `task`：指挥官与专业成员的委派和交付（`delegate` / `report_commander_*`）
- `blocking_question`：成员向指挥官发起、调用挂起的提问（成员 `ask_commander` / 指挥官 `member_reply`）
- `async_question`：架构师与指挥官之间的消息问答（`ask_commander` / `reply_commander` 与 `ask_architect` / `reply_architect`）
- `user`：用户与架构师（不计团队净额、不触发唤醒；不保存正文）

方向含义：

- `+1`：已经收到，待处理或待回复
- `-1`：已经发出，等待对端回应
- `0`：账平

一次有效交互同时形成两边：

```text
A → B

A 对 B：-1
B 对 A：+1
```

反向交互成功后，两边同时归零。

账本守恒关系：

```text
balance[A][B][channel] + balance[B][A][channel] = 0
```

全节点总和恒为 0。

总账为 0 只表示账本完整，不表示没有未完成交互。

团队通道 `work`、`task`、`blocking_question`、`async_question` 的每个分格最多一笔开放交互，余额只能是 `-1`、`0`、`1`；`async_question` 同一对端同一时刻不能双向同时开放；`user` 不纳入单笔限制。

账本为单一严格格式，同时保存当前未结清的团队交互原文：每笔包含 channel、from、to、body、delivery（仅 task）、createdAt 与 corrections（原样纠正记录）；body、createdAt、balanceRevision 等均必填，且开放余额必须与交互的方向、路由、成对和 task 交付类型一致。建立/结清与余额在同一次账本写入中完成；已关闭交互的正文随记录移除，不保留已关闭历史。缺少字段或内容不一致的新格式记录会明确报错，不自动补正文或补记录；`revision` 随每次账本写入递增，`balanceRevision` 只在余额变化路径递增；Supervisor 的“余额进展”只看 `balanceRevision`。

旧结构仅在能确定（含 `question` 通道或缺少 `interactions`/`balanceRevision`）且逐条所有余额均为 0 时视为不存在账本（读写统一返回 `null`），不转换旧 entries，只读不写盘；首次实际记账生成严格新账 `revision=1`、`balanceRevision=1`。任一非零旧账明确要求显式强制恢复，普通读取/写入/巡检不会覆盖清空或猜测迁移。只有显式强制恢复可清空非零旧/不可读账本并替换为空白新账。

`team_status` 返回以当前角色为中心的个人账本（保留 `role`/`activeTask`/`waitingUser`/`total`/`entries` 兼容字段，新增 `personalLedger` 文本）：列出自己名下开放的团队交互、正负方向与团队净额、完整原文与纠正、谁在等、由谁用哪个工具正常结清；不展示无关成员正文或已关闭历史。Supervisor 提醒直接嵌入同一份 `personalLedger`。

## 工作生命周期

架构师侧维护：

```text
activeTask
taskList
```

`activeTask` 只表示当前团队工作是否仍处于活动期。`taskList` 是架构师维护的自然语言状态板，只保存尚未完成或放弃的任务，每项写 `title`、`note`、`active`。

架构师还可以登记 `waitingUser`，表示当前在等待用户输入。

两种结束方式：

- `team_finish`：任务正常完成，要求团队通道已经结清。
- `team_stop`：用户要求中途终止，结束当前一代团队交互。

`team_finish` 和 `team_stop` 都会清除 `waitingUser`。

`team_stop` 会停止团队 Agent、结清 `work/task/blocking_question/async_question`，并保留 `user` 通道。

Session 被归档时，团队任务停止，Supervisor 不再巡检或恢复该团队。

## Supervisor

Supervisor 处理正常运行之外的停止：

- LLM 收到交互后停止，却没有完成反向交互；
- turn 被终止，欠账没有闭合。

巡检前先校验整个团队账本。账本不守恒时：

- 停止该团队；
- 取消运行中的成员和架构师；
- 清空等待中的同步提问；
- 保留坏账快照；
- 将账本所有 entries 的余额归零，保留账本记录；
- 通知架构师；
- 不重放旧任务。

通知要求架构师基于当前 Session 中已经确认的进度说明已完成和未完成部分，并询问用户下一步。

账本守恒时，只扫描活动团队：

- running 节点不干预；
- idle 且存在正数团队余额的节点被唤醒；
- 指挥官按 `work/task/blocking_question/async_question` 的节点净余额判断，净余额为正才唤醒；净额为 0 时不因仍有开放 question 而唤醒；
- 只有负数余额的节点在等待对端，不唤醒；
- `user` 通道不参与 Supervisor 唤醒；
- 架构师 idle、`activeTask=true`、`waitingUser=false` 且整个团队账本所有 entries 为 0 时，注入收口提醒；
- 旧结构且有任一非零余额的记录只记录 error 并跳过，不自动清理；
- 欠账未清除时允许重复唤醒；无效巡检（running、inbox 非空等）不发送提醒、不增加计数；
- 同一节点针对当前 `balanceRevision` 连续成功提醒最多 3 次：第 1 次正常查漏，第 2 次指出余额无变化、可能遗漏/用错/调用被拒绝，第 3 次为最后一次并要求停下来重梳依赖与工具结果；第 3 次之后若下一次仍满足唤醒条件，不再发第 4 条提醒，直接判定异常并终止当前一代团队工作；只有 `balanceRevision` 变化才清零计数，追加纠正不重置；
- 专业成员通过宿主子代理运行时唤醒；宿主明确无法恢复成员时，停止当前一代团队工作，结清团队交互并通知架构师一次，不自动重试；
- Supervisor 提醒说明它由插件注入，不是用户的输入，并直接附上与 `team_status.personalLedger` 相同的完整个人账本（共享渲染逻辑）；
- Supervisor 提醒本身不产生团队交互，也不修改账本；只有对应工具成功并记账才关闭欠账。

## 恢复

当前活跃团队中，Supervisor 可以：

- 恢复冷架构师根 Session；
- 重新确认固定团队成员；
- 通过 subagent 树恢复并唤醒冷成员。

已归档 Session 不会被恢复。

插件重启后，只有活动且存在正数团队余额的团队才需要自动恢复。

团队输入框提供用户强制恢复入口。它绕过 Agent loop，直接停止当前一代团队、将账本显式重置为空白新账，并把团队恢复到无工作状态；成员目录和 Session 历史保留。该入口是旧结构或不可读账本的唯一清理路径；状态接口对可恢复旧账返回恢复提示。

## 设计原则

设计持续演进。文档描述当前理解，不是永久约束。

正常消息不使用交互 ID、listener 或跨 Session 业务查询来路由。

错误显式暴露，不通过自动补账、静默清零或虚构成功来掩盖问题。
