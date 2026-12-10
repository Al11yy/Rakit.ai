// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useBuilder } from '../../store/useBuilder'
import { SEED_PROJECTS } from '../../lib/seed'
import { PromptRow } from './PromptRow'

/**
 * The button gating for the PRD → schema bridge (M-10).
 *
 * The action itself is covered in `useBuilder.test.ts`; what is proven here is the rule the UI
 * owns — PRD-driven generation is offered **only** when a brief exists. A button that shows up
 * before the interview is finalised is a button that fails when pressed, and that is a UI
 * decision no store test can catch.
 */

const BRIEF = {
  prd: {
    summary: 'Kasir untuk klinik kecil.',
    actors: [],
    userFlow: [],
    entities: [],
    businessRules: [],
    screens: [],
    outOfScope: [],
    assumptions: [],
  },
  mermaid: 'flowchart TD\nA[Buka] --> B[Bayar]',
}

const buttonsText = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '')

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

/** Render with a single active project, given or stripped of its brief. */
const renderWith = (brief: typeof BRIEF | undefined) => {
  const project = { ...SEED_PROJECTS[0], brief }
  act(() => {
    useBuilder.setState({ projects: [project], activeId: project.id })
    root.render(<PromptRow />)
  })
  return project
}

describe('PromptRow with a PRD', () => {
  it('offers "Generate dari PRD" when the project has a brief', () => {
    renderWith(BRIEF)

    expect(buttonsText(container)).toContain('Generate dari PRD')
  })

  it('keeps the plain-prompt generate button alongside it', () => {
    renderWith(BRIEF)

    // Requirement: the prompt path must remain available, not be replaced by the bridge.
    expect(buttonsText(container)).toContain('Generate PRD & UI')
  })

  it('keeps the revise button', () => {
    renderWith(BRIEF)

    expect(buttonsText(container)).toContain('Revisi lewat prompt')
  })
})

describe('PromptRow without a PRD', () => {
  it('does not offer "Generate dari PRD" when there is no brief', () => {
    renderWith(undefined)

    // Nothing to read: offering this would be offering a failure.
    expect(buttonsText(container)).not.toContain('Generate dari PRD')
  })

  it('still offers the plain-prompt generate button', () => {
    renderWith(undefined)

    expect(buttonsText(container)).toContain('Generate PRD & UI')
  })
})
