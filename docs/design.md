# dsh-arch-team 设计

> **文档声明：** 设计永远是演进的。文档永远只能参考；如果发现理解和文档产生偏差，或者发现文档本身有问题，一定要提出来。

## 1. 设计依据

DSH 官方 Team 的基础形态是一个普通根 Session 和挂在它下面的 continuable 子 Agent。根 Session 保存 Team 模式，子 Agent 的成员目录和创建关系由 Session 持久化；浏览器从根 Session 的投影和子 Agent 目录读取团队状态。

DSH 团队由架构师担任 Leader，其他固定角色作为成员。插件按以下关系组织工作：

```text
用户
  ↓
架构师
  └─ 指挥官
       ├─ 探索者
       ├─ 执行者
       ├─ 审查官
       └─ 修补匠（后续）
```

用户面对的是一个正常会话。团队没有另一套用户入口，也没有独立于根 Session 的团队应用。

图中是插件定义的协作归属。探索者、执行者和审查官通过指挥官接收指令、反馈问题并提交结果。DSH Session 的挂载关系属于接入实现，按成员发现、正式投递和冷恢复的实际验证确定。插件按团队身份和角色关系选择交互目标。

DSH 提供 Session、Agent loop、子 Agent 生命周期、消息投递和事件；插件提供固定的角色关系、交互规则、等待监听器和 Supervisor。

## 2. 产品边界

### 2.1 用户可见内容

- 插件面向用户提供一个正常的架构师会话。
- 架构师模式是新会话前可选的 Agent preset；用户选择它之后正常开始对话。
- 用户的第一句输入即触发固定成员的建立与初始化。
- 用户不需要了解指挥官和专业成员，也不需要选择或创建成员。
- 团队的中间协调属于架构师会话内部的实现细节。

DSH 原生界面可以展示和打开成员会话。插件内的用户交互发生在架构师会话。

### 2.2 插件负责

- 创建并恢复固定角色的子 Agent。
- 维护角色名称、职责和允许使用的工具。
- 为角色补齐交互工具与系统提示。
- 投递跨 Agent 消息并保留发起方、接收方和请求对应关系。
- 记录等待监听器、等待用户回答的请求和工作结束事实。
- 记录可用于诊断的团队运行状态。
- 通过 Supervisor 防止工作静默停住。

### 2.3 插件不负责

- 判断探索是否充分、代码是否正确、测试是否足够。
- 替架构师决定何时回答用户。
- 把程序观察到的“成员结束”“Session idle”当成业务完成。
- 另建一套贯穿所有角色的业务状态机。
- 用固定流水线替代指挥官的调度判断。

## 3. 会话和角色

### 3.1 架构师根 Session

架构师就是用户打开的普通根 Session。它负责：

- 接收用户消息并形成用户请求的上下文。
- 在需要时发起或继续一次明确归属的团队工作。
- 将工作上下文、补充要求和用户答复交给指挥官，并接收指挥官的交付或问题。
- 判断当前信息是否足够，决定继续、向用户提问或直接回答。
- 判断本次团队工作是否结束。

架构师可以直接回答用户，也可以将任务交给指挥官组织团队成员处理。具体采用哪种方式，由架构师根据任务内容自行判断。

架构师不持有通用执行工具。它使用插件提供的团队协作能力，以及与用户沟通的正常会话能力。

架构师模式通过独立的 Agent preset 提供。preset 决定该 Session 的角色提示和允许工具；用户在首轮对话开始前选择它，不需要先进入别的模式再切换。

### 3.2 指挥官

指挥官是 DSH 团队里的可续接成员，也是插件内组织、调度和汇合的中心。它负责：

- 接收架构师发起、补充或调整的团队工作。
- 根据任务选择需要使用的专业能力。
- 给专业成员发出完整、明确的指令。
- 接收成员结果或问题反馈。
- 组织后续工作，并通过第 2 类交互向架构师返回交付、问题或阻塞。

指挥官不持有通用执行工具。它可以和架构师、探索者、执行者、审查官交互，但这些交互由插件提供的工具完成。

### 3.3 专业成员

专业成员在同一个 DSH 团队里各自使用可续接 Session。插件将他们的工作交互固定到指挥官。

| 角色 | 负责 | 不承担 |
|---|---|---|
| 探索者 | 阅读与编辑文档；文档内允许出现伪代码 | 不执行程序，不编写或修改执行代码 |
| 执行者 | 编写代码和单元测试，保证程序可执行 | 不对整体功能是否满足用户要求作最终判断 |
| 审查官 | 编写功能测试，审查交付内容 | 不修改代码和文档 |
| 修补匠 | 完成明确指定的局部精准修补 | 不对整体或整块局部负责；后续接入 |

专业成员接受指挥官的详细指令。分派按交付类型选择成员：document 归探索者，code 归执行者，review 归审查官。发现指令有问题时，向指挥官反馈，不自行改写要求或转向其他工作。

角色通过独立的 Agent preset 和工具范围体现职责。插件不依赖程序读取成员的输出内容来臆测它是在“写文档”还是“写代码”。

### 3.4 成员名称和身份

六个角色采用稳定、可读的 Agent 名称：

```text
architect
commander
explorer
executor
reviewer
repairer
```

架构师是树根。文档中如需引用 DSH 固定的根名称，以 DSH 当前的 `lead` 为准；插件对用户的显示名称仍为“架构师”。

插件按所属团队、Session 身份和 Agent preset 校验成员角色。DSH 的成员目录和 Session 记录提供恢复成员身份的依据。

## 4. 创建、恢复与结束

### 4.1 创建

用户选择架构师模式后，第一句消息触发指挥官、探索者、执行者和审查官的建立。普通问候也触发初始化。修补匠随旁路接入。

DSH 默认限制每棵 subagent tree 同时 8 个 live/materializing child，根 Agent 不占名额；固定团队是 4 个成员，未超出默认容量。容量按进程内 residency 计算，运行中、正在停止和有 pending inbox 的成员都占名额。冷恢复在容量边界前直接失败，命中时显式报错，不静默等待或丢弃交办。

创建子 Agent 需要：

```text
按 DSH 接入方案确定的创建方
固定的成员名称
该角色的 Agent preset
固定的 continuable 子 Agent 模式
所属团队的成员目录记录
```

DSH 创建 continuation 子 Agent 必须向 child inbox 提交初始 prompt，Agent 才会启动；不能只用空 prompt 注册成员。固定成员的创建输入是一段明确的“成员就绪，等待指挥官工作”说明，不包含业务工作，也不触发模型生成团队内容。`delivery: 'caller'` 使这次就绪工作只回给插件，不向架构师自动投递结算通知。职责和上下文通过 preset、`setup(agentCtx, agent)` 与注入内容建立。

Agent 发布前完成 scoped 工具、系统提示和 listener 安装；初始 activation 输入被成员 Session 接收并形成持久 Session 后，插件才把成员视为可用。插件据此保存目录关系，而不是把“创建了一个内存句柄”或尚未启动的就绪输入当成成员已就绪。

首句已进入架构师 Session 后，插件初始化固定成员。实现阶段验证第一次 `agent/pre-step` 能否安全完成创建和持久化，以及首句触发与成员可用之间的衔接。初始化失败时显式报告错误。

后续 turn 遇到已有完整成员目录时只做一致性校验，不重复创建成员，也不重复发送就绪 prompt。

创建成功的标准是子 Agent 的可持久化目录记录和 Session 都成立，而不是只创建了一个内存句柄。

### 4.2 恢复

同一架构师 Session 重新打开时，插件根据以下事实恢复成员身份和协作关系：

```text
根 Session 的团队模式
DSH 团队目录中的固定成员和 Session 身份
插件定义的角色及交互方向
已持久化的 Agent preset 选择
```

恢复时不因页面重新打开而重新创建同名成员。缺失成员会显式报出实际错误，不能静默替换成另一个 Session。

### 4.3 本次团队工作

团队会话长期存在；团队工作在架构师决定交由指挥官参与后形成，并持续到架构师判断它结束。

```text
团队 Session
  = 稳定身份和成员关系

本次团队工作
  = 围绕已交给指挥官的用户请求形成的持续协作
```

`workId` 标识一次持续团队工作。它首次形成于架构师决定让指挥官参与某项用户请求时；已有请求仍属于本次团队工作时，用户在途中补充约束、回答团队问题或改变方向，继续沿用原 `workId`。用户提出独立的新要求时，架构师形成新的团队工作。

架构师可以直接回答用户，不必为每个用户 turn 建立团队工作。第 1、2 类交互都引用 `workId`，让团队执行期间的输入与另一项独立请求保持清楚归属。

一名成员完成一项工作后，会保留 continuable Session。之后再把新工作交给同一成员时，插件复用该 Session，不重复创建成员；后续请求和结果响应仍保留在 Agent 对话历史中。

固定成员会话长期保留，意味着上下文会持续增长。DSH 可以在单个 Agent Session 内压缩历史，但 compact checkpoint 是恢复用的有损语境，不是交互账本。插件交互记录要独立保存可追溯的输出和结果引用；需要追踪很久以前的结果时，从交付记录和对应 Session 引用恢复，不要求当前模型上下文一直载入全部历史。

插件为每个固定角色保留一个成员身份。探索者、执行者、审查官继续使用各自已有的 Session 接收指挥官的后续分派。`startActivation` 为新成员建立 Session，已有成员通过后续投递接续工作。已有 Session 的传输探针及来源边界见 §5.3。

架构师显式结束本次团队工作后，成员 Session 和对话历史保留。插件取消对应 listener、停止 Supervisor 巡检，并清理仅属于本次工作的活动等待。

架构师结束一项团队工作后，同一组固定成员继续服务于后续工作。

成员初始化只发生一次。后续每次架构师发起团队工作时，插件继续使用已恢复的成员 Session，不重新生成固定成员，也不发送就绪 prompt。

## 5. 交互设计

本章定义 dsh-arch-team 自己的交互契约。DSH 子 Agent 能力是执行接口，不是团队协作语义的最终保证。

先区分三种投递路径：

```text
activation
  → 建立成员，并启动该成员的首次工作
  → result 描述这次 activation 的收尾，可以等待

send_message
  → Agent 到 Agent 的 steer 投递
  → 保留真实成员 sender
  → 返回收件箱 messageId，不返回处理结果和业务结果

subagents.prompt()
  → Host 面向浏览器的 queue/steer 投递
  → 冷恢复已有 Session
  → 返回收件箱 messageId；消息 source 是用户输入
```

这三种事实提供 Session、Agent loop、投递和原生运行生命周期。它们没有替插件提供一项完整业务请求的发送方身份、等待关系、结果配对和恢复责任。

一种适合 agent-to-agent 协作的传输并不自动具备请求身份。`send_message` 的收件箱回执携带 messageId；它没有插件 interactionId，也不返回对这次消息的业务回应。`prompt()` 可以续接已有 Session，但当前 source 是浏览器用户；它适合作为 Host 对既有会话的投递路径，不能直接冒充架构师、指挥官或专业成员之间的业务交办。

这一缺口需要在实现时显式解决。插件角色工具将交互身份写入请求内容，并保存 messageId、输入事件位置、归属 turn、结果引用和 sender Session。第 1、2 类另外保存 workId 和恢复到对方 Agent 的条件。底层选择哪种投递，以它是否保留正确的 source 边界为准；如果现有投递接口只能产生浏览器来源，插件就不把该路径视为成员交办的完整实现。

它们只承担会话、投递和结果 observation 的基础能力。官方 subagent 消息机制不能保证目标 Agent 形成任务终态：目标异常结束 loop 后，Session 和目录仍然存在，工作却可能无人推进，表现为僵尸 Agent 和悬空任务。

因此插件的可靠性来自自己的交互索引和 Supervisor，不以官方消息送达或 Agent 进入 idle 作为工作结束。

### 5.0 四类团队交互

1. **架构师 → 指挥官**。异步发起、补充或调整团队工作，也可以答复对应的指挥官问题。
2. **指挥官 → 架构师**。异步请求判断、报告交付或说明阻塞。架构师需要用户时登记 `waiting_user`，答复沿原问题接回。
3. **指挥官 → 探索者、执行者、审查官**。异步分派固定类型工作。指挥官通过 `wait_for` 等待这次分派的交付或明确失败。
4. **探索者、执行者、审查官 → 指挥官**。成员同步提问并在原工具调用中接回明确回应。成员也通过这个方向报告本片工作的结果或失败。

前两类共同构成双向协作。双方各自在正常的 Agent loop 中处理输入，都可以主动发起交接。补充、追问、方向调整、交付和阻塞沿同一个 `workId` 延续。需要等待对方时，Agent 可以登记等待监听器并结束当前 turn。

后两类是指挥官与三种固定类型成员之间的分片执行。跨类型工作由指挥官重新组织。成员在第 4 类中报告交付或失败时，插件将报告接回相应的第 3 类分派。成员中途提问时，分派继续等待最终报告。

四类交互共享投递、持久交互身份、显式交付和等待监听器这些基础设施，但监听器所等待的事件不同。`workId` 用于工作连续性和第 1、2 类配对；`interactionId` 用于具体的一次交接、分派或问答。

四类交互每一类都对应账本上一对 `+1`/`-1`：第 1、2 类使架构师与指挥官互为一对端，第 3、4 类使指挥官与每个成员各成一对端。每个节点对它的每个对端各维护一个分格净额，Supervisor 据以判定欠账（§6.5）。

### 5.1 和 train-agent 的实际差异

这里只比较交互控制，不比较训练业务。

train-agent 的实际链路：

```text
Worker 调 consult_expert(question)
→ ExpertQueue 生成或保存 requestId，进入全局串行队列
→ prompt 进入同一个 Expert Session
→ 监听 agent/status = running，确认 turn 已经开始
→ 收集 assistant/message 最终文本
→ 监听 agent/status = idle，按 requestId 返回原 Worker

启动超时
→ 显式失败

turn 启动后提前停止且没有结果
→ 监控显式中止并报错
```

Worker 自身的等待是另一条闭环：

```text
wait_for
→ 保存 listener 并结束 turn
→ TaskEvents 触发 listener
→ steering 唤醒 Worker
→ Supervisor 检查 Worker 已停止但没有 listener 的悬空状态
```

这条链路的可靠性来自三部分共同作用：

```text
ExpertQueue
  → 同一 Expert Session 全局串行运行，避免两个 Expert turn 争用一份对话状态
  请求索引
  → requestId 把一段 Expert 回答绑定回原 Worker 工具等待
  原生事件观察
  → running 证明本次 turn 已启动
  → assistant/message 保存本次回答文本
  → idle 结束本次 Expert 调用
  → 启动超时、运行中停止或回答为空都显式报错
```

它是一个共享 Expert 会话加插件工作账本，不是通用 Agent 团队：Worker 和 Expert 没有共用的成员树，`requestId`、串行队列、in-flight 等待和 Supervisor 都由 train-agent 自己的程序维护。`wait_for` 也不属于同一次 Expert 调用，而是让 Worker 结束当前 turn 后仍有一条由插件保存的等待监听器。

Worker 主动提问采用同步工具调用：Worker 当前 turn 停在 `consult_expert`，等 Expert `running`、回答和 `idle` 形成后，`requestId` 对应的 Promise 才结束。训练长任务中的 `wait_for` 是另一条流程，不改变 `consult_expert` 的同步答案语义。

DSH 原生交互的能力：

```text
send_message
→ 由精确 live sender 向同树目标收件箱 Admission
→ 目标 running 时在下一步读取，inactive 时可冷恢复
→ 保留 agent-message sender
→ 返回 messageId，不返回处理结果

activation
→ 调用方创建目标 Agent 的一次 activation
→ activation.result 在驻留收尾时返回其捕获的 output、structured、diagnostic 和 stopReason
→ delivery caller 只返回结果；delivery parent 另投结算通知

wait_agent
→ 只等待调用者下一步的任意新收件箱输入
→ 返回 timedOut，不识别相应的交互

settlement
→ 子 Agent 完成后通知直接父 Agent
→ 不能普适地替代任意方向的结果接回
```

判断：

```text
DSH activation lifecycle
  能承担成员创建、首次工作的启动和 caller 侧 residency 收尾
  result 的 output 是整段 residency 的最终 assistant 文本，不是哪一次 interaction 的独立回执
  不能把后续所有投递都当成新的 activation；同一 childId 再次启动会返回 DUPLICATE_CHILD

DSH send_message 的 sender 与 Steer 投递
  能承担成员之间的消息传输，保留 agent-message source
  不能承担请求身份、完成判定、回应配对和悬空恢复

subagents.prompt() 的冷恢复与队列投递
  能承担 Host 向已有 Session 输入工作的传输片段
  当前消息 source 是浏览器用户；它作为 Host 投递证据，正式成员交办另走真实 sender 路径

DSH parent settlement
  能提供直接父 Agent 在线时的即时通知
  父 Agent 不在线或投递失败时只记运行日志
  插件持久结果与 Supervisor 负责补接回

wait_agent
  能等待调用者下一步的任意新 inbox 输入
  不能识别指定的 interactionId，也不能证明某次请求已完成

插件的 interactionId、source、等待监听器与 Supervisor
  负责工作输入来源、成员问答配对、工作或分派接回和唤醒路径

train-agent 的共享 Expert Session 与串行 ExpertQueue
  是本设计不复用的业务外机制
  本设计为固定角色保留各自的 continuable Session，按 workId 关联工作
```

所以选择不是“使用原生消息，还是使用 train-agent 机制”。正确落点是：

```text
DSH 负责 Agent loop、消息 Admission、Session 恢复和原生 run 生命周期
工具、运行 listener 与 Supervisor 负责 交互身份、发送方与接收方关系、工作终态、等待和结果接回
```

因此 `send_message` 和 `prompt()` 都只能替代传输片段。activation 的结果对应一段 residency 的收尾，可能覆盖多个请求，也不能当作每个 interaction 的独立结果。

对 dsh-arch-team，原生方式在 Session、Agent loop 和消息投递上更好，在完整交接边界上更弱。原生提供可续接 Session、Sender source、冷恢复和 Agent 运行生命周期；插件还需要建立 `workId`、交互身份、工作输入归属、显式交付边界和等待监听器。

第 1、2 类围绕 `workId` 建立异步双向交接。双方在各自的 Session 中推进。插件保存交接，并在投递或恢复前检查所属工作仍有效。接收方空闲时唤醒它，正在运行时就把交接送入它的 Agent loop。发送方根据是否还有工作可推进决定何时等待。

`workId` 不是 Session 的替代。架构师和指挥官各自只有一个连续 Agent Session，同一 Session 可以先后承载多个工作。进入 Session 的输入仍按该 Agent 的 turn 顺序处理；插件按显式 `workId`、`interactionId` 和待回复关系识别输入归属，不把“当前活跃工作”或“最后一个工作”自动当成某条消息的上下文。

第 3 类使用带 `wait_for` 的异步委派：

```text
指挥官向成员发出类型分派
→ 插件保存分派、目标成员、所属工作、分派内容和完成条件
→ 注册绑定这次分派的 wait_for
→ 指挥官结束当前 turn

成员处理
→ 成员在自己的 Session 内完成这一片工作
→ 插件观察本次分派对应的完成事实

恢复
→ 按原分派唤醒指挥官
→ 指挥官读到本次交付或明确失败，继续组织团队
```

第 4 类保留类似 `consult_expert` 的请求与回应语义。成员向指挥官提出明确问题后，原成员工作等待本次判断；回答形成后，成员沿原 Agent loop 继续，不把这次问答当成一个新的团队工作。

`send_message` 和 activation 仍可作为目标 Session 的传输与运行承载；messageId 只表示收件箱接受，不表示本次交接已经完成。第一次 activation 的 `result` 是一段 residency 的收尾事实，不能作为每个 interaction 的独立业务回执。

DSH 的 activation 把初始任务送进目标收件箱，状态按“仍有输入或子 Activation、running、waiting、settled”结算。一次长工作过程中可能经历多个 turn。模型在其他 turn 中形成的最终回答仍可通过 Agent Session 观察；activation 的 `result` 在这个 Activation 资源释放、收尾完成后形成。插件因此把 activation 当作原生运行生命周期，把插件 interaction 当作业务请求身份，两者显式关联。

这段 lifecycle 的边界需要明确：首次 activation 若在目标处理输入时保持驻留，它可以持续消费该 residency 的多个 FIFO turn；它仍不是“每次再投递都能等待一个新 result”的 RPC。对已存在的固定成员，后续交办进入同一个 child Session，由新的 messageId 和事件边界区分工作；同一次 residency 的 activation result 可一并包含这些工作后的最后一段 output，业务配对仍以 interaction 和显式交付为准。

固定成员已经有持久化 Session 时，后续工作进入这个已有 Session，并以该输入的持久化边界和后续 Session 事件取得工作结果。`ctx.subagents.prompt()` 已实测的传输行为是：

```text
prompt({ delivery: queue })
→ 当前工作结束后再开启新 turn
→ 返回 messageId

prompt({ delivery: steer })
→ 目标下一个 step 读取
→ 返回 messageId
```

`prompt()` 的回执只证明 inbox 接收。目标已驻留时，新输入沿用当前 Agent 实例；目标已释放时，冷恢复形成新的 Agent 实例。它的 source 是 `user` 并带 rpcId，不是 `agent-message`；因此它证明的是浏览器/Host 对子 Session 的投递，不是角色工具的正式发送方事实。`subagent/start` 发布运行片段身份，`subagent/end` 发布该片段的停止原因。它们描述 Agent 运行生命周期，不是某条工作输入的业务完成回执。

原生 assistant 文本和运行片段收尾不能直接作为本次交互回答。目标可能在 final assistant message 后继续执行工具，`subagent/end.lastAssistantMessage` 也可能是另一段运行的结果。插件因此把交互输入、目标 turn、明确工作交接和等待监听器分别记录；缺少本请求的明确完成事实时，不以最近一条 assistant 消息猜回答。

在冷恢复投递到 Agent 开始执行之间存在短窗口：prompt 已返回 messageId，而插件尚未观察到目标执行。插件记录输入身份和 `awaitingRun`，接受同一 child Session 随后出现的运行事实，不据此重发 prompt。超过实现定义的真实运行观察窗口仍未出现目标执行时，显式报告为运行生命周期无法确认，保留原输入身份供诊断。不能用“最近一次 Agent”或“最近一条 assistant 消息”补猜。

以下路径按目标 Session 的实际处理取得交接或委派的交付：

```text
架构师把一项工作或工作补充交给指挥官
→ 这次交接归属于明确的 workId
→ 指挥官审查本次输入，把属于探索、执行、审查的工作分别组织
→ 指挥官通过第 2 类交回团队交付、问题或阻塞
→ 架构师被唤醒，继续原 workId 的判断

指挥官向专业成员委派一片类型工作
→ 插件把已归入探索、执行或审查类型的一片工作交给对应成员
→ 指挥官登记绑定本次委派的 wait_for
→ 成员在自己的 Session 完成这片工作，不私自带入另一个类型
→ 按原委派唤醒指挥官

成员向指挥官问一个问题
→ 插件等待指挥官对这个问题形成判断
→ 同一 member_report 工具调用得到该回答
```

原生 `wait_agent` 等待调用者下一步的 inbox 输入。插件通过持久交互记录将第 1、2 类交接送回对应工作，通过 `wait_for` 将第 3 类分派结果接回指挥官。第 4 类问题通过自身的交互身份接回成员。

各阶段的持久化顺序：

```text
1. 发起交互
   写入 workId、interaction、发送方与接收方
   → 等待根 Session flush 成功
   → 调用原生投递或 activation
   → 把 deliveryReceipt 补写进 interaction
   → 等待根 Session flush 成功
   → 需要跨 turn 等待时，在结束 turn 前持久登记等待监听器

2. 交接、分派结果或问答回应形成
   保存内容及其工作归属
   → 第 1、2 类进入接收方的 Agent loop
   → 第 3 类按 wait_for 唤醒指挥官
   → 第 4 类完成原成员问答工具调用

3. 目标异常停止
   写入未完成或无结果事实
   → 等待根 Session flush 成功
   → 保留原 interaction 与 listening 状态
   → Supervisor 尝试恢复原目标
```

Session 的 append 只提交进程内日志；调用 `ctx.sessions.flush(session)` 会等待 durability listener 正常返回，但它返回的 boolean 只说明是否有人参与，不能单独证明选中后端写成功。上面的“写入”指 append、flush 正常完成，并且实际后端读回插件状态。不能把 batching 窗口中的内存事件当成崩溃后可恢复事实。

如果进程在持久化本次交接后、DSH 接受投递前崩溃，恢复时看到 `awaitingDispatch`，插件可以重新尝试同一次原生投递。

如果进程在 DSH 接受投递后、持久化 deliveryReceipt 前崩溃，恢复时看到 `dispatching`。DSH 没有提供根据插件 interactionId 查投递结果的接口，插件把这次投递报告为结果未知，不能自动重发。

如果进程在结果已形成、发起方尚未接回时崩溃，结果仍保留在 interaction 中；恢复原发起方时，在对应的交互接续边界交付结果，不把它伪装成新用户问题。

不能丢掉结果、回到普通空闲，也不能重新创建另一个交互。

### 5.2 原生 Team 的历史风险

官方 Team 的多人协作并非“消息工具已存在，所以协作可靠”。它的代码和设计记录显示过这些实际边界：

```text
独立 roster / mailbox 与 subagent 生命周期重复
→ Team 成员、消息和 Agent Activation 曾各自维护状态

消息与结果通知排序
→ 早期后续消息可能晚于子 Agent 结算通知到达
→ 现用统一 Steer 投递和结算观察修正

等待对象错位
→ 早期 Team wait 会被成员活动或无关 inbox 输入结束
→ 现在 wait_agent 只看调用者下一步 inbox

过期的 roster 或历史消息
→ 历史成员名不能重新授予任务权限
→ 历史 mailbox 的未投递消息不会自动恢复投递

中断绕过子 Agent 授权
→ 早期 Team interruption 直接 cancel Agent
→ 现在必须走 subagent 的祖先授权与取消语义

生命周期收尾竞态
→ 中断后、Agent 活跃期结束前接受的后续消息会停在队列
→ 当前 continuation 测试实际验证了 parked，而不是自动消费
→ 需要再发生一次 waking 投递才会处理

长期驻留
→ 仅存在于 idle Agent inbox 的注入上下文可让 Activation 继续驻留
→ host completion 会等待真正的子工作与资源释放，但不会等待只有 idle parked inbox 的 subtree
→ 该 Activation 的 result 保持未结算，原消息也不被 host completion 消费或丢弃

已接受消息落盘窗口
→ 进程崩溃时，已进入 inbox 但未进入 Session 日志的消息不会自动重放

跨进程
→ 收件箱和 Activation 所有权只在单个 harness 进程内成立

当前限制（已经从历史 bug 收敛成明确边界）
→ Team 任务变化不会结束 wait_agent，也不会自动唤醒成员
→ 只有祖先 Agent 能 interrupt 后代；中断不会释放任务 owner
→ 冷成员不会因通知而自动恢复，闲置成员也不会因任务变化自动启动
→ Team 根不可用时，遗留成员不能继续拥有当前 Team 的操作权限
→ 历史 team/message 记录可读，但不能恢复为当前可投递消息
```

官方 Team 当前已用子 Agent 目录替代独立 roster，用统一 Steer 消息修正一部分顺序问题，将任务板与 inbox 分开。历史记录和旧版本数据仍可读取，但不代表旧消息会被重新投递或旧成员记录能重新授权。

对新插件的影响：

```text
DSH 的原生 Team 可作为承载与观察方式
不能作为“团队成员永远会接任务并能给出终态”的保证
插件必须自己保留 active interaction 与 listening 状态
Supervisor 必须能唤醒已停止但没有结果的成员
跨进程和无法落盘的投递行为要显式承认，不能静默重放
```

原生 Team 的很多问题已经修复；本设计吸收的是那些仍会影响架构师团队的生命周期风险，不复刻旧 roster、旧 mailbox 或旧 Team 工具，也不把 task board 变化当成员唤醒信号。

### 5.3 底层投递事实

官方子智能体提供两种可以复用的 transport 事实：

```text
send_message
  → 向同树 Agent 的收件箱送达一条消息
  → 工作中的目标在下一个 step 收到，闲置目标开启 turn
  → 保留真实成员 sender；只允许同一 subagent tree 内的 Agent 调用
  → 送达成功只证明收件箱接收了消息

subagent settlement
  → 子 Agent 自然结束后，结果通知其直接父 Agent
  → 父 Agent 在线且闲置时被唤醒，工作中则收到 steer 输入
  → 结果包含子 Agent 的最终输出与停止原因
  → 父 Agent 不在线或投递失败时，这次通知只记运行日志，不自动补发
```

这两种事实不互相替代。投递成功不等于工作完成，某次 turn 结束也不等于跨轮任务完成。插件必须保存交互身份、所属 work 或分派及等待监听器，再将回答接回原 Agent loop 或原成员问答。DSH 的 accepted-but-unlogged 消息也不自动重放；等待监听器已经 triggered 而发起方尚未接回时，由 Supervisor 按原 listenerId 和 interactionId 完成一次唤醒。收件箱、Agent 和 ownership graph 属于进程内状态，跨进程协作仍需持久 lease 与 mailbox 协议。

插件单独记录 Agent 异常停止的原因。已形成的报告按原交互接回。目标停下且尚未报告时，交互保持未完成；由 Supervisor 按账本净额判定——任一格净额 ≠ 0 即唤醒该节点还账并补齐唤醒路径，所有格净额 = 0 则合法静默。投递或唤醒遇到确切错误时，插件显式报告交互错误。

官方 `wait_agent` 在调用者的下一步等待收件箱输入。它返回 `timedOut: false` 只表示有新输入待投递到模型，不表示某个指定交互已经成功。团队交互使用它时必须结合请求身份和目标，而不是把任意新输入当成答案。

等待可以跨 Agent turn，但必须绑定一条可命名的等待监听器。团队成员完成跨 turn 工作后，插件触发对应监听器并按原工作交接或分派接回发起方；进程崩溃或发起方 Session 已释放时，按持久 listener 和 interaction 恢复。原生 `wait_agent` 不能识别这种请求配对。

实现交互时有两条正交路径：

```text
工作交付
  → 向目标 Agent 的 continuable Session 发起一次工作
  → 首次创建使用 activation，已有 Session 使用带 identity 的输入投递
  → 由目标针对本次交互的明确工具报告取得回答

中途反馈或请求
  → send_message 进入目标收件箱
  → 目标 Agent 在其 Agent loop 中读取并处理
```

`delivery: 'caller'` 的 activation 把 residency 收尾结果交回调用方；`delivery: 'parent'` 才会自动向直接父 Agent 投递结算通知。Agent 之间的主动消息来源为 `agent-message`。两者都不能自动携带插件定义的完整交互生命周期；插件在它们之外保存请求索引、发送与恢复事实。

第 1、2 类的每次交接保存 `workId`、`interactionId`、发送方、接收方和本次内容。需要等待时，插件保存对应的等待监听器。对方形成新交接时，监听器被触发，接收者按原工作继续。

第 3 类委派保存本次分派和 `wait_for` 条件，指挥官结束当前推进，成员完成后按原分派唤醒。第 4 类成员请求保持原成员工具调用等待本次明确回应，成员在同一执行中继续。

activation promise 的收尾事实由插件监听；已有 Session 的 messageId、事件边界和工作身份由插件关联。`delivery: 'caller'` 让插件作为结果观察者，Caller 模式不存在监听者时，activation 的 promise 失去结果归属。一个 local Activation 是 Agent residency epoch，可以消费多个 FIFO turn；residency 收尾的最终文本不是每次请求的独立回答。

固定成员已有 Session 时，第 3 类委派向子 Agent 的已有 Session 投递本次工作并登记完成条件。插件保存本次输入、messageId 和归属 turn。输入归属先从持久日志确认该 messageId 被哪个 turn 消费；单条输入的归属已经通过重放探针。本次分派可以跨多个 turn，但完成只由本次 interaction 的明确报告形成；运行片段只用于记录停止原因和诊断，不由最近一条 assistant 文案猜测。成员工作所需的 source 和交互身份语义进入实现验证，不能用浏览器 source 来代替。

已有 Session 的投递选择需要分开记录：

```text
ctx.subagents.prompt()
  → 已实测能冷恢复和续接 Session
  → source = 浏览器 user + rpcId
  → 证明了传输路径，不证明成员 source

send_message
  → 已实测保留 agent-message source
  → 由精确 live sender 发起，允许同树 target
  → 工作流直接调用时没有 capture result

正式成员交办
  → 以真实 sender Session 发起
  → 携带插件 interactionId
  → 插件保存 messageId、输入位置、归属 turn、结果引用
```

`send_message` 和 `prompt()` 各自覆盖了这条契约的一部分。设计保留插件角色工具作为唯一模型可见入口，底层按“真实 sender + 输入位置 + 结果捕获”选投递；当前 API 不能同时提供三者的地方，作为实现缺口显式验证，不能用浏览器 source 伪装成员来源。

第 3 类分派和第 4 类问答共享输入归属。插件先登记交互，记录投递回执，再将目标 Session 中的输入关联到实际处理的 turn。两者分别接回各自的结果。

```text
第 3 类分派
  → 成员显式报告本次分派的交付或失败
  → 插件持久保存报告，按分派的 wait_for 接回指挥官

第 4 类成员问答
  → 问题送入指挥官会话，空闲时唤醒指挥官
  → 指挥官通过插件提交对该问题的明确答复
  → 插件按问题身份将答复接回成员原调用
```

成员问题保留对原分派的引用。指挥官处理问题期间，分派继续等待成员的交付或失败。投递回执、输入进入 turn 和 Agent 提交报告是分别记录的事实。单条输入归属已由重放探针验证。连续投递、排队和冷恢复仍需分别验证。

异常分支：

```text
投递失败
  → 显式失败给调用方，不留下虚假的进行中请求

目标异常停止、最终结果已经形成
  → 结果和停止原因回到发起方，由发起方判断后续

目标停止、没有最终结果、保留未完成交互
  → 由 Supervisor 按账本净额判定：任一格 ≠ 0 则唤醒该节点还账并补齐唤醒路径
```

这些是记录连接与唤醒路径的事实，不替架构师或指挥官判断内容是否合格。

### 5.4 架构师到指挥官

交互形式：

```text
异步团队工作交接
```

架构师通过第 1 类交互发起、补充或调整团队工作，也可以追问或答复。插件将交接投递到指挥官的可续接 Session，保存交互身份、`workId` 和本次输入。

架构师发出交接后可以继续处理手头工作。需要等待时，插件登记等待监听器，架构师可以结束当前 turn。指挥官通过第 2 类发来相关交接时，监听器触发，架构师沿原 `workId` 接回。

架构师的补充、方向调整或答复沿用所针对的 `workId`。如果架构师判断用户提出了独立要求并决定让指挥官参与，插件为这项独立工作建立单独的 `workId`。

指挥官需要架构师判断时，通过第 2 类交互提出；用户在团队执行期间补充约束或改变方向时，架构师通过第 1 类交互把这次输入归入原 `workId`。

一次交接必须有唯一交互身份。插件不能把“指挥官最近一次发言”当成“架构师本次交接的结果”，也不能把另一个 `workId` 的交付混入当前工作。多个工作同时存在时，每项工作分别使用自己的待回复交互或等待监听器；一个工作等待团队交付，不阻断另一个工作已有交接的接回。

指挥官可以跨多个 turn 组织工作，综合后按原 `workId` 交付。每次交接有独立的 `interactionId`。明确回应某一问题时，另引用该问题的交互身份。指挥官中断或失败时，插件记录实际情况并按原交互检查监听器与唤醒路径。

### 5.5 指挥官到架构师

交互形式：

```text
异步反向工作交接
```

指挥官通过第 2 类向架构师提问、答复、报告交付或说明阻塞。交接引用正在处理的 `workId`。它可以主动发出消息，或对架构师发起的具体问题做出回应。

```text
ask
  → 请架构师判断，或请架构师向用户取得必要信息

reply
  → 答复架构师提出的具体问题

report
  → 已形成团队交付，请架构师判断是否足够

blocked
  → 当前无法继续，携带已观察到的事实和原因
```

架构师接到交接后沿原 Agent loop 判断。它可以直接答复指挥官、根据交付回答用户，或在需要用户信息时登记 `waiting_user`。用户答复到达后，架构师将需要给指挥官的信息通过第 1 类交互送回原 `workId` 及对应问题。团队工作由架构师显式结束。

```text
指挥官向架构师提出一个需要用户信息的问题
  → 架构师判断确实需要用户
  → waiting_user
  → 用户回复
  → 架构师沿原 workId 继续
  → 需要团队继续时，发起第 1 类交互
```

用户回复属于这条已有请求，不作为另一个无关任务广播给所有成员。

### 5.6 指挥官到专业成员

交互形式：

```text
delegate
```

探索、执行、审查是固定的三种类型分片。指挥官通过 `delegate` 把当前工作中属于某一类型的一片交给对应成员，成员在自己的可续接 Session 中完成这片工作。

这是异步委派。指挥官发出分派后登记绑定本次分派的 `wait_for` 完成条件，并结束当前 turn；成员完成这片工作时形成本次分派的完成信号，插件随后按原分派唤醒指挥官。`wait_for` 绑定的是该完成信号，不是任意 inbox 消息；成员进入 idle 也不构成完成。

专业成员之间没有直接的工作传递。一片工作的结果需要探索者、执行者或审查官之间衔接时，结果先回到指挥官，由指挥官重新组织下一次 `delegate`。

工作的最终结果包含以下可判断的结束信息：

```text
stopReason
本次成员工作的明确报告正文
可选结构化结果
诊断信息
```

成员的显式报告给出交付或失败。运行停止原因随报告或恢复提示一并记录，供指挥官判断如何使用报告或继续组织工作。成员需要指挥官判断时，发起关联原分派的第 4 类问答。

成员需要等待外部条件时，沿原分派登记等待监听器。需要用户信息时，成员向指挥官提出第 4 类问题，由架构师在用户会话中取得所需信息。

成员可以跨多个 turn 处理。插件把成员的明确交付或失败按原分派接回指挥官，并保留相关运行事实。指挥官综合各类型交付，通过第 2 类向架构师报告。

### 5.7 专业成员到指挥官

交互形式：

```text
member_report
```

成员需要指挥官判断时，插件把问题关联到原分派，为该问题生成独立的 `interactionId`，并按团队角色关系投递给指挥官。

成员通过 `member_report(kind=question)` 向指挥官同步提问。插件保存这个请求与父工作、成员、指挥官之间的关系；指挥官对这次问题的回答完成原工具调用，成员在同一 turn 中继续。`member_report(kind=result|failure)` 是本片工作的明确交付，交回指挥官后再由它决定是否需要其他类型工作。`send_message` 的送达回执只表示消息被收件箱接收，不能替代问答或工作交付。

该请求必须带有：

```text
发起成员
相关交互身份
问题或需要的判断
```

只有指挥官可以处理专业成员的请求。其他专业成员之间不建立直接协作链。

请求与回应的完成条件：

```text
问题进入指挥官 Session
  → 只是已投递

指挥官通过插件提交问题的 interactionId 和答复
  → 插件保存答复，并完成对应成员的 member_report(question)

成员在收到回应后继续工作
  → 仍属于原成员工作请求
```

DSH 的 inbox 插入事件表示消息进入下一步输入，不表示目标模型已经理解了这条请求；运行态 claimed 也不是模型已理解的回执。持久日志可以通过 inbox splice、同一 message id 的 `user/message` 和其所在 turn 证明输入归属，但这只能确定输入被放进哪个 turn，不能确定业务交付已完成。插件因此保留“已送达”“输入已归属 turn”和“最终回应已接回”三个不同层级。需要更强的处理确认时，由 Agent 使用结构化 `member_report` 显式报告。

插件投递的交互输入在交互记录中区分 transport 与来源：例如 `architect`、`commander`、`result`、`assistant`。这些输入进入模型可见请求，但不是用户亲自输入的新任务。实测 `ctx.subagents.prompt()` 会把消息标成浏览器 `user` source 并保留 rpcId，因此成员工作走带真实 sender Session 的原生消息路径；`prompt()` 保留为 Host 传输证据。原生 settlement 或运行观察要经插件写入 `arch_team` 存储域后再接回，不能把兼容的 `subagent-settled` 文本来源当成插件自己的业务状态。

这里不能依赖“最近一条 Agent 消息”配对；每个中途请求必须有独立身份和父工作关系。

### 5.8 并行和结果配对

指挥官可以组织多个成员工作。保存结果时以请求身份和接收方为准，不以“当前最后一条消息”或“最近运行 Agent”推断归属。第 1、2 类交接也不能把“当前活跃 workId”与某条普通消息自动拼接。

DSH 默认把工具调用按 `exclusive` 调度；只有纯同步 `isConcurrencySafe(args)` 判定为 `true` 才并行。第 3 类委派登记目标输入和跨 Session 的 workId/interactionId；第 1、2 类登记工作交接和发起方的等待监听器。并发以保持身份配对正确为前提。必须保持的是：

```text
每次交接、分派或问答在发出时取得独立 interactionId
每份成员交付关联原分派，每个答复关联原问题
交互记录更新按交互身份原子写入
并发结果不能互相覆盖
```

多次请求在先后 step 中各自登记输入边界与 interactionId；不能因为工具调度是 exclusive 而把结果串成匿名 FIFO。派生产生的顺序只描述工具启动顺序，不描述结果完成顺序。原生运行片段身份只用于关联观察事实，不能替代插件的工作输入身份。本轮先验证单个分片的交互闭环；若要同时派出多个类型分片，后续要验证独立工具执行能否重叠及其结果配对，不能靠改变 Agent loop 调度强行实现。

每条交接按声明的接收方投递。成员交付接回原分派，具体问题的答复接回原问题。同一会话内的多个工作分别按 `workId` 归属。

插件保存的请求索引至少区分：

```text
工作请求
  哪条工作输入、哪个目标成员、最终结果是否到达

中途请求
  哪条收件箱消息、发送方与接收方、是否已经由目标 Agent 处理

原生运行观察
  哪个子 Agent 生命周期片段结束、停止原因，以及插件为该输入选出的输出
```

同一 Agent 可以先后参与多个工作请求，因此“最近一次运行”或“最近一条消息”都不能作为通用匹配依据。插件交互索引负责每个请求的输入、工作归属、等待监听器和结果接回；不要让 Agent inbox 和插件再各维护一条没有唯一顺序的请求队列。

发送方在结束推进前通过 `wait_for` 登记唯一等待监听器。Supervisor 按监听器生命周期推进，不从“目标没有交付”猜出恢复动作。

```text
第 1 类工作交接
→ 写入 workId 和本次 interaction，送入指挥官的 Agent loop
→ 架构师需要等待时登记等待监听器，可以结束当前 turn
→ 指挥官通过第 2 类发来交接时，架构师沿原工作继续

第 2 类反向交接
→ 写入 workId 和本次 interaction，送入架构师的 Agent loop
→ 指挥官需要等待答复时登记等待监听器
→ 架构师通过第 1 类交接送回答复时，指挥官沿原工作继续

第 3 类类型委派
→ 写入 interaction 和 wait_for 条件
→ listener 进入 active
→ 指挥官当前推进结束
→ 本次分派形成结果或显式失败
→ listener 进入 triggered，按原委派唤醒指挥官一次

第 4 类成员问答
→ 登记独立的问题 interaction 及原分派，投递给指挥官
→ 指挥官按问题身份提交答复，成员在原工具调用接回
→ 原分派继续等待交付或明确失败

发起方已经停止但配置的活动工作仍有欠账（任一格净额 ≠ 0）
→ Supervisor 唤醒该 Agent 读取原交互，继续、登记监听器或明确失败，不另建工作
```

发起方等待监听器属于插件交互索引，不依赖原生 `wait_agent` 观测任意收件箱输入。原生收件箱只是投递媒介；插件不以 Session idle 代替本次交接、分派或问答的结果。

交互索引的职责边界：

```text
工作请求记录
  交互身份
  发起方与接收方
  创建时间与本次工作输入
  transport、source 与目标 Session
  目标 Agent 实例和 Session 输入事件位置
  messageId、归属 turn 与运行片段
  已封存的结果或显式失败
  是否为本次团队工作的一部分

中途请求记录
  交互身份
  发送方与接收方
  所属工作请求
  收件箱消息身份
  发送方与目标 Session
  当前回应交互身份或尚未回应

等待监听器
  listenerId
  所属团队 Session
  所属工作与交互
  等待哪条交接、答复或成员结果
  当前 turn 与登记时间
  状态：active | triggered | cancelled
  触发原因、触发时间与消费时间

成员问答工具执行
  所属第 4 类 interaction
  原 tool call
  目标 Session 与本次问题
  是否仍在计算中，或已有明确回应
```

这些记录描述交互如何被投递、等待、触发和接回，不描述业务方案、探索结论或代码质量。

## 6. 等待、用户参与和 Supervisor

### 6.1 等待监听器

Agent 需要暂停并跨 turn 接续时，在结束当前 turn 前通过 `wait_for` 登记等待监听器。监听器至少包含：

```text
listenerId
所属团队 Session 与工作
等待哪个交互
等待哪类事件：交接、答复或成员结果
登记时的 turn
状态：active | triggered | cancelled
触发原因、触发时间与消费时间
```

监听器是 Agent 跨 turn 接续等待的持久证明。Agent 结束 turn 时如果计划继续该工作，应当已经留下一个活动监听器。合法休眠的判据是账本净额为零（§6.5），监听器是承载等待身份的事实；没有监听器的 idle 不属于 waiting。监听器不是新的业务阶段，也不改变成员职责。

一个 Agent 在同一时刻只保留一条活动监听器。新等待必须替换或取消旧等待；用户待答可以成为工作组中的一个活动监听器条件。

以下原生事实可作为等待的观察信号：

```text
子 Agent 运行结束
  某次原生执行片段已经收尾；完成原因还需与本次工作输入关联

agent/status
  某个 Agent 当前在运行或 idle

turn/end
  当前 turn 的完成、拒绝、错误、中止或 token 耗尽原因

收件箱插入事件
  有新消息即将在某一步送入模型
```

Agent idle 表示当前没有正在运行的 turn。插件根据显式交接、交付报告和监听器记录判断交互的运行状态。

第 1、2 类的交接持久化后即可投递。第 3 类根据成员针对本次分派提交的明确 `result` 或 `failure` 接回，运行片段的 `stopReason` 另行记录。第 4 类问答按指挥官对本次问题的明确回应接回原调用。第 4 类的中途提问可以唤醒指挥官处理问题，第 3 类分派继续等待本片工作的交付或失败。工作整体何时结束由架构师决定。

可用于关联的原生事实是 `agent/inbox/claimed({ message, turn })`：它给出被某个 turn 消费的具体 messageId。该事件本身不是 Session 日志事件，但同一 claim 会先写入 durable inbox splice，再在 model step 时把该 message 的 id 和内容写入 `user/message`。从持久日志可以重放 pending inbox，找到 splice 移除了哪些 message，并检查同一个 message id 在 `turn/start` 之后进入 `user/message`，从而恢复 messageId → turn。插件不能只看移除数量或只看后出现的 assistant 消息。单条输入的冷 Session 日志重放已验证；连续和排队输入仍需真实探针验证。

输入归属与业务交付因此分成两层：

```text
messageId 被 claim
→ 输入已归属到某个 turn
→ 仅证明这次消息已进入该 turn 的输入集合

目标 Agent 在所属工作中产生明确结果
→ 才把交互结算为交付、失败或未完成
```

claim 不能单独说明这个 turn 是本次业务工作的完成终端。一个 turn 可以包含多条输入和多个 step；同一条工作输入也可能需要同一次 Agent loop 继续处理后续 turn。单条输入探针已验证 messageId 进入对应 turn 的 `user/message`；它没有验证“输入和 turn 一一对应”，也没有验证这一 turn 的业务交付一定完成。

一次交互可以跨多个 step 和 turn。登记等待和收到唤醒时，继续沿用原交互身份。监听器触发时先持久化为 `triggered`，再按原 Session 和交互投递一次唤醒。Agent 被唤醒后读取现场，重新登记监听器、提交结果、报告失败或结束工作。已消费的监听器不会再次唤醒。

### 6.2 用户参与

待用户回复的请求至少包含：

```text
请求发起方
请求内容
被问的用户对象
对应原始交互
pending / answered / cancelled 状态
```

待答请求是该交互的有效等待，并以专用监听器登记。架构师可以结束当前 turn，用户答复到达后把监听器转为 `triggered`，沿原问题继续。

用户在正常的架构师会话中交流。带问题引用的答复按 `requestId` 接回。普通消息由架构师结合上下文判断是答复、补充、调整还是独立的新要求。等待某个问题期间，架构师照常处理其他会话输入。

团队需要用户信息时，指挥官通过第 2 类找架构师，由架构师判断是否需要询问用户。`userRequest` 记录关联的 `workId` 和原问题。架构师通过第 1 类把答复交给指挥官。若问题来自专业成员，指挥官沿第 4 类的原问答返回判断。

架构师在根 Session 提问并登记 `waiting_user`。插件把问题保存为持久 `userRequest`，并保留答复归属。用户离线时问题保持待答，服务重启时从原 Session 恢复问题和接回关系。提问入口和回复控件随 DSH 会话接入方式确定。

### 6.3 结束事实

架构师显式结束本次团队工作时，插件记录：

```text
哪个团队 Session
哪次团队工作
架构师结束决定
结束时间
```

插件取消该 `workId` 的全部活动等待监听器，关闭后续推进与巡检，保留成员 Session、对话和交互记录。等待中的插件调用收到本次工作已结束的结果。

常规投递、已排队输入进入模型以及 Supervisor 唤醒前，都按 `workId` 核对工作是否仍有效。已结束工作的晚到交接、交付或答复只保留在原工作历史中；其 listener 已经取消，不再产生唤醒。架构师的最终回答沿原会话发出。

### 6.4 Supervisor 检查范围

Supervisor 按活动工作、负责 Session 和账本净额检查 Agent loop。判据是**每角色 × 每对端的分格净额**（见 §6.5），不是 listener 状态。

```text
正在运行
  → 不干预其业务内容

任一格净额 ≠ 0
  → 欠账未还，唤醒该节点（无论是否有 listener）

所有格净额 = 0，且本次工作仍未结束
  → 挂在等待用户，合法静默，不干预

listener 到期或对应事件已经到达
  → 持久转为 triggered，再唤醒一次

所属工作已结束
  → 取消 listener，退出巡检
```

唤醒信息只包含运行事实和触发条件，例如“监听器对应的成员结果已经到达”或“本节点账本未平，欠账对象是……”。它不指定业务下一步，也不自动选择下一个专业成员。

Supervisor 根据运行、账本净额和结束记录检查唤醒路径。收件箱接受只记录投递进度。成员交付后由指挥官接回，指挥官报告后由架构师判断，发送者可以结束当前 turn。

对于活动工作，Supervisor 区分：

```text
目标 Agent 在运行
  → 不干预当前 turn

目标 Agent 已停止，且任一格净额 ≠ 0
  → 唤醒该节点还账（欠账方，不是等待方）

目标 Agent 已停止，所有格净额 = 0，工作仍未结束
  → 合法静默，不唤醒

目标 Agent 已停止，所有格净额 = 0，工作已结束
  → 收工

监听器已经 triggered
  → 同一 listenerId 不再重复唤醒
```

监听器触发和唤醒至少包含：

```text
listenerId
所属团队 Session 与工作
对应交互
触发原因与触发时间
目标 Session 与 messageId
是否已经被目标 turn 消费
```

同一次触发只投递一次唤醒。目标处理完后如果仍需要休眠，必须登记新的监听器。

唤醒通过向目标投递一条唤醒消息实现（`followup` / `sendMessage`）；它只携带运行事实与触发条件，不重发原分派、不指定业务下一步。

Supervisor 不根据以下事实直接判断业务完成：

```text
成员 turn 结束
Agent idle
没有活动消息
所有子 Agent 停止
```

### 6.5 账本判定机制

本节定义 Supervisor 的主判据。它取代旧版“以 listener 状态为判据”的巡检分支（§6.4 已就地更新）；`triggered` 触发分支保留，两条并存。依据来源：标记位形态与 work 语义为用户定论，J1–J7 为设计判断，代码事实引自 `src/`。

> **推导待确认**：本书中属落地推导的部分**尚未经用户确认**，尤其 **§6.5.2 第 8、9 项不记账的归属判断**与 **§6.5.8 架构师自身的可唤醒性**；§6.5.9 列出的 R1、R3、R4、R5 亦为未定项。阅读时请勿将上述内容当作已定结论。

#### 6.5.1 分格净额定义

每个交互节点对**它的每一个对端**各维护一个独立整数：

```text
balance[node][peer] = (从 peer 收到的消息数) − (向 peer 发出的消息数)
```

- 从该对端**收到**一条需要处理的交互 ⇒ `+1`
- 向该对端**发出**一条交互 ⇒ `-1`
- 任一格 `≠0` ⇒ 该节点对该对端有未清的账 ⇒ 不应处于 idle
- `>0` 表示收到了要处理的消息；`<0` 表示欠着一条要发出的消息；两方都 `=0` 表示账平

一次交互必然使一方 `>0`、另一方 `<0`。计数按**每角色 × 每对端**分格，不是全局一个数、也不是每角色一个总数：指挥官天生一对多，一正一负会对冲成 0 而掩盖真实欠账。

净额在语义上由 `interactions[]` 唯一决定（可推导性已定），其物理形态（另行落盘或每次从流水重算）见 §6.5.9。

#### 6.5.2 记账点

记账必须是**动作自身的副作用**：`+1`/`-1` 写在产生该交互的工具体内部或投递层内部，与交互落盘在同一次写入中完成，不交给模型。若记账变成模型需要额外记得做的一步，机制即失效。

| # | 交互 | 发起/首投函数 | 发送方 | 接收方 |
|---|---|---|---|---|
| 1 | 架构师 → 指挥官 `work`/`supplement`/`ask`/`reply` | `handoff()` | architect `-1` | commander `+1` |
| 2 | 指挥官 → 架构师 `ask`/`reply`/`report`/`blocked` | `handoff()` | commander `-1` | architect `+1` |
| 3 | 指挥官 → 成员 `delegate` | `delegate()` | commander `-1` | member `+1` |
| 4 | 成员 → 指挥官 `question`/`result`/`failure` | `report()` | member `-1` | commander `+1` |
| 5 | 指挥官 → 成员 `member_reply` | `replyToMember()` | commander `-1` | member `+1` |
| 6 | 架构师 → 用户 | `requestUser()` | architect `-1` | 用户 `+1`（不扫描） |
| 7 | 用户 → 架构师 | `recordUserReply()` | 用户 `-1`（不扫描） | architect `+1` |
| 8 | 重投递 `arch-team-recovery` | `transport.recover()` | 不记账 | 不记账 |
| 9 | 外部注入 `subagent-settled` | DSH 内核 | 不记账 | 不记账 |

第 1–5 项覆盖四类团队交互（§5.0）；第 6、7 项为用户侧。

**第 8 项不记账。** Supervisor 的唤醒**通过投递一条 recovery 消息实现**（`supervisor.ts:165` → `transport.recover()`），但该消息**不构成新的一次交互**：它只携带 `recoveryId / workId / listenerId`，接收侧的 `admit()` 按 `interactionId` **回查 `interactions[]` 中已有的原记录**，取出原 `kind` 与 `content` 后再注入。因此 `interactionId` 不变、`interactions[]` 不新增条目——它是对**已有交互的再投**，不是一次新的“一来一回”。若为它记账，每次唤醒都会让账目偏移一格，而对方并未收到新的业务内容，等于人为制造不平衡。

唤醒的触发条件是 **listener 已进入 `triggered`**（`supervisor.ts:24`），且 `alreadyTried` 保证每个 listener **只唤醒一次**（`:128-130`）；**它不是投递失败后的重试**。唤醒消息自身投递失败时，结果记在 `recoveries[].error`（`:167`），与 interaction 的 `deliveryState` 不是同一字段。

**第 9 项不记账。** 它是 DSH 内核在子 Agent 结束时发出的运行生命周期通知，不是业务交接：没有 `interactionId`、不落 `interactions[]`。计进去等于把“成员跑完了”这个运行事件误算成一次交互，污染净额。真正的成员交付走 `report()`，那是显式交互，有自己的 `interactionId`，计入第 4 项。

遗漏记账会使净额回到 `0` 而实际仍有欠账（“账假平”）。以下六类若漏记即失真：架构师 → 指挥官、指挥官 → 架构师、指挥官 → 成员、成员 → 指挥官、用户 → 架构师、以及投递失败（`deliveryState: failed`）的交互。其中最需警惕的是前两类的组合：任一漏记都会让架构师侧显示 `=0`，把“欠账不还”误判成“等用户”。

**必须补齐的载体。** `requestUser()` / `recordUserReply()` 当前只写 `userRequests[]` 与 listener，不写任何 `interaction`，须先补齐交互载体，第 6、7 项才能落账。

**投递失败保持不平。** `deliveryState: failed` 导致账目永久不平，不自动修正：消息真没送达就是真实存在的欠账，系统应一直提醒它；自动抵消等于假装事情发生了，那才是假平。代价是需人工介入才能平，这是设计意图。唤醒文案必须点明“这条消息投递失败”，否则被唤醒方不知道从哪查。

#### 6.5.3 判定规则

```text
对每个可 loop 的节点 N（用户节点除外）：
  若 N 不在 loop：                     ← 正向判定：没有正在进行的 turn，且没有待处理消息
      对 N 的每一格 [peer]：
          若 balance[N][peer] ≠ 0：
              ⇒ 唤醒 N，指出欠账对象与欠账方向

对每个用户节点 U：
  只记账，永不扫描、永不唤醒             ← 用户是唯一不能 loop 的节点
```

四条约束限定判据范围：不看 work（任一格 `≠0` 即非法）；不看时长（零时间参数）；不看任务进展（work 只用于判定“是否还在等用户”）；不看 listener（其有无不构成合法或非法的理由）。

对“不在 loop”采用最保守的正向定义，不用 idle 反向推断，因为 idle 不能作为完成判据（见上文）。宁可漏抓，不可误抓——误抓会制造空转唤醒、污染账本。

上列规则是净额巡检分支。`triggered` 触发分支仍然保留：“消息到了、叫醒它处理”与“欠账没还、叫醒它还账”是两件事；替换的是旧巡检分支，不是 `triggered` 分支。

#### 6.5.4 状态表

| 情形 | 分格净额 | work | 语义 | Supervisor |
|---|---|---|---|---|
| 欠账没还 | 任一格 `≠0` | —— | 非法静默 | 唤醒（提醒是否忘了发通知，或任务尚未结束） |
| 等用户 | 所有格 `=0` | 开着 | 挂在等人，合法 | 不干预 |
| 真收工 | 所有格 `=0` | 已关 | 真结束 | 不干预 |

判据粒度是“任一格”而非“总数”：只要有一格不平就是欠账，不被其他格的正负对冲掩盖。

#### 6.5.5 work 的语义

work 不是任务生命周期或状态机，而是**一次由用户触发的交互单元**。

- 用户对架构师说一句话 ⇒ 开启一个 work
- work 开着 = 这次与用户的交互未结束，只是控制权交回给人
- work 关闭 = 真正结束

架构师关闭它才算结束。指挥官可能向架构师索取用户反馈，那时不是工作结束，而是一次和用户的交互。

判据只看 work 的开合，绝不看任务进展。“等用户”不需要独立的标识位，它是 work 的默认状态；“关闭”才是那个显式的动作。

节点关 turn 时三分支：欠账（任一格 `≠0`）继续 loop；等用户（所有格 `=0` + work 开着）挂着不关；真收工（所有格 `=0` + work 已关）关掉 work 结束。

**work 关闭时不变量校验。** work 关闭即一次交互单元结束，此时净额必须归零；不归零即不变量被破坏，记异常并唤醒。唤醒对象是欠账方，不是关闭 work 的架构师——它只是触发检查。

#### 6.5.6 不存在宽限期

判据是纯计数加纯逻辑，不含任何超时、宽限、冷却或周期阈值。

一来一回时必然一边 `>0` 一边 `<0`；`<0` 那方没有等待的理由，因为等的是别人而不是它。它不作为就是确定性失职。欠账不还没有无辜的可能。

因此要唤醒的永远是欠账方（任一格 `≠0` 且不在 loop），不是等待方。以“等待方停留太久”为判据是判错对象：等待方本身无过，有罪的是欠账不还的那一方。

巡检周期是观察频率，不是判决宽限；判决条件本身不含阈值。

#### 6.5.7 与既有条文的关系

- §6.4 已就地更新为账本判据：合法静默的条件从“有 active listener”改为“所有格 `=0`”。
- “Supervisor 不从目标没有交付猜出恢复动作”仍然成立：账本净额是已发生的事实，不是对交付的推断。
- “不根据成员 turn 结束、Agent idle、没有活动消息、所有子 Agent 停止判断业务完成”仍然成立：账本判据同样不判断业务完成，只判断该不该在 loop。
- 唤醒信息只含运行事实和触发条件的约束不变。
- Supervisor 输入范围（§7.4）由“等待监听器”扩展为“等待监听器与账本净额”。

#### 6.5.8 架构师自身的可唤醒性

架构师与其它节点同样适用账本判据，不因角色被排除。若代码按角色静态排除架构师，架构师的欠账将永不被告知；而本案正是架构师欠账。既有条文要求唤醒架构师（§5.4、§12.3、§12.8），输入范围首条即团队根 Session（§7.4）。

旧实现消费 `triggered` 事件、新判据消费净额状态，两者数据源不同源。因此需要重写巡检段，而不是删除一行。

#### 6.5.9 尚未定项

| # | 问题 | 说明 |
|---|---|---|
| R1 | `+1`/`-1` 的精确落点 | 交互到方向的映射已定（§6.5.2），落到哪个函数、是否与交互落盘同一次写入待定。 |
| R3 | `subagent-settled` 被丢弃后的信息通道 | 该通知被丢弃后架构师无从得知成员已结束。这是信息通道问题，与账目无关；是否补、如何补待定。 |
| R4 | 分格净额的存储形态 | 语义上由 `interactions[]` 唯一决定已定；物理上另行落盘还是每次重算待定。若选纯派生态，§6.5.2 的“同一次写入”纪律需另行表述。 |
| R5 | 用户侧“格”的键 | 用户侧须记账，但用户不是 Session 或节点，其格的键如何取待定。 |

已决：账假平不单设独立审计（接受上述盲区结论，把堵口做在记账点穷尽上）。

## 7. 插件组件

### 7.1 角色注册与预设

插件注册固定的专业角色定义和 Agent preset。注册内容包括：

```text
角色名称
角色说明
系统提示
工具范围
成员名称
```

架构师和指挥官的 preset 不包含通用文件和执行工具。探索者、执行者、审查官由各自 preset 提供对应能力。

### 7.2 团队会话服务

服务负责：

```text
识别根 Session
确保固定成员存在
恢复成员目录关系
记录本次团队工作
提供角色和成员查询
```

它不决定具体工作内容，也不替 Agent 编排任务。

### 7.3 交互服务

交互服务负责：

```text
发起一次交互
保存请求身份
投递到目标 Agent
登记、触发、消费与取消等待监听器
当结果形成时唤醒原 Agent，或完成第 4 类成员问答
```

四类交互复用投递、交互身份和监听器事实。第 1、2 类使用 `workId` 维持双向工作连续性；第 3 类绑定本次委派的 `wait_for`；第 4 类让成员问答的原工具调用等待明确回应。

交互服务的实现边界：

```text
输入
  该 tool 调用绑定的 calling Agent
  目标角色
  请求内容
  交互类别、work 与交接或分派类型

输出
  请求身份
  可观察的交互状态
  本次交付、当前执行或 listener 触发事实

持久事实
  发送方、接收方、请求身份、所属团队工作、
  对应工作输入或收件箱消息、listener 状态、结果边界
```

交互服务不探测成员输出是否满足用户要求，只为每次请求观察是否形成了明确执行结果或工作交接，并按原交互接回发起 Agent。

参与者通过插件服务发起成员交办，不直接调用底层 inbox。工具绑定 calling Agent，服务从该 Agent 取得真实 sender Session，登记 interaction，再选择 transport。这样 `agent-message` source 与插件 interactionId 分别承担成员来源和请求配对；`prompt()` 的浏览器 source 不进入角色交办链路。

第 1、2 类交接工具返回登记回执；发送方需要等待时，`wait_for` 创建独立 listener。第 3 类按分派身份登记 `wait_for` listener。第 4 类保留成员原工具调用，按问题身份接回指挥官的明确答复；这条等待同样由 listener 证明。

### 7.4 Supervisor

Supervisor 周期检查活动团队工作。它只读取工作、Agent loop、等待监听器、账本净额、用户请求和结束事实。

每次检查的输入范围：

```text
团队根 Session
  团队模式与固定成员目录

本次团队工作
  是否仍在进行、是否由架构师结束

活动交互
  第 1、2 类工作交接，第 3 类成员分派和第 4 类成员问答分别对应哪些 Agent

等待监听器
  listenerId、所属交互、状态、触发条件和消费边界

账本净额
  每角色 × 每对端的分格净额，用于判定是否欠账

用户请求
  是否正在等待用户回答

Agent 状态
  各相关 Agent 当前是否在运行
```

Supervisor 对一个已停止 Agent 的基本判断（判据见 §6.5）：

```text
本次工作已由架构师结束
  → 取消该工作的 listener 并停止巡检

listener 的触发条件已经成立且仍为 active
  → 持久转为 triggered，按原交互唤醒一次

Agent 已停止，且任一格净额 ≠ 0
  → 唤醒该节点还账

Agent 已停止，所有格净额 = 0，工作仍未结束
  → 合法静默，等待用户

仍等待用户回答
  → 保持等待

本 Agent 已报告，下一步由接收方处理
  → 按接收方的交互与 listener 检查
```

唤醒只提供运行事实、所属交互、listener 触发原因，以及欠账对象与方向。Agent 需要读取当前工作上下文，自行决定是继续、提问、反馈还是结束。

它不做内容审查、阶段推进、成员选择或完成判断。它不按角色排除任何可 loop 的节点；用户节点只记账，不参与唤醒判定。

### 7.5 客户端展示

插件的用户入口是架构师会话。客户端呈现正常的会话消息、处理状态和待用户回答的问题。指挥官、专业成员和四类内部交互的运行记录用于插件诊断。DSH 原生界面仍提供成员会话的查看与对话入口。

### 7.6 持久事实和存储域

团队运行状态保存在插件自己的 `arch_team` 存储域中。领域声明一个 `sessions` 表，以 `sessionId` 为键保存严格校验的完整快照。快照包含成员身份、工作、交互、等待监听器、用户请求和唤醒记录。`workId` 为一次持续团队工作提供跨 Session 的稳定身份，DSH 子 Agent 目录继续保存成员的物理 Session 身份和父子创建关系。

存储域使用 `per-record` 布局，每个参与 Session 独立持久化。插件通过 `ctx.storageDomain.open(archTeamDomainSpec)` 打开领域，使用领域表的同步读取和持久写入。写入先经过领域后端确认，再更新内存状态并返回，因此状态更新、投递准入、listener 触发和唤醒记录都建立在已经完成的插件状态写入上。插件按 `rootSessionId` 串行化同一团队的多 Session 更新，领域本身负责所有领域写入的顺序。

```text
arch_team / sessions / <sessionId>
  schemaVersion
  revision
  rootSessionId
  role
  team 或交互、listener、唤醒记录

DSH Session 事件日志
  用户消息、Agent 消息、工具调用、工具结果和收件箱事实

DSH 子 Agent 目录
  成员身份、物理 Session 身份、父子创建关系
```

插件状态和 DSH Session 事实通过 `sessionId`、`interactionId` 与 `workId` 关联。Session 日志用于观察实际投递、入模、工具执行和停止边界，存储域用于保存插件自己的业务运行事实。两类记录缺失或互相引用不一致时，插件显式报错，不把缺失状态解释为空团队。

结果已形成且对应 listener 转为 `triggered` 时，插件按原 `listenerId` 和 `interactionId` 唤醒持久化 Session；不新建另一个根 Session，也不伪造一条新用户问题。既有 Agent 仍在线时直接取得该 Session，不能形成第二个写者。离线等待如果依赖进程内工具 promise，重启时不能承诺“恢复原 promise”；此时按持久工具执行和 listener 状态形成可审计的唤醒记录。

存储域记录承载插件自己的持久事实，不使用 DSH 实验包的 `PluginRecordMap` 或 Session 扩展事件。领域版本和快照 schema 是插件的持久边界。当前开发阶段不保留无法解释的旧领域版本，格式变化时按存储后端的版本检查显式失败。

如果日志中的交互引用了不属于这个团队目录的 Session，插件显式报错，不按同名 Agent 重新解释。

内部诊断和 `team_status` 使用以下几组持久事实。

```text
work
  workId
  rootSessionId
  state
  startedAt
  endedAt?
  endedBySessionId?

interaction
  interactionId
  workId
  direction: architect_to_commander | commander_to_architect | commander_to_member | member_to_commander
  handoffKind?: work | supplement | reply | ask | report | blocked
  replyToInteractionId?
  parentInteractionId?
  requestKind
  kind
  senderSessionId
  targetSessionId
  initiatorToolCallId?
  transport
  sourceKind
  state
  messageId?
  targetAgentInstanceId?
  inputEventSeq?
  claimedTurn?
  observedRunId?
  deliveryReceipt?
  deliveryState?
  replyMessageId?
  deliveryReport?
  resultBoundarySeq?
  resumedAt?
  result?
  failure?

listener
  listenerId
  sessionId
  workId
  interactionId
  waitFor: handoff | reply | member_outcome
  registeredTurn
  registeredAfter
  status: active | triggered | cancelled
  triggerReason?
  triggeredAt?
  messageId?
  consumedAt?
  cancelledAt?

initiatorExecution
  interactionId
  sessionId
  toolCallId?
  state: inactive | awaiting_reply | resumed | timed_out | cancelled
  createdAt

userRequest
  requestId
  interactionId
  workId?
  question
  state

```

`claimedTurn?` 由 inbox splice、对应 `user/message` 与所在 turn 确定。`observedRunId?` 关联运行片段及其停止原因。`replyMessageId?` 记录回应的 inbox 身份。`deliveryReport?` 保存 Agent 通过插件工具显式提交的交付。第 1、2、3 类需要等待时分别创建 listener；成员问答的工具调用与问题 listener 通过 `interactionId` 关联。`userRequest.workId` 用于关联已有团队工作中的待答问题。

listener 是等待的唯一权威状态。`active` 可以由事件触发或由工作结束取消；`triggered` 记录触发原因、目标消息与消费时间，不能再次唤醒；`cancelled` 永久退出 Supervisor 扫描。每个等待中的 Agent 对同一工作最多保留一个 `active` listener。

投递状态采用显式枚举：

```text
awaitingDispatch
  → interaction、发起方恢复关系与本次输入已持久化，原生投递尚未接受

dispatching
  → 已调用原生投递，deliveryReceipt 尚未落盘

accepted
  → 已有原生 messageId；处理与业务交付仍未知

claimed
  → 持久日志已确认 messageId 进入某个 turn

result_ready
  → 本次 interaction 的明确回应、交付或失败已保存

resumed
  → 结果已按原工作或分派唤醒发起 Agent

failed
  → 已确定的交互错误，或 Agent 显式提交的失败
```

`deliveryState` 只描述一次投递，`interaction.state` 描述整个交互。一个 accepted 消息后可能长时间停在运行中或待恢复；不能由 messageId 自动推进到 resumed。

关系约束：

```text
架构师决定把一份用户请求交给团队时形成 workId；workId 关联这次工作跨 Session 的交互
架构师到指挥官的第 1 类交接和反向的第 2 类交接共享原 workId
指挥官到成员的第 3 类分派关联原 workId 和本次分派 interactionId
第 4 类成员问答关联发起它的成员分派，并使用自己的 interactionId
每条 listener 属于一个 interaction；第 4 类另有成员原工具执行
每条 userRequest 属于发起它的 interaction
结束的 interaction 留存结果与 listener 历史
结束的 work 留存晚到记录，投递与唤醒以活动 work 为准
```

根 Session 与参与 Session 的插件存储域记录通过 `interactionId` 和 `workId` 关联。DSH 目录提供成员的物理 Session 身份，插件用固定角色和交互方向定义协作关系。

写入顺序：

```text
登记 interaction、workId 与后续 listener
→ 执行 DSH 投递或 activation
→ 把 deliveryReceipt 写入原 interaction 和发起方的 `arch_team` 记录

需要跨 turn 等待
→ 创建 listener(active)
→ Agent 结束当前 turn

形成结果或失败
→ 写入 result_ready 和 resultBoundarySeq
→ 匹配 listener 并持久转为 triggered
→ 第 1、2 类将交接送入指定接收者的 Agent loop
→ 第 3 类按原分派唤醒指挥官一次
→ 第 4 类把本次回答返回原成员工具调用并记录消费

listener 触发的唤醒被目标 turn 消费
→ 写入 consumedAt
→ 接收方提交结果时写入 resumedAt
→ 后续模型输出按正常 Session 状态持久化
```

每次 append、flush 和实际后端读回成功后才推进。进程在执行原生投递与写入 `deliveryReceipt` 之间重启时，插件记录投递结果未知，并把错误按原交互交给相应 Agent。需要让用户知道时，由架构师在会话中说明。确认原生消息或运行身份后补写原 interaction。

`deliveryReceipt` 是插件内部跨重启保留的原生消息或运行身份，不进入模型可见的工具结果。内存中的 Activation 句柄只用于当前进程中的取消与收尾，不作为恢复依据；恢复依赖持久 receipt 与 Session 身份。

重启时，插件从 `arch_team` 存储域恢复工作、交互和 listener，从 DSH 目录恢复成员身份与关系。三者通过 Session 身份、interactionId 和 workId 关联；如果记录引用了一个不属于该团队的成员 Session，插件显式报错，不自动重定向到同名 Agent。

### 7.7 失败与恢复规则

```text
成员初始化失败
  → 首次模型请求前显式失败，不进入没有完整团队的用户对话

交互投递失败
  → interaction 记录明确失败；当前操作得到显式错误

目标 Agent 停止但没有结果，且所有格净额 = 0、工作仍未结束
  → interaction 保持未完成，记录停止原因，合法休眠

目标 Agent 停止但没有结果，且任一格净额 ≠ 0
  → 唤醒该节点还账，并要求它补齐唤醒路径或明确失败

同一 listener 已经 triggered
  → 不再次唤醒；只补齐一次明确交付或失败

结果已经形成但发起方已停止
  → 结果保留在 interaction 中；恢复原发起方时，在明确的交互接续边界重新交付，不把结果伪装成新用户问题

架构师结束本次工作
  → 取消该 work 的 listener，关闭后续投递与巡检，晚到交接写入原工作历史

用户停止操作
  → 有可中止的 activation 时，对应子 Agent 使用 keepInbox 中断；
    结果形成后仍接回；团队工作是否结束仍由架构师判断

进程重启
  → 从 `arch_team` 存储域恢复工作、交互和 listener，从 DSH 目录恢复成员关系；
    不把日志中的旧交互推给新一次团队工作
```

插件遇到无法对应到原团队 Session 的事实、无法恢复的成员关系或无法核实的请求归属时，显式抛出错误。错误不能降级成普通文本回复，也不能用“最近一次交互”替代准确的引用。

## 8. 工具契约

### 8.1 工具清单

插件提供以下模型可见工具。工具按调用方的角色条件挂载；没有对应角色或不符合团队关系的调用直接失败。

| 工具 | 调用方 | 作用 |
|---|---|---|
| 架构师工作交接工具 | 架构师 | 发起、补充或调整团队工作，向指挥官提问或答复 |
| 指挥官工作交接工具 | 指挥官 | 向架构师提问、答复、报告交付或说明阻塞 |
| `delegate` | 指挥官 | 分派一片固定类型的工作，返回分派身份 |
| `wait_for` | 架构师、指挥官 | 登记唯一等待监听器；等待对应交接、答复或成员交付 |
| `member_report` | 探索者、执行者、审查官 | 向指挥官提问、提交明确结果或报告失败 |
| 成员问答答复能力 | 指挥官 | 按问题身份提交答复，完成成员原问答调用 |
| `team_finish` | 架构师 | 结束本次团队工作，取消 listener 并停止其 Supervisor 巡检 |
| `team_status` | 团队所有角色 | 读取本团队当前工作、活动交互、等待和用户请求的插件事实 |
| 用户提问与等待 | 架构师 | 登记待答问题，按原问题接回用户答复 |

插件按四类交互及调用者角色提供能力。第 4 类的指挥官答复属于成员原问答的回程。描述性名称表示能力，具体工具入口随实现确定。

### 8.2 通用授权规则

插件从 DSH 绑定到工具调用的 Agent 取得调用方 Session。它根据所属团队、固定角色和交互方向校验调用权限。listener 触发时用持久记录中的团队、Session、listener 与交互身份定位原接收方。

```text
架构师开启和结束团队工作，通过第 1 类向指挥官交接
指挥官通过第 2 类联系架构师，通过第 3 类分派专业工作，并接回第 4 类成员问答
专业成员通过第 4 类向指挥官提问或报告自身工作
```

`team_finish` 取消指定工作的 listener，关闭后续投递和巡检。运行中的 activation 以 DSH 的实际运行及中断记录为准。

会话和交互标识用于定位。插件按团队成员身份、角色和工作归属校验目标。

若调用方和目标不属于同一个有效团队关系，或角色不匹配，工具返回显式错误。插件不在错误时改投给另一个 Agent，也不补建成员来让调用成功。

### 8.3 架构师与指挥官的工作交接

第 1、2 类通过插件提供的成对交接能力表达，具体工具名称属于实现阶段。`delegate` 只表示第 3 类成员分派。

输入：

```text
workId?
  续接时引用的工作身份，初次发起团队工作时由插件生成

replyToInteractionId?
  提交 reply 时引用对方提出的问题

kind
  第 1 类：work / supplement / ask / reply
  第 2 类：ask / reply / report / blocked

content
  工作目标、补充信息、用户答复、判断请求、团队交付或阻塞事实
```

第 1 类由架构师发起。后续补充、追问、方向调整和答复沿用所针对的 `workId`。架构师通过 `team_finish` 结束团队工作。

第 2 类由指挥官发起。它可以主动提问、答复架构师的提问、提交 `report` 或说明 `blocked`。每次交接绑定正在处理的 `workId`。

双方都可以发出 `ask` 或 `reply`。`reply` 沿用原 `workId`，通过 `replyToInteractionId` 指向对方提出的 `ask`。插件校验问题的工作归属和答复角色，再接回该问题。每条新交接都有自己的 `interactionId`。

插件记录每次交接的归属与内容。

```text
workId
interactionId
发起方与接收方 Session
本次交接 kind 和内容
答复指向的问题（适用时）
创建时间
```

工具返回本次交接的登记回执，包含 `workId` 与 `interactionId`。接收方在自己的 Agent loop 处理交接。发送方根据剩余工作判断何时等待；需要跨 turn 时调用 `wait_for` 创建 listener，再结束当前 turn。

### 8.4 `delegate`

用途：

```text
指挥官把一片固定类型工作交给对应成员
```

输入：

```text
target
  探索者、执行者或审查官

delivery
  本次交付类型：document 对应探索者的文档交付，code 对应执行者的代码与单元测试交付，review 对应审查官的功能测试与审查交付

workId
  本次分派所属的团队工作

work
  这片工作的目标、范围、依据、约束和交付要求

parentInteractionId?
  与本次分派直接相关的上游交互
```

指挥官按交付类型选择成员：document 派探索者，code 派执行者，review 派审查官。`delivery` 随分派记录保存，交给对应成员。专业成员之间的跨类型衔接必须回到指挥官重新委派。

插件生成分派的 `interactionId`，根据调用者角色和 `workId` 校验归属，并记录源、目标 Session 和相关上游交互。

`delegate` 返回本次分派的登记回执。指挥官准备结束当前 turn 等待成员时，将 `wait_for` 绑定到该分派的 `interactionId`，创建 `member_outcome` listener。成员结果到达时把它转为 `triggered`。结果先于 listener 登记到达时，创建即触发的 listener，并沿同一分派立即接回。

返回：

```text
本次委派已登记
interactionId
```

成员形成交付或明确失败时，插件记录结果，把 `member_outcome` listener 转为 `triggered`，并按原委派唤醒指挥官一次。成员中途需要判断时走第 4 类问答，原分派 listener 继续有效。投递失败、目标异常停止且无法形成唤醒路径，或结果归属无法核实时，插件显式报告错误，并保留原交互供诊断。

登记等待时，插件保存：

```text
interaction 状态 = awaiting_member_completion
发起方 = 指挥官 Agent
接收方 = 本次唯一目标
父交互 = parentInteractionId?
目标 Session id 与本次工作输入身份
listenerId、registeredTurn 与 registeredAfter
listener 状态 = active
```

指挥官带 active listener 结束当前 turn 时，若账本净额已平，则不因该 listener 本身构成悬空缺口。执行者没有提交 `result/failure` 就结束 turn 时，listener 仍为 `active`，但不再被当作可重复投递的原分派；Supervisor 按账本净额判定是否欠账，任一格 ≠ 0 即唤醒该节点（§6.5）。

模型可见的 `work` 是工作要求，不包含插件控制状态和内部 deliveryReceipt；插件发现目标 Session，首次创建时启动 activation，已有 Session 时登记一次工作输入，并记录对应的工作身份。该投递要保留真实 sender 和来源归属；`prompt()` 当前是浏览器 source，只可作为传输链路的验证依据，不作为成员委派的完整实现。

### 8.5 `member_report`

用途：

```text
专业成员向指挥官提问，或提交这次工作的明确结果/失败
```

输入：

```text
interactionId
  该成员正在执行的原分派

kind
  question / result / failure

content
  问题、交付说明或明确的失败原因
```

返回：

```text
question
  → 指挥官对本次问题的回答

result / failure
  → accepted
  → reportInteractionId
```

对于 `question`，插件保存成员原工具调用和分派引用，为问题分配独立的 `interactionId`，并把该身份和问题投递给指挥官。成员的工具调用等待本次明确答复。

指挥官通过插件的成员问答答复能力提交问题的 `interactionId` 和答复正文。插件校验它是该工作、该分派的待答问题，保存答复，再完成成员的原工具调用。成员在原 turn 继续。分派的 `wait_for` 仍等待该片工作的交付或失败。

对于 `result` 或 `failure`，插件保存成员的显式报告，并按原分派交给指挥官。运行停止原因作为单独的事实保留。指挥官判断如何使用交付，并通过第 2 类向架构师报告进展、交付或阻塞。

### 8.6 `team_finish`

用途：

```text
架构师决定不再推进这次团队工作
```

输入：

```text
workId
  要结束的团队工作
```

插件以 calling Agent 的根 Session 校验要结束的 `workId`。

返回：

```text
accepted
```

结束事实写入后，插件按 §6.3 取消指定工作的 listener 并关闭后续投递与巡检。迟到的交接保留在原工作历史，用户回复由架构师在正常会话中发出。

### 8.7 `team_status`

用途：

```text
读取插件可观察的团队运行事实
```

返回分项：

```text
work
  各 workId 的工作状态和相关交接状态

interactions
  活动交互、发起方、接收方、是否等待

userRequest
  当前是否需要用户回答

members
  固定角色、Session 身份、当前 Agent 状态

pending
  待回复交互、待用户回答和仍可恢复的唤醒条件
```

`team_status` 不返回成员完整对话、工具参数、文件内容或凭据，也不是推进业务的入口。

### 8.8 不需要单独提供的工具

成员创建与恢复属于插件生命周期，不作为模型可见操作。

团队消息投递和结果配对由交互服务和 DSH 子 Agent 能力完成，不要求 Agent 直接操作 Session id 或底层收件箱。

内部运行诊断读取 `arch_team` 存储域和 DSH 团队目录，同时读取根 Session projection 观察 Agent preset 等 DSH 原生事实。

架构师和指挥官的预设提供插件工作交接工具；专业成员的预设提供插件第 4 类交互工具。Team 提供根 Session 与 continuable 子 Agent 的承载关系，成员协作使用这些固定角色工具。这样模型使用插件登记的工作归属、交互身份和等待监听器；底层投递仍使用 `ctx.subagents`，但 `prompt()` 的浏览器 source 不能替代插件所需的成员 sender 语义，正式交办路径在实现验证中补全。

原生 `list_agents` 返回整棵树，并把自身状态描述为 `running` 或 `inactive`；它适合用户观察和 DSH 原生协作，不提供插件固定团队的可见范围。插件通过 `team_status` 提供角色身份、所属工作和交互状态；原生成员发现不作为角色授权依据。

### 8.9 等待用户答复

架构师在根 Session 提问，由插件持久保存 `userRequest`，其中包括问题身份、问题内容和关联工作。需要等待时，架构师登记 `waiting_user` 并可以结束当前 turn。用户答复按具体问题送回同一架构师会话。掉线或重启后，原请求仍可接回答复。具体提问工具、控件和接入路径由实现验证确定。

## 9. 用户会话

用户通过架构师的正常会话得到提问、处理反馈和最终回答。用户可以在同一会话里回答问题，或发起新的普通对话。运行诊断沿内部交互记录和 DSH 成员会话查看。

## 10. 待实现验证点

以下行为已在 DSH 源码和真实运行中确认，可以直接作为当前设计前提：

1. 子 Agent 是可持久化的 continuable Session，名称、父子创建关系和 Agent preset 可以恢复；多层子 Agent 关系可逐级读取和恢复。
2. `subagent` activation 的 `result` 在一次 residency 收尾后返回最后一段非空 assistant output、structured、diagnostic 和 stopReason；同一 childId 再启动 activation 得到 `DUPLICATE_CHILD`。`send_message` 保留 `agent-message` sender，只确认同树收件箱接收；工作中的目标在下一 step 收到，闲置目标开启新 turn。
3. 子 Agent 自然结束会向其直接父 Agent 投递 settlement 通知，父 Agent 在线且闲置时被唤醒；父 Agent 不在线或投递失败时，通知只记运行日志。
4. `wait_agent` 等待调用者下一步的收件箱输入，超时不代表工作失败。
5. 官方 Team 的 Team 模式和任务板以根 Session 投影和子 Agent 目录持久化。
6. 插件团队状态使用 DSH 的 `storage-domain` 独立保存。`arch_team/sessions` 以 Session id 为键保存严格校验的完整快照，领域后端确认写入后才更新内存状态。
7. DSH 内置 `ask_user_question` 在 subagent-owned Session 上会被拒绝。插件面向用户的问答路径定义在 §6.2。
8. `agent/inbox/claimed` 提供 messageId 与消费它的 turn，但该事件本身不进入 Session 日志。一次成功 claim 会写 durable inbox splice，并随后把同一 message id、内容写入该 turn 的 `user/message`，客户端也依赖这组事件恢复 steering 归属。续接探针已从同一持久 JSONL 重放恢复这一关联。
9. `ctx.subagents.prompt()` 的已实测行为是：能向已有 child Session 投递 queue/steer，消息 source 为浏览器 `user` 并带 rpcId，回执只有 messageId。它证明 Session 续接和冷恢复传输，不证明成员 sender，也不提供这次请求的独立业务 result。
10. 官方 Team 当前以 subagent tree 作为成员身份来源；任务板变化不结束 `wait_agent`、不添加 inbox 输入，也不启动 idle Agent。历史 roster/mailbox 只能读取，不能恢复旧投递。

已完成的真实运行证据：

```text
DSH 完整 build
→ 10/10 gates 通过

Agent Teams headless e2e
→ 根 Agent 创建 2 个 continuable 子 Agent
→ 两次 sibling send_message
→ 两次 wait_agent 等待并唤醒
→ 两个 shared task 完成
→ TEAM_WORKFLOW_OK

相邻 Agent 控制测试
→ 17/17 通过，覆盖 parent/caller delivery、send_message 来源、cold resume、interrupt 后队列停驻与再次 wake

插件事件与 Session 存储测试
→ 20/20 通过，覆盖 current-format 的未知第三方事件读取

异步交接历史探针
→ 真实 Agent activation 返回 commander result
→ 将 result_ready 写入根 Session 并 flush
→ 通过 followup 唤醒原建筑师
→ 下一轮请求收到相同 interactionId 的持久结果
→ 写回已接回状态后再次 flush
→ 释放原 Agent，在全新 Context 中从同一 JSONL 恢复
→ 再写入 result_ready 并唤醒原根，仍收到相同 interactionId 的持久结果
→ 2/2 通过
→ 保留为“原生消息投递 + followup 恢复”的历史证据
→ 作为 work/分派唤醒的基础证据，并与第 1、2、3 类的明确交接边界分别验证

已有 Session 续接探针
→ 首次 activation 产出第一项结果
→ 对同一 child Session 再启动 activation 得到 DUPLICATE_CHILD
→ 向该 Session 投递第二项工作
→ 第二项输入写入 Session
→ Session 形成第二项 assistant/message 与第二项 turn
→ 从第二项输入后的事件范围取到第二次结果，而不是上一片段输出
→ 1/1 通过

持久输入归属重放
→ 只读同一 JSONL 重放，不依赖内存 listener
→ pending inbox 为空，turn 2 仍处于日志末尾的已结束 turn
→ 第二个 message id 在 turn 2 的 `user/message` 中出现
→ 续接探针断言通过
```

以下事项仍需在实现前用小范围真实运行确认：

1. 验证首句触发成员创建的 DSH 接入点、挂载方式以及成员身份恢复。用普通问候验证触发时机和角色就绪。
2. 固定成员首次创建及后续恢复时，系统提示和工作上下文如何在 DSH 的 Session 生命周期中准确注入。
3. 用插件自有 interactionId 把多个并行委派与各自交付准确配对；已有 Session 输入还需验证正式成员 source、单一输入跨多个 turn、排队输入，以及 Agent 显式交付和 assistant 文本如何各自持久化。
4. 插件存储域与归档恢复；异步 followup 探针已验证原生恢复路径，仍需分别证明第 1、2、3 类的 listener 触发、一次唤醒和消费边界，以及第 4 类成员问答的工具接回。
5. 在同一架构师会话中验证待答、跨 turn 继续、重连或重启后按原问题接回答复。结合 DSH 会话能力验证提问和答复入口。
6. Session 关闭和重新打开后，插件存储域仍能读取全部 `arch_team/sessions` 快照；固定角色名称不冲突。
7. 固定成员的“就绪说明”没有业务工作，但会打开一次真实 turn，并把 `user/message` 写入成员 Session；需要验证它是否形成合理的长期 header 与上下文，不让初始化噪声冒充业务交付。
8. `agent/inject()` 只进入下一步输入，不启动空闲 Agent；如果成员暂停时在 idle inbox 留下等待注入，官方 Activation 可能继续驻留。就绪、waiting 与 Supervisor 唤醒需要验证不会把这类驻留当成已注册、可唤醒的工作。
9. 中断当前 turn 后，已接受但尚未 claim 的后续输入会停在队列；后续 waking send 能否一并处理 parked 输入并保留 FIFO 交互身份，需要真实成员场景验证。
10. 验证结束事实能同时覆盖常规投递、已排队输入和 Supervisor 的唤醒路径。

这些事项通过小范围实验和测试确定实际接口，不在本文中凭名称猜造 DSH 行为。

## 11. 实现顺序建议

1. 固定成员和 Agent preset 的创建、恢复。
2. 架构师与指挥官的第 1、2 类工作交接，以及 `workId` 恢复。
3. 指挥官到一个专业成员的第 3 类委派、`wait_for` 和第 4 类中途问答。
4. 用户等待、工作或分派唤醒和 Supervisor。
5. 其余专业成员和并行工作。
6. 架构师会话中的用户反馈与内部运行诊断。
7. 修补匠旁路。

每一步都可以单独做真实运行验证，不需要先跑完整团队。

## 12. 最小验收场景

这些场景用于逐步验证设计，不要求一次跑完整团队。

### 12.1 首句创建固定团队

```text
新建架构师模式 Session
→ 发送一句普通问候，触发核心固定成员初始化
→ DSH 团队中形成指挥官、探索者、执行者、审查官的稳定身份
→ 插件可通过角色定位对应成员
→ 架构师在正常会话中回答问候
```

验收记录以首句触发时机、固定角色身份、可恢复的 Session 和用户会话输出为准。

### 12.2 两个团队工作独立配对

```text
架构师先后发起两个独立团队工作
→ 两次工作形成不同 workId
→ 指挥官分别形成两次第 2 类交接
→ 各自唤醒对应 workId 的架构师上下文
→ 无需依赖最后一个 Agent 或最后一条消息
```

验收证据：每次工作交互绑定自己的 workId、interactionId、目标 Session 和输入；两段交付交错形成时，结果不串到另一个工作。

### 12.3 架构师结束推进后仍能接回团队结果

```text
架构师通过第 1 类交接一项工作给指挥官
→ 架构师登记 handoff listener
→ 架构师当前推进结束，workId 和 listener(active) 已持久化
→ 指挥官跨 turn 组织成员
→ 指挥官通过第 2 类报告团队交付
→ listener 转为 triggered
→ 架构师被唤醒一次，沿原 workId 继续判断
```

验收记录核对原 `workId`、原 `listenerId`、`triggeredAt` 和一次唤醒消息。也验证另一种顺序。指挥官执行期间，架构师主动追问并继续处理其他输入，指挥官以第 2 类答复原问题。指挥官主动提问时沿相同规则接回架构师的答复。

### 12.4 成员停下后任务仍能完成

```text
指挥官向成员 delegate 一片类型工作
→ 指挥官登记 member_outcome listener(active) 并结束 turn
→ 成员结束当前 turn，但没有形成正常结果
→ 插件保留未完成 interaction 和 active listener
→ Supervisor 不重复投递原分派
→ 成员恢复后提交 result/failure
→ listener 转为 triggered，按原分派唤醒指挥官一次
```

分别验证两种停止情况。成员尚未报告且 listener 仍 active 时保持等待；成员已经报告后退出时，指挥官接回明确报告与停止原因。若该成员对该工作任一格净额 ≠ 0，由 Supervisor 唤醒它还账；所有格 = 0 时保持合法静默，不重复投递原分派。

成员中途提问时，验证指挥官在 `wait_for` 期间被唤醒，按该问题的身份提交答复，成员在原工具调用接回。原分派随后接回交付或失败。

### 12.5 用户参与绑定已有请求

```text
成员反馈缺少必要信息
→ 指挥官通过第 2 类 ask 请求架构师
→ 架构师进入 waiting_user
→ 用户在架构师会话答复该问题
→ 回答绑定原 userRequest
→ 架构师继续原 workId，并通过第 1 类交接回传用户信息
```

验证用户答复绑定原问题，同时架构师能在待答期间处理其他普通消息。需要团队继续时，指挥官收到带原 `workId` 和原问题引用的答复。用户看到的是正常的架构师会话。

### 12.6 结束工作后不再被唤醒

```text
架构师调用 team_finish
→ 本次 work 标记结束
→ 该工作全部 active listener 转为 cancelled
→ 该工作退出 Supervisor 巡检
→ 晚到交付和已经排队的旧输入归入原工作历史
→ 检查常规投递与 triggered listener 均未启动已结束工作的 turn
```

分别覆盖结束前已排队、结束后才到达以及重启后恢复的输入。新的活动工作按自己的 `workId` 继续。

### 12.7 异常与失败

```text
不存在或不属于本团队的成员身份
→ 显式拒绝，不改投其他 Session

交互投递失败
→ interaction 明确失败，不能表现为处理中

子 Agent 异常停止且没有结果
→ 所有格净额 = 0、工作未结束时保留 active listener，合法休眠
→ 任一格净额 ≠ 0 时由 Supervisor 唤醒该节点还账并补齐唤醒路径

同一 listener 已经 triggered
→ 只按原交互接收一次交付或失败
→ 不再重复唤醒其目标

插件无法解释旧日志或成员关系
→ 显式错误，不猜测、不降级、不创建替代成员
```

这些场景覆盖团队创建、请求配对、停止恢复、用户参与、结束和错误边界。完整团队功能在此基础上累计验证。

### 12.8 等待与重启

```text
架构师通过第 1 类交接后结束当前推进
→ workId、interaction、listener(active) 已写入 `arch_team` 存储域
→ 服务重启
→ 从 `arch_team` 存储域恢复原 interaction 与 listener
→ 从 DSH 目录恢复原成员身份
→ 指挥官通过第 2 类交接交付后，listener 转为 triggered
→ 按原 workId 唤醒架构师一次
```

验收时对照重启前后的原交互，检查 workId、interactionId、listenerId、状态、发送方和接收方。指挥官新发出的第 2 类交接使用自己的 interactionId，并沿用原 workId。

第 4 类成员问答另有工具执行边界：重启后如果原工具 promise 已经消失，必须形成可审计的 listener 触发与唤醒记录，不能声称原调用被透明续上。
