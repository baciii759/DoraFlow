# DoraFlow

基于 Codex CLI、MCP 和本地 Skill 的需求开发工作台。主页只需一个 TAPD 链接或一段需求描述，模型继续处理读取、建单和开发。需求管理采用独立页面，保留各自的工作流、日志和产出。

## 启动

需要 Node.js 22 或更新版本，以及已登录的 Codex CLI。本项目没有第三方运行依赖。

```bash
cd /Users/baciiipan/Documents/Tencent/workflow-studio
npm start
```

打开 <http://127.0.0.1:4179/>。需求管理位于 <http://127.0.0.1:4179/requirements>。服务仅监听本机地址。

可选配置：

```bash
FLOW_PORT=4180 npm start
FLOW_DATA_DIR=/absolute/path/flow-data npm start
FLOW_CODEX_BIN=/absolute/path/codex npm start
```

执行器继承本机 Codex 的模型、登录信息、MCP 和 Skill 配置。TAPD 统一使用已有 MCP，不需要为本应用另外配置 OpenAPI 账号。

## 使用

1. 在主页唯一的输入框中粘贴 TAPD 需求链接，或描述希望实现的功能。
2. 按 Enter 提交；Shift+Enter 换行。已有链接会读取原需求，只有描述则自动进入 TAPD 建单流程。
3. 页面进入对应需求的工作流。标题、项目、仓库和环境由模型结合 MCP、Skill 与本地上下文识别；确实缺少且无法可靠推断的信息，会在流程中请求补充。
4. 遇到必要问题或完整变更预览时，填写补充信息或确认当前内容，再继续执行。
5. 在独立的「需求管理」页面搜索、切换或归档需求。切换查看不会停止后台执行，每个需求保留独立的进度、日志、会话、执行次数及产出。

每个新需求先在私有准备目录中启动。模型通过已核实的需求和代码关联定位实际仓库；不会把 Flow 自身当作默认业务仓库。可用 `FLOW_WORKSPACE_ROOT` 指定仓库发现根目录，默认使用本机 Tencent 工作区。发现目录仅用于定位，代码变更仍须位于已确认的特性分支。

测试环境验证、测试验证写回、正式环境验证和正式验证写回为四个独立步骤。本流程不包含代码部署、切流或 dtools。

涉及需求列表改动时，需由使用者亲自检查控制台需求列表；工作流会保留该提醒。

## 执行与恢复

每个步骤通过真实的 `codex exec --json --output-schema` 执行，续跑使用原会话 ID。CLI 非零退出、缺少结果或未确认本轮完成都会记录为失败；工具或认证缺失会进入待处理状态。

执行默认使用 `workspace-write` 沙箱，按会话启用 Codex 自动审批审查。应用不会使用绕过沙箱的参数，也不会修改全局 MCP 审批配置。审批拒绝会在日志中保留，并要求补充处理。

本地变更必须位于非 `master` 特性分支。执行前会检查分支，并保留已有工作目录改动。多个需求共用同一个仓库时，分支发生变化可能阻止继续执行；需要先核对正确目录和分支。

暂停或取消会终止当前 CLI 进程，并保留已有外部操作记录。恢复和重试会要求 Agent 先回读实际状态，再继续处理。服务重启后，未确认完成的运行标为中断，不会自动重放外部写操作。

蓝绿变更日志必须先展示完整内容并等待确认。确认摘要绑定当前预览，内容变化后需重新确认。测试验证与正式验证分别使用平台对应的写回字段。

## 数据和工具状态

默认数据目录：`~/.local/share/flow-studio`。

每个需求保存独立的 `run.json`、追加式 `events.jsonl`、执行记录和产出文件。归档保留全部证据。应用对外只返回过滤凭据后的工具元信息与日志，不复制 Codex 登录凭据。

「工具连接」显示 CLI 登录状态、MCP 配置和本地 Skill 清单。已配置不等于目标项目权限已验证；真正执行时以工具结果为准。当前本机 Codex 尚未配置 Rainbow MCP，选择相关配置节点后可能需要补齐该连接。

## 验证

```bash
npm run check
npm test
```

单元与 HTTP 测试使用独立临时目录和测试执行器，不调用真实业务接口。

以下命令会进行一次真实 Codex 与 TAPD MCP 只读联调，仅查询 `stories_get` 的参数定义，不读取或修改业务需求：

```bash
FLOW_SMOKE_WORKSPACE=/Users/baciiipan/Documents/Tencent/workflow-studio node scripts/smoke-cli.mjs
```

CLI 接口参考：[Codex 非交互模式](https://learn.chatgpt.com/docs/non-interactive-mode)。
