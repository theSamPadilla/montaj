/// <reference types="vite/client" />
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import type { Project } from '../types'
import type { Captions, CaptionSegment } from '../schema'
import type { PlaybackClock } from './playback-clock'
import CaptionListPanel, { type CaptionListPanelProps, nextEditFocus } from './CaptionListPanel'
import { formatTime } from './timeline/utils'
import src from './CaptionListPanel.tsx?raw'

// The panel's active sub-tab (Format / Styles / Captions) is plain component
// state, not persisted — every mount defaults to 'captions', the list itself.
// No localStorage seeding needed; the suites below render on that tab by
// default. The dedicated 'tabs' suite at the bottom covers switching between
// tabs within a session.
afterEach(() => cleanup())

// jsdom doesn't implement scrollIntoView; the editFocusId effect calls it.
Element.prototype.scrollIntoView = vi.fn()

function makeProject(style: Captions['style'], segments: CaptionSegment[], extra: Partial<Captions> = {}): Project {
  return { id: 'p1', captions: { style, segments, ...extra } } as unknown as Project
}

function makeClock(playheadTime = 0): PlaybackClock {
  return { get: () => playheadTime, set: vi.fn(), subscribe: () => () => {} }
}

const THREE_SEGS: CaptionSegment[] = [
  { id: 'cap-0', text: 'hello world', start: 0, end: 2 },
  { id: 'cap-1', text: 'goodbye now', start: 2, end: 4 },
  { id: 'cap-2', text: 'the end', start: 4, end: 6 },
]

// Two lanes (SP5-captions Phase 5's `groupCaptionLanes` grouping). Lane 0
// ("Row 1") is nearest the video; lane 1 ("Row 2") sits above it. Named
// alpha/beta per lane so a search query can target exactly one row's segment
// without also matching the other row's.
const TWO_LANE_SEGS: CaptionSegment[] = [
  { id: 'r1-a', text: 'lower caption alpha', start: 0, end: 2, lane: 0 },
  { id: 'r2-a', text: 'upper caption alpha', start: 0, end: 2, lane: 1 },
  { id: 'r1-b', text: 'lower caption beta', start: 2, end: 4, lane: 0 },
  { id: 'r2-b', text: 'upper caption beta', start: 2, end: 4, lane: 1 },
]

function renderPanel(opts: {
  style?: Captions['style']
  segments?: CaptionSegment[]
  extra?: Partial<Captions>
  currentTime?: number
  selectedIds?: string[]
  fps?: number
  editFocusId?: CaptionListPanelProps['editFocusId']
  withRegenerate?: boolean
  /** What `clock.get()` returns: where the playhead is. */
  playheadTime?: number
  /** Set (true or false) → the host wires "Apply to all": the checkbox shows
   *  with this value. Left undefined → not passed, as for a host that has not
   *  wired it (off). */
  applyToAll?: boolean
} = {}) {
  const {
    style = 'karaoke',
    segments = THREE_SEGS,
    extra = {},
    currentTime = 0,
    selectedIds = [],
    fps = 30,
    editFocusId = null,
    withRegenerate = true,
    playheadTime = 0,
    applyToAll,
  } = opts

  const project = makeProject(style, segments, extra)
  const clock = makeClock(playheadTime)
  const onSelectCaption = vi.fn()
  const onCaptionSegmentChange = vi.fn()
  const onCaptionEdit = vi.fn()
  const onProjectChange = vi.fn()
  const onCaptionSegmentDelete = vi.fn()
  const onRegenerateCaptions = withRegenerate ? vi.fn() : undefined
  const onApplyToAllChange = vi.fn()
  const applyToAllProps = applyToAll === undefined
    ? {}
    : { applyToAll, onApplyToAllChange }

  const view = render(
    <CaptionListPanel
      captionTrack={project.captions}
      project={project}
      currentTime={currentTime}
      selectedIds={selectedIds}
      onSelectCaption={onSelectCaption}
      onCaptionSegmentChange={onCaptionSegmentChange}
      onCaptionEdit={onCaptionEdit}
      onProjectChange={onProjectChange}
      onCaptionSegmentDelete={onCaptionSegmentDelete}
      onRegenerateCaptions={onRegenerateCaptions}
      fps={fps}
      clock={clock}
      editFocusId={editFocusId}
      {...applyToAllProps}
    />,
  )

  return {
    ...view,
    onApplyToAllChange,
    project,
    clock,
    onSelectCaption,
    onCaptionSegmentChange,
    onCaptionEdit,
    onProjectChange,
    onCaptionSegmentDelete,
    onRegenerateCaptions,
  }
}

describe('CaptionListPanel list', () => {
  it('renders every segment, numbered', () => {
    renderPanel()
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]).getByText('1')).toBeTruthy()
    expect(within(rows[1]).getByText('2')).toBeTruthy()
    expect(within(rows[2]).getByText('3')).toBeTruthy()
    expect(screen.getByText('hello world')).toBeTruthy()
    expect(screen.getByText('goodbye now')).toBeTruthy()
    expect(screen.getByText('the end')).toBeTruthy()
  })

  // R3: the retired TranscriptPanel/TranscriptModal both showed each segment's
  // start time — restored alongside the index badge (not instead of it) since
  // an index gives ordinal position while a timestamp gives where in the video
  // the line actually lands, which is what you navigate by.
  it('renders every segment\'s start timestamp alongside its index', () => {
    renderPanel()
    const rows = screen.getAllByRole('listitem')
    expect(within(rows[0]).getByText(formatTime(THREE_SEGS[0].start))).toBeTruthy()
    expect(within(rows[1]).getByText(formatTime(THREE_SEGS[1].start))).toBeTruthy()
    expect(within(rows[2]).getByText(formatTime(THREE_SEGS[2].start))).toBeTruthy()
  })

  // Regression guard, source-level rather than rendered: Tailwind cannot
  // generate a rule for an opacity modifier on an arbitrary var() color
  // (`text-[var(--editor-text)]/40`) — the class is a silent no-op, so the
  // element inherits whatever color its ancestor has instead. That shipped
  // invisibly on these exact two spans (index number + start timestamp):
  // measured in a real browser at rgb(17,24,39) text on an rgb(17,24,39) row,
  // a 1.00:1 contrast ratio, across all 39 rows of a real caption list. jsdom
  // doesn't evaluate Tailwind, so `getByText(...)` above passes either way —
  // only a source-text check on the actual class string catches it.
  //
  // Scoped to just these two spans, not "no `/<number>` modifier anywhere in
  // the file": the other `text-[var(--editor-text)]/N` uses elsewhere in this
  // component (toolbar, buttons, search, empty states) were the same no-op at
  // the time this guard was written. They're since converted to the
  // equivalent `color-mix(in_srgb,var(--editor-text)_N%,transparent)` form
  // package-wide (see the CHANGELOG), which a repo-wide grep test now
  // enforces — this test stays narrow because it predates that fix and these
  // two spans specifically were fixed with a plain `opacity-N` utility
  // instead, not `color-mix`.
  it('the row index and timestamp spans do not use a no-op opacity-modifier color class', () => {
    const indexSpan = src.match(/<span className="[^"]*">\{index \+ 1\}<\/span>/)?.[0] ?? ''
    const timestampSpan = src.match(/<span className="[^"]*">\{formatTime\(seg\.start\)\}<\/span>/)?.[0] ?? ''
    expect(indexSpan).toBeTruthy()
    expect(timestampSpan).toBeTruthy()
    expect(indexSpan).not.toMatch(/text-\[var\(--editor-text\)\]\/\d+/)
    expect(timestampSpan).not.toMatch(/text-\[var\(--editor-text\)\]\/\d+/)
  })

  it('with no captionTrack but a regenerate capability, offers only Generate captions + the empty message — no style controls, no search, no count', () => {
    const project = { id: 'p1' } as unknown as Project
    const clock = makeClock()
    render(
      <CaptionListPanel
        captionTrack={undefined}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={vi.fn()}
        onRegenerateCaptions={vi.fn()}
        fps={30}
        clock={clock}
      />,
    )
    // No captions yet, so the trigger is the empty state's primary
    // "Generate captions" button, not the header's "Regenerate captions".
    expect(screen.getByText('Generate captions')).toBeTruthy()
    expect(screen.getByText(/generated from/i)).toBeTruthy()
    expect(screen.queryByLabelText('Caption style controls')).toBeNull()
    expect(screen.queryByLabelText('Search captions')).toBeNull()
    expect(screen.queryByText('Remove all')).toBeNull()
  })

  it('renders nothing at all when there are no captions and no way to generate them', () => {
    const project = { id: 'p1' } as unknown as Project
    const clock = makeClock()
    const { container } = render(
      <CaptionListPanel
        captionTrack={undefined}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={vi.fn()}
        fps={30}
        clock={clock}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('search filters the list by segment text, case-insensitively', () => {
    renderPanel()
    const search = screen.getByLabelText('Search captions')
    fireEvent.change(search, { target: { value: 'GOODBYE' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('goodbye now')).toBeTruthy()
    expect(screen.queryByText('hello world')).toBeNull()
  })

  it('search preserves each row\'s true position number even when filtered', () => {
    renderPanel()
    fireEvent.change(screen.getByLabelText('Search captions'), { target: { value: 'the end' } })
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByText('3')).toBeTruthy()
  })

  it('the selected row reflects selectedIds', () => {
    renderPanel({ selectedIds: ['cap-1'] })
    const rows = screen.getAllByRole('listitem')
    // `aria-current`, not `aria-selected` — the row is `role="listitem"`, not
    // `option`, since each one contains a contenteditable and a delete
    // button and ARIA forbids interactive descendants inside `option`.
    // Unselected rows omit the attribute entirely rather than carrying
    // `aria-current="false"`.
    expect(rows[0].getAttribute('aria-current')).toBeNull()
    expect(rows[1].getAttribute('aria-current')).toBe('true')
    expect(rows[2].getAttribute('aria-current')).toBeNull()
  })

  it('has no add button anywhere — captions come from transcription only', () => {
    renderPanel()
    expect(screen.queryByRole('button', { name: /^add$/i })).toBeNull()
    expect(screen.queryByLabelText(/add caption/i)).toBeNull()
  })
})

describe('CaptionListPanel row interactions', () => {
  it('a row click selects the segment and seeks to start + 0.5/fps (half-frame nudge past the frame-snap boundary)', () => {
    const { clock, onSelectCaption } = renderPanel({ fps: 30 })
    fireEvent.click(screen.getByText('goodbye now'))
    expect(onSelectCaption).toHaveBeenCalledWith('cap-1')
    expect(clock.set).toHaveBeenCalledWith(2 + 0.5 / 30)
  })

  // cap-1 spans 2s–4s. The jump exists so the preview shows the caption; when
  // it is already on screen the jump only loses the operator's place.
  it('a row click keeps the playhead when it is already inside the caption', () => {
    const { clock, onSelectCaption } = renderPanel({ fps: 30, playheadTime: 3 })
    fireEvent.click(screen.getByText('goodbye now'))
    expect(onSelectCaption).toHaveBeenCalledWith('cap-1')
    expect(clock.set).not.toHaveBeenCalled()
  })

  it('a row click still seeks half a frame in when the playhead is outside the caption', () => {
    const { clock, onSelectCaption } = renderPanel({ fps: 30, playheadTime: 5 })
    fireEvent.click(screen.getByText('goodbye now'))
    expect(onSelectCaption).toHaveBeenCalledWith('cap-1')
    expect(clock.set).toHaveBeenCalledWith(2 + 0.5 / 30)
  })

  it('a row click seeks when the playhead sits exactly at the caption end, where it is not on screen', () => {
    const { clock } = renderPanel({ fps: 30, playheadTime: 4 })
    fireEvent.click(screen.getByText('goodbye now'))
    expect(clock.set).toHaveBeenCalledWith(2 + 0.5 / 30)
  })

  it('a text edit fires onCaptionSegmentChange(id, { text }) and nothing else', () => {
    const { onCaptionSegmentChange, onCaptionEdit, onProjectChange } = renderPanel()
    const span = screen.getByText('hello world')
    span.textContent = 'hello universe'
    fireEvent.blur(span)
    expect(onCaptionSegmentChange).toHaveBeenCalledTimes(1)
    expect(onCaptionSegmentChange).toHaveBeenCalledWith('cap-0', { text: 'hello universe' })
    expect(onCaptionEdit).not.toHaveBeenCalled()
    expect(onProjectChange).not.toHaveBeenCalled()
  })

  it('a trash click fires the whole-track delete channel with the segment id, and does not also select/seek', () => {
    const { onCaptionSegmentDelete, onSelectCaption, clock } = renderPanel()
    const rows = screen.getAllByRole('listitem')
    fireEvent.click(within(rows[1]).getByLabelText('Delete caption'))
    expect(onCaptionSegmentDelete).toHaveBeenCalledTimes(1)
    expect(onCaptionSegmentDelete).toHaveBeenCalledWith('cap-1')
    expect(onSelectCaption).not.toHaveBeenCalled()
    expect(clock.set).not.toHaveBeenCalled()
  })
})

describe('CaptionListPanel relocated style controls', () => {
  // The style controls used to hide behind a collapse toggle, then behind a
  // single "Style" tab; they now split across two tabs — "Format" (the fine
  // controls: size, colors, font, Bold, case, alignment, spacing) and
  // "Styles" (the gallery of live style previews, see CaptionStyleGallery.tsx
  // / .test.tsx). Selecting a tab is what makes its controls visible — the
  // panel mounts on 'captions' by default, so each helper's click actually
  // flips tabs here.
  function expandFormat() {
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
  }
  function expandStyles() {
    fireEvent.click(screen.getByRole('button', { name: 'Styles' }))
  }

  // Was: click a style preset CHIP on the old single "Style" tab. The chip
  // row is retired (CaptionStyleGallery replaces it); this proves the PANEL
  // wires the gallery's click-to-commit through onCaptionEdit exactly as the
  // chip row did — the gallery's own test file covers the gallery in
  // isolation, this is the integration seam between the two.
  it('a style gallery card click commits via onCaptionEdit, writing captions.style', () => {
    const { onCaptionEdit } = renderPanel({ style: 'pop' })
    expandStyles()
    fireEvent.click(screen.getByRole('button', { name: 'Subtitle' }))
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    expect(onCaptionEdit.mock.calls[0][0].captions.style).toBe('subtitle')
  })

  it('fontsize previews live on change and commits once on blur — exactly one channel per gesture', () => {
    // Was a `type="range"` slider (commit on pointer-up/key-up); now the
    // shared NumberField box, whose commit gesture is blur/Enter instead —
    // see NumberField's own doc comment for why.
    const { onProjectChange, onCaptionEdit } = renderPanel()
    expandFormat()
    // Two controls now share this name (the shared Slider + the NumberField box);
    // target the box (spinbutton) — this test types/commits an exact value.
    const field = screen.getByRole('spinbutton', { name: 'Caption font size' })

    fireEvent.change(field, { target: { value: '60' } })
    expect(onProjectChange).toHaveBeenCalledTimes(1)
    expect(onProjectChange.mock.calls[0][0].captions.fontsize).toBe(60)
    expect(onCaptionEdit).not.toHaveBeenCalled()

    fireEvent.blur(field)
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    expect(onCaptionEdit.mock.calls[0][0].captions.fontsize).toBe(60)
    // The commit did not also fire another live preview.
    expect(onProjectChange).toHaveBeenCalledTimes(1)
  })

  // NumberField never clamps a TYPED value against its own min/max (those are
  // a native spinner hint only) — the call site is what enforces the ceiling,
  // via `clampToRange`. 400 is CAPTION_FONT_SIZE_MAX, the widened ceiling this
  // feature's changelog entry advertises; this is the only test proving the
  // call-site clamp actually catches a value typed past it.
  it('font size starts at the style default when the track has none (accent: 168)', () => {
    renderPanel({ style: 'accent' })
    expandFormat()
    expect(screen.getByRole('spinbutton', { name: 'Caption font size' })).toHaveValue(168)
  })

  // §230: the `plate` style's plate opacity, a percent in the panel and 0 to 1 on the track.
  describe('plate opacity (the plate style)', () => {
    it('is offered for plate only, and starts at the template default (60)', () => {
      renderPanel({ style: 'plate' })
      expandFormat()
      expect(screen.getByRole('spinbutton', { name: 'Caption plate opacity' })).toHaveValue(60)
    })

    it('is not offered for the other styles', () => {
      renderPanel({ style: 'subtitle' })
      expandFormat()
      expect(screen.queryByRole('spinbutton', { name: 'Caption plate opacity' })).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Caption plate color')).not.toBeInTheDocument()
    })

    it('typed 35 commits plateOpacity 0.35 on the track; past 100 clamps to 1', () => {
      const { onCaptionEdit } = renderPanel({ style: 'plate' })
      expandFormat()
      const field = screen.getByRole('spinbutton', { name: 'Caption plate opacity' })
      fireEvent.change(field, { target: { value: '35' } })
      fireEvent.blur(field, { target: { value: '35' } })
      expect(onCaptionEdit.mock.calls.at(-1)![0].captions.plateOpacity).toBe(0.35)
      fireEvent.change(field, { target: { value: '250' } })
      fireEvent.blur(field, { target: { value: '250' } })
      expect(onCaptionEdit.mock.calls.at(-1)![0].captions.plateOpacity).toBe(1)
    })

    it('reads the track\'s own opacity', () => {
      renderPanel({ style: 'plate', extra: { plateOpacity: 0.25 } })
      expandFormat()
      expect(screen.getByRole('spinbutton', { name: 'Caption plate opacity' })).toHaveValue(25)
    })
  })

  it('fontsize typed past the ceiling clamps to 400 on commit', () => {
    const { onCaptionEdit } = renderPanel()
    expandFormat()
    // Two controls now share this name (the shared Slider + the NumberField box);
    // target the box (spinbutton) — this test types/commits an exact value.
    const field = screen.getByRole('spinbutton', { name: 'Caption font size' })

    fireEvent.change(field, { target: { value: '500' } })
    fireEvent.blur(field)

    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    expect(onCaptionEdit.mock.calls[0][0].captions.fontsize).toBe(400)
  })

  it('base text color previews live via onProjectChange and commits via onCaptionEdit when no segment is selected', () => {
    const { onProjectChange, onCaptionEdit } = renderPanel()
    expandFormat()
    const input = screen.getByLabelText('Caption text color') as HTMLInputElement

    fireEvent.change(input, { target: { value: '#76b900' } })
    expect(onProjectChange).toHaveBeenCalledTimes(1)
    expect(onProjectChange.mock.calls[0][0].captions.color).toBe('#76b900')
    expect(onCaptionEdit).not.toHaveBeenCalled()

    fireEvent.blur(input, { target: { value: '#76b900' } })
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    expect(onCaptionEdit.mock.calls[0][0].captions.color).toBe('#76b900')
    // The commit did not also fire another live preview.
    expect(onProjectChange).toHaveBeenCalledTimes(1)
  })

  it("the swatch reflects the selected segment's own color when it has one, not the track color", () => {
    renderPanel({
      style: 'karaoke',
      segments: [{ id: 'cap-0', text: 'hi', start: 0, end: 2, color: '#00ff00' }],
      extra: { color: '#abcdef' },
      selectedIds: ['cap-0'],
    })
    expandFormat()
    expect((screen.getByLabelText('Selected segment text color') as HTMLInputElement).value).toBe('#00ff00')
  })

  it('when a segment is selected, the base swatch previews and commits on that segment only, as its own color', () => {
    const { onProjectChange, onCaptionEdit, onCaptionSegmentChange } = renderPanel({
      selectedIds: ['cap-1'],
      extra: { color: '#ffffff' },
    })
    expandFormat()
    const input = screen.getByLabelText('Selected segment text color') as HTMLInputElement

    fireEvent.change(input, { target: { value: '#123456' } })
    expect(onProjectChange).toHaveBeenCalledTimes(1)
    const previewed = onProjectChange.mock.calls[0][0]
    expect(previewed.captions.segments[1].color).toBe('#123456')
    expect(previewed.captions.segments[0].color).toBeUndefined()
    expect(previewed.captions.color).toBe('#ffffff')
    expect(onCaptionEdit).not.toHaveBeenCalled()

    fireEvent.blur(input, { target: { value: '#123456' } })
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    const committed = onCaptionEdit.mock.calls[0][0]
    expect(committed.captions.segments.map((x: { color?: string }) => x.color)).toEqual([undefined, '#123456', undefined])
    expect(committed.captions.color).toBe('#ffffff')
    expect(onCaptionSegmentChange).not.toHaveBeenCalled()
    // The commit did not also fire another live preview.
    expect(onProjectChange).toHaveBeenCalledTimes(1)
  })

  // ACCENT is a 5-entry lookup (see CaptionListPanel.tsx) binding each caption
  // style to the ONE prop its render template actually reads. A wrong entry
  // means the swatch writes a field the template ignores — nothing errors,
  // the preview just silently doesn't change — so this is exercised
  // exhaustively across ALL FIVE entries, `outline` included. `outline` and
  // `highlight-box` happen to agree on `accentColor` today, but that
  // agreement is a property of the current table, not one this test may
  // assume — a fat-fingered `outline` entry would be invisible from
  // `highlight-box`'s case alone, so each style gets its own row regardless
  // of what any other row asserts.
  describe.each([
    { style: 'karaoke' as const, label: 'Caption highlight color', field: 'highlightColor' },
    { style: 'pop' as const, label: 'Caption active color', field: 'activeColor' },
    { style: 'subtitle' as const, label: 'Caption box color', field: 'backgroundColor' },
    { style: 'highlight-box' as const, label: 'Caption accent color', field: 'accentColor' },
    { style: 'outline' as const, label: 'Caption accent color', field: 'accentColor' },
    { style: 'accent' as const, label: 'Caption accent color', field: 'accentColor' },
    { style: 'plate' as const, label: 'Caption accent color', field: 'accentColor' },
    { style: 'plate' as const, label: 'Caption plate color', field: 'backgroundColor' },
    { style: 'phrase' as const, label: 'Caption accent color', field: 'accentColor' },
  ])('accent color for style $style', ({ style, label, field }) => {
    it(`writes to captions.${field}, live then commit, exactly once each`, () => {
      const { onProjectChange, onCaptionEdit } = renderPanel({ style })
      expandFormat()
      const input = screen.getByLabelText(label) as HTMLInputElement

      fireEvent.change(input, { target: { value: '#111111' } })
      expect(onProjectChange).toHaveBeenCalledTimes(1)
      expect(onProjectChange.mock.calls[0][0].captions[field]).toBe('#111111')
      expect(onCaptionEdit).not.toHaveBeenCalled()

      fireEvent.blur(input, { target: { value: '#111111' } })
      expect(onCaptionEdit).toHaveBeenCalledTimes(1)
      expect(onCaptionEdit.mock.calls[0][0].captions[field]).toBe('#111111')
      // The commit did not also fire another live preview.
      expect(onProjectChange).toHaveBeenCalledTimes(1)
    })
  })

  // A swatch commits when the picker closes, and a blur also fires when nothing
  // was picked (tabbing past it). That must change nothing: the native input
  // reports its own fallback (#ffffff when the value is unset), and committing
  // that would write a colour nobody chose. (Picking a colour and then the
  // original back is covered in VideoEditor.captionGesture.test.tsx, where the
  // host echoes each pick into the swatch.)
  describe('a swatch that ends with no change commits nothing', () => {
    const swatches = [
      { name: 'track text color', opts: {}, label: 'Caption text color', original: '#ffffff', other: '#123456' },
      { name: 'one caption text color', opts: { selectedIds: ['cap-1'] }, label: 'Selected segment text color', original: '#ffffff', other: '#123456' },
      { name: 'accent color', opts: { style: 'karaoke' as const }, label: 'Caption highlight color', original: '#ffffff', other: '#123456' },
    ]
    it.each(swatches)('$name: a blur with no pick writes nothing', ({ opts, label, original }) => {
      const { onProjectChange, onCaptionEdit, onCaptionSegmentChange } = renderPanel(opts)
      expandFormat()
      const input = screen.getByLabelText(label) as HTMLInputElement
      fireEvent.blur(input, { target: { value: original } })
      expect(onCaptionEdit).not.toHaveBeenCalled()
      expect(onCaptionSegmentChange).not.toHaveBeenCalled()
      expect(onProjectChange).not.toHaveBeenCalled()
    })

    it('a real pick after an empty blur still commits once', () => {
      const { onCaptionEdit } = renderPanel()
      expandFormat()
      const input = screen.getByLabelText('Caption text color') as HTMLInputElement
      fireEvent.blur(input, { target: { value: '#ffffff' } })
      fireEvent.change(input, { target: { value: '#123456' } })
      fireEvent.blur(input, { target: { value: '#123456' } })
      expect(onCaptionEdit).toHaveBeenCalledTimes(1)
      expect(onCaptionEdit.mock.calls[0][0].captions.color).toBe('#123456')
    })
  })

  it.each(['clean', 'word-by-word'] as const)('hides the accent swatch for styles with no accent: %s', (style) => {
    renderPanel({ style })
    expandFormat()
    expect(screen.getByLabelText('Caption text color')).toBeTruthy()
    expect(screen.queryByLabelText(/(accent|highlight|active|box) color/i)).toBeNull()
  })
})

describe('CaptionListPanel toolbar actions', () => {
  it('Regenerate fires onRegenerateCaptions and is hidden when the prop is absent', () => {
    const { onRegenerateCaptions } = renderPanel({ withRegenerate: true })
    fireEvent.click(screen.getByText('Regenerate captions'))
    expect(onRegenerateCaptions).toHaveBeenCalledTimes(1)
    cleanup()

    renderPanel({ withRegenerate: false })
    expect(screen.queryByText('Regenerate captions')).toBeNull()
  })

  it('both footer labels stay on one line, with their icons at full size, and wrap as whole buttons', () => {
    renderPanel({ withRegenerate: true })
    const regenerate = screen.getByText('Regenerate captions')
    const remove = screen.getByText('Remove all')
    for (const b of [regenerate, remove]) {
      expect(b.className).toContain('whitespace-nowrap')
      expect(b.querySelector('svg')!.getAttribute('class')).toContain('shrink-0')
    }
    expect(regenerate.parentElement!.className).toContain('flex-wrap')
  })

  it('Remove all requires two clicks and commits captions: null on the second', () => {
    const { onCaptionEdit } = renderPanel()
    const removeBtn = screen.getByText('Remove all')
    fireEvent.click(removeBtn)
    expect(onCaptionEdit).not.toHaveBeenCalled()
    expect(screen.getByText('Really remove?')).toBeTruthy()

    fireEvent.click(screen.getByText('Really remove?'))
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    expect(onCaptionEdit.mock.calls[0][0].captions).toBeNull()
  })
})

// Producer side (VideoEditor.tsx's `handleEditCaption` calls this directly) —
// the receiving-end tests below prove CaptionListPanel re-focuses correctly
// GIVEN a fresh nonce; this proves the nonce actually gets produced fresh.
// Behavioural, not source-text matching: a wrong-operator bug (`?? 1` instead
// of `?? 0`, or a dropped `+ 1`) would read as plausible source but fail here.
describe('nextEditFocus', () => {
  it('starts a fresh request at nonce 1 when there was no previous one', () => {
    expect(nextEditFocus(null, 'a')).toEqual({ id: 'a', nonce: 1 })
  })

  it('bumps the nonce by 1 on a repeat double-click of the SAME segment', () => {
    expect(nextEditFocus({ id: 'a', nonce: 1 }, 'a')).toEqual({ id: 'a', nonce: 2 })
  })

  it('keeps climbing across DIFFERENT ids — the nonce is global, not per-id', () => {
    expect(nextEditFocus({ id: 'a', nonce: 5 }, 'b')).toEqual({ id: 'b', nonce: 6 })
  })
})

describe('CaptionListPanel editFocusId (Phase 6 receiving end)', () => {
  it('scrolls the target row into view and focuses its EditableSegment when the nonce changes', () => {
    const { rerender, project, clock } = (() => {
      const project = makeProject('karaoke', THREE_SEGS)
      const clock = makeClock()
      const utils = render(
        <CaptionListPanel
          captionTrack={project.captions}
          project={project}
          currentTime={0}
          selectedIds={[]}
          onSelectCaption={vi.fn()}
          onCaptionSegmentChange={vi.fn()}
          fps={30}
          clock={clock}
          editFocusId={null}
        />,
      )
      return { ...utils, project, clock }
    })()

    rerender(
      <CaptionListPanel
        captionTrack={project.captions}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={vi.fn()}
        onCaptionSegmentChange={vi.fn()}
        fps={30}
        clock={clock}
        editFocusId={{ id: 'cap-1', nonce: 1 }}
      />,
    )

    const editable = screen.getByText('goodbye now')
    expect(document.activeElement).toBe(editable)
  })

  // The test above only proves a FIRST arrival (`null` → a real request)
  // re-focuses — on that transition the id changes too, so it would pass
  // even if `lastHandledNonceRef` were keyed on `id` instead of `nonce`. This
  // test isolates the nonce itself: same id throughout, only the nonce moves,
  // which is the one axis an id-keyed guard could not get right.
  it('re-focuses on a same-id nonce bump, but not on a re-render with an unchanged nonce', () => {
    const project = makeProject('karaoke', THREE_SEGS)
    const clock = makeClock()
    const commonProps = {
      captionTrack: project.captions,
      project,
      currentTime: 0,
      selectedIds: [],
      onSelectCaption: vi.fn(),
      onCaptionSegmentChange: vi.fn(),
      fps: 30,
      clock,
    }

    const { rerender } = render(
      <CaptionListPanel {...commonProps} editFocusId={{ id: 'cap-1', nonce: 1 }} />,
    )
    const editable = screen.getByText('goodbye now')
    expect(document.activeElement).toBe(editable)

    // A REAL DOM blur, not `fireEvent.blur` — the latter only dispatches the
    // event and does not move jsdom's `document.activeElement`, which would
    // let every assertion below pass on residual focus from the render above
    // regardless of what the effect actually does.
    editable.blur()
    expect(document.activeElement).not.toBe(editable)

    // Negative: the SAME { id, nonce } — a new object, same values — must NOT
    // re-focus. This is `lastHandledNonceRef` doing its job; without it, any
    // unrelated parent re-render while this request is still current would
    // re-steal focus out from under whatever the operator is doing next.
    rerender(<CaptionListPanel {...commonProps} editFocusId={{ id: 'cap-1', nonce: 1 }} />)
    expect(document.activeElement).not.toBe(editable)

    // Positive: SAME id, INCREMENTED nonce — must re-focus. An id-keyed guard
    // (the bug this test exists to catch) would ALSO treat this as "already
    // handled", since the id never changed, and wrongly stay silent here —
    // this is the one assertion only a nonce-keyed guard can pass.
    rerender(<CaptionListPanel {...commonProps} editFocusId={{ id: 'cap-1', nonce: 2 }} />)
    expect(document.activeElement).toBe(editable)
  })
})

// SP5-captions Phase 5: multi-lane captions (`CaptionSegment.lane`, grouped
// via captionLanes.ts's `groupCaptionLanes`) get their own row headers,
// per-lane numbering, and a row-filter chip strip. THREE_SEGS (used by every
// test above) has no `lane` field on any segment, so it is — and stays — the
// single-lane case: every project ever saved before this phase looks exactly
// like it.
describe('CaptionListPanel lanes (Phase 5)', () => {
  it('single lane: no row headers, no row-filter chips, and the list has ONLY listitem children — the Fragment wrapper adds no DOM node', () => {
    renderPanel() // THREE_SEGS: no `lane` field on any segment ⇒ one group
    expect(screen.queryByRole('group', { name: 'Filter captions by row' })).toBeNull()
    expect(screen.queryByText(/^Row \d+$/)).toBeNull()

    const list = screen.getByRole('list', { name: 'Caption segments' })
    const children = Array.from(list.children)
    expect(children).toHaveLength(3)
    children.forEach(child => expect(child.getAttribute('role')).toBe('listitem'))
  })

  it('a multi-lane project shows a sticky "Row N" header per lane, Row 1 (lane 0, nearest the video) first, each restarting its own 1-based numbering', () => {
    renderPanel({ segments: TWO_LANE_SEGS })

    // Distinguish the sticky LIST headers from the chip-strip BUTTONS that
    // happen to carry the same "Row N" text.
    const row1Header = screen.getAllByText('Row 1').find(el => el.tagName !== 'BUTTON')
    const row2Header = screen.getAllByText('Row 2').find(el => el.tagName !== 'BUTTON')
    expect(row1Header).toBeTruthy()
    expect(row2Header).toBeTruthy()
    // Row 1 (lane 0) lists FIRST, ahead of Row 2 (lane 1), in document order.
    expect(row1Header!.compareDocumentPosition(row2Header!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(4)
    // Row 1's two captions are numbered 1, 2 — their position within lane 0.
    // Row 2's RESTART at 1, 2 too — their position within lane 1 — not 3, 4,
    // which a single counter running across every lane would have produced.
    expect(within(rows[0]).getByText('1')).toBeTruthy() // r1-a
    expect(within(rows[1]).getByText('2')).toBeTruthy() // r1-b
    expect(within(rows[2]).getByText('1')).toBeTruthy() // r2-a
    expect(within(rows[3]).getByText('2')).toBeTruthy() // r2-b
    expect(rows[0]).toHaveTextContent('lower caption alpha')
    expect(rows[3]).toHaveTextContent('upper caption beta')
  })

  it('shows an All / Row 1 / Row 2 chip strip only once there is more than one lane, "All" active by default', () => {
    renderPanel({ segments: TWO_LANE_SEGS })
    const group = screen.getByRole('group', { name: 'Filter captions by row' })
    const chips = within(group).getAllByRole('button')
    expect(chips.map(c => c.textContent)).toEqual(['All', 'Row 1', 'Row 2'])
    expect(within(group).getByText('All')).toHaveAttribute('aria-pressed', 'true')
    expect(within(group).getByText('Row 1')).toHaveAttribute('aria-pressed', 'false')
  })

  it('clicking a "Row N" chip filters the list down to just that lane, and "All" restores it', () => {
    renderPanel({ segments: TWO_LANE_SEGS })

    fireEvent.click(screen.getByRole('button', { name: 'Row 2' }))
    expect(screen.getByRole('button', { name: 'Row 2' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('lower caption alpha')).toBeNull()
    expect(screen.queryByText('lower caption beta')).toBeNull()
    expect(screen.getByText('upper caption alpha')).toBeTruthy()
    expect(screen.getByText('upper caption beta')).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
  })

  it('the row chip and search compose — both narrow the same list, neither disables the other', () => {
    renderPanel({ segments: TWO_LANE_SEGS })

    fireEvent.click(screen.getByRole('button', { name: 'Row 1' }))
    fireEvent.change(screen.getByLabelText('Search captions'), { target: { value: 'beta' } })

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByText('lower caption beta')).toBeTruthy()
    // Its per-lane index badge is unaffected by its lane-mate (r1-a) being
    // filtered out by search — still "2", its true position within lane 0.
    expect(within(rows[0]).getByText('2')).toBeTruthy()
  })

  it('text edit, delete, and row-click-to-select still commit through the existing channels for a row-2 (lane 1) caption', () => {
    // Playhead at 5s, outside r2-a (0s–2s), so the row click still seeks.
    const { onCaptionSegmentChange, onCaptionSegmentDelete, onSelectCaption, clock } = renderPanel({ segments: TWO_LANE_SEGS, playheadTime: 5 })

    // rows[2] is r2-a: Row 2's first caption (Row 1's two captions list first).
    const row2A = screen.getAllByRole('listitem')[2]

    fireEvent.click(within(row2A).getByText('upper caption alpha'))
    expect(onSelectCaption).toHaveBeenCalledWith('r2-a')
    expect(clock.set).toHaveBeenCalledWith(0 + 0.5 / 30)

    const span = within(row2A).getByText('upper caption alpha')
    span.textContent = 'upper caption ALPHA'
    fireEvent.blur(span)
    expect(onCaptionSegmentChange).toHaveBeenCalledWith('r2-a', { text: 'upper caption ALPHA' })

    fireEvent.click(within(row2A).getByLabelText('Delete caption'))
    expect(onCaptionSegmentDelete).toHaveBeenCalledTimes(1)
    expect(onCaptionSegmentDelete).toHaveBeenCalledWith('r2-a')
  })

  it('double-clicking a row-2 caption on the canvas clears an active "Row 1" chip filter, then scrolls to and focuses it', () => {
    const {
      rerender, project, clock, onSelectCaption, onCaptionSegmentChange, onCaptionEdit,
      onProjectChange, onCaptionSegmentDelete, onRegenerateCaptions,
    } = renderPanel({ segments: TWO_LANE_SEGS })

    // Activate "Row 1" — Row 2's captions, including the canvas double-click
    // target below, drop out of the DOM entirely.
    fireEvent.click(screen.getByRole('button', { name: 'Row 1' }))
    expect(screen.queryByText('upper caption alpha')).toBeNull()

    rerender(
      <CaptionListPanel
        captionTrack={project.captions}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={onSelectCaption}
        onCaptionSegmentChange={onCaptionSegmentChange}
        onCaptionEdit={onCaptionEdit}
        onProjectChange={onProjectChange}
        onCaptionSegmentDelete={onCaptionSegmentDelete}
        onRegenerateCaptions={onRegenerateCaptions}
        fps={30}
        clock={clock}
        editFocusId={{ id: 'r2-a', nonce: 1 }}
      />,
    )

    // The chip filter fell back to "All" (the same guard the search query
    // already carries, extended to the row chip)...
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Row 1' })).toHaveAttribute('aria-pressed', 'false')
    // ...and the target row is now visible, scrolled into view, and focused.
    const editable = screen.getByText('upper caption alpha')
    expect(document.activeElement).toBe(editable)
  })

  // The chip-filter test above is a 2-pass convergence (one guard clears, the
  // effect re-runs, the target is found). The pre-existing SEARCH guard this
  // one composes with had no direct test of its own anywhere in this file —
  // both editFocusId tests predating Phase 5 leave `search` empty throughout.
  // Pin it now that a second guard's correctness depends on it actually
  // clearing and re-running rather than swallowing the request.
  it('editFocusId cleared by SEARCH ALONE (single lane): the effect clears the query, then converges on the target', () => {
    const {
      rerender, project, clock, onSelectCaption, onCaptionSegmentChange, onCaptionEdit,
      onProjectChange, onCaptionSegmentDelete, onRegenerateCaptions,
    } = renderPanel({ segments: THREE_SEGS })

    // "hello" filters the list down to cap-0 only — cap-1, the canvas
    // double-click target below, drops out of the DOM.
    fireEvent.change(screen.getByLabelText('Search captions'), { target: { value: 'hello' } })
    expect(screen.queryByText('goodbye now')).toBeNull()

    rerender(
      <CaptionListPanel
        captionTrack={project.captions}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={onSelectCaption}
        onCaptionSegmentChange={onCaptionSegmentChange}
        onCaptionEdit={onCaptionEdit}
        onProjectChange={onProjectChange}
        onCaptionSegmentDelete={onCaptionSegmentDelete}
        onRegenerateCaptions={onRegenerateCaptions}
        fps={30}
        clock={clock}
        editFocusId={{ id: 'cap-1', nonce: 1 }}
      />,
    )

    // The query cleared (the pre-existing guard, still doing its job)...
    expect(screen.getByLabelText('Search captions')).toHaveValue('')
    // ...and the target row is now visible, scrolled into view, and focused.
    const editable = screen.getByText('goodbye now')
    expect(document.activeElement).toBe(editable)
  })

  // The true 3-pass sequence: BOTH guards block the target on the first
  // effect run, so it must clear one, re-run (still blocked), clear the
  // other, re-run again, and only THEN reach the scroll+focus call. This is
  // the case the multi-pass "one setState per invocation" design exists for
  // — a version of the effect that resolved only one guard per nonce (or
  // wrote `lastHandledNonceRef` too early) would stall here even though the
  // chip-only and search-only cases above both still pass.
  it('editFocusId blocked by BOTH search and the row chip: the effect clears each in turn and converges', () => {
    const {
      rerender, project, clock, onSelectCaption, onCaptionSegmentChange, onCaptionEdit,
      onProjectChange, onCaptionSegmentDelete, onRegenerateCaptions,
    } = renderPanel({ segments: TWO_LANE_SEGS })

    // "Row 1" hides every Row 2 caption, including the target (r2-a). "beta"
    // additionally excludes r2-a's own text ("upper caption alpha") from a
    // search match, so if the chip were somehow not blocking it, the search
    // guard would catch it anyway — both guards are independently active
    // against this exact target, not just one of them incidentally.
    fireEvent.click(screen.getByRole('button', { name: 'Row 1' }))
    fireEvent.change(screen.getByLabelText('Search captions'), { target: { value: 'beta' } })
    expect(screen.queryByText('upper caption alpha')).toBeNull()
    // Only r1-b ("lower caption beta") survives both filters.
    expect(screen.getAllByRole('listitem')).toHaveLength(1)

    rerender(
      <CaptionListPanel
        captionTrack={project.captions}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={onSelectCaption}
        onCaptionSegmentChange={onCaptionSegmentChange}
        onCaptionEdit={onCaptionEdit}
        onProjectChange={onProjectChange}
        onCaptionSegmentDelete={onCaptionSegmentDelete}
        onRegenerateCaptions={onRegenerateCaptions}
        fps={30}
        clock={clock}
        editFocusId={{ id: 'r2-a', nonce: 1 }}
      />,
    )

    // Both guards fired and converged: query cleared, chip back to "All",
    // target visible, scrolled into view, and focused.
    expect(screen.getByLabelText('Search captions')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Row 1' })).toHaveAttribute('aria-pressed', 'false')
    const editable = screen.getByText('upper caption alpha')
    expect(document.activeElement).toBe(editable)
  })
})

// The panel splits into three sub-tabs once captions exist: "Captions" (the
// transcript, search, and actions — the tab every mount opens on), "Format"
// (the fine look-and-feel controls: size, colors, font, case, alignment,
// spacing) and "Styles" (a gallery of live style previews, see
// CaptionStyleGallery.tsx). The sub-tab is plain component state, not
// persisted to localStorage — see CaptionListPanel.tsx's CaptionPanelTab doc
// comment.
describe('CaptionListPanel tabs', () => {
  it('mounts on the Captions tab: the transcript list is visible, the fine controls and the gallery are not', () => {
    renderPanel()

    expect(screen.getByRole('button', { name: 'Captions' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByLabelText('Search captions')).toBeTruthy()
    expect(screen.getByText('Regenerate captions')).toBeTruthy()
    // The Format/Styles controls are not mounted.
    expect(screen.queryByRole('spinbutton', { name: 'Caption font size' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Subtitle' })).toBeNull()
  })

  it('shows all three tabs, in order Format, Styles, Captions', () => {
    renderPanel()
    const tabGroup = screen.getByRole('group', { name: 'Caption panel view' })
    const tabs = within(tabGroup).getAllByRole('button')
    expect(tabs.map(t => t.textContent)).toEqual(['Format', 'Styles', 'Captions'])
  })

  // The panel no longer reads its persisted preference at all (see
  // CaptionListPanel.tsx's CaptionPanelTab doc comment) — a stale 'format'
  // value left over from before this change must not win.
  it('a stored "format" value in localStorage is ignored — the panel still mounts on Captions', () => {
    window.localStorage.setItem('montaj.editor.captionPanelTab', JSON.stringify('format'))
    renderPanel()

    expect(screen.getByRole('button', { name: 'Captions' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('clicking Format then Styles still switches tabs within a session', () => {
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect(screen.getByRole('button', { name: 'Format' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('spinbutton', { name: 'Caption font size' })).toBeTruthy()
    expect(screen.queryByRole('listitem')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Styles' }))
    expect(screen.getByRole('button', { name: 'Styles' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Subtitle' })).toBeTruthy()
    expect(screen.queryByRole('spinbutton', { name: 'Caption font size' })).toBeNull()
  })

  it('does not persist the chosen tab across remounts — a fresh mount always opens on Captions', () => {
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect(screen.getByRole('button', { name: 'Format' })).toHaveAttribute('aria-pressed', 'true')
    cleanup()

    renderPanel()
    expect(screen.getByRole('button', { name: 'Captions' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('shows a loading placeholder (not the Generate button) in the empty state while captions are generating', () => {
    const project = { id: 'p1' } as unknown as Project
    render(
      <CaptionListPanel
        captionTrack={undefined}
        project={project}
        currentTime={0}
        selectedIds={[]}
        onSelectCaption={vi.fn()}
        onRegenerateCaptions={vi.fn()}
        captionsGenerating
        fps={30}
        clock={makeClock()}
      />,
    )
    expect(screen.getByText(/Generating captions/i)).toBeTruthy()
    expect(screen.getByText(/Transcribing the timeline's audio/i)).toBeTruthy()
    // While a job is running the idle prompt and its Generate trigger are gone.
    expect(screen.queryByRole('button', { name: 'Generate captions' })).toBeNull()
    expect(screen.queryByText(/generated from the timeline/i)).toBeNull()
  })

  it('a canvas edit-focus request flips back to the Captions tab from Format and focuses the target row', () => {
    const project = makeProject('karaoke', THREE_SEGS)
    const clock = makeClock()
    const commonProps = {
      captionTrack: project.captions,
      project,
      currentTime: 0,
      selectedIds: [] as string[],
      onSelectCaption: vi.fn(),
      onCaptionSegmentChange: vi.fn(),
      fps: 30,
      clock,
    }

    const { rerender } = render(<CaptionListPanel {...commonProps} editFocusId={null} />)
    // Simulate a user mid-session on the Format tab — the transcript rows
    // are not mounted there at all.
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect(screen.queryByText('goodbye now')).toBeNull()

    rerender(<CaptionListPanel {...commonProps} editFocusId={{ id: 'cap-1', nonce: 1 }} />)
    // The effect flipped back to the Captions tab so the row exists, then focused it.
    expect(screen.getByRole('button', { name: 'Captions' })).toHaveAttribute('aria-pressed', 'true')
    const editable = screen.getByText('goodbye now')
    expect(document.activeElement).toBe(editable)
  })
})

// "Apply to all": one checkbox in the header. The panel is controlled: the
// host (VideoEditor) owns the value and remembers it, because the preview's
// drag and resize act on it too. The panel's own part is the checkbox and the
// selected segment's text color.
describe('CaptionListPanel — Apply to all', () => {
  const checkbox = () => screen.getByRole('checkbox', { name: 'Apply to all' }) as HTMLInputElement

  it('shows an unchecked "Apply to all" checkbox in the header on all three tabs', () => {
    renderPanel({ applyToAll: false })
    expect(checkbox().checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect(checkbox().checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Styles' }))
    expect(checkbox().checked).toBe(false)
  })

  it('reflects the host\'s value and reports a toggle, both ways', () => {
    const off = renderPanel({ applyToAll: false })
    fireEvent.click(checkbox())
    expect(off.onApplyToAllChange).toHaveBeenCalledTimes(1)
    expect(off.onApplyToAllChange).toHaveBeenCalledWith(true)
    cleanup()

    const on = renderPanel({ applyToAll: true })
    expect(checkbox().checked).toBe(true)
    fireEvent.click(checkbox())
    expect(on.onApplyToAllChange).toHaveBeenCalledWith(false)
  })

  it('is not shown for a host that has not wired it, or while there are no captions', () => {
    renderPanel()
    expect(screen.queryByRole('checkbox', { name: 'Apply to all' })).toBeNull()
    cleanup()

    renderPanel({ segments: [], applyToAll: true })
    expect(screen.queryByRole('checkbox', { name: 'Apply to all' })).toBeNull()
  })

  it('off: the selected segment color previews and commits on that segment only', () => {
    const { onProjectChange, onCaptionEdit } = renderPanel({
      applyToAll: false,
      selectedIds: ['cap-1'],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    const input = screen.getByLabelText('Selected segment text color') as HTMLInputElement

    fireEvent.change(input, { target: { value: '#123456' } })
    const previewed = onProjectChange.mock.calls[0][0] as Project
    expect(previewed.captions!.segments.map(s => s.color)).toEqual([undefined, '#123456', undefined])

    fireEvent.blur(input, { target: { value: '#123456' } })
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    const committed = onCaptionEdit.mock.calls[0][0] as Project
    expect(committed.captions!.segments.map(s => s.color)).toEqual([undefined, '#123456', undefined])
  })

  it('on: the selected segment color goes on the track and off every caption, once', () => {
    const { onProjectChange, onCaptionSegmentChange, onCaptionEdit } = renderPanel({
      applyToAll: true,
      selectedIds: ['cap-1'],
      segments: [
        { id: 'cap-0', text: 'hello world', start: 0, end: 2, color: '#00ff00' },
        { id: 'cap-1', text: 'goodbye now', start: 2, end: 4 },
        { id: 'cap-2', text: 'the end', start: 4, end: 6, color: '#0000ff' },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    const input = screen.getByLabelText('Selected segment text color') as HTMLInputElement

    fireEvent.change(input, { target: { value: '#123456' } })
    expect(onProjectChange).toHaveBeenCalledTimes(1)
    const previewed = onProjectChange.mock.calls[0][0] as Project
    expect(previewed.captions!.color).toBe('#123456')
    expect(previewed.captions!.segments.map(s => s.color)).toEqual([undefined, undefined, undefined])

    fireEvent.blur(input, { target: { value: '#123456' } })
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    const committed = onCaptionEdit.mock.calls[0][0] as Project
    expect(committed.captions!.color).toBe('#123456')
    expect(committed.captions!.segments.map(s => s.color)).toEqual([undefined, undefined, undefined])
    // One commit per gesture, through one channel.
    expect(onCaptionSegmentChange).not.toHaveBeenCalled()
    expect(onProjectChange).toHaveBeenCalledTimes(1)
  })

  it('on: a blur with no pick commits nothing, so tabbing past the swatch never recolors every caption', () => {
    const { onProjectChange, onCaptionSegmentChange, onCaptionEdit } = renderPanel({
      applyToAll: true,
      selectedIds: ['cap-1'],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    const input = screen.getByLabelText('Selected segment text color') as HTMLInputElement
    fireEvent.blur(input, { target: { value: input.value } })
    expect(onCaptionEdit).not.toHaveBeenCalled()
    expect(onCaptionSegmentChange).not.toHaveBeenCalled()
    expect(onProjectChange).not.toHaveBeenCalled()

    // A pick re-arms it, for exactly one commit.
    fireEvent.change(input, { target: { value: '#123456' } })
    fireEvent.blur(input, { target: { value: '#123456' } })
    fireEvent.blur(input, { target: { value: '#123456' } })
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
  })

  it('on: a text edit still changes one segment only', () => {
    const { onCaptionSegmentChange, onCaptionEdit } = renderPanel({ applyToAll: true })
    const span = screen.getByText('hello world')
    span.textContent = 'hello universe'
    fireEvent.blur(span)
    expect(onCaptionSegmentChange).toHaveBeenCalledTimes(1)
    expect(onCaptionSegmentChange).toHaveBeenCalledWith('cap-0', { text: 'hello universe' })
    expect(onCaptionEdit).not.toHaveBeenCalled()
  })

  it('on, with nothing selected: the swatch is the track color, which already applies to all', () => {
    const { onCaptionEdit } = renderPanel({ applyToAll: true })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    const input = screen.getByLabelText('Caption text color') as HTMLInputElement
    fireEvent.change(input, { target: { value: '#76b900' } })
    fireEvent.blur(input, { target: { value: '#76b900' } })
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    expect(onCaptionEdit.mock.calls[0][0].captions.color).toBe('#76b900')
  })
})

// ── Where a Format-tab edit lands (§221) ─────────────────────────────────────
// Every caption edit follows one rule: "Apply to all" on, every caption; off,
// exactly the selected captions (as their own values); off with nothing
// selected, the track. It used to write the track whatever was selected, so
// changing the font size of one selected caption changed all of them.
describe('CaptionListPanel — Format edits land on the selection unless "Apply to all"', () => {
  // cap-0 carries its own size already, so "keeps its own" and "loses it"
  // can both be seen.
  const SEGS: CaptionSegment[] = [
    { id: 'cap-0', text: 'hello world', start: 0, end: 2, fontSize: 30 },
    { id: 'cap-1', text: 'goodbye now', start: 2, end: 4 },
    { id: 'cap-2', text: 'the end', start: 4, end: 6 },
  ]
  const commitFontSize = (value: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    const input = screen.getByLabelText('Caption font size') as HTMLInputElement
    fireEvent.change(input, { target: { value } })
    fireEvent.blur(input)
  }
  const committed = (onCaptionEdit: ReturnType<typeof vi.fn>) => {
    expect(onCaptionEdit).toHaveBeenCalledTimes(1)
    return (onCaptionEdit.mock.calls[0][0] as Project).captions!
  }

  it('off, one caption selected: the font size changes that caption only', () => {
    const { onCaptionEdit } = renderPanel({ segments: SEGS, applyToAll: false, selectedIds: ['cap-1'] })
    commitFontSize('72')
    const c = committed(onCaptionEdit)
    expect(c.segments.map(s => s.fontSize)).toEqual([30, 72, undefined])
    expect(c.fontsize).toBeUndefined()
  })

  it('off, several captions selected: the font size changes exactly those', () => {
    const { onCaptionEdit } = renderPanel({ segments: SEGS, applyToAll: false, selectedIds: ['cap-1', 'clip-x', 'cap-2'] })
    commitFontSize('72')
    const c = committed(onCaptionEdit)
    expect(c.segments.map(s => s.fontSize)).toEqual([30, 72, 72])
    expect(c.fontsize).toBeUndefined()
  })

  it('on: the font size goes on the track and every caption\'s own size is removed', () => {
    const { onCaptionEdit } = renderPanel({ segments: SEGS, applyToAll: true, selectedIds: ['cap-1'] })
    commitFontSize('72')
    const c = committed(onCaptionEdit)
    expect(c.fontsize).toBe(72)
    expect(c.segments.map(s => s.fontSize)).toEqual([undefined, undefined, undefined])
  })

  it('off, nothing selected: the track, and a caption with its own size keeps it', () => {
    const { onCaptionEdit } = renderPanel({ segments: SEGS, applyToAll: false })
    commitFontSize('72')
    const c = committed(onCaptionEdit)
    expect(c.fontsize).toBe(72)
    expect(c.segments.map(s => s.fontSize)).toEqual([30, undefined, undefined])
  })

  it('shows the first selected caption\'s own value, else the track\'s', () => {
    renderPanel({ segments: SEGS, selectedIds: ['cap-0'], extra: { fontsize: 50 } })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect((screen.getByLabelText('Caption font size') as HTMLInputElement).value).toBe('30')
    cleanup()
    renderPanel({ segments: SEGS, selectedIds: ['cap-1'], extra: { fontsize: 50 } })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect((screen.getByLabelText('Caption font size') as HTMLInputElement).value).toBe('50')
  })

  // Every other control on the tab, off with two captions selected: each one
  // writes those two captions and leaves the track and the third alone.
  const controls: { name: string; act: () => void; key: keyof CaptionSegment; value: unknown }[] = [
    { name: 'letter spacing', act: () => { const i = screen.getByLabelText('Caption letter spacing'); fireEvent.change(i, { target: { value: '0.2' } }); fireEvent.blur(i) }, key: 'letterSpacing', value: '0.2em' },
    { name: 'line height', act: () => { const i = screen.getByLabelText('Caption line height'); fireEvent.change(i, { target: { value: '1.5' } }); fireEvent.blur(i) }, key: 'lineHeight', value: 1.5 },
    { name: 'case', act: () => fireEvent.click(screen.getByRole('button', { name: 'Lowercase' })), key: 'textTransform', value: 'lowercase' },
    { name: 'alignment', act: () => fireEvent.click(screen.getByRole('button', { name: 'Align left' })), key: 'textAlign', value: 'left' },
    { name: 'bold off', act: () => fireEvent.click(screen.getByRole('button', { name: 'Bold' })), key: 'fontWeight', value: 400 },
    { name: 'text color', act: () => { const i = screen.getByLabelText('Selected segment text color'); fireEvent.change(i, { target: { value: '#123456' } }); fireEvent.blur(i, { target: { value: '#123456' } }) }, key: 'color', value: '#123456' },
    { name: 'accent color', act: () => { const i = screen.getByLabelText('Caption highlight color'); fireEvent.change(i, { target: { value: '#123456' } }); fireEvent.blur(i, { target: { value: '#123456' } }) }, key: 'highlightColor', value: '#123456' },
  ]
  it.each(controls)('off, two selected: $name lands on those two only', ({ act, key, value }) => {
    const { onCaptionEdit, project } = renderPanel({ applyToAll: false, selectedIds: ['cap-0', 'cap-2'] })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    act()
    const c = committed(onCaptionEdit)
    expect(c.segments.map(s => s[key])).toEqual([value, undefined, value])
    // The track is untouched.
    const { segments: _a, ...trackAfter } = c
    const { segments: _b, ...trackBefore } = project.captions!
    expect(trackAfter).toEqual(trackBefore)
  })

  it('bold back on, with the track set to a weight: the selected captions get the style\'s own weight', () => {
    const { onCaptionEdit } = renderPanel({ applyToAll: false, selectedIds: ['cap-1'], extra: { fontWeight: 400 } })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    // karaoke's own weight is 700.
    expect(committed(onCaptionEdit).segments.map(s => s.fontWeight)).toEqual([undefined, 700, undefined])
  })

  it('bold back on, with no track weight: the selected caption\'s own weight is removed', () => {
    const { onCaptionEdit } = renderPanel({
      applyToAll: false,
      selectedIds: ['cap-1'],
      segments: [THREE_SEGS[0], { ...THREE_SEGS[1], fontWeight: 400 }, THREE_SEGS[2]],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect(screen.getByRole('button', { name: 'Bold' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    const c = committed(onCaptionEdit)
    expect(c.segments[1]).not.toHaveProperty('fontWeight')
  })

  it.each([900, 'bold'])('bold back on, with the track already bold (%s): the selected caption\'s own weight is removed', (trackWeight) => {
    const { onCaptionEdit } = renderPanel({
      applyToAll: false,
      selectedIds: ['cap-1'],
      extra: { fontWeight: trackWeight },
      segments: [THREE_SEGS[0], { ...THREE_SEGS[1], fontWeight: 400 }, THREE_SEGS[2]],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    expect(committed(onCaptionEdit).segments[1]).not.toHaveProperty('fontWeight')
  })
})

// §531: the list follows the selection. jsdom lays nothing out, so geometry is
// stubbed: the list shows [0, 100] and the Nth row sits at [50N, 50N + 40].
describe('§531 CaptionListPanel follows the selected caption', () => {
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
  const SEGS: CaptionSegment[] = Array.from({ length: 8 }, (_, i) => ({ id: `cap-${i}`, text: `line ${i}`, start: i * 2, end: i * 2 + 1.5 }))
  let now = 10_000

  function setup(selectedIds: string[]) {
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'list') return rect(0, 100)
      if (this.getAttribute('role') === 'listitem') {
        const i = Array.from(this.parentElement?.children ?? []).indexOf(this)
        return rect(i * 50, i * 50 + 40)
      }
      return rect(0, 0)
    })
    const scrolled: Array<{ id: string | null; opts: unknown }> = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element, opts?: unknown) {
      scrolled.push({ id: this.querySelector('[data-testid^="caption-text-"]')?.getAttribute('data-testid') ?? this.textContent, opts })
    })
    const project = makeProject('karaoke', SEGS)
    const props = (ids: string[]) => ({
      captionTrack: project.captions,
      project,
      currentTime: 0,
      selectedIds: ids,
      onSelectCaption: vi.fn(),
      fps: 30,
      clock: makeClock(0),
      editFocusId: null,
    })
    const view = render(<CaptionListPanel {...props(selectedIds)} />)
    const select = (ids: string[]) => view.rerender(<CaptionListPanel {...props(ids)} />)
    return { view, select, scrolled, project, props }
  }
  afterEach(() => {
    vi.restoreAllMocks()
    Element.prototype.scrollIntoView = vi.fn()
    now = 10_000
  })

  it('a caption selected elsewhere that is out of view scrolls into view, smoothly, and is marked selected', () => {
    const { select, scrolled } = setup([])
    select(['cap-5'])
    expect(scrolled).toHaveLength(1)
    expect(scrolled[0].opts).toEqual({ block: 'nearest', behavior: 'smooth' })
    const row = screen.getAllByRole('listitem')[5]
    expect(row.getAttribute('aria-current')).toBe('true')
    expect(row.textContent).toContain('line 5')
  })

  it('a caption already fully in view does not move the list', () => {
    const { select, scrolled } = setup([])
    select(['cap-1'])
    expect(scrolled).toHaveLength(0)
    expect(screen.getAllByRole('listitem')[1].getAttribute('aria-current')).toBe('true')
  })

  it('opening the panel with an out-of-view caption selected scrolls to it', () => {
    const { scrolled } = setup(['cap-6'])
    expect(scrolled).toHaveLength(1)
  })

  it('never fights the person: right after they wheel the list, a new selection leaves it alone; later it scrolls again', () => {
    const { select, scrolled } = setup([])
    fireEvent.wheel(screen.getByRole('list'))
    now += 500
    select(['cap-5'])
    expect(scrolled).toHaveLength(0)
    now += 2000
    select(['cap-7'])
    expect(scrolled).toHaveLength(1)
  })

  it('an edit to the captions with the same selection does not scroll again', () => {
    const { view, scrolled, props, project } = setup(['cap-5'])
    expect(scrolled).toHaveLength(1)
    const edited = { ...project, captions: { ...project.captions!, segments: project.captions!.segments.map(s => (s.id === 'cap-5' ? { ...s, text: 'edited' } : s)) } } as Project
    view.rerender(<CaptionListPanel {...props(['cap-5'])} captionTrack={edited.captions} project={edited} />)
    expect(scrolled).toHaveLength(1)
  })

  it('on the Format tab a selection neither flips the tab nor scrolls', () => {
    const { select, scrolled } = setup([])
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    select(['cap-5'])
    expect(screen.queryByRole('list', { name: 'Caption segments' })).toBeNull()
    expect(scrolled).toHaveLength(0)
  })
})
