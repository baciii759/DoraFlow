#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli fixture'); process.exit(0); }
if (args[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'mcp') {
  console.log(JSON.stringify([{ name: 'fixture-mcp', enabled: true, transport: { type: 'streamable_http', url: 'https://user:private-pass@example.com/mcp?token=secret-value', http_headers: { Authorization: 'Bearer private-token' } } }]));
  process.exit(0);
}
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const instruction = JSON.parse(prompt);
const output = args[args.indexOf('--output-last-message') + 1];
fs.writeFileSync(path.join(path.dirname(output), 'received-argv.json'), JSON.stringify(args));
const result = {
  status: 'completed', summary: '已完成检查', details: 'Authorization: Bearer top-secret-value', questions: [],
  artifacts: [{ name: 'report.md', content: 'api_key="report-private-key"', mediaType: 'text/markdown' }],
  evidence: [{ label: '检查', value: '通过' }],
  outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '', title: '', description: '', testUrl: '', prodUrl: '', requiredSteps: [] },
  confirmationRequired: false,
};
const emit = event => process.stdout.write(`${JSON.stringify(event)}\n`);
emit({ type: 'thread.started', thread_id: '12345678-1234-1234-1234-123456789abc' });
emit({ type: 'turn.started' });
if (instruction.case === 'cancel') {
  process.on('SIGTERM', () => {});
  const marker = path.join(path.dirname(output), 'grandchild-stopped');
  const code = `const fs=require('node:fs');process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[1],'stopped');process.exit(0)});console.log('ready');setInterval(()=>{},1000)`;
  const grandchild = spawn(process.execPath, ['-e', code, marker], { stdio: ['ignore', 'pipe', 'ignore'] });
  grandchild.stdout.once('data', () => emit({ type: 'item.completed', item: { id: 'ready', type: 'agent_message', text: 'ready-to-cancel' } }));
  setInterval(() => {}, 1000);
} else {
  const mcp = `${JSON.stringify({ type: 'item.completed', item: { id: 'tool', type: 'mcp_tool_call', server: 'fixture-mcp', tool: 'read', arguments: { access_token: 'argument-secret', scope: 'current' }, result: { content: [{ text: 'Cookie: session=private-cookie' }] }, status: 'completed' } })}\n`;
  const split = Math.floor(mcp.length / 2);
  process.stdout.write(mcp.slice(0, split));
  await new Promise(resolve => setTimeout(resolve, 12));
  process.stdout.write(mcp.slice(split));
  process.stderr.write('Authorization: Bea');
  await new Promise(resolve => setTimeout(resolve, 12));
  process.stderr.write('rer stderr-private-token\n');
  emit({ type: 'item.completed', item: { id: 'command', type: 'command_execution', command: 'node --check test.js', aggregated_output: 'ok', exit_code: 0, status: 'completed' } });
  if (instruction.case === 'invalid') fs.writeFileSync(output, '{"status":"completed"}');
  else if (instruction.case !== 'missing') fs.writeFileSync(output, JSON.stringify(result));
  if (instruction.case === 'nonzero') {
    emit({ type: 'turn.failed', error: { message: 'provider failed' } });
    process.exitCode = 7;
  } else if (instruction.case !== 'unfinished') emit({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 8 } });
}
