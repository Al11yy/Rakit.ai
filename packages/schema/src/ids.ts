import { z } from 'zod'

/**
 * The id rule, in its own module.
 *
 * It lived in `contract.ts` until the stored interview transcript needed to validate a project id.
 * `contract.ts` imports `interview.ts`, so `interview.ts` importing `contract.ts` back would be a
 * cycle — and a cycle here is not merely untidy: `interviewTranscriptSchema` is built at module
 * evaluation time, so if `interview.ts` loaded first, `idSchema` would still be `undefined` when
 * the schema object was constructed and Zod would throw on import.
 *
 * Splitting it out keeps **one** definition. Inlining a second copy of the regex in `interview.ts`
 * was the tempting shortcut and the exact drift the comment below warns about: two rules that
 * agree today and quietly diverge the first time someone widens one of them.
 */

/**
 * The id length cap.
 *
 * It lives here rather than in `LIMITS` so this module has no upward dependency; `LIMITS.maxIdLength`
 * is assigned from it, in the other direction, so the two cannot disagree.
 */
export const MAX_ID_LENGTH = 64

/**
 * An identifier the model may emit — and, since P0-4, a project id stored on a transcript.
 *
 * Exported so the pipeline manifest (`pipeline.ts`) can hold server-assigned screen ids to the
 * same rule the project document enforces. A second copy of this regex is how the two drift.
 */
export const idSchema = z
  .string()
  .min(1, 'id must not be empty')
  .max(MAX_ID_LENGTH, `id must be at most ${MAX_ID_LENGTH} characters`)
  .regex(/^[A-Za-z0-9_.:-]+$/, 'id may only contain letters, digits, and . _ : -')