import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodexRunner } from '../server/runner.mjs';

const recordDir = await mkdtemp(path.join(tmpdir(), 'flow-studio-live-'));
const workspace = process.env.FLOW_SMOKE_WORKSPACE || recordDir;
if (!process.env.FLOW_SMOKE_WORKSPACE) await writeFile(path.join(workspace, 'README.md'), '# Flow Studio CLI connectivity check\nNo business repository or requirement is modified by this check.\n');
const events = [];
const runner = new CodexRunner({ sandbox: 'read-only' });
const handle = runner.execute({
  run: { workspacePath: workspace }, step: { id: 'connectivity' }, attemptDir: path.join(recordDir, 'attempt'),
  prompt: '这是 Flow Studio 的只读接入联调。只调用一次已配置的 TAPD MCP lookup_tool_param_schema，tool_name 为 stories_get，读取接口参数定义。禁止读取或修改真实需求，禁止创建或修改仓库文件，禁止推送和发布；无需读取其他 skill。完成后严格按输出 schema 返回 JSON，status=completed，summary 简述真实查询结果，evidence 记录实际调用的 MCP 工具及成功/失败证据，所有不用的 outputs 字符串填空字符串，requiredSteps 填空数组，confirmationRequired=false，questions/artifacts 为空。若 MCP 不可用则返回 blocked 并如实说明，不得伪造工具结果。',
  onEvent(event) {
    events.push(event);
    if (event.type === 'tool' || event.level === 'error') console.log(JSON.stringify({ type: event.type, message: event.message }));
  }
});
const timeout = setTimeout(() => handle.cancel(), 180_000);
const result = await handle.promise;
clearTimeout(timeout);
const toolCalls = events.filter(event => event.type === 'tool' && /tapd/i.test(event.message));
console.log(JSON.stringify({ workspace, exitCode: result.exitCode, sessionId: result.sessionId, status: result.result?.status, summary: result.result?.summary, tapdEvents: toolCalls.length, error: result.error }, null, 2));
process.exitCode = result.error || result.result?.status !== 'completed' || toolCalls.length === 0 ? 1 : 0;
