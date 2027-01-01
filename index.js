import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'dsh-429-continue';
export const inject = ['agents'];

export const DELAY_MS = 60_000;
export const CONTINUE_TEXT = 'continue';
export const MESSAGE_SOURCE_KIND = 'dsh-429-continue';

const STATE_VERSION = 1;
const RESTORE_MIN_DELAY_MS = 1_000;
const FALLBACK_GRACE_MS = 5_000;
const RATE_LIMIT_TEXT = /\b429\b|rate[\s_-]*limit|too[\s_-]+many[\s_-]+requests|resource[\s_-]+exhausted/i;
const RATE_LIMIT_CODE = /^(?:429|http[_-]?429|rate[_-]?limit(?:[_-]?exceeded)?|too[_-]?many[_-]?requests|resource[_-]?exhausted)$/i;

function safeGet(value, key) {
  try {
    return value?.[key];
  } catch {
    return undefined;
  }
}

function is429(value) {
  return value === 429 || value === '429';
}

function defaultStateFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'dsh-429-continue', 'pending.json');
}

function normalizePersisted(raw) {
  const source = raw && typeof raw === 'object' && raw.pending && typeof raw.pending === 'object'
    ? raw.pending
    : raw;
  const out = {};
  if (!source || typeof source !== 'object') return out;

  for (const [sessionId, entry] of Object.entries(source)) {
    if (!sessionId || !entry || typeof entry !== 'object') continue;
    const errorAt = Number(entry.errorAt);
    const dueAt = Number(entry.dueAt);
    if (!Number.isFinite(errorAt) || !Number.isFinite(dueAt) || dueAt < errorAt) continue;
    out[sessionId] = { errorAt, dueAt };
  }
  return out;
}

function readStateFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(`[${name}] could not read pending state from ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {};
  }
}

function writeStateFile(file, state) {
  const data = JSON.stringify(state);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, data, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch {
      // Windows can refuse replacing an existing file; the direct write is still durable.
      fs.writeFileSync(file, data, 'utf8');
      try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    console.warn(`[${name}] could not save pending state to ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Recognise the common provider failure shapes: a 429 status/statusCode,
 * a rate-limit code, or a message such as "429 rate limit exceeded".
 * The search follows the usual wrappers (cause, failure, response.data.error)
 * so an Error that wraps the provider failure still matches.
 */
export function isRateLimitError(error) {
  if (error == null) return false;

  const queue = [{ value: error, depth: 0 }];
  const seen = new Set();

  while (queue.length > 0) {
    const { value, depth } = queue.shift();
    if (value == null || depth > 8) continue;

    if (typeof value === 'number') {
      if (value === 429) return true;
      continue;
    }

    if (typeof value === 'string') {
      if (RATE_LIMIT_TEXT.test(value)) return true;
      continue;
    }

    if (typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);

    for (const key of ['status', 'statusCode', 'httpStatus', 'httpStatusCode']) {
      if (is429(safeGet(value, key))) return true;
    }

    for (const key of ['code', 'reason']) {
      const candidate = safeGet(value, key);
      if (is429(candidate)) return true;
      if (typeof candidate === 'string' && RATE_LIMIT_CODE.test(candidate)) return true;
    }

    for (const key of ['message', 'detail', 'description', 'error_description', 'name']) {
      const candidate = safeGet(value, key);
      if (typeof candidate === 'string' && RATE_LIMIT_TEXT.test(candidate)) return true;
    }

    for (const key of [
      'cause',
      'failure',
      'error',
      'response',
      'data',
      'details',
      'body',
      'originalError',
      'lastError',
    ]) {
      const child = safeGet(value, key);
      if (child != null && (typeof child === 'object' || typeof child === 'string' || typeof child === 'number')) {
        queue.push({ value: child, depth: depth + 1 });
      }
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        if (item != null && typeof item === 'object') {
          queue.push({ value: item, depth: depth + 1 });
        }
      }
    }
  }

  return false;
}

function sessionIdOf(agent) {
  return String(agent?.id || agent?.session?.id || '');
}

function isMainSession(agent) {
  const origin = agent?.session?.header?.origin;
  return origin !== 'subagent' && origin !== 'side';
}

function sessionEventsOf(agent) {
  const session = agent?.session;
  if (!session) return [];

  for (const method of ['snapshotEvents', 'ownEvents']) {
    try {
      if (typeof session[method] === 'function') {
        const events = session[method]();
        if (Array.isArray(events)) return events;
      }
    } catch {
      // Try the next read-only view.
    }
  }

  try {
    return Array.isArray(session.events) ? session.events : [];
  } catch {
    return [];
  }
}

function inboxBusy(agent) {
  try {
    const inbox = agent?.inbox;
    if (!inbox) return false;
    if (typeof inbox.hasPending === 'function' && inbox.hasPending()) return true;
    if (typeof inbox.size === 'number' && inbox.size > 0) return true;
    if (typeof inbox.length === 'number' && inbox.length > 0) return true;
  } catch {
    // An unreadable inbox is treated as not busy.
  }
  return false;
}

function isArchived(ctx, sessionId) {
  const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : ctx?.workspaceRegistry;
  const archived = registry?.archivedSessionIds;
  if (Array.isArray(archived)) return archived.includes(sessionId);
  if (archived && typeof archived.has === 'function') return archived.has(sessionId);
  return false;
}

/**
 * Resolve the live Agent, or resume an idle/cold Session through the same
 * controller the Web API uses. A Session that is merely not open in the UI is
 * still a valid destination for the delayed "continue".
 */
async function resumeAgentForDelivery(ctx, sessionId) {
  const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
  if (!controller || typeof controller.resolveAgent !== 'function') return {};

  try {
    const resolved = await controller.resolveAgent(sessionId);
    if (resolved?.agent) return { agent: resolved.agent };
    if (resolved?.error) return { error: resolved.error };
  } catch (error) {
    return { error };
  }
  return {};
}

/**
 * Has anything happened after the 429 that makes "continue" stale?
 * The failed turn's own `turn/end` is an error and is deliberately ignored.
 * The plugin's own continue message is ignored too, so a second 429 can
 * legitimately schedule another attempt.
 */
function hasNewActivitySince(events, since) {
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const time = Number(event.time);
    if (!Number.isFinite(time) || time < since) continue;

    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind;
      if (kind !== MESSAGE_SOURCE_KIND) return true;
      continue;
    }

    if (event.type === 'assistant/message') return true;

    if (event.type === 'turn/end' && event.data?.reason?.kind === 'completed') return true;
  }
  return false;
}

export function makeContinueMessage() {
  return {
    id: `${MESSAGE_SOURCE_KIND}-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text: CONTINUE_TEXT }],
    source: {
      kind: MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: 'Automatic continue after HTTP 429 rate limit',
    },
  };
}

function listen(ctx, event, handler, extraOptions = {}) {
  if (typeof ctx?.on !== 'function') return null;
  try {
    return ctx.on(event, handler, { global: true, ...extraOptions });
  } catch {
    try {
      return ctx.on(event, handler);
    } catch {
      return null;
    }
  }
}

/**
 * Install the 429 recovery listener. Options exist for deterministic tests:
 * `delayMs`, `now`, `setTimeout`, `clearTimeout`, `stateFile`, `readState`,
 * `writeState`, and `restoreDelayMs`.
 */
export function installRateLimitContinue(ctx, options = {}) {
  const delayMs = Number.isFinite(options.delayMs) && options.delayMs >= 0
    ? options.delayMs
    : DELAY_MS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const stateFile = typeof options.stateFile === 'string' && options.stateFile
    ? options.stateFile
    : defaultStateFile();
  const readState = typeof options.readState === 'function'
    ? options.readState
    : () => readStateFile(stateFile);
  const writeState = typeof options.writeState === 'function'
    ? options.writeState
    : (state) => writeStateFile(stateFile, state);
  const restoreDelayMs = Number.isFinite(options.restoreDelayMs) && options.restoreDelayMs >= 0
    ? options.restoreDelayMs
    : RESTORE_MIN_DELAY_MS;

  const pending = new Map();
  const generations = new Map();
  let restored = {};
  try {
    restored = normalizePersisted(readState());
  } catch (error) {
    console.warn(`[${name}] could not load pending state: ${error instanceof Error ? error.message : String(error)}`);
  }
  const durable = new Map(Object.entries(restored));
  let disposed = false;

  function persist() {
    const entries = Object.fromEntries(durable.entries());
    try {
      writeState({ version: STATE_VERSION, pending: entries });
    } catch (error) {
      console.warn(`[${name}] could not save pending state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function clearTimerOnly(sessionId) {
    const entry = pending.get(sessionId);
    if (!entry) return;
    pending.delete(sessionId);
    try {
      clearTimer(entry.timer);
    } catch {
      // A timer may already have fired or been cleared by its host.
    }
  }

  function cancel(sessionId) {
    generations.delete(sessionId);
    clearTimerOnly(sessionId);
    if (durable.delete(sessionId)) persist();
  }

  async function deliver(sessionId, entry) {
    try {
      if (disposed || generations.get(sessionId) !== entry.token) return;
      if (isArchived(ctx, sessionId)) return;

      const live = ctx?.agents?.get?.(sessionId);
      if (live) {
        sendIfReady(live, sessionId, entry);
        return;
      }

      const resolved = await resumeAgentForDelivery(ctx, sessionId);
      if (disposed || generations.get(sessionId) !== entry.token) return;

      if (!resolved.agent) {
        if (resolved.error && resolved.error.code !== 'session/not-found') {
          const message = resolved.error.message || String(resolved.error);
          console.warn(`[${name}] could not resume session ${sessionId}: ${message}`);
        }
        return;
      }

      sendIfReady(resolved.agent, sessionId, entry);
    } finally {
      if (generations.get(sessionId) === entry.token) generations.delete(sessionId);
    }
  }

  function sendIfReady(agent, sessionId, entry) {
    if (!isMainSession(agent)) return;
    if (agent.status === 'running') return;
    if (inboxBusy(agent)) return;
    if (hasNewActivitySince(sessionEventsOf(agent), entry.errorAt)) return;

    if (typeof agent.followup !== 'function') {
      console.warn(`[${name}] cannot continue session ${sessionId}: agent has no followup method`);
      return;
    }

    try {
      agent.followup(makeContinueMessage());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[${name}] failed to continue session ${sessionId}: ${message}`);
    }
  }

  function armTimer(sessionId, errorAt, dueAt, persistEntry) {
    clearTimerOnly(sessionId);
    const token = Symbol(sessionId);
    generations.set(sessionId, token);
    const delay = Math.max(0, dueAt - now());
    const timer = setTimer(() => {
      const entry = pending.get(sessionId);
      if (!entry || entry.token !== token) return;
      pending.delete(sessionId);
      if (durable.delete(sessionId)) persist();
      void deliver(sessionId, entry).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[${name}] failed to continue session ${sessionId}: ${message}`);
      });
    }, delay);

    if (timer && typeof timer.unref === 'function') timer.unref();
    pending.set(sessionId, { timer, token, errorAt, dueAt });
    if (persistEntry) {
      durable.set(sessionId, { errorAt, dueAt });
      persist();
    }
  }

  function schedule(sessionId) {
    if (disposed) return;
    const errorAt = now();
    const dueAt = errorAt + delayMs;
    armTimer(sessionId, errorAt, dueAt, true);
  }

  function waitForRetry(ms, signal) {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimer(() => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', onAbort);
        resolve(true);
      }, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();

      function onAbort() {
        if (settled) return;
        settled = true;
        try { clearTimer(timer); } catch { /* best effort */ }
        signal?.removeEventListener?.('abort', onAbort);
        resolve(false);
      }

      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  for (const [sessionId, entry] of durable) {
    const effectiveDueAt = entry.dueAt <= now() ? now() + restoreDelayMs : entry.dueAt;
    armTimer(sessionId, entry.errorAt, effectiveDueAt, false);
  }

  const offError = listen(ctx, 'agent/error', (payload) => {
    if (disposed) return;

    const agent = payload?.agent;
    const sessionId = sessionIdOf(agent);
    if (!sessionId) return;

    if (!isRateLimitError(payload?.error)) {
      // A newer non-429 failure supersedes an older pending 429 recovery.
      cancel(sessionId);
      return;
    }

    if (!isMainSession(agent)) return;
    schedule(sessionId);
  });

  const offRequestFinish = listen(ctx, 'agent/request-finish', async (payload, next) => {
    if (disposed) return next();
    const reason = payload?.reason;
    if (reason?.kind !== 'error') return next();
    if (!isRateLimitError(reason.failure ?? reason)) return next();
    if (payload?.signal?.aborted) return next();

    const sessionId = sessionIdOf(payload?.agent);
    if (sessionId) {
      const errorAt = now();
      // The retry normally starts at delayMs and removes this fallback first.
      // If the host dies during the wait, the durable fallback takes over.
      armTimer(sessionId, errorAt, errorAt + delayMs + FALLBACK_GRACE_MS, true);
    }

    let abortListener;
    if (sessionId && typeof payload?.signal?.addEventListener === 'function') {
      abortListener = () => cancel(sessionId);
      payload.signal.addEventListener('abort', abortListener, { once: true });
    }

    return {
      kind: 'retry',
      beforeResend: async () => {
        const completed = await waitForRetry(delayMs, payload?.signal);
        if (abortListener) payload.signal.removeEventListener('abort', abortListener);
        if (sessionId && (completed || payload?.signal?.aborted)) cancel(sessionId);
      },
    };
  }, { prepend: true });

  return {
    pendingCount() {
      return pending.size;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of pending.values()) {
        try {
          clearTimer(entry.timer);
        } catch {
          // Ignore a timer the host already reclaimed.
        }
      }
      pending.clear();
      generations.clear();
      // Keep `durable` and the state file intact so the next host process can restore them.
      for (const off of [offError, offRequestFinish]) {
        try {
          off?.();
        } catch {
          // Ignore a listener the scope already removed.
        }
      }
    },
  };
}

export function apply(ctx) {
  const runtime = installRateLimitContinue(ctx);
  try {
    ctx.effect(() => () => runtime.dispose());
  } catch {
    // Without `effect`, Cordis still disposes the event listeners with the scope.
    // Timers are unref'd so they cannot hold the process open during shutdown.
  }
}

const plugin = { name, inject, apply };
export default plugin;
