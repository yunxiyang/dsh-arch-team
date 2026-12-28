# dsh-arch-team

在 DSH 的普通会话中选择「架构师」后，首条用户消息初始化六个固定成员。架构师用持久化的自然语言任务清单记录当前和后续任务，并和指挥官双向交接；指挥官向专业成员分派工作并等待明确交付。成员可以在原工具调用中等待指挥官回答。指挥官与专业成员通过阶段通知报告进度，指挥官/架构师可用纠正工具拉回执行方向；这套角色另有 24K 上下文检查点：达到阈值后须先用阶段通知总结上下文；阶段通知成功后程序会按原参数自动执行期间被拦截的工具调用并把真实结果反馈到通知结果中，模型无需再次调用；新 session 启动或恢复时不注入边界，只有成功压缩后下一次请求前注入一次新的通知边界（失败压缩不注入）。

## 本地开发

插件状态和全局角色提示词覆盖使用 DSH 提供的 `storage-domain` 独立保存。每个参与 Session 对应 `arch_team` 领域中的一条 `sessions` 记录，写入由领域后端确认后才完成。插件不需要修改 DSH 宿主源码，也不依赖宿主的 Session 扩展事件写入接口。

本地开发和测试仍使用同级 `deepseek-harness` 源码提供类型、测试夹具和构建依赖。Desktop profile 由宿主提供 `storage-domain` 及其后端，插件只打开自己的领域并管理句柄生命周期。

在插件目录安装依赖并运行检查。

```sh
pnpm install
pnpm check
```

使用宿主源码的 `pnpm dsh` 启动 Web profile。新建开发 profile 时先从 `web` 模板初始化，再加入插件包。启动命令会打印浏览器登录地址。

```sh
pnpm dsh --profile arch-team-web --from-default-profile web --dump-config
pnpm dsh plugin --profile arch-team-web add ../dsh-arch-team
pnpm dsh --profile arch-team-web --host 127.0.0.1 --port 0 --no-open
```

## 角色工具

架构师（`architect`）和指挥官（`commander`）分别在自身 Agent scope 安装 scope-local 工具根，使用固定显式白名单隔离模型可见工具；外部 MCP 或其他动态注入不会进入两者的模型声明，也不会被按名调用，五类专业成员的工具与权限保持原状。架构师固定 13 项：`read_task_list`、`update_task_list`、`correct_commander`、`reply_user`、`waiting_user`、`wait_team`、`start_work`、`ask_commander`、`reply_commander`、`team_finish`、`team_stop`、`team_status`、`recall_memory`。指挥官固定 10 项：`ask_architect`、`reply_architect`、`notify_architect`、`report_architect_result`、`report_architect_failure`、`delegate`、`correct_member`、`member_reply`、`member_stop`、`team_status`。

探索者可编辑 Markdown、MDX、reStructuredText、AsciiDoc 和文本文件。检索员只使用 `web_fetch` 读取明确 URL，并围绕问题完成证据筛选、来源比较、冲突处理和资料分析。执行者可编辑源码及单元测试。审查官的写入范围采用功能测试目录或文件命名，例如 `tests/functional/` 和 `example.e2e.ts`。执行者、审查官使用 `run_checks` 在宿主只读沙箱中执行检查。操作员可读取和检索工作区，并使用 shell 操作运行环境；它不提供 `write`、`edit` 或 `run_checks`。

所有 `arch-team-*` 角色 preset 都挂载与标准 preset 一致的上下文压缩组：`compaction-basic`、`command-compact` 和 `tool-result-pruner`。模型路由仍继承架构师当前选择，不在角色 preset 中重复配置。

## 账本与个人视图

指挥官用独立工具 `ask_architect` / `reply_architect` 与架构师进行消息问答（`async_question`）；成员 `ask_commander` 与指挥官 `member_reply` 构成阻塞问答（`blocking_question`）；架构师仍用 `ask_commander` / `reply_commander`。`work`、`task`、两类问答的当前未结清交互会在账本中保存完整原文、方向、任务交付类型、建立时间与原样纠正记录，并与余额一起建立、结清和清理。`team_status` 返回以当前角色为中心的完整个人账本（原文、纠正、净额、谁在等、由谁用哪个工具结清及角色化指引），不暴露无关成员正文；Supervisor 提醒直接附上同一份个人账本。相同余额无进展时每角色最多 3 次递进提醒，第 3 次后再次满足条件即停止团队；追加纠正不重置计数。账本为单一严格格式（正文/建立时间等必填且与余额方向一致）；能确定为旧结构且逐条余额全为 0 时视为不存在账本（只读不写盘，首次记账生成 `revision=1` 新账），有任一非零旧余额时要求显式强制恢复，不自动迁移或清空；损坏的新账会明确报错。

## 角色提示词

架构师、指挥官、探索者、检索员、执行者、审查官和操作员的会话顶部都有「提示词」页签。可以查看默认提示词、当前生效提示词和自动保存的本地草稿，并把修改保存为当前角色的全局覆盖值；保存后对所有团队会话中的同一角色生效。各角色分别保存，草稿也按角色共享。

团队会话顶部在「提示词」后还有「账本」页签，默认显示全队未结清交互，可按七个角色切换查看个人视角（我待回应、我在等谁、正负余额和净额）。账本接口按当前 Session 校验团队归属并按需读取，只显示团队通道的未结清项及其完整原文、交付类型和纠正记录；`user` 通道不保存正文且不计入团队净额，不展示已关闭历史。

## 右侧栏 Agent 网络

插件同时提供一个可选的右侧栏 “Agent 网络” 页面。它读取当前 Session 的 Agent 家族和上下文投影，展示角色节点、父子关系、运行状态与上下文占用。实现位于 `src/client/`，与团队交互和账本逻辑分开。

当前核心团队由架构师、指挥官、探索者、检索员、执行者、审查官和操作员组成。

## 召回调用日志

每次架构师调用 `recall_memory` 时（成功、截断、失败或取消），工具在本地追加一行 JSONL 调用日志；**不会**记录召回原文 `text`、切片/历史原文、提示词、模型原始响应或异常堆栈/详情。日志是敏感本地明文数据：`question` 与 `memories`（其中 `content` 是所选记忆的明文正文）会原样记录，若不希望它们留在磁盘上，请不要在问题或记忆正文中放入敏感信息。

- **位置与保留**：`<DSH_HOME 或 ~/.dsh>/storages/arch_team/recall_logs/YYYY-MM-DD.jsonl`（按本地自然日分文件，`timestamp` 为 UTC ISO 时间）。目录默认 `0700`、文件 `0600`（在支持的平台）；追加时拒绝符号链接的日志目录/日文件。每次写入顺带清理超过最近 30 个本地自然日的合法日期普通文件，不删除其他文件、目录或软链接。
- **查找**：直接查看对应日期的 `.jsonl` 或使用 `jq`，例如 `jq -c 'select(.success == false)' ~/.dsh/storages/arch_team/recall_logs/*.jsonl`；若设置了 `DSH_HOME`，把 `~/.dsh` 替换为该目录。
- **字段用途**：公共字段 `timestamp`、`sessionId`（调用日志的架构师 Session ID）、`callId`（DSH 工具调用 ID，对应原会话 `tool/call`、`tool/result`）、可选 `rootCallId`、`question`、`memories`（`{ref, content}` 原样副本）、`durationMs`、`success`、`extraction`（`{ role: "commander", provider?, model?, calls }`：`role` 表示提取使用指挥官模型而非架构师；`provider`/`model` 在选路成功后记录；`calls` 是实际发起的提取 LLM 流次数，不是切片数）。成功时带 `result`（仅 `tokenCount`、`truncated`、`stopReason`、`irrelevantRefs`、`unprocessedRefs`）；失败时带 `failure`（安全枚举 `stage` 与 `code`，不写异常文本）。
- **记录时点与隔离**：成功返回前或异常原样抛出前写入；目录创建、清理、序列化或写入失败被静默忽略，不改变正常召回结果、原始抛错、取消语义或提示词/压缩行为。兼容活跃指挥官模型路由与持久化的指挥官模型选择；不记录请求头或其他模型选项。


## Fork 记忆继承

普通 DSH fork 后的架构师会话会在首次使用记忆前，按继承前缀中最后一个成功 Architect checkpoint，从本机架构师记忆目录内的来源版本库导入 fork 点完整记忆历史（独立分库，不写来源库；没有成功 Architect 压缩的 fork 保持普通空库行为）。版本发现使用无正文的轻量索引，缺失/过期索引会在同目录已有库中重新发现；已有冲突数据不会覆盖。详见 `docs/design.md`。
