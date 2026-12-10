import { describe, expect, it } from 'vitest'
import { completion, FakePipelineProvider, failing, slow, timeouts } from './fake-pipeline-provider'
import { LlmTimeoutError } from '../llm/errors'
import type { LlmRequest } from '../llm/client'

/**
 * The fake's own behaviour.
 *
 * A fake that silently answers the wrong thing is worse than no fake: every test built on it
 * passes for the wrong reason. These tests pin the properties the pipeline tests depend on —
 * stage routing, per-stage call counting, and the refusal to invent an answer for an unscripted
 * stage.
 */

const request = (system: string, user = 'lakukan'): LlmRequest => ({
  system,
  messages: [{ role: 'user', content: user }],
  maxTokens: 100,
  signal: new AbortController().signal,
})

describe('FakePipelineProvider', () => {
  it('routes a call to the stage named in the system prompt', async () => {
    const provider = new FakePipelineProvider({
      'interview.prd-core': () => completion('core'),
      'interview.diagram': () => completion('diagram'),
    })

    const core = await provider.complete(request('STAGE: interview.prd-core\nkerjakan'))
    expect(core.content).toBe('core')

    const diagram = await provider.complete(request('STAGE: interview.diagram\nkerjakan'))
    expect(diagram.content).toBe('diagram')

    expect(provider.callsFor('interview.prd-core')).toBe(1)
    expect(provider.callsFor('interview.diagram')).toBe(1)
  })

  it('counts calls per stage, so a budget assertion is possible', async () => {
    const provider = new FakePipelineProvider({
      'generate.screens': () => completion('[]'),
      'generate.tables': () => completion('{}'),
    })

    await provider.complete(request('STAGE: generate.screens'))
    await provider.complete(request('STAGE: generate.screens'))
    await provider.complete(request('STAGE: generate.tables'))

    expect(provider.callsFor('generate.screens')).toBe(2)
    expect(provider.callsFor('generate.tables')).toBe(1)
    expect(provider.callsFor('interview.prd-core')).toBe(0)
    expect(provider.totalCalls()).toBe(3)
  })

  /**
   * The property that makes the fake useful: a pipeline reaching a stage no test anticipated is
   * a pipeline doing something unplanned, and a default answer would let it pass silently.
   */
  it('throws rather than inventing an answer for an unscripted stage', async () => {
    const provider = new FakePipelineProvider({ 'interview.prd-core': () => completion('x') })

    await expect(provider.complete(request('STAGE: generate.tables'))).rejects.toThrow(
      /no script for stage "generate\.tables"/,
    )
  })

  it('names the scripted stages in that error, so the failure is diagnosable', async () => {
    const provider = new FakePipelineProvider({ 'interview.prd-core': () => completion('x') })

    await expect(provider.complete(request('STAGE: nope'))).rejects.toThrow(/interview\.prd-core/)
  })

  it('throws a scripted Error instance as-is, not as a wrapped one', async () => {
    const boom = new LlmTimeoutError(1_000)
    const provider = new FakePipelineProvider({ 'interview.prd-core': failing(boom) })

    await expect(provider.complete(request('STAGE: interview.prd-core'))).rejects.toBe(boom)
  })

  it('supports a scripted async delay', async () => {
    const provider = new FakePipelineProvider({
      'interview.prd-core': slow(20, () => completion('lambat')),
    })

    const started = Date.now()
    const result = await provider.complete(request('STAGE: interview.prd-core'))

    expect(result.content).toBe('lambat')
    expect(Date.now() - started).toBeGreaterThanOrEqual(15)
  })

  /**
   * The marker is read from the user messages too, so a caller assembling the call differently
   * does not have to know where the pipeline puts it.
   */
  it('finds the marker in a user message when the system prompt has none', async () => {
    const provider = new FakePipelineProvider({ 'generate.plan': () => completion('plan') })

    const result = await provider.complete(request('kamu adalah perencana', 'STAGE: generate.plan'))
    expect(result.content).toBe('plan')
  })

  /**
   * The system prompt wins over a user message. A user message quoting a stage name — which the
   * core prompt legitimately contains, since it names what comes next — must not be able to
   * redirect the call.
   */
  it('prefers the system prompt over a stage name quoted in a message', async () => {
    const provider = new FakePipelineProvider({
      'interview.prd-core': () => completion('core'),
      'interview.diagram': () => completion('diagram'),
    })

    const result = await provider.complete(
      request('STAGE: interview.prd-core', 'lalu buat STAGE: interview.diagram'),
    )
    expect(result.content).toBe('core')
  })

  it('accepts an explicit stageOf, for a prompt with no marker', async () => {
    const provider = new FakePipelineProvider(
      { 'interview.questions': () => completion('tanya') },
      { stageOf: () => 'interview.questions' },
    )

    const result = await provider.complete(request('tanpa penanda apa pun'))
    expect(result.content).toBe('tanya')
  })

  it('reports an unmarked, unscripted call as "(unscripted)" in the error', async () => {
    const provider = new FakePipelineProvider({})
    await expect(provider.complete(request('tanpa penanda'))).rejects.toThrow(/\(unscripted\)/)
  })

  it('returns plausible usage numbers by default', () => {
    const answer = completion('isi')
    expect(answer.finishReason).toBe('stop')
    expect(answer.usage.inputTokens).toBeGreaterThan(0)
    expect(answer.usage.outputTokens).toBeGreaterThan(0)
  })

  it('lets a script override the finish reason and usage', () => {
    const answer = completion('terpotong', { finishReason: 'length', outputTokens: 7 })
    expect(answer.finishReason).toBe('length')
    expect(answer.usage.outputTokens).toBe(7)
  })

  it('exposes a reusable timeout script', () => {
    expect(timeouts(request('STAGE: x'))).toBeInstanceOf(LlmTimeoutError)
  })
})