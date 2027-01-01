import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

import {
  CONTINUE_TEXT,
  DELAY_MS,
  MESSAGE_SOURCE_KIND,
  apply,
  inject,
  installRateLimitContinue,
  isRateLimitError,
  makeContinueMessage,
  name,
} from '../index.js';

function createClock() {
  let now = 0;
  let sequence = 0;
  const tasks = new Map();

  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++sequence;
      tasks.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    tick(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, task] of tasks) {
          if (task.at > target) continue;
          if (!next || task.at < next.task.at || (task.at === next.task.at && id < next.id)) {
            next = { id, task };
          }
        }
        if (!next) break;
        tasks.delete(next.id);
        now = next.task.at;
        next.task.fn();
      }
      now = target;
    },
    size: () => tasks.size,
  };
}

function createFixture({
  status = 'idle',
  origin,
  inboxCount = 0,
  stateFile,
  restoreDelayMs = 0,
} = {}) {
  const clock = createClock();
  const sent = [];
  const events = [];
  const listeners = new Map();
  const services = new Map();
  const store = { value: null };
  const agent = {
    id: 'session-1',
    status,
    inbox: { hasPending: () => inboxCount > 0 },
    session: {
      header: { origin },
      snapshotEvents: () => events,
    },
    followup(message) {
      sent.push(message);
    },
  };
  const agents = new Map([[agent.id, agent]]);
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    get(name) {
      return services.get(name);
    },
    on(event, handler) {
      listeners.set(event, handler);
      return () => {
        if (listeners.get(event) === handler) listeners.delete(event);
      };
    },
    effect(fn) {
      this.cleanups.push(fn());
    },
    cleanups: [],
  };
  const persistence = stateFile
    ? { stateFile }
    : {
        readState: () => store.value,
        writeState: (value) => {
          store.value = JSON.parse(JSON.stringify(value));
        },
      };
  const install = () => installRateLimitContinue(ctx, {
    delayMs: DELAY_MS,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    restoreDelayMs,
    ...persistence,
  });
  let runtime = install();

  function restart() {
    runtime.dispose();
    runtime = install();
    return runtime;
  }

  return {
    agent,
    agents,
    clock,
    ctx,
    events,
    listeners,
    get runtime() {
      return runtime;
    },
    restart,
    services,
    sent,
    store,
    emit(event, payload) {
      listeners.get(event)?.(payload);
    },
    requestFinish(payload, next = async () => undefined) {
      return listeners.get('agent/request-finish')?.(payload, next);
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function emit429(fixture, error = { status: 429, message: '429 rate limit exceeded' }) {
  fixture.emit('agent/error', { agent: fixture.agent, turn: 1, step: 1, error });
}

test('plugin exports the DSH host-plugin contract and 60-second default', () => {
  assert.equal(name, 'dsh-429-continue');
  assert.deepEqual(inject, ['agents']);
  assert.equal(typeof apply, 'function');
  assert.equal(DELAY_MS, 60_000);
  assert.equal(CONTINUE_TEXT, 'continue');
});

test('recognises common HTTP 429 and rate-limit error shapes', () => {
  const positives = [
    { status: 429 },
    { statusCode: '429' },
    { code: 'RATE_LIMIT' },
    { code: 'rate_limit_exceeded' },
    { code: 'HTTP_429' },
    { message: '429 rate limit exceeded' },
    { message: 'Too Many Requests' },
    { cause: { failure: { status: 429, message: 'slow down' } } },
    { response: { data: { error: { code: 'RATE_LIMIT', message: 'retry later' } } } },
    'HTTP 429: Too Many Requests',
    429,
  ];
  for (const error of positives) {
    assert.equal(isRateLimitError(error), true, `expected match: ${JSON.stringify(error)}`);
  }

  const negatives = [
    null,
    undefined,
    { status: 500, message: 'internal server error' },
    { status: 400, message: 'invalid request' },
    { code: 'AUTH', message: 'invalid credential' },
    { cause: { status: 503, message: 'service unavailable' } },
    new Error('socket hang up'),
    503,
  ];
  for (const error of negatives) {
    assert.equal(isRateLimitError(error), false, `expected no match: ${String(error?.message || JSON.stringify(error))}`);
  }
});

test('sends exactly "continue" after 60 seconds and only once', () => {
  const fixture = createFixture();
  emit429(fixture);

  assert.equal(fixture.runtime.pendingCount(), 1);
  fixture.clock.tick(59_999);
  assert.equal(fixture.sent.length, 0);

  fixture.clock.tick(1);
  assert.equal(fixture.runtime.pendingCount(), 0);
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.sent[0].role, 'user');
  assert.deepEqual(fixture.sent[0].content, [{ type: 'text', text: 'continue' }]);
  assert.equal(fixture.sent[0].source.kind, MESSAGE_SOURCE_KIND);
  assert.match(fixture.sent[0].id, /^dsh-429-continue-/);

  fixture.clock.tick(120_000);
  assert.equal(fixture.sent.length, 1);
  fixture.runtime.dispose();
});

test('duplicate 429s restart the 60-second wait and still send only one prompt', () => {
  const fixture = createFixture();
  emit429(fixture);
  fixture.clock.tick(59_999);
  emit429(fixture, { code: 'RATE_LIMIT', message: 'still limited' });

  fixture.clock.tick(59_999);
  assert.equal(fixture.sent.length, 0);
  fixture.clock.tick(1);
  assert.equal(fixture.sent.length, 1);
  fixture.runtime.dispose();
});

test('ignores non-429 errors and cancels a pending 429 timer on a later non-429 error', () => {
  const fixture = createFixture();
  fixture.emit('agent/error', {
    agent: fixture.agent,
    turn: 1,
    step: 1,
    error: { status: 500, message: 'internal server error' },
  });
  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 0);

  emit429(fixture);
  fixture.clock.tick(1_000);
  fixture.emit('agent/error', {
    agent: fixture.agent,
    turn: 2,
    step: 1,
    error: { status: 503, message: 'service unavailable' },
  });
  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 0);
  assert.equal(fixture.runtime.pendingCount(), 0);
  fixture.runtime.dispose();
});

test('does not send when a real user message arrived after the 429', () => {
  const fixture = createFixture();
  emit429(fixture);
  fixture.events.push({
    type: 'user/message',
    time: fixture.clock.now() + 10,
    data: { source: { kind: 'user' } },
  });
  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 0);
  fixture.runtime.dispose();
});

test('an earlier automatic continue message does not block the next 429 recovery', () => {
  const fixture = createFixture();
  emit429(fixture);
  fixture.events.push({
    type: 'user/message',
    time: fixture.clock.now() + 10,
    data: { source: { kind: MESSAGE_SOURCE_KIND } },
  });
  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 1);
  fixture.runtime.dispose();
});

test('does not send after an assistant reply or a completed turn since the error', () => {
  const assistantFixture = createFixture();
  emit429(assistantFixture);
  assistantFixture.events.push({
    type: 'assistant/message',
    time: assistantFixture.clock.now() + 20,
    data: {},
  });
  assistantFixture.clock.tick(60_000);
  assert.equal(assistantFixture.sent.length, 0);
  assistantFixture.runtime.dispose();

  const completedFixture = createFixture();
  emit429(completedFixture);
  completedFixture.events.push({
    type: 'turn/end',
    time: completedFixture.clock.now() + 20,
    data: { reason: { kind: 'completed' } },
  });
  completedFixture.clock.tick(60_000);
  assert.equal(completedFixture.sent.length, 0);
  completedFixture.runtime.dispose();
});

test('the failed turn own error end does not block delivery', () => {
  const fixture = createFixture();
  emit429(fixture);
  fixture.events.push({
    type: 'turn/end',
    time: fixture.clock.now() + 1,
    data: { reason: { kind: 'error', error: { status: 429 } } },
  });
  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 1);
  fixture.runtime.dispose();
});

test('skips delivery while running, while the inbox is busy, or after the agent is gone', () => {
  const running = createFixture();
  emit429(running);
  running.agent.status = 'running';
  running.clock.tick(60_000);
  assert.equal(running.sent.length, 0);
  running.runtime.dispose();

  const busy = createFixture({ inboxCount: 1 });
  emit429(busy);
  busy.clock.tick(60_000);
  assert.equal(busy.sent.length, 0);
  busy.runtime.dispose();

  const gone = createFixture();
  emit429(gone);
  gone.agents.delete(gone.agent.id);
  gone.clock.tick(60_000);
  assert.equal(gone.sent.length, 0);
  gone.runtime.dispose();
});

test('does not schedule for subagent or side sessions', () => {
  for (const origin of ['subagent', 'side']) {
    const fixture = createFixture({ origin });
    emit429(fixture);
    assert.equal(fixture.runtime.pendingCount(), 0);
    fixture.clock.tick(60_000);
    assert.equal(fixture.sent.length, 0);
    fixture.runtime.dispose();
  }
});

test('tracks new and existing sessions independently', () => {
  const fixture = createFixture();
  const secondSent = [];
  const second = {
    ...fixture.agent,
    id: 'session-2',
    followup(message) {
      secondSent.push(message);
    },
  };
  fixture.agents.set(second.id, second);

  emit429(fixture);
  fixture.emit('agent/error', {
    agent: second,
    turn: 1,
    step: 1,
    error: { status: 429, message: '429 rate limit exceeded' },
  });
  assert.equal(fixture.runtime.pendingCount(), 2);
  assert.deepEqual(Object.keys(fixture.store.value.pending).sort(), ['session-1', 'session-2']);

  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 1);
  assert.equal(secondSent.length, 1);
  assert.equal(secondSent[0].content[0].text, 'continue');
  assert.deepEqual(fixture.store.value.pending, {});
  fixture.runtime.dispose();
});

test('agent disposal keeps the pending timer and resumes the session at delivery', async () => {
  const disposedAgent = createFixture();
  const resumedSent = [];
  const resumed = {
    ...disposedAgent.agent,
    followup(message) {
      resumedSent.push(message);
    },
  };
  let resumeCalls = 0;
  disposedAgent.services.set('sessionController', {
    async resolveAgent(id) {
      resumeCalls += 1;
      assert.equal(id, disposedAgent.agent.id);
      return { agent: resumed };
    },
  });

  emit429(disposedAgent);
  disposedAgent.emit('agent/disposed', { agent: disposedAgent.agent });
  assert.equal(disposedAgent.runtime.pendingCount(), 1);
  disposedAgent.agents.delete(disposedAgent.agent.id);
  disposedAgent.clock.tick(60_000);
  await flush();
  assert.equal(resumeCalls, 1);
  assert.equal(resumedSent.length, 1);
  assert.equal(resumedSent[0].content[0].text, 'continue');
  disposedAgent.runtime.dispose();
});

test('plugin disposal cancels pending timers and removes listeners', () => {
  const disposedPlugin = createFixture();
  emit429(disposedPlugin);
  disposedPlugin.runtime.dispose();
  assert.equal(disposedPlugin.clock.size(), 0);
  disposedPlugin.clock.tick(60_000);
  assert.equal(disposedPlugin.sent.length, 0);
  assert.equal(disposedPlugin.listeners.size, 0);
});

test('does not resume archived sessions', async () => {
  const fixture = createFixture();
  let resumeCalls = 0;
  fixture.services.set('sessionController', {
    async resolveAgent() {
      resumeCalls += 1;
      return { agent: fixture.agent };
    },
  });
  fixture.services.set('workspaceRegistry', { archivedSessionIds: [fixture.agent.id] });

  emit429(fixture);
  fixture.agents.delete(fixture.agent.id);
  fixture.clock.tick(60_000);
  await flush();
  assert.equal(resumeCalls, 0);
  assert.equal(fixture.sent.length, 0);
  fixture.runtime.dispose();
});

test('a resume failure does not throw or send', async () => {
  const fixture = createFixture();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  fixture.services.set('sessionController', {
    async resolveAgent() {
      return { error: { code: 'session/writer-held', message: 'Session is held by another writer' } };
    },
  });

  emit429(fixture);
  fixture.agents.delete(fixture.agent.id);
  try {
    fixture.clock.tick(60_000);
    await flush();
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.runtime.pendingCount(), 0);
    assert.match(warnings.join('\n'), /could not resume session/);
  } finally {
    console.warn = originalWarn;
    fixture.runtime.dispose();
  }
});

test('a newer 429 invalidates an in-flight resume for the older timer', async () => {
  const fixture = createFixture();
  const resumedSent = [];
  const resumed = {
    ...fixture.agent,
    followup(message) {
      resumedSent.push(message);
    },
  };
  let resolveDeferred;
  const deferred = new Promise((resolve) => {
    resolveDeferred = resolve;
  });
  let resumeCalls = 0;
  fixture.services.set('sessionController', {
    resolveAgent() {
      resumeCalls += 1;
      return resumeCalls === 1 ? deferred : Promise.resolve({ agent: resumed });
    },
  });

  emit429(fixture);
  fixture.agents.delete(fixture.agent.id);
  fixture.clock.tick(60_000);
  emit429(fixture);
  resolveDeferred({ agent: resumed });
  await flush();
  assert.equal(resumedSent.length, 0);

  fixture.clock.tick(60_000);
  await flush();
  assert.equal(resumeCalls, 2);
  assert.equal(resumedSent.length, 1);
  fixture.runtime.dispose();
});

test('intercepts a 429 before a visible turn error and retries after 60 seconds', async () => {
  const fixture = createFixture();
  const controller = new AbortController();
  let nextCalled = false;

  const action = await fixture.requestFinish({
    agent: fixture.agent,
    turn: 1,
    step: 1,
    reason: {
      kind: 'error',
      failure: { status: 429, code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
    },
    signal: controller.signal,
  }, async () => {
    nextCalled = true;
    return { kind: 'retry' };
  });

  assert.equal(nextCalled, false);
  assert.equal(action.kind, 'retry');
  assert.equal(fixture.runtime.pendingCount(), 1);
  assert.equal(fixture.store.value.pending['session-1'].dueAt, 65_000);

  let resolved = false;
  const wait = action.beforeResend().then(() => { resolved = true; });
  fixture.clock.tick(59_999);
  await flush();
  assert.equal(resolved, false);
  assert.equal(fixture.runtime.pendingCount(), 1);

  fixture.clock.tick(1);
  await wait;
  assert.equal(resolved, true);
  assert.equal(fixture.runtime.pendingCount(), 0);
  assert.equal(fixture.sent.length, 0);
  fixture.runtime.dispose();
});

test('non-429 request failures continue to downstream handlers', async () => {
  const fixture = createFixture();
  const downstream = { kind: 'retry' };
  let nextCalled = false;
  const action = await fixture.requestFinish({
    agent: fixture.agent,
    turn: 1,
    step: 1,
    reason: {
      kind: 'error',
      failure: { status: 500, code: 'INTERNAL', message: 'internal server error' },
    },
    signal: new AbortController().signal,
  }, async () => {
    nextCalled = true;
    return downstream;
  });

  assert.equal(nextCalled, true);
  assert.equal(action, downstream);
  fixture.runtime.dispose();
});

test('cancelling the turn during the retry wait removes the durable fallback', async () => {
  const fixture = createFixture();
  const controller = new AbortController();
  const action = await fixture.requestFinish({
    agent: fixture.agent,
    turn: 1,
    step: 1,
    reason: {
      kind: 'error',
      failure: { status: 429, code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
    },
    signal: controller.signal,
  });

  let resolved = false;
  const wait = action.beforeResend().then(() => { resolved = true; });
  fixture.clock.tick(1_000);
  controller.abort();
  await wait;
  assert.equal(resolved, true);
  assert.equal(fixture.runtime.pendingCount(), 0);
  assert.deepEqual(fixture.store.value.pending, {});
  assert.equal(fixture.sent.length, 0);
  fixture.runtime.dispose();
});

test('aborting before beforeResend runs cancels the durable fallback', async () => {
  const fixture = createFixture();
  const controller = new AbortController();
  const action = await fixture.requestFinish({
    agent: fixture.agent,
    turn: 1,
    step: 1,
    reason: {
      kind: 'error',
      failure: { status: 429, code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
    },
    signal: controller.signal,
  });

  assert.equal(action.kind, 'retry');
  assert.equal(fixture.runtime.pendingCount(), 1);
  controller.abort();
  await flush();
  assert.equal(fixture.runtime.pendingCount(), 0);
  assert.deepEqual(fixture.store.value.pending, {});
  assert.equal(fixture.sent.length, 0);
  fixture.runtime.dispose();
});

test('a host restart during the retry wait restores the durable fallback', async () => {
  const fixture = createFixture();
  const action = await fixture.requestFinish({
    agent: fixture.agent,
    turn: 1,
    step: 1,
    reason: {
      kind: 'error',
      failure: { status: 429, code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
    },
    signal: new AbortController().signal,
  });
  assert.equal(action.kind, 'retry');
  assert.equal(fixture.store.value.pending['session-1'].dueAt, 65_000);

  // Simulate the host dying before the in-loop retry wait finishes.
  fixture.runtime.dispose();
  fixture.clock.tick(70_000);
  fixture.restart();
  assert.equal(fixture.runtime.pendingCount(), 1);
  fixture.clock.tick(0);
  await flush();
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.sent[0].content[0].text, 'continue');
  fixture.runtime.dispose();
});

test('persists a pending 429 and restores it after a simulated relaunch', () => {
  const fixture = createFixture();
  emit429(fixture);

  assert.equal(fixture.store.value.pending['session-1'].dueAt, 60_000);
  fixture.restart();
  assert.equal(fixture.runtime.pendingCount(), 1);

  fixture.clock.tick(59_999);
  assert.equal(fixture.sent.length, 0);
  fixture.clock.tick(1);
  assert.equal(fixture.sent.length, 1);
  assert.deepEqual(fixture.store.value.pending, {});
  fixture.runtime.dispose();
});

test('restores an overdue pending 429 after a simulated reboot', async () => {
  const fixture = createFixture();
  emit429(fixture);
  fixture.runtime.dispose();
  fixture.clock.tick(120_000);

  fixture.restart();
  assert.equal(fixture.runtime.pendingCount(), 1);
  fixture.clock.tick(0);
  await flush();
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.sent[0].content[0].text, 'continue');
  fixture.runtime.dispose();
});

test('a restored timer resumes a cold session after relaunch', async () => {
  const fixture = createFixture();
  const resumedSent = [];
  const resumed = {
    ...fixture.agent,
    followup(message) {
      resumedSent.push(message);
    },
  };
  fixture.services.set('sessionController', {
    async resolveAgent() {
      return { agent: resumed };
    },
  });

  emit429(fixture);
  fixture.restart();
  fixture.agents.delete(fixture.agent.id);
  fixture.clock.tick(60_000);
  await flush();
  assert.equal(resumedSent.length, 1);
  assert.equal(resumedSent[0].content[0].text, 'continue');
  fixture.runtime.dispose();
});

test('a non-429 error removes the durable pending entry', () => {
  const fixture = createFixture();
  emit429(fixture);
  fixture.emit('agent/error', {
    agent: fixture.agent,
    turn: 2,
    step: 1,
    error: { status: 500, message: 'internal server error' },
  });

  assert.deepEqual(fixture.store.value.pending, {});
  fixture.restart();
  assert.equal(fixture.runtime.pendingCount(), 0);
  fixture.clock.tick(60_000);
  assert.equal(fixture.sent.length, 0);
  fixture.runtime.dispose();
});

test('the real state file survives fresh runtime instances', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-429-continue-'));
  const stateFile = path.join(dir, 'pending.json');

  try {
    const first = createFixture({ stateFile });
    emit429(first);
    first.runtime.dispose();

    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.pending['session-1'].dueAt, 60_000);

    const second = createFixture({ stateFile });
    assert.equal(second.runtime.pendingCount(), 1);
    second.clock.tick(60_000);
    assert.equal(second.sent.length, 1);
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(after.pending, {});
    second.runtime.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('apply registers the runtime and tears it down through ctx.effect', () => {
  const sent = [];
  const listeners = new Map();
  const agent = {
    id: 'session-apply',
    status: 'idle',
    inbox: { hasPending: () => false },
    session: { header: {}, snapshotEvents: () => [] },
    followup: (message) => sent.push(message),
  };
  const ctx = {
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    effect(fn) {
      this.cleanups.push(fn());
    },
    cleanups: [],
  };

  apply(ctx);
  assert.equal(typeof listeners.get('agent/error'), 'function');
  assert.equal(ctx.cleanups.length, 1);
  ctx.cleanups[0]();
  assert.equal(listeners.size, 0);
});

test('message helper always emits the literal prompt "continue"', () => {
  const message = makeContinueMessage();
  assert.equal(message.content.length, 1);
  assert.equal(message.content[0].type, 'text');
  assert.equal(message.content[0].text, 'continue');
  assert.equal(message.role, 'user');
});

test('bundle manifest declares the patch and the patch inserts the plugin', async () => {
  const packageJson = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');

  assert.equal(packageJson.name, 'dsh-429-continue');
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.main, './index.js');
  assert.equal(packageJson.dsh.bundle.patch, './cordis.patch.yml');
  assert.match(patch, /- insert:/);
  assert.match(patch, /id: dsh-429-continue/);
  assert.match(patch, /name: dsh-429-continue/);
});
