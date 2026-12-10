import { describe, expect, it, vi } from 'vitest'
import { ContractError, interviewBriefSchema, LIMITS, projectSchema } from '@rakit/schema'
import {
  checkPrompt,
  checkPromptWithBrief,
  generateProject,
  instructionRequestsRemoval,
  parseEnvelope,
  reviseProject,
} from './generation'
import { PROMPT_MAX_LENGTH } from '../config'
import { ApiErrorException, RevisionConflictError } from '../errors'
import {
  clientBrief,
  clientProject,
  clientReturning,
  validLlmProject,
  validProjectJson,
} from '../testing/fixtures'

const SIGNAL = new AbortController().signal
const PROMPT = 'sistem kasir untuk klinik'

describe('checkPrompt', () => {
  it('accepts a normal prompt', () => {
    expect(checkPrompt(PROMPT, 'prompt')).toBe(PROMPT)
  })

  /** Property 5, lower bound: trimming first, so padding cannot smuggle a short prompt in. */
  it('rejects a prompt that is only whitespace as too short', () => {
    expect(() => checkPrompt('        ', 'prompt')).toThrow(ApiErrorException)

    try {
      checkPrompt('        ', 'prompt')
    } catch (error) {
      expect((error as ApiErrorException).apiError.code).toBe('PROMPT_TOO_SHORT')
      expect((error as ApiErrorException).httpStatus).toBe(400)
    }
  })

  it('accepts a prompt that becomes valid only after trimming', () => {
    const padded = `   ${PROMPT}   `

    expect(checkPrompt(padded, 'prompt')).toBe(PROMPT)
  })

  /** Property 5, upper bound: a wall of whitespace is measured as empty, not as over-length. */
  it('reports whitespace-only 5000 chars as too short, not too long', () => {
    try {
      checkPrompt(' '.repeat(5_000), 'prompt')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect((error as ApiErrorException).apiError.code).toBe('PROMPT_TOO_SHORT')
    }
  })

  it('rejects a prompt over the limit after trimming', () => {
    try {
      checkPrompt(`  ${'a'.repeat(4_001)}  `, 'prompt')
      expect.unreachable('should have thrown')
    } catch (error) {
      const api = error as ApiErrorException
      expect(api.apiError.code).toBe('PROMPT_TOO_LONG')
      expect(api.apiError.details).toMatchObject({ actualLength: 4_001 })
    }
  })
})

/**
 * The brief-aware counterpart, whose whole point is the check it *does not* do.
 *
 * When a PRD is the input, the accompanying one-liner is context. Holding it to the minimum
 * refused requests that had everything they needed; the maximum still applies so the body cannot
 * grow without bound, but it truncates rather than failing the call.
 */
describe('checkPromptWithBrief', () => {
  it('accepts an empty string', () => {
    expect(checkPromptWithBrief('')).toBe('')
  })

  it('accepts a prompt below the minimum length', () => {
    expect(checkPromptWithBrief('Cukur Rapi')).toBe('Cukur Rapi')
  })

  it('trims surrounding whitespace', () => {
    expect(checkPromptWithBrief('   kasir klinik   ')).toBe('kasir klinik')
  })

  it('truncates rather than throwing on an over-long prompt', () => {
    const result = checkPromptWithBrief('a'.repeat(LIMITS.maxBodyLength + 500))

    expect(() => checkPromptWithBrief('a'.repeat(LIMITS.maxBodyLength + 500))).not.toThrow()
    expect(result).toHaveLength(LIMITS.maxBodyLength)
  })

  /** Trimming happens first, so padding cannot consume the budget the real text needs. */
  it('measures the limit after trimming', () => {
    expect(checkPromptWithBrief(`  ${'b'.repeat(LIMITS.maxBodyLength)}  `)).toHaveLength(
      LIMITS.maxBodyLength,
    )
  })

  /**
   * The bound must be the *schema's*, not the prompt validator's. `assembleProject` re-validates
   * the project, so a value truncated to the looser `PROMPT_MAX_LENGTH` would pass this function
   * and then fail the schema check after the provider had already been paid.
   */
  it('stays within the bound projectSchema enforces on prompt', () => {
    const truncated = checkPromptWithBrief('c'.repeat(PROMPT_MAX_LENGTH))

    // The field schema is the authority `assembleProject` will hold the result to.
    expect(projectSchema.shape.prompt.safeParse(truncated).success).toBe(true)
    // And it is genuinely tighter than the prompt validator, which is why this matters.
    expect(LIMITS.maxBodyLength).toBeLessThan(PROMPT_MAX_LENGTH)
  })
})

describe('parseEnvelope', () => {
  it('accepts a fenced project', () => {
    const envelope = parseEnvelope(`\`\`\`json\n${validProjectJson()}\n\`\`\``, 'stop', 'abc123')

    expect(envelope).toHaveProperty('name')
  })

  it('accepts a refusal', () => {
    const envelope = parseEnvelope('{"refusal":{"reason":"Tidak dapat dipenuhi."}}', 'stop', 'abc123')

    expect(envelope).toHaveProperty('refusal')
  })

  it('rejects a non-whitelisted kind, naming the path and the offending value', () => {
    const bad = validLlmProject({
      screens: [
        {
          id: 's-1',
          name: 'Layar',
          blocks: [{ id: 'b-1', kind: 'iframe', title: 'X', body: 'Y' }],
        },
      ],
    })

    try {
      parseEnvelope(JSON.stringify(bad), 'stop', 'abc123')
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(ContractError)
      const issues = (error as ContractError).issues
      expect(issues.length).toBeGreaterThan(0)
      expect(issues.some((i) => i.path.includes('kind'))).toBe(true)
      // The rejected value is named, which is what makes the message actionable.
      expect(issues.some((i) => i.message.includes('iframe'))).toBe(true)
    }
  })

  it('rejects prose with no JSON, as a contract error rather than a SyntaxError', () => {
    expect(() => parseEnvelope('Tentu! Berikut skemanya.', 'stop', 'abc123')).toThrow(ContractError)
  })

  it('prefixes a truncation detail when finish_reason is length', () => {
    try {
      parseEnvelope('{"name": "Kasir", "screens": [', 'length', 'abc123')
      expect.unreachable('should have thrown')
    } catch (error) {
      const issues = (error as ContractError).issues
      expect(issues[0]?.message).toContain('terpotong')
    }
  })

  it('warns rather than errors when output is not JSON', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => parseEnvelope('bukan json', 'stop', 'abc123')).toThrow()
    expect(warn).toHaveBeenCalled()
    // Expected during tuning, so it must not be logged as an incident.
    expect(error).not.toHaveBeenCalled()

    warn.mockRestore()
    error.mockRestore()
  })
})

describe('generateProject', () => {
  it('returns a project that passes projectSchema', async () => {
    const outcome = await generateProject(clientReturning(validProjectJson()), PROMPT, SIGNAL)

    expect('project' in outcome).toBe(true)
    if (!('project' in outcome)) return

    // Property 2, at the service boundary.
    expect(projectSchema.safeParse(outcome.project).success).toBe(true)
  })

  it('computes counts from array length, ignoring any the model claims', async () => {
    const outcome = await generateProject(
      clientReturning(validProjectJson({ tablesCount: 999, screensCount: 999 })),
      PROMPT,
      SIGNAL,
    )

    if (!('project' in outcome)) throw new Error('expected a project')
    expect(outcome.project.tablesCount).toBe(1)
    expect(outcome.project.screensCount).toBe(1)
  })

  it('sets id, status, and prompt from the server, not the model', async () => {
    const outcome = await generateProject(
      clientReturning(validProjectJson({ id: 'hacked', status: 'live' })),
      PROMPT,
      SIGNAL,
    )

    if (!('project' in outcome)) throw new Error('expected a project')
    expect(outcome.project.id).not.toBe('hacked')
    expect(outcome.project.id).toMatch(/^p-/)
    expect(outcome.project.status).toBe('draft')
    expect(outcome.project.prompt).toBe(PROMPT)
  })

  it('returns a refusal without throwing, and does not assemble a project', async () => {
    const outcome = await generateProject(
      clientReturning('{"refusal":{"reason":"Permintaan terlalu luas."}}'),
      PROMPT,
      SIGNAL,
    )

    // M-5: the refusal is exposed as `data.refusal`, with 200 and no error.
    expect('refusal' in outcome).toBe(true)
    if (!('refusal' in outcome)) return
    expect(outcome.refusal.reason).toBe('Permintaan terlalu luas.')
  })

  it('reports usage from the completion', async () => {
    const outcome = await generateProject(
      clientReturning(validProjectJson(), { inputTokens: 42, outputTokens: 84 }),
      PROMPT,
      SIGNAL,
    )

    expect(outcome.usage).toMatchObject({ inputTokens: 42, outputTokens: 84 })
    expect(outcome.usage.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('rejects a too-short prompt before calling the provider', async () => {
    const client = clientReturning(validProjectJson())

    await expect(generateProject(client, 'kl', SIGNAL)).rejects.toBeInstanceOf(ApiErrorException)
    // Property 5: no provider call means nothing to charge for.
    expect(client.calls).toHaveLength(0)
  })
})

describe('reviseProject', () => {
  /**
   * The echo is the *tree*, not the row (the revise-message narrowing): only the four fields the
   * model can act on. Server-owned values and the interview brief stay out — the id is never
   * something the model should repeat back, and the brief is the PRD path's input, not the
   * revision path's.
   */
  it('echoes the project tree, but not server-owned fields, into the provider request', async () => {
    const client = clientReturning(validProjectJson())

    await reviseProject(client, clientProject(), 'tambah kolom alergi', SIGNAL)

    const sent = client.calls[0]?.messages[0]?.content ?? ''
    expect(sent).toContain('tambah kolom alergi')
    expect(sent).toContain('Kasir Klinik Sehat')
    for (const excluded of ['p-existing-123', '"status"', '"updatedAt"', '"prompt"']) {
      expect(sent).not.toContain(excluded)
    }
  })

  it('rejects a revision that drops a screen the instruction never mentioned', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const before = clientProject({
      screens: [
        { id: 's-kasir', name: 'Kasir', blocks: [{ id: 'b-1', kind: 'navbar', title: 'A', body: 'B' }] },
        { id: 's-laporan', name: 'Laporan', blocks: [{ id: 'b-2', kind: 'navbar', title: 'C', body: 'D' }] },
      ],
    })

    // The instruction only asks about the title; a returned tree missing Laporan is the
    // model discarding work the user still holds, so it must not reach the UI.
    await expect(
      reviseProject(clientReturning(validProjectJson()), before, 'ubah judul kasir', SIGNAL),
    ).rejects.toThrow(RevisionConflictError)

    const events = warn.mock.calls.map((c) => String(c[0]))
    expect(events.some((e) => e.includes('dropped-screens'))).toBe(true)

    warn.mockRestore()
  })
})

/**
 * M-7: "the returned block ids within that screen SHALL be preserved where the model kept
 * them, so React keys and the inspector's `selectedBlockId` do not break mid-session."
 */
describe('M-7: block id preservation on revision', () => {
  const before = {
    id: 'p-old',
    name: 'Kasir',
    slug: 'kasir',
    prompt: 'sistem kasir untuk klinik',
    tables: [],
    screens: [
      {
        id: 's-kasir',
        name: 'Kasir',
        blocks: [
          { id: 'b-nav', kind: 'navbar', title: 'Kasir', body: 'Kasir' },
          { id: 'b-stat', kind: 'stat', title: 'Total', body: '0' },
        ],
      },
    ],
  }

  const screenWith = (blocks: unknown[]) => ({
    name: 'Kasir',
    slug: 'kasir',
    tables: [],
    screens: [{ id: 's-kasir', name: 'Kasir', blocks }],
  })

  it('rejects a screen whose blocks were all renumbered', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = clientReturning(
      JSON.stringify(
        screenWith([
          { id: 'blk-1', kind: 'navbar', title: 'Kasir', body: 'Kasir' },
          { id: 'blk-2', kind: 'stat', title: 'Total', body: '0' },
        ]),
      ),
    )

    // Every id replaced would rebind each React key in the screen and strand the
    // inspector's selection, so the tree is refused rather than rendered.
    await expect(
      reviseProject(client, before, 'tambah kolom alergi', new AbortController().signal),
    ).rejects.toThrow(RevisionConflictError)

    const events = warn.mock.calls.map((c) => JSON.stringify(c))
    expect(events.some((e) => e.includes('renumbered-blocks'))).toBe(true)
    warn.mockRestore()
  })

  /** Refusing must not block a revision the user actually asked for. */
  it('allows a screen to disappear when the instruction asks for its removal', async () => {
    const client = clientReturning(
      JSON.stringify({
        name: 'Kasir',
        slug: 'kasir',
        tables: [],
        screens: [
          {
            id: 's-kasir',
            name: 'Kasir',
            blocks: [{ id: 'b-nav', kind: 'navbar', title: 'Kasir', body: 'Kasir' }],
          },
        ],
      }),
    )

    const outcome = await reviseProject(
      client,
      before,
      'hapus layar s-laporan',
      new AbortController().signal,
    )

    expect('project' in outcome).toBe(true)
  })

  it('still permits removing a single block when the rest are kept', async () => {
    const client = clientReturning(
      JSON.stringify(
        screenWith([{ id: 'b-nav', kind: 'navbar', title: 'Kasir', body: 'Kasir' }]),
      ),
    )

    const outcome = await reviseProject(client, before, 'hapus blok statistik', new AbortController().signal)

    expect('project' in outcome).toBe(true)
  })

  it('does not warn when the model kept the ids it was asked to keep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = clientReturning(
      JSON.stringify(
        screenWith([
          { id: 'b-nav', kind: 'navbar', title: 'Kasir', body: 'Kasir' },
          { id: 'b-stat', kind: 'stat', title: 'Total', body: '12' },
        ]),
      ),
    )

    await reviseProject(client, before, 'perbarui angka', new AbortController().signal)

    const events = warn.mock.calls.map((c) => JSON.stringify(c))
    expect(events.some((e) => e.includes('renumbered-blocks'))).toBe(false)
    warn.mockRestore()
  })

  /** A legitimately deleted block is not renumbering: keeping some ids is the signal. */
  it('does not warn when the instruction removed a block but kept the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = clientReturning(
      JSON.stringify(
        screenWith([{ id: 'b-nav', kind: 'navbar', title: 'Kasir', body: 'Kasir' }]),
      ),
    )

    await reviseProject(client, before, 'hapus blok statistik', new AbortController().signal)

    const events = warn.mock.calls.map((c) => JSON.stringify(c))
    expect(events.some((e) => e.includes('renumbered-blocks'))).toBe(false)
    warn.mockRestore()
  })
})

/**
 * The removal heuristic decides whether a dropped screen is a bug or the requested change, so
 * both directions are wrong in different ways: too loose deletes the user's work, too strict
 * refuses their instruction. Each case here is one that a live browser run exposed or that
 * the asymmetry predicts.
 */
describe('instructionRequestsRemoval', () => {
  it.each([
    ['hapus layar s-laporan', true],
    ['hapus layar laporan dari aplikasi', true],
    ['remove the Laporan screen', true],
    ['tolong hapus halaman stok', true],
    ['hapus layar kedua', true],
  ])('reads a real screen deletion: %s', (instruction, expected) => {
    expect(instructionRequestsRemoval(instruction)).toBe(expected)
  })

  it.each([
    // Says "hide", not "delete" — was treated as a deletion before a live run caught it.
    ['hilangkan layar', false],
    // Negated: the user wants the screen kept.
    ['jangan hapus layar s-laporan', false],
    ['tidak perlu hapus layar pasien', false],
    ['do not delete the Laporan screen', false],
    // A deletion that is not about a screen must not license losing one.
    ['hapus kolom alergi dari tabel', false],
    ['hapus teks di navbar', false],
    // Nothing about removal at all.
    ['ubah judul jadi Kasir Baru', false],
  ])('refuses to read a screen deletion: %s', (instruction, expected) => {
    expect(instructionRequestsRemoval(instruction)).toBe(expected)
  })
})

/**
 * M-9: a revision must not discard the interview's brief.
 *
 * A brief is user-approved content — several provider calls and a human's answers produced it.
 * `assembleProject` builds a fresh candidate from the model's envelope, which carries no brief, so
 * without explicit preservation every revision would silently empty the PRD panel the first time
 * the user nudged a screen.
 */
describe('reviseProject — brief preservation (M-9)', () => {
  const withBrief = () => clientProject({ brief: clientBrief() })

  it('carries the brief from the incoming project onto the result', async () => {
    const result = await reviseProject(
      clientReturning(validProjectJson()),
      withBrief(),
      'tambah kolom alergi',
      SIGNAL,
    )

    expect('project' in result).toBe(true)
    if (!('project' in result)) return
    expect(result.project.brief?.prd.summary).toContain('kasir')
    expect(result.project.brief?.mermaid).toContain('flowchart TD')
  })

  it('preserves the brief through a JSON round-trip of the project', async () => {
    const result = await reviseProject(
      clientReturning(validProjectJson()),
      JSON.parse(JSON.stringify(withBrief())),
      'tambah kolom alergi',
      SIGNAL,
    )

    if (!('project' in result)) return expect.unreachable('expected a project')
    expect(result.project.brief?.prd.businessRules).toEqual(['Stok tidak boleh negatif'])
  })

  it('leaves brief undefined when the project had none', async () => {
    const result = await reviseProject(
      clientReturning(validProjectJson()),
      clientProject(),
      'tambah kolom alergi',
      SIGNAL,
    )

    if (!('project' in result)) return expect.unreachable('expected a project')
    expect(result.project.brief).toBeUndefined()
  })

  it('treats an explicit null brief as absent rather than crashing', async () => {
    const result = await reviseProject(
      clientReturning(validProjectJson()),
      clientProject({ brief: null }),
      'tambah kolom alergi',
      SIGNAL,
    )

    if (!('project' in result)) return expect.unreachable('expected a project')
    expect(result.project.brief).toBeUndefined()
  })

  /**
   * The result is re-validated by `assembleProject`, so a malformed brief cannot be smuggled
   * through a revision — it is refused rather than stored.
   */
  it('refuses a malformed brief rather than storing it', async () => {
    const broken = clientProject({ brief: { prd: { summary: 'x' }, mermaid: 'not a diagram' } })

    await expect(
      reviseProject(clientReturning(validProjectJson()), broken, 'tambah kolom', SIGNAL),
    ).rejects.toThrow(ContractError)
  })

  /**
   * The brief is carried through the *result*, not sent to the provider.
   *
   * It used to reach `/revise` incidentally, because `buildReviseMessage` serialized the whole
   * project and `projectSchema` keeps `brief`. The projection now narrows to the tree, so a
   * revision sends what it edits and nothing else — the brief is `/interview`'s input, and the
   * tree it describes is already in the message.
   */
  it('keeps the brief out of the revise provider message', async () => {
    const client = clientReturning(validProjectJson())
    await reviseProject(client, withBrief(), 'tambah kolom alergi', SIGNAL)

    const sent = client.calls[0]?.messages[0]?.content ?? ''
    expect(sent).toContain('tambah kolom alergi')
    // The tree is still echoed — this is a narrowing, not an emptying.
    expect(sent).toContain('Kasir Klinik Sehat')
    expect(sent).not.toContain('Stok tidak boleh negatif')
    expect(sent).not.toContain('sistem kasir untuk klinik')
  })

  it('keeps the project id while replacing the brief-carrying tree', async () => {
    const result = await reviseProject(
      clientReturning(validProjectJson()),
      withBrief(),
      'tambah kolom alergi',
      SIGNAL,
    )

    if (!('project' in result)) return expect.unreachable('expected a project')
    expect(result.project.id).toBe('p-existing-123')
  })

  it('produces a project that still passes projectSchema with the brief attached', async () => {
    const result = await reviseProject(
      clientReturning(validProjectJson()),
      withBrief(),
      'tambah kolom alergi',
      SIGNAL,
    )

    if (!('project' in result)) return expect.unreachable('expected a project')
    expect(projectSchema.safeParse(result.project).success).toBe(true)
  })
})

/**
 * The PRD → schema bridge (M-10).
 *
 * These test the *wiring*, not the prompt: `buildBriefGenerationMessage` has its own suite in
 * `interview-prompt.test.ts`. What is proven here is that a brief reaches that function, that a
 * brief-less call is byte-identical to the pre-bridge behaviour, and that the brief and
 * transcript survive assembly — the last of which is the E2E finding this bridge closes.
 */
describe('generateProject with a brief (M-10)', () => {
  const brief = () => interviewBriefSchema.parse(clientBrief())

  it('drives the provider from the PRD, not from the bare prompt', async () => {
    const client = clientReturning(validProjectJson())

    await generateProject(client, PROMPT, SIGNAL, { brief: brief() })

    const sent = client.calls[0]?.messages[0]?.content ?? ''
    // The serialization names the interview's decisions. A prompt-only call would not.
    expect(sent).toContain('Ringkasan:')
    expect(sent).toContain('Aktor:')
    expect(sent).toContain('Layar yang dibutuhkan:')
    expect(sent).toContain('Kasir')
    // The out-of-scope prohibition is the part that stops an excluded feature appearing.
    expect(sent).toContain('JANGAN bangun')
    expect(sent).toContain('Laporan pajak')
  })

  it('sends the plain generate message when no brief is supplied', async () => {
    const client = clientReturning(validProjectJson())

    await generateProject(client, PROMPT, SIGNAL)

    const sent = client.calls[0]?.messages[0]?.content ?? ''
    // The old path in one assertion: the idea, fenced, and none of the brief-only headings.
    expect(sent).toContain('<deskripsi>')
    expect(sent).toContain(PROMPT)
    expect(sent).not.toContain('Ringkasan:')
    expect(sent).not.toContain('JANGAN bangun')
  })

  it('keeps the brief on the assembled project', async () => {
    const supplied = brief()
    const outcome = await generateProject(clientReturning(validProjectJson()), PROMPT, SIGNAL, {
      brief: supplied,
    })

    if (!('project' in outcome)) throw new Error('expected a project')
    // Without this the write that adds a schema would delete the PRD that produced it.
    expect(outcome.project.brief).toEqual(supplied)
  })

  /**
   * The regression this suite was missing.
   *
   * A project can hold a complete PRD while its `prompt` field is empty — the interview stores
   * the idea on the transcript, and a project assembled another way may have no prompt at all.
   * The minimum-length check used to run unconditionally, so these requests were refused with
   * `PROMPT_TOO_SHORT` before the brief was ever read: the user was told to write a longer
   * description when the description was already a finished PRD. The empty string is the exact
   * value the editor sends once it stops falling back to the project name.
   */
  it('accepts an empty prompt when a brief supplies the substance', async () => {
    const client = clientReturning(validProjectJson())

    const outcome = await generateProject(client, '', SIGNAL, { brief: brief() })

    expect('project' in outcome).toBe(true)
    // The PRD still drives the call; the empty aside does not replace it.
    const sent = client.calls[0]?.messages[0]?.content ?? ''
    expect(sent).toContain('Ringkasan:')
  })

  /** Whitespace is the same case as empty after trimming, and must not slip through either. */
  it('accepts a whitespace-only prompt when a brief is supplied', async () => {
    const client = clientReturning(validProjectJson())

    const outcome = await generateProject(client, '   \n  ', SIGNAL, { brief: brief() })

    expect('project' in outcome).toBe(true)
  })

  /**
   * A prompt shorter than the minimum but not empty — "Cukur Rapi" and similar. This is the
   * value the old client fallback chain could produce from a project name, and the one that
   * produced the reported failure.
   */
  it('accepts a brief with a prompt below the minimum length', async () => {
    const client = clientReturning(validProjectJson())

    const outcome = await generateProject(client, 'Cukur Rapi', SIGNAL, { brief: brief() })

    expect('project' in outcome).toBe(true)
  })

  /**
   * The maximum still applies with a brief, because `prompt` enlarges the request body. It
   * truncates rather than throwing: the brief carries the substance, and failing the call over
   * an over-long aside would be the same defect in a different shape.
   *
   * The bound that matters is `projectSchema`'s, not the prompt validator's: `assembleProject`
   * re-validates the finished project, so truncating to the looser prompt bound would produce a
   * project rejected *after* the provider had been paid for.
   */
  it('truncates an over-long prompt instead of refusing a brief-backed call', async () => {
    const client = clientReturning(validProjectJson())
    const long = 'a'.repeat(LIMITS.maxBodyLength + 500)

    const outcome = await generateProject(client, long, SIGNAL, { brief: brief() })

    if (!('project' in outcome)) throw new Error('expected a project')
    // Survives the schema check, which is the property truncation exists to protect.
    expect(outcome.project.prompt).toHaveLength(LIMITS.maxBodyLength)
  })

  /**
   * The guard that must not regress: without a brief the prompt *is* the input, and a prompt
   * too short to derive a schema from must still be refused before a call is spent.
   */
  it('still refuses a short prompt when there is no brief', async () => {
    const client = clientReturning(validProjectJson())

    await expect(generateProject(client, 'kl', SIGNAL)).rejects.toBeInstanceOf(ApiErrorException)
    expect(client.calls).toHaveLength(0)
  })

  it('still refuses an empty prompt when there is no brief', async () => {
    const client = clientReturning(validProjectJson())

    await expect(generateProject(client, '', SIGNAL)).rejects.toBeInstanceOf(ApiErrorException)
    expect(client.calls).toHaveLength(0)
  })

  it('keeps the interview transcript on the assembled project', async () => {
    const interview = {
      idea: PROMPT,
      turns: [{ question: 'Siapa penggunanya?', answer: 'Petugas kasir' }],
      questions: [],
      revisions: 0,
      failedCalls: 0,
    }
    const outcome = await generateProject(clientReturning(validProjectJson()), PROMPT, SIGNAL, {
      interview,
    })

    if (!('project' in outcome)) throw new Error('expected a project')
    expect(outcome.project.interview).toEqual(interview)
  })

  it('uses the supplied projectId so the schema lands on the project that holds the brief', async () => {
    const outcome = await generateProject(clientReturning(validProjectJson()), PROMPT, SIGNAL, {
      projectId: 'p-brief-owner',
    })

    if (!('project' in outcome)) throw new Error('expected a project')
    expect(outcome.project.id).toBe('p-brief-owner')
  })

  it('still mints a fresh id when none is supplied', async () => {
    const outcome = await generateProject(clientReturning(validProjectJson()), PROMPT, SIGNAL)

    if (!('project' in outcome)) throw new Error('expected a project')
    expect(outcome.project.id).toMatch(/^p-/)
    expect(outcome.project.id).not.toBe('p-brief-owner')
  })

  /**
   * This test previously asserted the opposite, and it was wrong: "brief or not" held the
   * accompanying prompt to a minimum that only makes sense when the prompt is the input. A
   * project with a finished PRD and a two-character idea is a perfectly good request, and
   * refusing it was the reported bug. The bound belongs to the brief-less path, which the
   * `generateProject without a brief` suite covers.
   */
  it('does not refuse a short prompt when a brief supplies the substance', async () => {
    const client = clientReturning(validProjectJson())

    const outcome = await generateProject(client, '  x  ', SIGNAL, { brief: brief() })

    expect('project' in outcome).toBe(true)
    expect(client.calls).toHaveLength(1)
  })

  it('produces a project that still passes projectSchema with a brief attached', async () => {
    const outcome = await generateProject(clientReturning(validProjectJson()), PROMPT, SIGNAL, {
      brief: brief(),
      interview: { idea: PROMPT, turns: [], questions: [], revisions: 0, failedCalls: 0 },
    })

    if (!('project' in outcome)) throw new Error('expected a project')
    expect(projectSchema.safeParse(outcome.project).success).toBe(true)
  })
})
