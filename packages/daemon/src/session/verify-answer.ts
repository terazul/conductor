/**
 * Validator checks for Amendment 131: a question you answer after a while is not lost.
 *
 * A question is held until you answer it, however long you take, page open or not, and
 * doesn't count against the slot limit meanwhile (Amendment 132); your answer goes into the
 * waiting call. Put aside anyway (a pause, a restart), the agent's turn ends and Claude Code
 * records "the user doesn't want to proceed … STOP"; when you answer, the agent is resumed
 * with your answers in words, not "make that call again" (Amendment 131).
 *
 * A fake SDK, as in session/verify.ts. Run:
 *   pnpm --filter @conductor/daemon exec tsx --no-warnings=ExperimentalWarning src/session/verify-answer.ts
 * If interrupted: lsof -ti :7814 | xargs kill -9
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionItem, Snapshot } from '@conductor/shared';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { build } from '../index.js';
import { eventLog } from '../eventlog.js';
import { callTool } from '../routes/helpers.js';
import { addActionGroup, addActionItem, assignActions, getActionItem } from './actions.js';
import { openDb } from '../db/index.js';
import { codexRuntime, type Json } from './backends/codex-client.js';
import { modelSources } from './models.js';
import { sdk } from './runner.js';
import { DEFER_AFTER_MS, QUESTION_DEFER_AFTER_MS } from '../arbiter/index.js';
import { openRequestsForAgent } from './store.js';
import { DEFAULT_AUTONOMY, getAgent, insertAgent, insertJob, lastStatusNote } from './store.js';
import { answeredNudge, supervisor } from './supervisor.js';

modelSources.gateway = () => Promise.reject(new Error('verify asked the real model API'));
modelSources.claudeCode = () => Promise.reject(new Error('verify started a real Claude Code'));

const PORT = 7814;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = join(realpathSync(tmpdir()), `conductor-answer-verify-${Date.now()}`);

let failures = 0;
let checks = 0;
function check(label: string, cond: boolean, detail = ''): void {
  checks++;
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function send<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await settle(20);
  }
  return true;
}

// ── a fake SDK: one run per launch, ended by the check ─────────────────────

interface FakeRun {
  options: Options;
  prompts: string[];
  finish(): void;
  finished: boolean;
}
const runs: FakeRun[] = [];

function fakeQuery({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  let wake: (() => void) | null = null;
  const run: FakeRun = {
    options: options ?? {},
    prompts: [],
    finished: false,
    finish() {
      if (run.finished) return;
      run.finished = true;
      wake?.();
    },
  };
  runs.push(run);
  const sessionId = options?.resume ?? `sess_fake_${runs.length}`;
  void (async () => {
    if (typeof prompt === 'string') return void run.prompts.push(prompt);
    for await (const m of prompt) run.prompts.push(String(m.message.content));
  })();
  async function* messages(): AsyncGenerator<unknown> {
    yield { type: 'system', subtype: 'init', session_id: sessionId };
    if (!run.finished) await new Promise<void>((r) => (wake = r));
    yield {
      type: 'result',
      subtype: 'success',
      is_error: false,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      session_id: sessionId,
    };
  }
  return Object.assign(messages(), {
    interrupt: async () => run.finish(),
    setModel: async () => undefined,
  }) as unknown as Query;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=v@example.invalid', '-c', 'user.name=v', ...args], { cwd, stdio: 'ignore' });
}

async function main(): Promise<void> {
  process.env['CONDUCTOR_DB'] = join(ROOT, 'conductor.db');
  process.env['CONDUCTOR_PORT'] = String(PORT);
  process.env['LOG_LEVEL'] = 'silent';
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, 'README.md'), '# answer verify\n');
  git(ROOT, 'init', '-q', '-b', 'main');
  git(ROOT, 'add', '.');
  git(ROOT, 'commit', '-q', '-m', 'init');

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n1 · how long a question is held, and what the agent is told');
  check('a permission is put aside after 90 s', DEFER_AFTER_MS === 90_000, String(DEFER_AFTER_MS));
  check('a question never, unless CONDUCTOR_QUESTION_DEFER_AFTER_MS is set', QUESTION_DEFER_AFTER_MS === null, String(QUESTION_DEFER_AFTER_MS));
  const qs = [{ question: 'Which database?' }, { question: 'Which features?' }];
  const said = answeredNudge(qs, { 'Which database?': 'postgres', 'Which features?': ['auth', 'search'] }, 'and keep it small');
  check('it says each question and its answer', said.includes('"Which database?" → postgres') && said.includes('"Which features?" → auth, search'), said);
  check('and what you added', said.includes('And they added: and keep it small'));
  check("it explains the \"doesn't want to proceed\" it will see, and says to ignore it", /doesn't want to proceed/.test(said) && /Ignore that/.test(said));
  check('it says carry on, and not to ask again', /Carry on from where you stopped/.test(said) && /Do not ask this question again/.test(said));
  check('it never says "approved"', !/approved/.test(said));
  check('an answer to a question not in the list is still said', answeredNudge([], { 'Other?': 'yes' }).includes('"Other?" → yes'));
  check('no answers at all says so', answeredNudge(qs, {}).includes('no answer was given'));

  sdk.query = fakeQuery as typeof sdk.query;
  const app = await build();
  await app.listen({ host: '127.0.0.1', port: PORT });
  const db = openDb();
  const sup = supervisor();
  // No page is open: a permission would be put aside at once, a question is not.
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': '1' } });

  const added = await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'JourneyInHand' });
  const projectId = added.body.project.id;
  insertJob(db, { id: 'job_q', projectId, prompt: 'design it', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
  const agent = (id: string, o: Partial<Parameters<typeof insertAgent>[1]> = {}) =>
    insertAgent(db, {
      id, jobId: 'job_q', projectId, role: 'architect', model: 'claude-sonnet-5', sdkSessionId: null, status: 'done',
      blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY, ...o,
    });
  agent('agt_q', { sdkSessionId: 'sess_q' });
  const input = {
    questions: [
      { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'postgres', description: '' }, { label: 'sqlite', description: '' }] },
    ],
  };
  const signal = new AbortController().signal;

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n2 · held until you answer, taking no slot');
  await send('POST', '/api/agents/agt_q/message', { text: 'design the store' });
  await until(() => runs.length === 1);
  const live = runs[0]!;
  check('one slot of one in use while it works', sup.slots.used === 1 && sup.slots.total === 1, JSON.stringify(sup.slots));
  const reply = live.options.canUseTool?.('AskUserQuestion', input, { signal, toolUseID: 'tu_live', suggestions: [] } as never) as
    | Promise<{ behavior: string; updatedInput?: { answers?: Record<string, string> } }>
    | undefined;
  await until(() => getAgent(db, 'agt_q')?.blockMode === 'held');
  await settle(400);
  check('with no page open, a question is still held, not put aside', getAgent(db, 'agt_q')?.blockMode === 'held' && !live.finished);
  check('and takes no slot while it waits', sup.slots.used === 0, JSON.stringify(sup.slots));
  agent('agt_next', { status: 'queued' });
  sup.pump();
  check('so queued work starts in the slot it gave up', await until(() => getAgent(db, 'agt_next')?.status === 'working'), String(getAgent(db, 'agt_next')?.status));
  const req = openRequestsForAgent(db, 'agt_q')[0];
  const beforeLive = runs.length;
  await send('POST', `/api/requests/${req?.id}/decide`, { decision: { type: 'answer', answers: { 'Which database?': 'sqlite' } } });
  const got = await reply;
  check('answered, your answer goes into the waiting call', got?.behavior === 'allow' && got.updatedInput?.answers?.['Which database?'] === 'sqlite', JSON.stringify(got));
  check('with no new run and no resume', runs.length === beforeLive && !live.finished);
  check('and it counts against the slots again', sup.slots.used === 2, JSON.stringify(sup.slots));
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': null } });

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n3 · put aside anyway (a pause), then answered');
  const start = runs.length;
  await send('POST', '/api/agents/agt_q/message', { text: 'and the cache' });
  await until(() => runs.length === start + 1);
  const asking = runs.at(-1)!;
  void asking.options.canUseTool?.('AskUserQuestion', input, { signal, toolUseID: 'tu_q', suggestions: [] } as never);
  await until(() => getAgent(db, 'agt_q')?.blockMode === 'held');

  // Put aside, as it would be after the hold: pausing parks it now.
  await send('POST', '/api/agents/agt_q/pause');
  await until(() => asking.finished && getAgent(db, 'agt_q')?.blockMode === 'parked');
  const open = openRequestsForAgent(db, 'agt_q');
  check('put aside, the question stays open', open.length === 1 && open[0]?.kind === 'question', JSON.stringify(open.map((r) => r.kind)));

  const before = runs.length;
  const answered = await send('POST', `/api/requests/${open[0]?.id}/decide`, { decision: { type: 'answer', answers: { 'Which database?': 'postgres' } } });
  check('answering → 200', answered.status === 200, JSON.stringify(answered.body));
  await until(() => runs.length === before + 1);
  const woke = runs.at(-1)!;
  check('it resumes its own session', woke.options.resume === 'sess_q', String(woke.options.resume));
  await until(() => woke.prompts.length > 0);
  const told = woke.prompts[0] ?? '';
  check('and is told your answer, in words', told.includes('"Which database?" → postgres'), told);
  check('not "make that exact call again"', !/Make that exact call again/.test(told) && !/approved/.test(told), told);

  // ───────────────────────────────────────────────────────────────────────────
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);
  console.log('\n4 · an Action decision belongs in Needs You');
  const developer = 'agt_action_developer';
  agent(developer, { sdkSessionId: 'sess_action_developer', role: 'developer' });
  const group = addActionGroup(db, projectId, 'Maps');
  const map = addActionItem(db, group.id, { name: 'Decide map coverage' });
  db.prepare('UPDATE action_items SET number = 15 WHERE id = ?').run(map.id);
  const later = addActionItem(db, group.id, { name: 'Document the map' });
  assignActions(db, developer, { itemId: later.id });

  const acts = `/api/projects/${projectId}/actions`;
  const snapshot = async () => (await send<Snapshot>('GET', '/api/snapshot')).body;
  const mapQuestion = 'Should we keep worldwide map coverage or build a regional switch?';
  const say = (text: string) => eventLog().emit({ projectId, jobId: 'job_q', agentId: developer }, { kind: 'text', text });
  const first = runs.length;
  const assigned = await send('POST', `${acts}/assign`, { agentId: developer, itemId: map.id });
  check('the assignment tells the developer to surface the exact question in Needs You',
    assigned.status === 200 && await until(() => runs[first]?.prompts.some((p) => /Action #15/.test(p) && /exact question in Needs You/.test(p)) === true));
  say(mapQuestion);
  runs[first]!.finish();
  check('a chat-only decision while #15 is still Assigned gets one scoped follow-up',
    await until(() => (runs[first + 1]?.prompts.length ?? 0) > 0) &&
    runs[first + 1]!.prompts[0]!.startsWith('Review Action #15') &&
    !runs[first + 1]!.prompts[0]!.includes(`#${later.number}`) && getActionItem(db, map.id)?.status === 'assigned');
  const options = [
    { label: 'Worldwide', description: 'Keep existing coverage for every region.' },
    { label: 'Regional switch', description: 'Add a user-facing control to switch regions.' },
  ];
  const answer = runs[first + 1]!.options.canUseTool?.('AskUserQuestion', {
    questions: [{ question: mapQuestion, header: 'Coverage', options, multiSelect: false }],
  }, { signal, toolUseID: 'tu_action_map', suggestions: [] } as never) as
    Promise<{ behavior: string; updatedInput?: { answers?: Record<string, string> } }>;
  const refreshed = await snapshot();
  const pending = refreshed.pending.filter((r) => r.agentId === developer);
  check('refresh shows one Needs You decision with the project, Action #15, and exact choices',
    pending.length === 1 && pending[0]!.projectName === 'JourneyInHand' &&
    pending[0]!.questions?.[0]?.header === 'Action #15' && pending[0]!.questions[0].question === mapQuestion &&
    JSON.stringify(pending[0]!.questions[0].options) === JSON.stringify(options) &&
    !refreshed.alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === map.id));
  check('action_blocked cannot duplicate an open structured decision',
    callTool(developer, 'action_blocked', { number: 15, reason: mapQuestion }).isError === true);
  const decided = await send('POST', `/api/requests/${pending[0]!.requestId}/decide`, {
    decision: { type: 'answer', answers: { [mapQuestion]: 'Worldwide' } },
  });
  check('answering sends the chosen option into the developer’s waiting tool call',
    decided.status === 200 && (await answer).updatedInput?.answers?.[mapQuestion] === 'Worldwide');
  check('the structured decision clears after the answer',
    !(await snapshot()).pending.some((r) => r.agentId === developer));
  check('the developer can close #15', !callTool(developer, 'action_close', { number: 15, summary: 'Kept worldwide coverage.' }).isError);
  runs[first + 1]!.finish();
  check('a completed Action triggers no follow-up for a different assigned Action',
    await until(() => getAgent(db, developer)?.status === 'done') && runs.length === first + 2 &&
    getActionItem(db, later.id)?.status === 'assigned');

  await send('POST', `/api/agents/${developer}/message`, { text: 'Write an informal chat reply.' });
  await until(() => runs.length === first + 3);
  say('What do you think of the map?');
  runs[first + 2]!.finish();
  const ordinary = await snapshot();
  check('an ordinary chat question with other Actions assigned produces no Needs You entry',
    await until(() => getAgent(db, developer)?.status === 'done') && runs.length === first + 3 &&
    !ordinary.pending.some((r) => r.agentId === developer) && !ordinary.alerts.some((a) => a.kind === 'action_blocked' && a.agentIds.includes(developer)));

  const reason = 'Which screenshots should the map guide show? Worldwide shows full coverage. Regional shows a local example.';
  await send('POST', `${acts}/assign`, { agentId: developer, itemId: later.id });
  await until(() => runs.length === first + 4);
  const opened = callTool(developer, 'action_next', {});
  check('action_next reminds the developer how to handle a decision', opened.content[0]!.text.includes('exact question in Needs You'));
  check('the agent can set the Action aside with its exact question',
    !callTool(developer, 'action_blocked', { number: later.number, reason }).isError);
  const blocked = (await snapshot()).alerts.filter((a) => a.kind === 'action_blocked' && a.agentIds.includes(developer));
  check('refresh shows one blocked Action with its exact reason and project',
    blocked.length === 1 && blocked[0]?.actionNumber === later.number && blocked[0].projectId === projectId && blocked[0].detail === reason);
  runs[first + 3]!.finish();
  await until(() => getAgent(db, developer)?.status === 'done');
  const resumed = await send<{ item: ActionItem }>('PATCH', `${acts}/items/${later.id}`, { held: false });
  check('taking the Action off hold clears the blocked entry and reminds the agent how to ask',
    resumed.body.item.status === 'assigned' && !(await snapshot()).alerts.some((a) => a.id === blocked[0]?.id) &&
    await until(() => runs[first + 4]?.prompts.some((p) => /exact question in Needs You/.test(p)) === true));
  runs[first + 4]!.finish();
  await until(() => runs.length === first + 6);
  runs[first + 5]!.finish();
  check('a follow-up that ends without recording an outcome does not repeat or invent a decision',
    await until(() => getAgent(db, developer)?.status === 'done') && runs.length === first + 6 &&
    !(await snapshot()).pending.some((r) => r.agentId === developer) &&
    getActionItem(db, later.id)?.status === 'assigned');

  console.log('\n5 · Codex questions from an ordinary coding turn');
  const codex = 'agt_action_codex';
  agent(codex, { sdkSessionId: 'sess_action_codex', role: 'developer', provider: 'codex' });
  const coverage = addActionItem(db, group.id, { name: 'Review map coverage' });
  let config: unknown;
  let onCodexMessage: ((message: Json) => void) | undefined;
  let codexReply: unknown;
  const originalCodexClient = codexRuntime.client;
  codexRuntime.client = async () => ({
    async call(method, params) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'thread/resume') {
        config = params?.config;
        return { thread: { id: 'sess_action_codex' } };
      }
      if (method === 'turn/start') return { turn: { id: 'turn_action_codex' } };
      if (method === 'thread/unsubscribe') return {};
      throw new Error(`Unexpected Codex method ${method}`);
    },
    watch(_threadId, onMessage) {
      onCodexMessage = onMessage;
      return () => { onCodexMessage = undefined; };
    },
    reply(_id, result) { codexReply = result; },
    rejectRequest() { throw new Error('Unexpected rejection from Codex'); },
    close() {},
  });
  try {
    await send('POST', `${acts}/assign`, { agentId: codex, itemId: coverage.id });
    check('Codex starts the assignment with structured questions enabled in Default mode',
      await until(() => !!onCodexMessage) &&
      (config as Json | undefined)?.['features.default_mode_request_user_input'] === true);
    onCodexMessage?.({
      id: 1, method: 'item/tool/requestUserInput',
      params: { questions: [{ id: 'map', question: mapQuestion, header: 'Coverage', options }] },
    });
    check('the Codex question reaches Needs You through the same request path',
      await until(() => openRequestsForAgent(db, codex).length === 1));
    const request = (await snapshot()).pending.find((r) => r.agentId === codex);
    check('the Codex question keeps its wording and identifies the Action',
      request?.questions?.[0]?.header === `Action #${coverage.number}` && request.questions[0].question === mapQuestion);
    await send('POST', `/api/requests/${request!.requestId}/decide`, {
      decision: { type: 'answer', answers: { [mapQuestion]: 'Regional switch' } },
    });
    check('the selected choice reaches the waiting Codex call and clears Needs You',
      await until(() => codexReply !== undefined) &&
      JSON.stringify(codexReply) === '{"answers":{"map":{"answers":["Regional switch"]}}}' &&
      !(await snapshot()).pending.some((r) => r.agentId === codex));
    callTool(codex, 'action_close', { number: coverage.number, summary: 'Recorded the regional switch decision.' });
    onCodexMessage?.({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await until(() => getAgent(db, codex)?.status === 'done');
  } finally {
    codexRuntime.client = originalCodexClient;
  }

  console.log('\n6 · dependencies, split owners, and resuming a stalled Action');
  const ownerA = 'agt_queue_a';
  const ownerB = 'agt_queue_b';
  agent(ownerA, { role: 'developer' });
  agent(ownerB, { role: 'developer', name: 'ChatGPT developer' });
  const queue = addActionGroup(db, projectId, 'Build assignments');
  const buildParts = [1, 2, 3].map((n) => addActionItem(db, queue.id, { name: `Build part ${n}` }));
  const deploy = addActionItem(db, queue.id, {
    name: 'When done, merge, commit, push and deploy',
    dependencies: buildParts.map((i) => i.number),
  });
  assignActions(db, ownerA, { groupId: queue.id });
  const assignedB = await send<{ told: string }>('POST', `${acts}/assign`, { agentId: ownerB, itemId: deploy.id });
  const deployStart = `${acts}/items/${deploy.id}/start`;
  const deployItem = () => getActionItem(db, deploy.id)!;
  const readyAlerts = async () => (await snapshot()).alerts.filter((a) => a.kind === 'action_ready' && a.agentIds.includes(ownerB));
  check('a dependent assigned to another owner waits and cannot be started or claimed early',
    assignedB.status === 200 && assignedB.body.told === 'not told' &&
    JSON.stringify(deployItem().waitingOn) === JSON.stringify(buildParts.map((i) => i.number)) &&
    (await send('POST', deployStart)).status === 409 && (await readyAlerts()).length === 0 &&
    /Waiting on/.test(callTool(ownerB, 'action_next', {}).content[0]!.text) &&
    callTool(ownerB, 'action_close', { number: deploy.number, summary: 'Premature.' }).isError === true);
  check('a cycle or an unknown prerequisite is rejected',
    (await send('PATCH', `${acts}/items/${buildParts[0]!.id}`, { dependencies: [deploy.number] })).status === 400 &&
    (await send('PATCH', `${acts}/items/${deploy.id}`, { dependencies: [99999] })).status === 400);
  check('the group dependency mode waits on all the other items',
    (await send('PATCH', `${acts}/items/${deploy.id}`, { dependencies: 'group' })).status === 200 &&
    deployItem().dependencies === 'group' && deployItem().waitingOn?.length === 3);
  for (const part of buildParts) {
    check(`agent A claims and closes its own #${part.number}`,
      callTool(ownerA, 'action_next', {}).content[0]!.text.includes(`#${part.number} ${part.name}`) &&
      !callTool(ownerA, 'action_close', { number: part.number, summary: 'Built.' }).isError);
  }
  check('A cannot take B’s item and B gets one durable Start offer after the last prerequisite closes',
    /Nothing left/.test(callTool(ownerA, 'action_next', {}).content[0]!.text) &&
    deployItem().agentId === ownerB && deployItem().waitingOn?.length === 0 &&
    (await readyAlerts()).length === 1 && (await readyAlerts())[0]?.actionItemId === deploy.id);
  const beforeStart = runs.length;
  check('one click starts the exact ready Action in a new session when the owner has no previous session',
    (await send('POST', deployStart)).status === 200 &&
    await until(() => runs[beforeStart]?.prompts[0]?.startsWith(`Start Action #${deploy.number}\n`) === true) &&
    deployItem().status === 'active' && (await readyAlerts()).length === 0);
  check('a second start while running is refused', (await send('POST', deployStart)).status === 409);
  eventLog().emit({ projectId, jobId: 'job_q', agentId: ownerB }, { kind: 'text', text: 'Prepared a deploy plan.' });
  await sup.terminateAgent(ownerB);
  const stopped = await snapshot();
  check('ending the session mid-task leaves a timestamped Stalled entry and no Blocked entry',
    deployItem().status === 'active' &&
    stopped.alerts.some((a) => a.kind === 'action_stalled' && a.actionItemId === deploy.id && !!a.since) &&
    !stopped.alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === deploy.id));
  const beforeResume = runs.length;
  const session = getAgent(db, ownerB)?.sdkSessionId;
  check('Resume continues the owner’s session with its last progress',
    (await send('POST', deployStart)).status === 200 &&
    await until(() => runs[beforeResume]?.prompts[0]?.includes('Prepared a deploy plan.') === true) &&
    runs[beforeResume]!.options.resume === session);
  check('action_blocked is distinct from a stalled run and keeps the agent’s reason',
    !callTool(ownerB, 'action_blocked', { number: deploy.number, reason: 'Which deployment window should we use?' }).isError &&
    (await snapshot()).alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === deploy.id && a.detail === 'Which deployment window should we use?'));
  runs[beforeResume]!.finish();
  await until(() => sup.slots.used === 0);

  const recovery = addActionGroup(db, projectId, 'Recovery');
  const spare = addActionItem(db, recovery.id, { name: 'Keep a slot occupied' });
  const queued = addActionItem(db, recovery.id, { name: 'Check the owner before starting' });
  assignActions(db, ownerA, { itemId: spare.id });
  assignActions(db, ownerB, { itemId: queued.id });
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': '1' } });
  const occupied = runs.length;
  await send('POST', `${acts}/items/${spare.id}/start`);
  await until(() => runs.length === occupied + 1);
  check('a Start request waits for a slot without claiming the item',
    (await send('POST', `${acts}/items/${queued.id}/start`)).status === 200 &&
    getAgent(db, ownerB)?.status === 'queued' && getActionItem(db, queued.id)?.status === 'assigned');
  const reassigned = await send('POST', `${acts}/assign`, { agentId: ownerA, itemId: queued.id });
  callTool(ownerA, 'action_close', { number: spare.number, summary: 'Done.' });
  runs[occupied]!.finish();
  // The reassignment may prompt A to check its next Action. B's queued Start must not run.
  check('a queued Start is revalidated after reassignment before it can launch the old owner',
    reassigned.status === 200 && await until(() => getAgent(db, ownerB)?.status === 'done') &&
    getActionItem(db, queued.id)?.agentId === ownerA && !runs.slice(occupied + 1).some((r) => r.options.resume === session));
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': null } });

  callTool(ownerA, 'action_next', {});
  const reassignedStall = await send('POST', `${acts}/assign`, { agentId: ownerB, itemId: queued.id });
  check('a stalled Action can be reassigned directly',
    reassignedStall.status === 200 && getActionItem(db, queued.id)?.agentId === ownerB &&
    !(await snapshot()).alerts.some((a) => a.kind === 'action_stalled' && a.actionItemId === queued.id));
  const heldAction = await send<{ item: ActionItem }>('PATCH', `${acts}/items/${queued.id}`, { held: true });
  check('Put on hold leaves a plain Hold without inventing a block reason',
    heldAction.status === 200 && heldAction.body.item.status === 'hold' && !heldAction.body.item.blockedReason);
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);

  await app.close();
  rmSync(ROOT, { recursive: true, force: true });
  console.log(
    failures === 0
      ? `\nAmendment 131 answer: PASS — ${checks} checks: a question is held until answered, taking no slot, one answered after it was put aside comes back to the agent as your answer, Action decisions reach Needs You, and Actions start and resume in dependency order.\n`
      : `\nAmendment 131 answer: FAIL — ${failures} of ${checks} check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify crashed', err);
  rmSync(ROOT, { recursive: true, force: true });
  process.exit(1);
});
