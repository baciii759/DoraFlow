import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createSteps, buildPrompt, CODE_EDIT_STEPS, APPROVAL_REQUIRED_STEPS, SMURFS_STEPS, VERIFY_WRITEBACK_STEPS, WORKFLOW_TEMPLATE, recommendedStepsFor } from './workflow.mjs';
import { normalizeIntake, normalizeRevisionAttachments, inputText as text, inputUrl as webUrl, parseTapdStoryLink, validateDiscoveredRepository } from './intake.mjs';
import { MR_STATUS_TTL_MS, getCurrentMergeRequestUrl, parseMergeRequestUrl, parseMrStatusResult, buildMrStatusPrompt } from './mr-status.mjs';

const execFileAsync = promisify(execFile);
const TERMINAL = new Set(['completed', 'canceled']);
const now = () => new Date().toISOString();
const apiError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export class WorkflowEngine extends EventEmitter {
  constructor({ store, runner, pluginStore = null }) {
    super();
    this.store = store;
    this.runner = runner;
    this.pluginStore = pluginStore;
    this.queue = [];
    this.active = null;
    this.statusActive = null;
    this.statusQueue = [];
    this.statusJobs = new Map();
    this.smurfsCookies = new Map();
    this.lastSmurfsCookie = '';
    this.draining = false;
    this.scheduled = false;
    this.closing = false;
  }

  async init() {
    const validIds = new Set(WORKFLOW_TEMPLATE.map(x => x.id));
    for (const run of this.store.listRuns({ includeArchived: true })) {
      let migrated = false;
      if (run.mrStatus?.refreshing) {
        run.mrStatus.refreshing = false;
        run.mrStatus.error = '上次状态同步已中断，可重新刷新。';
        migrated = true;
      }
      const ci = run.steps.find(step => step.id === 'ci');
      const ciDefinition = WORKFLOW_TEMPLATE.find(step => step.id === 'ci');
      if (ci && (ci.name !== ciDefinition.name || JSON.stringify(ci.skillPaths) !== JSON.stringify(ciDefinition.skillPaths))) {
        ci.name = ciDefinition.name;
        ci.skillPaths = ciDefinition.skillPaths;
        migrated = true;
      }
      if (!TERMINAL.has(run.status) && Array.isArray(run.steps)) {
        for (const step of run.steps) {
          if (!validIds.has(step.id) && step.status === 'pending') {
            step.status = 'skipped';
            step.summary = '该步骤已从当前工作流模板移除。';
            migrated = true;
          }
        }
        const rrIdx = run.steps.findIndex(s => s.id === 'remote-review');
        const mrIdx = run.steps.findIndex(s => s.id === 'mr');
        if (rrIdx >= 0 && mrIdx > rrIdx && run.steps[rrIdx].status === 'pending' && run.steps[mrIdx].status === 'pending') {
          const [rr] = run.steps.splice(rrIdx, 1);
          const newMrIdx = run.steps.findIndex(s => s.id === 'mr');
          rr.group = '发布准备';
          run.steps.splice(newMrIdx + 1, 0, rr);
          if (run.currentStepId === 'remote-review') run.currentStepId = 'mr';
          migrated = true;
        }
      }
      if (['running', 'queued'].includes(run.status)) {
        run.status = 'interrupted';
        for (const step of run.steps) {
          if (step.status !== 'running') continue;
          step.status = 'interrupted';
          const attempt = step.attempts.at(-1);
          if (attempt && attempt.status === 'running') Object.assign(attempt, { status: 'interrupted', endedAt: now(), error: '应用退出时节点尚未确认完成。' });
        }
        this._save(run);
        this._event(run.id, { type: 'system', level: 'warn', message: '检测到中断的运行，已保留进度。恢复时会先核对外部状态。' });
      } else if (migrated) {
        this._save(run);
      }
    }
  }

  _getSmurfsCookie(id) {
    return this.smurfsCookies.get(id) || this.lastSmurfsCookie || process.env.SMURFS_COOKIE || '';
  }

  list(options) { return this.store.listRuns(options); }
  get(id) {
    const run = this.store.getRun(id);
    if (run) run.smurfsAuthReady = Boolean(this._getSmurfsCookie(id));
    return run;
  }

  async refreshMrStatus(id, { force = false } = {}) {
    if (this.closing) throw apiError('应用正在退出，请稍后重试。', 503);
    const run = this.get(id);
    const target = parseMergeRequestUrl(getCurrentMergeRequestUrl(run));
    if (this.statusJobs.has(id)) return run;
    const previous = run.mrStatus?.url === target.url ? run.mrStatus : null;
    if (!force && previous?.state === 'merged') return run;
    const lastAttempt = Date.parse(previous?.lastAttemptAt || previous?.checkedAt || '');
    if (!force && Number.isFinite(lastAttempt) && Date.now() - lastAttempt < MR_STATUS_TTL_MS) return run;
    const job = { id: randomUUID(), runId: id, target };
    this.statusJobs.set(id, job);
    this.statusQueue.push(job);
    run.mrStatus = { ...(previous || {}), url: target.url, refreshing: true, error: '', lastAttemptAt: now() };
    this._save(run);
    this._schedule();
    return this.get(id);
  }

  async create(input) {
    if (this.closing) throw apiError('应用正在退出，请稍后重试。', 503);
    const id = randomUUID();
    const recentWorkspaces = this.store.listRuns({ includeArchived: true }).filter(run => run.workspaceMode !== 'bootstrap').map(run => run.workspacePath);
    const { pendingAttachments = [], ...data } = normalizeIntake(input, { bootstrapPath: path.join(this.store.runDir(id), 'workspace'), recentWorkspaces });
    const steps = createSteps(data.options);
    const attachments = pendingAttachments.map(item => this.store.writeAttachment(id, { ...item, source: 'intake' }));
    const run = {
      id, ...data, status: 'draft', createdAt: now(), updatedAt: now(),
      currentStepId: steps.find(x => x.status === 'pending')?.id || '', sessionId: '', steps,
      attachments, artifacts: [], checkpoint: null, archived: false, outputs: {}, approval: null, pendingInput: null,
    };
    this._save(run);
    this._event(run.id, { type: 'system', message: '工作流已创建，等待开始执行。' });
    for (const attachment of attachments) {
      this._event(run.id, {
        type: 'attachment.added',
        attachmentId: attachment.id,
        message: `已保存需求附件：${attachment.name}`,
        detail: {
          attachmentId: attachment.id,
          name: attachment.name,
          mediaType: attachment.mediaType,
          size: attachment.size,
          sha256: attachment.sha256,
          source: attachment.source,
          uploadedAt: attachment.uploadedAt,
        },
      });
    }
    return this.get(run.id);
  }

  async control(id, input = {}) {
    if (this.closing) throw apiError('应用正在退出，请稍后重试。', 503);
    const run = this.get(id);
    const { action } = input;
    if (!['start', 'pause', 'resume', 'retry', 'cancel', 'answer', 'approve', 'archive', 'unarchive', 'skip', 'confirm_plan', 'return_to_develop', 'set_smurfs_cookie'].includes(action)) throw apiError('不支持这个操作。');
    if (action === 'archive' || action === 'unarchive') {
      if (action === 'archive' && ['running', 'queued'].includes(run.status)) throw apiError('请先暂停正在执行或排队的工作流，再归档。', 409);
      run.archived = action === 'archive';
      this._save(run);
      this._event(id, { type: 'system', message: run.archived ? '工作流已归档，历史记录仍可查看。' : '工作流已恢复到历史列表。' });
      return this.get(id);
    }
    if (run.archived) throw apiError('请先恢复已归档的工作流。', 409);
    if (action === 'set_smurfs_cookie') {
      if (input.clear === true) {
        this.smurfsCookies.delete(id);
        this.lastSmurfsCookie = '';
        this._event(id, { type: 'system', stepId: run.currentStepId, message: '已清除蓝绿临时访问凭证。' });
        return this.get(id);
      }
      if (typeof input.cookie !== 'string') throw apiError('请填写有效的蓝绿 Cookie 凭证。');
      const normalized = input.cookie.trim().replace(/^cookie\s*:\s*/i, '').trim();
      if (!normalized || normalized.length > 16_384 || /[\r\n]/.test(normalized)) {
        throw apiError('Cookie 格式无效（不能为空、不能包含换行，且长度不超过 16 KB）。');
      }
      this.smurfsCookies.set(id, normalized);
      this.lastSmurfsCookie = normalized;
      this._event(id, { type: 'system', stepId: run.currentStepId, message: '已临时配置蓝绿访问凭证（仅存于内存，未落盘）。' });
      if (input.resume === true && run.status === 'awaiting_input' && run.checkpoint?.kind === 'input' && SMURFS_STEPS.has(run.checkpoint.stepId)) {
        run.pendingInput = {
          action: 'answer',
          text: '用户已通过工作台临时配置 SMURFS_COOKIE 环境变量，请直接使用 process.env.SMURFS_COOKIE 继续执行（不要输出 Cookie 值）。',
          stepId: run.checkpoint.stepId,
          digest: run.checkpoint.digest,
          at: now(),
        };
        run.checkpoint = null;
        run.recovery = true;
        this._enqueue(run);
        this._event(id, { type: 'system', stepId: run.currentStepId, message: '已应用蓝绿凭证并继续执行当前步骤。' });
      }
      return this.get(id);
    }
    if (action === 'retry' && input.stepId && input.stepId !== run.currentStepId) throw apiError('当前步骤已变化，请刷新后重试。', 409);
    if (action === 'retry' && run.currentStepId === 'mr') {
      const step = run.steps.find(candidate => candidate.id === 'mr');
      if (!step || ['succeeded', 'skipped'].includes(step.status) || !['awaiting_input', 'paused', 'failed', 'interrupted'].includes(run.status)) throw apiError('当前状态不支持重试发布分支 MR。', 409);
      if (this.active?.runId === id) throw apiError('当前执行正在停止，请稍后重试。', 409);
      if (input.digest && input.digest !== run.checkpoint?.digest) throw apiError('待处理内容已变化，请刷新后重试。', 409);
      run.checkpoint = null;
      run.approval = null;
      run.pendingInput = { action: 'retry', stepId: 'mr', text: '重新查询目标发布分支和已有 MR 状态，重新推荐目标分支并等待确认。此前的目标分支确认已失效，本次重试尚未授权创建或更新 MR。', at: now() };
      run.recovery = true;
      step.summary = '';
      delete step.result;
      this._enqueue(run);
      this._event(id, { type: 'system', stepId: 'mr', message: '已请求重试发布分支 MR，将重新核对目标分支与已有 MR。' });
      return this.get(id);
    }
    if (action === 'return_to_develop') {
      if (!['paused', 'interrupted', 'failed', 'awaiting_input', 'completed'].includes(run.status)) throw apiError('请先暂停工作流，再返回需求开发。', 409);
      if (this.active?.runId === id) throw apiError('当前执行正在停止，请稍后再返回需求开发。', 409);
      const developIndex = run.steps.findIndex(step => step.id === 'develop');
      const develop = run.steps[developIndex];
      if (!develop || develop.status !== 'succeeded') throw apiError('需求开发完成后才能返回继续修改。', 409);
      const branchEvidence = run.steps.find(step => step.id === 'branch')?.result?.outputs?.branch
        || develop.attempts.find(attempt => attempt.status === 'succeeded' && attempt.result?.outputs?.branch)?.result.outputs.branch;
      const branch = run.developmentContext?.branch || run.sourceContext?.branch || branchEvidence || run.outputs?.branch;
      if (!branch || branch === 'master' || run.workspaceMode === 'bootstrap') throw apiError('无法确认原需求分支，请先核对开发目录与分支。', 409);
      const revisionText = text(input.text, 40000, '修改意见');
      const pendingAttachments = normalizeRevisionAttachments(input.attachments);
      if (!revisionText && !pendingAttachments.length) throw apiError('请填写修改意见，或上传附件、图片。');
      const attachments = pendingAttachments.map(item => this.store.writeAttachment(id, { ...item, source: 'revision', stepId: 'develop' }));
      const revision = {
        id: randomUUID(), number: (run.revisions?.length || 0) + 1, createdAt: now(),
        text: revisionText, attachmentIds: attachments.map(item => item.id),
        fromStepId: run.currentStepId, branch, workspacePath: run.developmentContext?.workspacePath || run.workspacePath,
        previousOutputs: { ...run.outputs },
        previousSteps: run.steps.slice(developIndex).map(step => ({ id: step.id, status: step.status, summary: step.summary, result: step.result || null })),
      };
      run.developmentContext = { branch, workspacePath: revision.workspacePath };
      run.revisions = [...(run.revisions || []), revision];
      run.attachments = [...(run.attachments || []), ...attachments];
      for (const step of run.steps.slice(developIndex)) {
        if (step.status !== 'skipped') { step.status = 'pending'; step.summary = ''; }
        delete step.result;
      }
      for (const key of ['headSha', 'mergeRequestUrl', 'ciUrl', 'releaseFlowId', 'moduleName', 'test-writebackConfirmed', 'prod-writebackConfirmed']) delete run.outputs[key];
      delete run.mrStatus;
      run.outputs.branch = branch;
      run.checkpoint = null;
      run.approval = null;
      run.pendingInput = { action, stepId: 'develop', text: revisionText, attachmentIds: revision.attachmentIds, revisionId: revision.id, at: revision.createdAt };
      run.currentStepId = 'develop';
      run.recovery = true;
      run.status = 'paused';
      this._enqueue(run);
      this._event(id, { type: 'development.returned', stepId: 'develop', message: `已返回需求开发（第 ${revision.number} 轮修改），继续使用分支 ${branch}。`, detail: { revisionId: revision.id, text: revisionText, attachmentIds: revision.attachmentIds, fromStepId: revision.fromStepId } });
      for (const attachment of attachments) this._event(id, { type: 'attachment.added', stepId: 'develop', attachmentId: attachment.id, message: `已保存修改附件：${attachment.name}`, detail: { attachmentId: attachment.id, name: attachment.name, mediaType: attachment.mediaType, size: attachment.size, sha256: attachment.sha256, source: attachment.source, revisionId: revision.id } });
      return this.get(id);
    }
    if (action === 'confirm_plan') {
      if (run.status !== 'awaiting_input' || run.checkpoint?.kind !== 'plan') throw apiError('当前没有待确认的执行步骤计划。', 409);
      const checkpoint = run.checkpoint;
      if (input.digest && input.digest !== checkpoint.digest) throw apiError('待确认的步骤列表已变化，请刷新后重试。', 409);
      const candidates = run.steps.filter(s => s.id !== 'plan');
      const validSet = new Set(candidates.map(s => s.id));
      const rawSteps = Array.isArray(input.steps) ? input.steps : [];
      const selectedIds = [...new Set(rawSteps.filter(stepId => typeof stepId === 'string' && validSet.has(stepId)))];
      if (!selectedIds.length) throw apiError('请至少勾选一个要执行的步骤。');
      const selectedSet = new Set(selectedIds);
      for (const candidate of candidates) {
        if (selectedSet.has(candidate.id)) {
          candidate.status = 'pending';
          candidate.summary = '';
        } else {
          candidate.status = 'skipped';
          candidate.summary = '在「确认执行步骤」中未勾选，已跳过。';
        }
      }
      run.options = {
        ...run.options,
        createRequirement: selectedSet.has('create'),
        testConfig: selectedSet.has('test-config'),
        prodConfig: selectedSet.has('prod-config'),
        mergeBack: selectedSet.has('mergeback'),
      };
      const rememberHabit = input.rememberHabit !== false;
      if (rememberHabit) {
        this.store.saveStepPreferences({
          inputMode: run.inputMode || 'description',
          selectedStepIds: selectedIds,
          candidateStepIds: candidates.map(s => s.id),
        });
      }
      const planStep = run.steps.find(s => s.id === 'plan');
      const skippedCount = candidates.length - selectedIds.length;
      const selectedNames = candidates.filter(s => selectedSet.has(s.id)).map(s => s.name);
      const skippedNames = candidates.filter(s => !selectedSet.has(s.id)).map(s => s.name);
      const summary = `已确认执行 ${selectedIds.length} 个步骤${skippedCount ? `（跳过 ${skippedCount} 个）` : ''}${rememberHabit ? '，已记录你的选择习惯' : ''}。`;
      if (planStep) {
        planStep.status = 'succeeded';
        planStep.summary = summary;
        planStep.result = {
          status: 'completed',
          summary,
          details: `**本次执行步骤（${selectedIds.length}）**：${selectedNames.join('、')}${skippedNames.length ? `\n\n**已跳过步骤（${skippedNames.length}）**：${skippedNames.join('、')}` : ''}`,
          evidence: [],
          questions: [],
          artifacts: [],
          confirmationRequired: false,
          outputs: {},
        };
      }
      run.checkpoint = null;
      const next = candidates.find(s => !['succeeded', 'skipped'].includes(s.status));
      this._event(id, { type: 'step.completed', stepId: 'plan', message: summary });
      if (!next) {
        run.currentStepId = '';
        run.status = 'completed';
        this._save(run);
      } else {
        run.currentStepId = next.id;
        this._enqueue(run);
        this._event(id, { type: 'system', stepId: next.id, message: `步骤计划已确认，开始执行：${next.name}。` });
      }
      return this.get(id);
    }
    if (action === 'skip') {
      if (TERMINAL.has(run.status)) throw apiError('当前工作流已经结束。', 409);
      const targetId = typeof input.stepId === 'string' && input.stepId.trim() ? input.stepId.trim() : run.currentStepId;
      const step = run.steps.find(x => x.id === targetId);
      if (!step) throw apiError('未找到要跳过的步骤。', 404);
      if (['succeeded', 'skipped'].includes(step.status)) throw apiError('该步骤已完成或已跳过。', 409);
      const previousStatus = run.status;
      const isCurrent = step.id === run.currentStepId;
      const reason = text(input.reason, 500, '跳过原因');
      if (isCurrent && ['running', 'queued'].includes(run.status)) {
        this.queue = this.queue.filter(value => value !== id);
        this._interruptActive(run, 'skip', 'skipped');
      }
      step.status = 'skipped';
      step.summary = reason ? `已手动跳过：${reason}` : '已由用户手动跳过。';
      if (run.checkpoint?.stepId === step.id) run.checkpoint = null;
      if (run.approval?.stepId === step.id) run.approval = null;
      if (run.pendingInput?.stepId === step.id) run.pendingInput = null;
      this._event(id, { type: 'step.skipped', stepId: step.id, message: `已手动跳过步骤：${step.name}${reason ? `（${reason}）` : ''}。` });
      if (isCurrent) {
        const idx = run.steps.indexOf(step);
        const next = run.steps.slice(idx + 1).find(x => !['succeeded', 'skipped'].includes(x.status))
          || run.steps.find(x => !['succeeded', 'skipped'].includes(x.status));
        if (!next) {
          run.currentStepId = '';
          run.status = 'completed';
          this._save(run);
          this._event(id, { type: 'system', message: '所有步骤已处理完成。' });
        } else {
          run.currentStepId = next.id;
          const shouldContinue = run.options?.autoContinue !== false
            && ['running', 'queued', 'awaiting_input', 'failed', 'interrupted'].includes(previousStatus);
          if (shouldContinue) {
            this._enqueue(run);
            this._event(id, { type: 'system', stepId: next.id, message: `已进入下一步：${next.name}。` });
          } else {
            if (!['draft', 'paused'].includes(run.status)) run.status = 'paused';
            this._save(run);
          }
        }
      } else {
        this._save(run);
      }
      return this.get(id);
    }
    if (action === 'pause') {
      if (!['running', 'queued'].includes(run.status)) throw apiError('当前工作流没有正在执行或排队的任务。', 409);
      this.queue = this.queue.filter(value => value !== id);
      run.status = 'paused';
      this._interruptActive(run, 'pause', 'paused');
      this._save(run);
      this._event(id, { type: 'system', message: '流程已暂停，当前执行将停止并保留进度。' });
    } else if (action === 'cancel') {
      if (TERMINAL.has(run.status)) throw apiError('当前工作流已经结束。', 409);
      this.queue = this.queue.filter(value => value !== id);
      run.status = 'canceled';
      this._interruptActive(run, 'cancel', 'canceled');
      const step = run.steps.find(x => x.id === run.currentStepId);
      if (step && !['succeeded', 'skipped'].includes(step.status)) step.status = 'canceled';
      this._save(run);
      this._event(id, { type: 'system', message: '工作流已取消，已执行的外部操作及记录会保留。' });
    } else if (action === 'answer' || action === 'approve') {
      if (run.status !== 'awaiting_input' || !run.checkpoint) throw apiError('当前没有等待处理的确认或问题。', 409);
      const checkpoint = run.checkpoint;
      let resolvedText = '';
      let chosenAction = null;
      if (action === 'approve') {
        if (checkpoint.kind !== 'approval' || !input.digest || input.digest !== checkpoint.digest) throw apiError('预览内容已变化或确认信息无效，请重新查看当前内容。', 409);
        resolvedText = text(input.text, 40000, '补充信息');
        const mrBranch = checkpoint.stepId === 'mr' ? (resolvedText || checkpoint.targetBranch || '') : '';
        run.approval = {
          stepId: checkpoint.stepId,
          digest: checkpoint.digest,
          preview: mrBranch ? `用户已确认目标合入分支：${mrBranch}` : checkpoint.preview,
          ...(mrBranch ? { targetBranch: mrBranch } : {}),
          approvedAt: now(),
        };
      } else {
        if (input.digest && input.digest !== checkpoint.digest) throw apiError('待处理内容已变化，请刷新后重试。', 409);
        if (checkpoint.kind === 'approval') run.approval = null;
        if (checkpoint.kind === 'verify' && typeof input.choice === 'string' && input.choice.trim()) {
          const actions = Array.isArray(checkpoint.actions) ? checkpoint.actions : (VERIFY_WRITEBACK_STEPS[checkpoint.stepId]?.actions || []);
          chosenAction = actions.find(item => item.id === input.choice.trim());
          if (!chosenAction) throw apiError('无效的验证确认选项。', 400);
          const note = text(input.text, 40000, '补充信息');
          resolvedText = note ? `${chosenAction.text}\n补充说明：${note}` : chosenAction.text;
          run.outputs[`${checkpoint.stepId}Confirmed`] = resolvedText;
        } else {
          resolvedText = text(input.text, 40000, '补充信息', true);
          if (checkpoint.kind === 'verify') run.outputs[`${checkpoint.stepId}Confirmed`] = resolvedText;
        }
      }
      run.pendingInput = { action, ...(chosenAction ? { choice: chosenAction.id } : {}), text: resolvedText, stepId: checkpoint.stepId, digest: checkpoint.digest, at: now() };
      run.checkpoint = null;
      run.recovery = true;
      this._enqueue(run);
      const eventMessage = action === 'approve'
        ? '已确认当前预览，继续执行本节点。'
        : chosenAction
          ? `已确认「${chosenAction.label}」，正在调用蓝绿工具更新对应数据。`
          : '已收到补充信息，继续执行本节点。';
      this._event(id, { type: 'system', stepId: run.currentStepId, message: eventMessage });
    } else {
      const allowed = action === 'start' ? ['draft'] : action === 'resume' ? ['paused', 'interrupted'] : ['failed', 'interrupted'];
      if (!allowed.includes(run.status)) throw apiError('当前状态不支持这个操作。', 409);
      run.recovery = action !== 'start';
      this._enqueue(run);
      this._event(id, { type: 'system', message: action === 'start' ? '工作流已加入执行队列。' : '已请求恢复，执行前将核对已有状态。' });
    }
    return this.get(id);
  }

  _interruptActive(run, intent, status) {
    const active = this.active?.runId === run.id ? this.active : null;
    if (active) active.intent = intent;
    const step = run.steps.find(x => x.id === (active?.stepId || run.currentStepId));
    if (step && (active || step.status === 'running')) {
      step.status = status;
      const attempt = active ? step.attempts.find(x => x.id === active.attemptId) : step.attempts.at(-1);
      if (attempt) Object.assign(attempt, { status, endedAt: now() });
    }
    active?.handle?.cancel();
  }

  _enqueue(run) {
    if (TERMINAL.has(run.status)) throw apiError('已结束的工作流不能继续执行。', 409);
    run.status = 'queued';
    run.executionVersion = randomUUID();
    const step = run.steps.find(x => x.id === run.currentStepId);
    if (step && !['succeeded', 'skipped'].includes(step.status)) step.status = 'pending';
    this._save(run);
    if (!this.queue.includes(run.id)) this.queue.push(run.id);
    this._schedule();
  }

  _save(run) {
    run.updatedAt = now();
    const { smurfsAuthReady: _transient, ...persisted } = run;
    this.store.saveRun(persisted);
    this._event(run.id, { type: 'run.updated', status: run.status, stepId: run.currentStepId, message: '工作流状态已更新。' });
  }

  _event(id, event) {
    const record = this.store.appendEvent(id, event);
    this.emit('event', record);
    return record;
  }

  _schedule() {
    if (this.scheduled || this.closing) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; void this._drain(); });
  }

  async _drain() {
    if (this.draining || this.active || this.statusActive || this.closing) return;
    this.draining = true;
    try {
      while (!this.active && !this.statusActive && !this.closing && (this.queue.length || this.statusQueue.length)) {
        if (!this.queue.length) {
          const job = this.statusQueue.shift();
          try { this._startMrStatus(job); }
          catch (cause) {
            if (this.statusActive?.job === job) this.statusActive = null;
            this.statusJobs.delete(job.runId);
            try {
              const fresh = this.get(job.runId);
              if (fresh.mrStatus?.url === job.target.url) { fresh.mrStatus.refreshing = false; fresh.mrStatus.error = 'MR 状态同步未能启动，请重新刷新。'; this._save(fresh); }
              this._event(job.runId, { type: 'mr.status.failed', stepId: 'ci', level: 'warn', message: `MR 状态同步未能启动：${cause.message}` });
            } catch { /* The owning run may have become unreadable. Other workflows must continue. */ }
          }
          continue;
        }
        const id = this.queue.shift();
        let run;
        try { run = this.get(id); } catch { continue; }
        if (run.status !== 'queued' || run.archived) continue;
        try { await this._start(run); }
        catch (cause) {
          const fresh = this.get(id);
          if (fresh.status === 'queued' || fresh.status === 'running') {
            fresh.status = 'failed';
            const step = fresh.steps.find(x => x.id === fresh.currentStepId);
            if (step) step.status = 'failed';
            this._save(fresh);
            this._event(id, { type: 'system', level: 'error', message: `无法开始执行：${cause.message}` });
          }
        }
      }
    } finally {
      this.draining = false;
      if (!this.active && !this.statusActive && (this.queue.length || this.statusQueue.length) && !this.closing) this._schedule();
    }
  }

  _startMrStatus(job) {
    const run = this.get(job.runId);
    if (getCurrentMergeRequestUrl(run) !== job.target.url) {
      this.statusJobs.delete(job.runId);
      return;
    }
    const active = { job, handle: null, settled: null };
    this.statusActive = active;
    const attemptDir = path.join(this.store.runDir(run.id), 'status-checks', job.id);
    try {
      if (this.pluginStore?.getPublicConfig()?.agent?.mode === 'api') throw apiError('当前 API 执行器没有工蜂读取工具，请使用已连接工蜂 MCP 的 CLI 同步状态。');
      fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
      this._event(run.id, { type: 'mr.status.refreshing', stepId: 'ci', message: '正在同步 MR 最新状态。' });
      active.handle = this.runner.execute({
        run: { ...run, attachments: [], revisions: [] }, step: { id: 'mr-status', name: '同步 MR 状态' },
        attemptDir, prompt: buildMrStatusPrompt(job.target), sessionId: undefined,
        onEvent: event => { if (this.statusActive === active) this._event(run.id, { ...event, stepId: 'ci', statusSync: true }); },
      });
      const timeout = setTimeout(() => active.handle?.cancel(), 120_000);
      timeout.unref();
      active.settled = Promise.resolve(active.handle.promise)
        .catch(cause => ({ exitCode: -1, error: cause.message }))
        .then(outcome => this._finishMrStatus(active, outcome))
        .catch(cause => {
          this._event(job.runId, { type: 'system', stepId: 'ci', level: 'error', message: `保存 MR 状态失败：${cause.message}` });
        })
        .finally(() => {
          clearTimeout(timeout);
          if (this.statusActive === active) this.statusActive = null;
          if (this.statusJobs.get(job.runId) === job) this.statusJobs.delete(job.runId);
          this._schedule();
        });
    } catch (cause) {
      this._finishMrStatus(active, { exitCode: -1, error: cause.message });
      this.statusActive = null;
      this.statusJobs.delete(job.runId);
    }
  }

  _finishMrStatus(active, outcome = {}) {
    if (this.statusActive !== active) return;
    const { job } = active;
    const run = this.get(job.runId);
    if (getCurrentMergeRequestUrl(run) !== job.target.url) return;
    const previous = run.mrStatus?.url === job.target.url ? run.mrStatus : {};
    let status, error = '';
    try {
      if (outcome.exitCode !== 0 || outcome.error || outcome.wasCanceled) throw new Error(outcome.error || 'MR 状态同步已中断，请重新刷新。');
      status = parseMrStatusResult(outcome.result, job.target.url);
    } catch (cause) { error = String(cause.message || 'MR 状态同步失败。').slice(0, 1000); }
    run.mrStatus = { ...previous, ...(status || {}), url: job.target.url, refreshing: false, lastAttemptAt: now(), error, ...(status ? { checkedAt: now() } : {}) };
    this._save(run);
    const labels = { merged: '已合并', opened: '待合并', reopened: '已重新打开', closed: '已关闭' };
    this._event(run.id, { type: error ? 'mr.status.failed' : 'mr.status.updated', stepId: 'ci', level: error ? 'warn' : 'info', message: error ? `MR 状态同步失败：${error}` : `MR 最新状态：${labels[status.state]}。` });
  }

  async _start(run) {
    const executionVersion = run.executionVersion;
    let step = run.steps.find(x => x.id === run.currentStepId && !['succeeded', 'skipped'].includes(x.status));
    if (!step) step = run.steps.find(x => !['succeeded', 'skipped'].includes(x.status));
    if (!step) { run.status = 'completed'; this._save(run); return; }
    if (step.id === 'plan') {
      const prefs = this.store.getStepPreferences();
      const selectedSteps = recommendedStepsFor(run, prefs);
      const defaultSteps = run.steps.filter(x => x.id !== 'plan' && x.status !== 'skipped').map(x => x.id);
      const result = {
        summary: prefs.usageCount > 0
          ? `已根据你的使用习惯预选了 ${selectedSteps.length} 个步骤，可直接确认开始，或按需增减。`
          : '请勾选本次工作流需要执行的步骤，确认后将按顺序执行并记住你的选择习惯。',
        details: '',
        questions: [],
        artifacts: [],
        confirmationRequired: false,
      };
      this._checkpoint(run, step, result, `plan-${randomUUID()}`, 'plan', {
        selectedSteps,
        defaultSteps,
        habitApplied: prefs.usageCount > 0,
        habitUsageCount: prefs.usageCount,
        stepStats: prefs.stepStats,
      });
      return;
    }
    if (step.id === 'remote-review') {
      const mrStep = run.steps.find(x => x.id === 'mr');
      if (mrStep && !['succeeded', 'skipped'].includes(mrStep.status)) {
        const message = '远端 Review 依赖「发布分支 MR」触发远端 AI Review，请先完成发布分支 MR 后再执行本步骤。';
        const result = { summary: message, details: message, questions: [], artifacts: [], confirmationRequired: false };
        this._checkpoint(run, step, result, `dep-mr-${randomUUID()}`, 'input');
        return;
      }
    }
    if (CODE_EDIT_STEPS.has(step.id)) {
      let branch = '';
      try {
        const response = await execFileAsync('git', ['-C', run.workspacePath, 'symbolic-ref', '--short', 'HEAD'], { timeout: 10000, maxBuffer: 1024 * 1024 });
        branch = response.stdout.trim();
      } catch { /* The branch preparation node should establish a tracked feature workspace. */ }
      run = this.get(run.id);
      if (run.status !== 'queued' || run.executionVersion !== executionVersion || this.closing) return;
      step = run.steps.find(x => x.id === step.id);
      const expectedBranch = run.developmentContext?.branch || run.sourceContext?.branch || run.outputs.branch || '';
      if (!branch || branch === 'master' || (expectedBranch && expectedBranch !== branch)) {
        const message = branch === 'master' ? '开发目录仍在 master，请先准备需求特性分支后继续。'
          : !branch ? '无法确认当前特性分支，请先检查开发目录和分支状态。'
            : `开发目录当前位于 ${branch}，本需求对应 ${expectedBranch}。请切回本需求分支或使用独立 worktree 后继续。`;
        const result = { summary: message, details: message, questions: [message], artifacts: [], confirmationRequired: false };
        this._checkpoint(run, step, result, `preflight-${randomUUID()}`, 'input');
        return;
      }
      run.outputs.branch = branch;
      if (step.id === 'develop' && !run.sourceContext) run.sourceContext = { branch, workspacePath: run.workspacePath };
      this.store.saveRun(run);
    }
    const verifyConfig = VERIFY_WRITEBACK_STEPS[step.id];
    const verifyKey = `${step.id}Confirmed`;
    const hasVerifyInput = Boolean(run.pendingInput?.stepId === step.id && run.pendingInput?.text) || Boolean(run.outputs?.[verifyKey]);
    if (verifyConfig && !hasVerifyInput) {
      const result = { summary: verifyConfig.message, details: '', questions: [], artifacts: [], confirmationRequired: false };
      this._checkpoint(run, step, result, `verify-${randomUUID()}`, 'verify', { actions: verifyConfig.actions, heading: verifyConfig.heading });
      return;
    }
    run = this.get(run.id);
    if (run.status !== 'queued' || run.executionVersion !== executionVersion || this.closing) return;
    step = run.steps.find(x => x.id === step.id);
    run.currentStepId = step.id;
    run.status = 'running';
    const attempt = { id: randomUUID(), number: step.attempts.length + 1, startedAt: now(), endedAt: null, sessionId: run.sessionId || '', status: 'running' };
    step.attempts.push(attempt);
    step.status = 'running';
    const userInput = run.pendingInput?.stepId === step.id ? run.pendingInput : null;
    const approval = run.approval?.stepId === step.id ? run.approval : null;
    const prompt = buildPrompt({
      run, step, userInput, approval, recovery: run.recovery === true || attempt.number > 1,
      plugins: this.pluginStore ? this.pluginStore.getPublicConfig() : null,
      previousResults: run.steps.filter(x => x.result).map(x => ({ stepId: x.id, status: x.status, summary: x.result.summary, details: x.result.details, evidence: x.result.evidence, outputs: x.result.outputs })),
    });
    run.pendingInput = null;
    run.recovery = false;
    this._save(run);
    if (this.get(run.id).status !== 'running' || this.get(run.id).executionVersion !== executionVersion || this.closing) return;
    this._event(run.id, { type: 'step.started', stepId: step.id, attempt: attempt.number, message: `开始${step.name}。` });
    if (this.get(run.id).status !== 'running' || this.get(run.id).executionVersion !== executionVersion || this.closing) return;
    const active = { runId: run.id, stepId: step.id, attemptId: attempt.id, intent: null, handle: null };
    this.active = active;
    const attemptDir = path.join(this.store.runDir(run.id), 'attempts', attempt.id);
    fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
    try {
      const smurfsCookie = SMURFS_STEPS.has(step.id) ? this._getSmurfsCookie(run.id) : '';
      const stepEnv = smurfsCookie ? { SMURFS_COOKIE: smurfsCookie } : undefined;
      active.handle = this.runner.execute({
        run, step, attemptDir, prompt, sessionId: run.sessionId || undefined,
        ...(stepEnv ? { env: stepEnv } : {}),
        onEvent: event => {
          if (this.active !== active) return;
          if (event.rawType === 'thread.started' && typeof event.detail?.sessionId === 'string') {
            const fresh = this.get(run.id);
            const current = fresh.steps.find(x => x.id === step.id)?.attempts.find(x => x.id === attempt.id);
            if (current) {
              fresh.sessionId = event.detail.sessionId;
              current.sessionId = event.detail.sessionId;
              this._save(fresh);
            }
          }
          this._event(run.id, { ...event, stepId: step.id, attempt: attempt.number });
        },
      });
      active.settled = Promise.resolve(active.handle.promise)
        .catch(cause => ({ exitCode: -1, error: cause.message }))
        .then(outcome => {
          try { this._finish(active, outcome); }
          catch (cause) {
            const fresh = this.get(active.runId);
            fresh.status = 'failed';
            const current = fresh.steps.find(x => x.id === active.stepId);
            if (current) {
              current.status = 'failed';
              const currentAttempt = current.attempts.find(x => x.id === active.attemptId);
              if (currentAttempt) Object.assign(currentAttempt, { status: 'failed', endedAt: now(), error: cause.message });
            }
            this._save(fresh);
            this._event(fresh.id, { type: 'system', level: 'error', message: `保存执行结果失败：${cause.message}` });
          }
        })
        .finally(() => { if (this.active === active) this.active = null; this._schedule(); });
    } catch (cause) {
      this._finish(active, { exitCode: -1, error: cause.message });
      this.active = null;
      this._schedule();
    }
  }

  _finish(active, outcome = {}) {
    if (this.active !== active) return;
    const run = this.get(active.runId);
    const step = run.steps.find(x => x.id === active.stepId);
    const attempt = step?.attempts.find(x => x.id === active.attemptId);
    if (!attempt) return;
    if (outcome.sessionId) { run.sessionId = String(outcome.sessionId); attempt.sessionId = run.sessionId; }
    if (active.intent) {
      this._save(run);
      this._event(run.id, { type: 'system', stepId: step.id, message: active.intent === 'skip' ? '已停止被跳过步骤的执行进程。' : '执行进程已停止，已保留会话和中断记录。' });
      return;
    }
    attempt.endedAt = now();
    if (outcome.wasCanceled) {
      run.status = 'interrupted'; step.status = 'interrupted'; attempt.status = 'interrupted';
      attempt.error = '执行进程被中断，结果尚未确认。'; this._save(run);
      this._event(run.id, { type: 'system', stepId: step.id, level: 'warn', message: attempt.error });
      return;
    }
    const result = outcome.result;
    if (outcome.exitCode !== 0 || outcome.error || !result) {
      run.status = 'failed'; step.status = 'failed'; attempt.status = 'failed';
      attempt.error = outcome.error || `Codex CLI 未成功完成（退出码 ${outcome.exitCode ?? '未知'}）。`;
      this._save(run);
      this._event(run.id, { type: 'step.failed', stepId: step.id, level: 'error', message: attempt.error });
      return;
    }
    if (run.developmentContext) {
      const pinned = run.developmentContext;
      if (result.outputs?.branch?.trim() && result.outputs.branch.trim() !== pinned.branch) throw apiError('继续修改必须使用原需求分支，节点返回了其他分支。', 409);
      if (result.outputs?.workspacePath?.trim() && fs.realpathSync(result.outputs.workspacePath.trim()) !== fs.realpathSync(pinned.workspacePath)) throw apiError('继续修改必须使用原需求开发目录。', 409);
      if (CODE_EDIT_STEPS.has(step.id)) {
        const actualBranch = execFileSync('git', ['-C', pinned.workspacePath, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', timeout: 10000 }).trim();
        if (actualBranch !== pinned.branch) throw apiError('执行后分支与原需求分支不一致，请切回原分支后重试。', 409);
      }
    }
    attempt.result = result;
    step.result = result;
    step.summary = result.summary;
    for (const artifact of result.artifacts || []) {
      const metadata = this.store.writeArtifact(run.id, { ...artifact, stepId: step.id, attempt: attempt.number });
      run.artifacts.push(metadata);
      this._event(run.id, { type: 'artifact.created', stepId: step.id, artifactId: metadata.id, message: `已保存产出：${metadata.name}` });
    }
    const returnedWorkspace = text(result.outputs?.workspacePath, 4096, '代码目录');
    if (returnedWorkspace && returnedWorkspace !== run.workspacePath) {
      const proposed = fs.realpathSync(returnedWorkspace);
      const commonDirectory = directory => {
        const value = execFileSync('git', ['-C', directory, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', timeout: 10000 }).trim();
        return fs.realpathSync(path.resolve(directory, value));
      };
      if (run.workspaceMode === 'bootstrap' && ['create', 'clarify', 'branch'].includes(step.id)) {
        validateDiscoveredRepository(proposed, run);
        const top = execFileSync('git', ['-C', proposed, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 10000 }).trim();
        if (fs.realpathSync(top) !== proposed) throw apiError('发现的代码目录不是独立仓库根目录。');
        run.workspaceMode = 'repository';
        run.workspaceDiscoveredAt = now();
      } else {
        const managedRoot = path.join(os.homedir(), '.codex', 'worktrees') + path.sep;
        if (!proposed.startsWith(managedRoot)) throw apiError('节点返回的开发目录不在已授权的受管 worktree 路径中。');
        if (commonDirectory(proposed) !== commonDirectory(run.workspacePath)) throw apiError('新 worktree 与原开发仓库不一致。');
      }
      run.workspacePath = proposed;
    }
    for (const [key, value] of Object.entries(result.outputs || {})) {
      if (key !== 'workspacePath' && typeof value === 'string' && value.trim()) run.outputs[key] = value;
    }
    if (run.workspaceMode !== 'bootstrap') run.outputs.workspacePath = run.workspacePath;
    if (result.outputs?.title?.trim()) {
      run.title = Array.from(result.outputs.title.replace(/\s+/g, ' ').trim()).slice(0, 160).join('');
      run.titlePending = false;
    }
    if (result.outputs?.description?.trim()) run.description = text(result.outputs.description, 40000, '需求描述');
    if (result.outputs?.testUrl?.trim()) run.testUrl = webUrl(result.outputs.testUrl, '测试环境地址');
    if (result.outputs?.prodUrl?.trim()) run.prodUrl = webUrl(result.outputs.prodUrl, '正式环境地址');
    if (result.outputs?.tapdUrl?.trim()) {
      const story = parseTapdStoryLink(result.outputs.tapdUrl);
      if (!story) throw apiError('节点返回的 TAPD 需求详情链接无效。');
      run.tapdUrl = story.url;
      run.outputs.tapdUrl = story.url;
    }
    if (run.automatic && result.status === 'completed' && ['create', 'clarify'].includes(step.id)) {
      for (const id of result.outputs?.requiredSteps || []) {
        const option = { 'test-config': 'testConfig', 'prod-config': 'prodConfig', mergeback: 'mergeBack' }[id];
        if (!option) throw apiError('模型返回了不支持的可选步骤。');
        const optional = run.steps.find(candidate => candidate.id === id);
        if (optional?.status === 'skipped') { optional.status = 'pending'; optional.summary = ''; run.options[option] = true; }
      }
      if (step.id === 'create' && (!parseTapdStoryLink(run.tapdUrl) || run.titlePending)) throw apiError('需求创建没有返回已回读的 TAPD 链接与标题，尚不能确认建单完成。');
      if (step.id === 'clarify' && run.inputMode === 'tapd' && run.titlePending) throw apiError('需求读取没有返回已核实的 TAPD 标题。');
    }
    if (step.id === 'branch' && result.status === 'completed' && !result.confirmationRequired) {
      let actualBranch = '';
      try { actualBranch = execFileSync('git', ['-C', run.workspacePath, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', timeout: 10000 }).trim(); }
      catch { /* A completed branch preparation must be backed by a real branch. */ }
      if (!actualBranch || actualBranch === 'master') throw apiError('分支准备尚未建立可验证的非 master 特性分支。');
      if (result.outputs?.branch && result.outputs.branch !== actualBranch) throw apiError('分支准备返回的分支与开发目录当前分支不一致。');
      run.outputs.branch = actualBranch;
      if (!run.sourceContext) run.sourceContext = { branch: actualBranch, workspacePath: run.workspacePath };
    }
    if (result.status === 'failed') {
      run.status = 'failed'; step.status = 'failed'; attempt.status = 'failed'; attempt.error = result.summary;
      this._save(run);
      this._event(run.id, { type: 'step.failed', stepId: step.id, level: 'error', message: result.summary });
      return;
    }
    const unapprovedStep = APPROVAL_REQUIRED_STEPS.has(step.id) && run.approval?.stepId !== step.id;
    if (result.confirmationRequired || ['needs_input', 'blocked'].includes(result.status) || unapprovedStep) {
      attempt.status = 'awaiting_input';
      const kind = result.confirmationRequired || (unapprovedStep && result.status === 'completed') ? 'approval' : 'input';
      this._checkpoint(run, step, result, attempt.id, kind);
      return;
    }
    if (result.status !== 'completed') {
      run.status = 'failed'; step.status = 'failed'; attempt.status = 'failed'; attempt.error = '未收到可识别的节点完成状态。'; this._save(run); return;
    }
    step.status = 'succeeded'; attempt.status = 'succeeded'; run.checkpoint = null;
    if (run.approval?.stepId === step.id) run.approval = null;
    this._event(run.id, { type: 'step.completed', stepId: step.id, message: result.summary || `${step.name}已完成。` });
    const next = run.steps.slice(run.steps.indexOf(step) + 1).find(x => !['succeeded', 'skipped'].includes(x.status));
    if (!next) {
      run.status = 'completed'; this._save(run);
      this._event(run.id, { type: 'system', message: '所有必需步骤已完成，需求交付记录已保留。' });
    } else {
      run.currentStepId = next.id;
      if (run.options.autoContinue && step.id !== 'ci') this._enqueue(run);
      else {
        run.status = 'paused';
        this._save(run);
        this._event(run.id, { type: 'system', message: step.id === 'ci' ? 'CI 检查结果已保存，流程已暂停。请查看检查结果，自行处理发布 MR 合并后再继续后续步骤。' : '本步骤已完成，按设置暂停在下一步。' });
      }
    }
  }

  _checkpoint(run, step, result, attemptId, kind, extra = {}) {
    const preview = [result.details || result.summary || '', ...(result.artifacts || []).map(x => `\n### ${x.name}\n${x.content}`)].join('\n').trim();
    const questions = Array.isArray(result.questions) ? result.questions : [];
    const digest = createHash('sha256').update(JSON.stringify({ stepId: step.id, attemptId, preview, questions, kind })).digest('hex');
    const inferredBranch = step.id === 'mr'
      ? (String(result.outputs?.targetBranch || '').trim()
        || `${result.summary || ''}\n${preview}`.match(/(?:推荐(?:目标(?:分支)?)?[：:\s]*`?\*{0,2}|->\s*目标分支\s*`?)([A-Za-z0-9._/-]+)/)?.[1]
        || `${result.summary || ''}\n${preview}`.match(/\b(release_[A-Za-z0-9._-]+)\b/)?.[1]
        || '')
      : '';
    run.currentStepId = step.id;
    run.status = 'awaiting_input'; step.status = 'awaiting_input';
    run.checkpoint = {
      kind, stepId: step.id, digest, message: result.summary || '需要补充信息后继续。', questions, preview,
      ...(inferredBranch ? { targetBranch: inferredBranch } : {}),
      ...(extra.heading ? { heading: extra.heading } : {}),
      ...(Array.isArray(extra.actions) ? { actions: extra.actions } : {}),
      ...(Array.isArray(extra.selectedSteps) ? { selectedSteps: extra.selectedSteps } : {}),
      ...(Array.isArray(extra.defaultSteps) ? { defaultSteps: extra.defaultSteps } : {}),
      ...(extra.habitApplied !== undefined ? { habitApplied: Boolean(extra.habitApplied) } : {}),
      ...(Number.isFinite(Number(extra.habitUsageCount)) ? { habitUsageCount: Number(extra.habitUsageCount) } : {}),
      ...(extra.stepStats && typeof extra.stepStats === 'object' ? { stepStats: extra.stepStats } : {}),
    };
    this._save(run);
    this._event(run.id, { type: kind === 'approval' ? 'approval.required' : 'input.required', stepId: step.id, message: run.checkpoint.message });
  }

  async shutdown() {
    this.closing = true;
    for (const job of this.statusQueue.splice(0)) {
      this.statusJobs.delete(job.runId);
      const run = this.get(job.runId);
      if (run.mrStatus?.url === job.target.url) { run.mrStatus.refreshing = false; run.mrStatus.error = '应用退出，状态同步已取消。'; this._save(run); }
    }
    const statusActive = this.statusActive;
    if (statusActive) { statusActive.handle?.cancel(); await statusActive.settled; }
    for (const id of this.queue.splice(0)) {
      const run = this.get(id);
      if (run.status === 'queued') { run.status = 'paused'; this._save(run); }
    }
    const active = this.active;
    if (!active) return;
    const run = this.get(active.runId);
    if (TERMINAL.has(run.status)) {
      active.handle?.cancel();
      await active.settled;
      return;
    }
    run.status = 'interrupted';
    this._interruptActive(run, 'shutdown', 'interrupted');
    this._save(run);
    this._event(run.id, { type: 'system', level: 'warn', message: '应用正在退出，执行已中断并保存，可在下次启动后恢复。' });
    await active.settled;
  }
}
