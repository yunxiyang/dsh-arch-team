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

探索者可编辑 Markdown、MDX、reStructuredText、AsciiDoc 和文本文件。检索员只使用 `web_fetch` 读取明确 URL，并围绕问题完成证据筛选、来源比较、冲突处理和资料分析。执行者可编辑源码及单元测试。审查官的写入范围采用功能测试目录或文件命名，例如 `tests/functional/` 和 `example.e2e.ts`。执行者、审查官使用 `run_checks` 在宿主只读沙箱中执行检查。操作员可读取和检索工作区，并使用 shell 操作运行环境；它不提供 `write`、`edit` 或 `run_checks`。

所有 `arch-team-*` 角色 preset 都挂载与标准 preset 一致的上下文压缩组：`compaction-basic`、`command-compact` 和 `tool-result-pruner`。模型路由仍继承架构师当前选择，不在角色 preset 中重复配置。

## 角色提示词

架构师、指挥官、探索者、检索员、执行者、审查官和操作员的会话顶部都有「提示词」页签。可以查看默认提示词、当前生效提示词和自动保存的本地草稿，并把修改保存为当前角色的全局覆盖值；保存后对所有团队会话中的同一角色生效。各角色分别保存，草稿也按角色共享。

## 右侧栏 Agent 网络

插件同时提供一个可选的右侧栏 “Agent 网络” 页面。它读取当前 Session 的 Agent 家族和上下文投影，展示角色节点、父子关系、运行状态与上下文占用。实现位于 `src/client/`，与团队交互和账本逻辑分开。

当前核心团队由架构师、指挥官、探索者、检索员、执行者、审查官和操作员组成。
