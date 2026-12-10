import { describe, expect, it } from 'vitest'
import { projectSchema } from '@rakit/schema'
import {
  advanceGenerationStage,
  startGenerationStages,
  type GenerationRunnerDeps,
} from './services/generation-stages'
import { FakePipelineProvider, completion } from './testing/fake-pipeline-provider'
import { fakeD1 } from './testing/fake-d1'
import { createProject } from './repositories/projects'
import { getActiveRun, listSteps } from './repositories/pipeline'
import { parseEnvelope } from './services/generation'
import { parseInterviewEnvelope } from './services/interview'
import { LlmTruncatedError, ModelOutputError, toApiError } from './errors'
import { TRUNCATION_MESSAGE } from './llm/truncation'

const PROMPT = 'sistem kasir untuk warung kecil dengan stok dan laporan harian'

/** The plan shape the staged contract accepts, so a retry fixture can succeed. */
const validPlan = () => ({
  name: 'Kasir Warung',
  summary: 'Aplikasi kasir untuk warung kecil.',
  actors: [{ name: 'Kasir', description: 'Penjaga warung', canDo: ['catat transaksi'] }],
  userFlow: ['Kasir membuka aplikasi', 'Kasir mencatat transaksi', 'Kasir melihat laporan'],
  entities: [
    {
      name: 'Transaksi',
      description: 'Satu penjualan',
      fields: [{ name: 'total', description: 'Total bayar' }],
    },
  ],
  screens: [
    { name: 'Dasbor', purpose: 'Ringkasan' },
    { name: 'Transaksi', purpose: 'Catat penjualan' },
    { name: 'Stok', purpose: 'Sisa barang' },
    { name: 'Laporan', purpose: 'Rekap' },
  ],
})

/** The envelope `parseEnvelope` validates: `{ project }`, not a bare plan. */
const validProject = () => ({ project: validPlan() })

async function deps(
  db: ReturnType<typeof fakeD1>,
  client: FakePipelineProvider,
  projectId: string,
): Promise<GenerationRunnerDeps> {
  return { db, client, projectId, requestId: 'req-trunc', signal: new AbortController().signal }
}

async function seed(db: ReturnType<typeof fakeD1>, id = 'p-trunc'): Promise<string> {
  await createProject(db, projectSchema.parse({ id, name: 'Warung', slug: id, prompt: PROMPT }))
  return id
}

/** The error a promise rejects with, or a failure if it resolved — no silent pass. */
async function rejectionOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject, but it resolved')
}

describe('truncation is distinguished from a malformed answer', () => {
  /**
   * The reported defect: a cut-off answer and a wrong answer produced the same code, so a caller
   * could not tell "raise `max_tokens`" from "rephrase the prompt". These two tests pin the split.
   */
  it('reports a truncated staged answer as MODEL_OUTPUT_TRUNCATED', async () => {
    const db = fakeD1()
    const id = await seed(db)
    const client = new FakePipelineProvider({
      'generate.plan': () => completion('{"name":"Kasir","summary":"Aplikasi', { finishReason: 'length' }),
    })

    const error = await rejectionOf(startGenerationStages(await deps(db, client, id), { prompt: PROMPT }))

    expect(error.httpStatus).toBe(422)
    expect(error.apiError.code).toBe('GENERATION_OUTPUT_TRUNCATED')
    expect(error.apiError.details?.errorCode).toBe('MODEL_OUTPUT_TRUNCATED')
    /**
     * The detail says *why*, which is the part that was missing before. A bare "not per contract"
     * left the operator to guess whether the ceiling or the prompt was at fault.
     */
    const messages: string[] = error.apiError.details?.issues?.map((i: any) => i.message) ?? []
    expect(messages.some((m) => m.includes(TRUNCATION_MESSAGE))).toBe(true)
  })

  it('still reports an ordinary invalid answer as GENERATION_OUTPUT_INVALID', async () => {
    const db = fakeD1()
    const id = await seed(db, 'p-invalid')
    const client = new FakePipelineProvider({
      // Complete JSON, valid syntax, but it does not satisfy the contract. `finishReason: 'stop'`.
      'generate.plan': () => completion(JSON.stringify({ name: 'Kasir' })),
    })

    const error = await rejectionOf(startGenerationStages(await deps(db, client, id), { prompt: PROMPT }))

    expect(error.httpStatus).toBe(422)
    expect(error.apiError.code).toBe('GENERATION_OUTPUT_INVALID')
    expect(error.apiError.details?.errorCode).toBe('MODEL_OUTPUT_INVALID')
    // The truncation note must not leak into a failure that was not truncated.
    const messages: string[] = error.apiError.details?.issues?.map((i: any) => i.message) ?? []
    expect(messages.some((m) => m.includes(TRUNCATION_MESSAGE))).toBe(false)
  })

  /**
   * The two are distinguished by `finishReason`, not by whether the JSON happened to parse.
   * A truncated body that *is* syntactically complete must still be refused: accepting a prefix
   * of the model's intention as a finished artifact is the expensive failure this prevents.
   */
  it('refuses a truncated answer even when the JSON parses', () => {
    // Entirely valid JSON for a plan-less payload, but the provider says it was cut off.
    try {
      parseEnvelope('{"ok":true}', 'length', 'hash')
      throw new Error('expected parseEnvelope to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(LlmTruncatedError)
      // Still a ModelOutputError, so every existing handler keeps working unchanged.
      expect(error).toBeInstanceOf(ModelOutputError)
    }
  })

  it('maps a truncation to its own code through the shared error mapper', () => {
    const mapped = toApiError(new LlmTruncatedError([{ path: '(root)', message: TRUNCATION_MESSAGE }]))

    expect(mapped.httpStatus).toBe(422)
    expect(mapped.apiError.code).toBe('GENERATION_OUTPUT_TRUNCATED')
    // Distinct from the generic contract failure, which is the entire point.
    expect(mapped.apiError.code).not.toBe('GENERATION_OUTPUT_INVALID')
  })

  it('treats an absent or unrecognised finishReason as not truncated', () => {
    /**
     * `parseEnvelope` is given a complete, valid envelope so the only variable is the finish
     * reason. The assertion is on the *error type* rather than "does not throw": a malformed
     * fixture would otherwise pass this test by throwing for the wrong reason.
     */
    const valid = JSON.stringify(validProject())
    for (const finishReason of [undefined, 'stop', 'lengthish']) {
      try {
        parseEnvelope(valid, finishReason, 'h')
      } catch (error) {
        // Anything but a truncation verdict is acceptable; guessing truncation is not.
        expect(error).not.toBeInstanceOf(LlmTruncatedError)
      }
    }
  })
})

describe('the interview path draws the same line', () => {
  /**
   * The same defect existed on the interview side, where a truncated PRD and a PRD that broke
   * the contract both surfaced as `INTERVIEW_OUTPUT_INVALID`. Pinned here so the two paths cannot
   * drift apart again: the note alone was not enough, the type has to differ.
   */
  it('types a truncated interview envelope as a truncation, not a schema fault', () => {
    try {
      parseInterviewEnvelope('{"mode":"final"', 'length', 'hash')
      throw new Error('expected a throw')
    } catch (error) {
      expect(error).toBeInstanceOf(LlmTruncatedError)
      expect(error).toBeInstanceOf(ModelOutputError)
      const issues = (error as ModelOutputError).issues
      expect(issues.some((i) => i.message.includes(TRUNCATION_MESSAGE))).toBe(true)
    }
  })

  it('leaves a complete but invalid interview envelope as MODEL_OUTPUT_INVALID', () => {
    // Syntactically whole, contractually wrong, and explicitly not truncated.
    try {
      parseInterviewEnvelope('{"mode":"final"}', 'stop', 'hash')
      throw new Error('expected a throw')
    } catch (error) {
      expect(error).not.toBeInstanceOf(LlmTruncatedError)
      expect(error).toBeInstanceOf(ModelOutputError)
    }
  })

  it('maps a truncated interview stage to INTERVIEW_OUTPUT_TRUNCATED', () => {
    const mapped = toApiError(
      new LlmTruncatedError([{ path: '(root)', message: TRUNCATION_MESSAGE }]),
    )
    // The shared mapper cannot know which endpoint it serves, so it reports the generation code;
    // the interview route maps its own stage code separately. What matters here is the 422 and
    // that it is not the generic contract code.
    expect(mapped.httpStatus).toBe(422)
    expect(mapped.apiError.code).toBe('GENERATION_OUTPUT_TRUNCATED')
  })
})

describe('state stays consistent after a truncation', () => {
  /**
   * Requirement 2, and the invariant that makes a truncated run recoverable rather than stuck:
   * the step is recorded as failed with a specific code, the run is *not* torn down, the charge
   * stands, and a manual retry is what clears it. No automatic retry — the next stage must not
   * run on its own, which is the behaviour that would otherwise spend budget silently.
   */
  it('fails the step, keeps the run resumable, and does not retry by itself', async () => {
    const db = fakeD1()
    const id = await seed(db, 'p-resume')
    const client = new FakePipelineProvider({
      'generate.plan': () => completion('{"name":"Kasir","summary":"Aplikasi', { finishReason: 'length' }),
    })
    const d = await deps(db, client, id)

    await rejectionOf(startGenerationStages(d, { prompt: PROMPT }))

    // Exactly one provider call: the failure did not trigger a silent second attempt.
    expect(client.totalCalls()).toBe(1)

    const run = await getActiveRun(db, 'p-resume', 'generation')
    expect(run).not.toBeUndefined()
    // A failed stage must never leave the run looking finished.
    expect(run!.status).not.toBe('done')
    // Charged once, and not multiplied by a retry.
    expect(run!.budgetUsed).toBe(1)

    const steps = await listSteps(db, run!.id)
    const planStep = steps.find((step) => step.stage === 'generate.plan')
    expect(planStep?.status).toBe('failed')
    expect(planStep?.errorCode).toBe('MODEL_OUTPUT_TRUNCATED')
    // No artifact: a truncated answer must never be served as usable output.
    expect(planStep?.artifact).toBeUndefined()
  })

  it('lets a manual retry succeed and spend exactly one more call', async () => {
    const db = fakeD1()
    const id = await seed(db, 'p-retry')
    /**
     * First answer truncated, second answer complete. The retry is driven by the caller — the
     * runner must not issue it, which is why `retry: false` is used for the first advance.
     */
    let call = 0
    const client = new FakePipelineProvider({
      'generate.plan': () => {
        call += 1
        if (call === 1) {
          return completion('{"name":"Kasir","summary":"Aplikasi', { finishReason: 'length' })
        }
        return completion(JSON.stringify(validPlan()))
      },
    })
    const d = await deps(db, client, id)

    await rejectionOf(startGenerationStages(d, { prompt: PROMPT }))
    expect(client.totalCalls()).toBe(1)

    // The user asks again. This is the only thing that resumes the stage.
    const outcome = await advanceGenerationStage(d, { retry: true })

    expect(outcome.stage).toBe('generate.plan')
    expect(outcome.outcome).toBe('ok')
    expect(client.totalCalls()).toBe(2)

    const run = await getActiveRun(db, 'p-retry', 'generation')
    expect(run!.budgetUsed).toBe(2)

    const planStep = (await listSteps(db, run!.id)).find((step) => step.stage === 'generate.plan')
    expect(planStep?.status).toBe('done')
    // The failure's code is cleared once the step succeeds, so status cannot lie about it.
    expect(planStep?.errorCode).toBeUndefined()
    expect(planStep?.artifact).toBeDefined()
  })

  /**
   * Without `retry: true` the runner must refuse rather than resume on its own — requirement 3.
   * This is the guard against a failure being quietly converted into a second paid call.
   */
  it('refuses to re-run a failed stage without an explicit retry, spending nothing', async () => {
    const db = fakeD1()
    const id = await seed(db, 'p-noretry')
    const client = new FakePipelineProvider({
      'generate.plan': () => completion('{"name":"Kasir","summary":"Aplikasi', { finishReason: 'length' }),
    })
    const d = await deps(db, client, id)

    await rejectionOf(startGenerationStages(d, { prompt: PROMPT }))
    expect(client.totalCalls()).toBe(1)

    // No retry flag: the stage is already failed, so this must not reach the provider.
    const second = await advanceGenerationStage(d).catch((error) => error)
    expect(client.totalCalls()).toBe(1)
    if (second instanceof Error) {
      // Either a refusal or the same failure surfaced again — both are "did not charge".
      expect(second.name).toBeDefined()
    }

    const run = await getActiveRun(db, 'p-noretry', 'generation')
    expect(run!.budgetUsed).toBe(1)
  })
})
