import { describe, expect, it } from 'vitest'
import { ContractError, PipelineBatchMismatchError } from '@rakit/schema'
import { ModelOutputError, toApiError } from '../errors'

/**
 * The status a batch mismatch maps to.
 *
 * A separate file rather than a case in `errors.test.ts` because it is the one mapping whose
 * *status* is the whole point: 500, not 422. `ContractError` maps to 422 and is checked first in
 * the chain, so this test exists to keep the two apart if either the order or the hierarchy
 * changes.
 */

describe('PipelineBatchMismatchError', () => {
  it('maps to 500 PIPELINE_BATCH_MISMATCH, not to a 422 about the request', () => {
    const mapped = toApiError(new PipelineBatchMismatchError('batch 2 tidak cocok dengan manifest'))

    expect(mapped.httpStatus).toBe(500)
    expect(mapped.apiError.code).toBe('PIPELINE_BATCH_MISMATCH')
  })

  /**
   * The message must not leak the internal mismatch text. That text describes server-owned
   * artifacts — a manifest id, a batch number — and telling a user about them turns a bug report
   * into "your prompt was wrong", which it is not.
   */
  it('does not forward the internal message to the client', () => {
    const mapped = toApiError(
      new PipelineBatchMismatchError('manifest s-plan-07 ada di batch 3, jawaban memuat batch 1'),
    )

    const serialized = JSON.stringify(mapped.apiError)
    expect(serialized).not.toContain('s-plan-07')
    expect(serialized).not.toContain('batch 3')
    expect(mapped.apiError.message).toMatch(/kesalahan server/i)
  })

  /**
   * The three contract-family mappings must stay distinct.
   *
   * Corrected while writing this: a bare `ContractError` is **500 `CONTRACT_VIOLATION`**, not 422.
   * The 422 is reserved for `ModelOutputError` — an answer from the provider that failed the
   * contract, where retrying the same prompt may succeed. A bare `ContractError` means data this
   * process assembled failed to validate, which is our bug, and the earlier version of this test
   * asserted the wrong status. The distinction matters more than the number: 422 tells the user
   * to rephrase, 500 tells them to report it.
   */
  it('stays distinct from the ContractError family, which maps to 500', () => {
    expect(new PipelineBatchMismatchError('x')).not.toBeInstanceOf(ContractError)

    const contractMapped = toApiError(new ContractError([{ path: 'name', message: 'kosong' }]))
    expect(contractMapped.httpStatus).toBe(500)
    expect(contractMapped.apiError.code).toBe('CONTRACT_VIOLATION')

    // And the subclass that *does* mean "the model answered badly" stays a 422.
    const modelMapped = toApiError(new ModelOutputError([{ path: 'summary', message: 'kosong' }]))
    expect(modelMapped.httpStatus).toBe(422)
    expect(modelMapped.apiError.code).toBe('INVALID_SCHEMA')
  })

  it('carries a stable code on the error itself, distinct from the HTTP body', () => {
    // The class's own `code` is what a caller in-process can branch on; the body's code is what
    // an HTTP client sees. Both are asserted so neither drifts.
    expect(new PipelineBatchMismatchError('x').code).toBe('PIPELINE_BATCH_MISMATCH')
    expect(new PipelineBatchMismatchError('x').name).toBe('PipelineBatchMismatchError')
  })
})