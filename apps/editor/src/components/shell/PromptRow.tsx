import { useState } from 'react'
import { useBuilder } from '../../store/useBuilder'
import { ActionButton } from '../ui/Button'
import { IconSliders, IconWand } from '../ui/Icons'

export function PromptRow() {
  const project = useBuilder((s) => s.activeProject())
  const generation = useBuilder((s) => s.generation)
  const stagedGeneration = useBuilder((s) => s.stagedGeneration)
  const revision = useBuilder((s) => s.revision)
  const runGeneration = useBuilder((s) => s.runGeneration)
  const runGenerationFromBrief = useBuilder((s) => s.runGenerationFromBrief)
  const runRevision = useBuilder((s) => s.runRevision)
  const resumeStagedGeneration = useBuilder((s) => s.resumeStagedGeneration)
  const stopStagedGeneration = useBuilder((s) => s.stopStagedGeneration)
  const toggleInspect = useBuilder((s) => s.toggleInspect)
  const [text, setText] = useState('')

  // This row revises the active project, so it needs one. With none, `App` shows the empty
  // state, whose own prompt box covers the first project instead.
  if (project === undefined) return null

  const stagedRunning = stagedGeneration.state === 'running'
  const stagedFailed = stagedGeneration.state === 'failed'
  const busy = generation.state === 'running' || stagedRunning || revision.state === 'running'

  /**
   * Only offer PRD-driven generation when there is a PRD to drive it. A button that appears
   * before the interview is finalised would be a button that fails when pressed — the bridge
   * has nothing to read until `brief` exists.
   */
  const hasBrief = project.brief !== undefined

  return (
    <section className="shrink-0 border-b border-rule bg-ground px-5 py-3.5" aria-label="Prompt">
      <div className="flex items-start gap-2.5">
        <div className="min-w-0 flex-1">
          <label htmlFor="prompt" className="sr-only">
            Deskripsikan aplikasi atau perubahan
          </label>
          <textarea
            id="prompt"
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={busy}
            placeholder={project.prompt}
            className="w-full resize-none rounded-md border border-rule-strong bg-ground px-3 py-2.5 text-body leading-5 text-ink-body placeholder:text-ink-meta focus:border-action focus:outline-none disabled:bg-ground-sunken disabled:text-ink-meta"
          />
        </div>
        <div className="mt-0.5 flex shrink-0 flex-col gap-1.5">
          {/* Three operations, three buttons. Generating from a PRD completes *this* project;
              generating from a prompt creates a new one; revising edits the tree. They must not
              share a button — the first two differ in whether work already exists. */}
          {hasBrief && (
            <ActionButton
              variant="primary"
              onClick={() => void runGenerationFromBrief()}
              disabled={busy}
              icon={<IconWand className="h-3.5 w-3.5" />}
              title="Susun tabel dan layar dari PRD proyek ini"
            >
              {generation.state === 'running' ? 'Memproses…' : 'Generate dari PRD'}
            </ActionButton>
          )}
          <ActionButton
            variant={hasBrief ? 'secondary' : 'primary'}
            // `void`: the action handles its own failures and reports them as toasts, so
            // there is no rejection left to await. Marked explicitly rather than left as a
            // floating promise, which would read as a forgotten await.
            onClick={() => void runGeneration(text || project.prompt)}
            disabled={busy}
            icon={<IconWand className="h-3.5 w-3.5" />}
            title="Buat proyek baru dari deskripsi ini"
          >
            {generation.state === 'running' ? 'Memproses…' : 'Generate PRD & UI'}
          </ActionButton>
          <ActionButton
            variant="secondary"
            onClick={() => void runRevision(text)}
            disabled={busy || !text.trim()}
            title={
              text.trim()
                ? 'Terapkan perubahan ini ke proyek yang sedang dibuka'
                : 'Tulis dulu perubahan yang diinginkan di kolom prompt'
            }
          >
            {revision.state === 'running' ? 'Menerapkan…' : 'Revisi lewat prompt'}
          </ActionButton>
        </div>
      </div>

      {stagedRunning && (
        <div className="mt-2.5 flex items-center justify-between gap-3 rounded-md border border-rule bg-ground-sunken px-3 py-2">
          <span className="min-w-0 flex-1 text-meta leading-5 text-ink-body">
            {stagedGeneration.message || 'Membangun aplikasi…'}
            <span className="ml-1 text-ink-meta">Editing dikunci sampai selesai.</span>
          </span>
          <ActionButton
            variant="ghost"
            size="sm"
            onClick={stopStagedGeneration}
            title="Hentikan pembangunan; tahap yang sudah selesai tetap tersimpan"
          >
            Hentikan
          </ActionButton>
        </div>
      )}

      {stagedFailed && stagedGeneration.started && (
        <div className="mt-2.5 flex items-center justify-between gap-3 rounded-md border border-rule bg-ground-sunken px-3 py-2">
          <span className="min-w-0 flex-1 text-meta leading-5 text-warn-ink">
            {stagedGeneration.message || 'Pembangunan terhenti.'}
          </span>
          <ActionButton
            variant="secondary"
            size="sm"
            onClick={() => void resumeStagedGeneration()}
            disabled={busy}
            title="Lanjutkan dari tahap yang tersisa"
          >
            Lanjutkan
          </ActionButton>
        </div>
      )}

      <p className="mt-2 text-meta leading-5 text-ink-meta">
        Mengubah teks, warna, dan susunan langsung di pratinjau{' '}
        <button
          onClick={() => toggleInspect(true)}
          disabled={stagedRunning}
          className="press inline-flex items-center gap-1 font-medium text-ok-ink underline decoration-ok-ink/40 underline-offset-2 hover:decoration-ok-ink disabled:text-ink-meta disabled:no-underline disabled:opacity-45"
        >
          <IconSliders className="h-3 w-3" />
          lewat panel kanan
        </button>
        . Generate dari PRD mengisi proyek ini; Generate PRD &amp; UI membuat proyek baru; revisi
        mengubah proyek yang sedang dibuka.
      </p>
    </section>
  )
}
