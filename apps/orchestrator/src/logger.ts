/**
 * Minimal structured logger.
 *
 * Hand-rolled rather than a dependency: this blueprint needs three event levels and one
 * redaction rule, and `what.md` §10 caps new runtime dependencies at the HTTP framework.
 *
 * It writes through `console`, which is deliberate: `console.log` is captured by
 * `wrangler tail` on Workers and by stdout on the Node dev path, so one implementation covers
 * both runtimes with no adapter.
 *
 * Every value passes through `redact`, which is what makes the "no secret in any log" target
 * hold. Two categories are scrubbed:
 *
 *   - anything whose key looks like a credential (key, token, authorization, bearer, secret)
 *   - `prompt` and `content`, replaced with a length
 *
 * The second is not paranoia. A user's prompt describes their clinic or their shop's prices;
 * that is business data, and a log file is a place data goes to be forgotten about. The
 * length is enough to debug truncation; the text is not needed to debug anything.
 *
 * Both rules apply at *every* depth, not only to top-level fields. A one-level check was the
 * original implementation, and it was a leak waiting for its first caller: a field such as
 * `cause` or `details` holding an object would be handed to `JSON.stringify` untouched, so a
 * credential one level down was written verbatim. No current caller nests a secret, which is
 * exactly why the hole was easy to miss — the first one to do so would have leaked silently.
 */

const SECRET_KEY = /api[_-]?key|authorization|bearer|token|secret|password/i

/**
 * Counts that happen to contain a secret-looking word, and are the opposite of a secret.
 *
 * `SECRET_KEY` matches any key containing `token`, which is right for a credential and wrong for
 * a token *count*. Redacting these would leave the provider logs reporting `maxTokens:
 * "[redacted]"` — precisely the numbers needed to tell a truncated response from a slow one,
 * which is the question this logging exists to answer. Naming them is safer than loosening the
 * pattern: an unknown `*token*` key still redacts, so a new credential field cannot leak by
 * being overlooked.
 */
const SAFE_METRIC_KEY = /^(maxTokens|inputTokens|outputTokens)$/

/**
 * How deep `redact` will descend before it stops trusting the structure.
 *
 * A log field is a handful of levels at most, and the deepest real nesting here is an error's
 * `cause`. The bound exists so a self-referential object — or an unexpectedly deep one — cannot
 * turn a logging call into an infinite walk. Past this depth the value is replaced wholesale,
 * which loses detail in a case that should not arise and cannot leak what it refuses to copy.
 */
const MAX_DEPTH = 6

export function redact(key: string, value: unknown, depth = 0): unknown {
  if (SAFE_METRIC_KEY.test(key)) return value

  if (SECRET_KEY.test(key)) return '[redacted]'

  if (key === 'prompt' || key === 'content') {
    return typeof value === 'string' ? `[${value.length} chars]` : '[redacted]'
  }

  return redactNested(value, depth)
}

/**
 * Rebuild an array or plain object with each of its own values passed through `redact`.
 *
 * `depth` is threaded through the recursion rather than restarted, which is what makes
 * `MAX_DEPTH` an actual bound: calling `redact` afresh for each child would reset the counter
 * and let a deep or self-referential object walk forever.
 *
 * Only containers are rebuilt. A primitive, a `Date`, an `Error` or anything else that is not a
 * plain object or array is returned as-is, because it has no own keys that could hide a
 * credential and copying it would change what `JSON.stringify` emits — a `Date` would become
 * `{}`. That keeps this a strictly additive change: for every value that is not a nested plain
 * object or array, the output is byte-for-byte what it was before.
 *
 * `Error` is deliberately *not* descended into. Its message and stack are non-enumerable, so
 * walking it would mean re-serialising the very thing this function exists to keep out of logs,
 * and `JSON.stringify` emits an `Error` as `{}` anyway.
 */
function redactNested(value: unknown, depth: number): unknown {
  const isContainer = Array.isArray(value) || isPlainObject(value)
  if (!isContainer) return value

  if (depth >= MAX_DEPTH) return `[depth ${depth}]`

  if (Array.isArray(value)) {
    return value.map((item) => redactNested(item, depth + 1))
  }

  const out: Record<string, unknown> = {}
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    out[childKey] = redact(childKey, childValue, depth + 1)
  }
  return out
}

/**
 * Plain object detection by prototype, not by `typeof`.
 *
 * `typeof someDate === 'object'` too, and rebuilding a `Date` field-by-field would silently
 * emit `{}` — a behaviour change in a change that is meant to be additive.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

type Level = 'info' | 'warn' | 'error'

function emit(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) safe[key] = redact(key, value)

  const line = JSON.stringify({ at: new Date().toISOString(), level, event, ...safe })
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

export const logger = {
  info: (event: string, fields?: Record<string, unknown>) => emit('info', event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit('warn', event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit('error', event, fields),
}
