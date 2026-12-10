import { LlmTruncatedError } from '../errors'

/**
 * The one place a truncated completion becomes a distinguishable failure.
 *
 * **Why this exists.** Truncation and a malformed answer are different problems with different
 * fixes, and the pipeline was reporting them identically. A response cut off at the token ceiling
 * is fixed by raising `max_tokens` or sending less input; a model that ignored the schema is fixed
 * by rephrasing the prompt. Only the first is worth retrying unchanged, and only the second means
 * the prompt is wrong. Collapsing both into `MODEL_OUTPUT_INVALID` told the caller "the contract
 * was violated" when often the contract was fine and the answer was simply cut in half.
 *
 * **Why a class rather than a flag on the error.** The stage runners already classify failures by
 * exception type (`classify`/`errorCodeOf` in both runners switch on `error.name`). A distinct
 * type therefore reaches the status row and the HTTP mapping with no extra plumbing, and a caller
 * that wants to test for it uses `instanceof` instead of inspecting an issue list for a magic
 * string. That is also why the truncation note added to `parseEnvelope`'s issue list in
 * `generation.ts` was not enough on its own: it was a message, not a type.
 *
 * **What it deliberately does not do.** It does not retry, does not raise `maxTokens` on its own,
 * and does not touch the budget. Truncation is reported to the caller, who owns the decision to
 * spend another call — the same contract every other stage failure follows.
 */

/**
 * The note attached to a truncation's issue list.
 *
 * Exported so a test asserts on the same string the pipeline writes rather than on a copy of it,
 * and so the two paths that produce it cannot drift into different wording.
 */
export const TRUNCATION_MESSAGE = 'Balasan model terpotong sebelum jawabannya selesai.'

/**
 * Throw when the provider says it stopped at the token ceiling.
 *
 * Called *before* parsing. A truncated JSON body usually fails extraction as `unbalanced`, and an
 * extraction failure has no access to `finishReason` — so checking first is what keeps the two
 * causes distinguishable instead of letting the parser attribute both to bad JSON.
 *
 * Only `finishReason === 'length'` counts. Every other value — `stop`, `null`, an unrecognised
 * string from a future provider — is treated as *not* truncated, because guessing truncation from
 * an absent signal would label a genuinely malformed answer as a token problem and send the caller
 * after the wrong fix.
 */
export function assertNotTruncated(finishReason: string | undefined, content: string): void {
  if (finishReason !== 'length') return

  throw new LlmTruncatedError(
    [
      { path: '(root)', message: TRUNCATION_MESSAGE },
      /**
       * The received length is included because it is the one number that distinguishes "the
       * ceiling is slightly too low" from "the model rambled and hit the ceiling early". It is a
       * character count, never the content: the body may hold the user's own data.
       */
      { path: '(root)', message: `Panjang balasan yang diterima: ${content.length} karakter.` },
    ],
    finishReason,
  )
}
