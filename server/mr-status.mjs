export const MR_STATUS_TTL_MS = 60_000;

const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
const STATES = new Set(['opened', 'reopened', 'merged', 'closed']);
const CI_STATES = new Set(['success', 'pending', 'failure', 'error', 'need_approve', 'unknown']);

export function getCurrentMergeRequestUrl(run) {
  return run.outputs?.mergeRequestUrl
    || run.steps?.find(step => step.id === 'mr' && step.status === 'succeeded')?.result?.outputs?.mergeRequestUrl
    || '';
}

export function parseMergeRequestUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw invalid('当前没有有效的工蜂 MR 链接。'); }
  const match = url.pathname.match(/^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)\/?$/);
  if (url.protocol !== 'https:' || url.hostname !== 'git.woa.com' || url.port || url.username || url.password || !match) throw invalid('当前 MR 链接不是受支持的工蜂合并请求。');
  const iid = Number(match[2]);
  if (!Number.isSafeInteger(iid) || iid <= 0) throw invalid('MR 编号无效。');
  return { url: url.href, projectId: match[1], iid };
}

export function parseMrStatusResult(result, expectedUrl) {
  if (result?.status !== 'completed') throw invalid(result?.summary || '没有取得 MR 的最新状态。');
  const artifact = result.artifacts?.find(item => item.name === 'mr-status.json');
  if (!artifact || typeof artifact.content !== 'string' || artifact.content.length > 32_000) throw invalid('MR 状态查询未返回有效结果。');
  let status;
  try { status = JSON.parse(artifact.content); } catch { throw invalid('MR 状态查询结果格式无效。'); }
  if (!status || status.url !== expectedUrl || !STATES.has(status.state)) throw invalid('MR 状态查询结果与当前合并请求不一致。');
  for (const key of ['sourceSha', 'targetBranch', 'mergeCommitSha']) {
    if (typeof status[key] !== 'string' || status[key].length > 512) throw invalid('MR 状态查询结果字段无效。');
  }
  if (!/^[0-9a-f]{7,64}$/i.test(status.sourceSha) || status.mergeCommitSha && !/^[0-9a-f]{7,64}$/i.test(status.mergeCommitSha)) throw invalid('MR 状态查询返回的提交信息无效。');
  if (!CI_STATES.has(status.ciState)) throw invalid('MR 状态查询返回的必要检查状态无效。');
  return { url: expectedUrl, state: status.state, sourceSha: status.sourceSha, targetBranch: status.targetBranch, mergeCommitSha: status.mergeCommitSha, ciState: status.ciState };
}

export function buildMrStatusPrompt(target) {
  return `你正在执行 DoraFlow 的独立 MR 状态同步，只能只读查询，不推进或恢复业务工作流。
使用工蜂 MCP search_merge_request，project_id=${JSON.stringify(target.projectId)}，iid=${target.iid}，回读该 MR 的 state、source_commit、target_branch、merge_commit_sha、commit_check_state。不要读取其他 MR，不读取代码或 CI 日志；不需要重新执行 CI。
禁止调用合并、自动合并、批准、创建、更新、评论、提交、推送或其他写操作；禁止修改本地代码或配置，禁止发送消息。不要读取其他应用凭据。历史报告中的 MR 状态不代表当前状态，必须以本轮工具真实返回为准。
查询成功时返回 completed，confirmationRequired=false；工具、登录或权限不可用时返回 blocked 或 failed，明确原因，不能猜测状态。
成功时 artifacts 只返回一个文件 mr-status.json，mediaType=application/json，content 是以下结构的 JSON 字符串：
${JSON.stringify({ url: target.url, state: 'opened|reopened|merged|closed', sourceSha: '本轮 source_commit', targetBranch: '本轮 target_branch', mergeCommitSha: '本轮 merge_commit_sha，未返回时为空字符串', ciState: 'success|pending|failure|error|need_approve|unknown' })}
state 必须使用真实返回值，ciState 使用 commit_check_state，未知时明确为 unknown。evidence 保留本轮查询的 MR 编号和状态。summary 简要说明最新状态。details 简要说明查询结果；questions 为空，outputs 的所有字符串为空、requiredSteps 为空数组。仅返回执行器指定 JSON Schema 的结果。`;
}
