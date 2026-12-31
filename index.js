import { randomUUID } from 'node:crypto';

export const name = 'dsh-429-continue';
export const inject = ['agents'];

export const DELAY_MS = 60_000;
export const CONTINUE_TEXT = 'continue';
export const MESSAGE_SOURCE_KIND = 'dsh-429-continue';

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

function listen(ctx, event, handler) {
  if (typeof ctx?.on !== 'function') return null;
  try {
    return ctx.on(event, handler, { global: true });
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
 * `delayMs`, `now`, `setTimeout`, and `clearTimeout`.
 */
export function installRateLimitContinue(ctx, options = {}) {
  const delayMs = Number.isFinite(options.delayMs) && options.delayMs >= 0
    ? options.delayMs
    : DELAY_MS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;

  const pending = new Map();
  let disposed = false;

  function cancel(sessionId) {
    const entry = pending.get(sessionId);
    if (!entry) return;
    pending.delete(sessionId);
    try {
      clearTimer(entry.timer);
    } catch {
      // A timer may already have fired or been cleared by its host.
    }
  }

  function deliver(sessionId, entry) {
    if (disposed) return;

    const live = ctx.agents?.get?.(sessionId);
    if (!live || !isMainSession(live)) return;
    if (live.status === 'running') return;
    if (inboxBusy(live)) return;
    if (hasNewActivitySince(sessionEventsOf(live), entry.errorAt)) return;

    if (typeof live.followup !== 'function') {
      console.warn(`[${name}] cannot continue session ${sessionId}: agent has no followup method`);
      return;
    }

    try {
      live.followup(makeContinueMessage());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[${name}] failed to continue session ${sessionId}: ${message}`);
    }
  }

  function schedule(sessionId) {
    if (disposed) return;
    cancel(sessionId);

    const errorAt = now();
    const token = Symbol(sessionId);
    const timer = setTimer(() => {
      const entry = pending.get(sessionId);
      if (!entry || entry.token !== token) return;
      pending.delete(sessionId);
      deliver(sessionId, entry);
    }, delayMs);

    if (timer && typeof timer.unref === 'function') timer.unref();
    pending.set(sessionId, { timer, token, errorAt });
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

  const offDisposed = listen(ctx, 'agent/disposed', (payload) => {
    const sessionId = sessionIdOf(payload?.agent);
    if (sessionId) cancel(sessionId);
  });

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
      for (const off of [offError, offDisposed]) {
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
