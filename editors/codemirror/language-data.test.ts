/**
 * GitHub #13: the completion source the editor actually uses must be reachable
 * through CodeMirror's language data, and must be the ONLY one there.
 *
 * `tjsEditorExtension` used to install completion only as
 * `autocompletion({ override: [tjsCompletionSource(…)] })` on top of the stock
 * `javascript()` support. An override replaces the language-data sources inside
 * the autocomplete plugin, but `state.languageDataAt('autocomplete', pos)` (where
 * the plugin itself looks when there is no override, and so where an integration
 * looks to find or compose sources) still answered with javascript()'s keyword
 * list and `localCompletionSource`. Those answer `null` for `app.`, so a correct
 * editor looked like a broken one to anyone who probed it (tosijs-ui did, and
 * nearly filed a bug against a working feature).
 *
 * The other half of the fix is the one a naive fix breaks: registering our source
 * as language data NEXT TO javascript()'s would show every keyword and local twice
 * in the interactive editor. So the last block drives a real completion request
 * through a real EditorView and counts.
 *
 * The languageDataAt rows need no DOM (it is pure @codemirror/state); only the
 * EditorView rows register happy-dom.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { EditorState, type Extension } from '@codemirror/state'
import {
  autocompletion,
  CompletionContext,
  completionStatus,
  currentCompletions,
  startCompletion,
  type CompletionSource,
  type CompletionResult,
} from '@codemirror/autocomplete'
import { EditorView } from '@codemirror/view'
import { language } from '@codemirror/language'
import {
  javascript,
  javascriptLanguage,
  localCompletionSource,
} from '@codemirror/lang-javascript'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import {
  ajsEditorExtension,
  tjsEditorExtension,
  type AutocompleteConfig,
} from './ajs-language'

// A binding only OUR configured source can know about: if the source found via
// language data completes `marker.` with `onlyTheConfiguredSourceKnowsThis`, it
// is the configured source, not merely a source.
const autocomplete: AutocompleteConfig = {
  getLiveBindings: () => ({
    marker: { onlyTheConfiguredSourceKnowsThis: 1 },
  }),
}

const DIALECTS = [
  { name: 'plain', jsx: false, typescript: false },
  { name: 'typescript', jsx: false, typescript: true },
  { name: 'jsx', jsx: true, typescript: false },
  { name: 'tsx', jsx: true, typescript: true },
]

const EXTENSIONS = [
  { name: 'tjsEditorExtension', make: tjsEditorExtension },
  { name: 'ajsEditorExtension', make: ajsEditorExtension },
]

function stateFor(doc: string, extensions: Extension) {
  return EditorState.create({ doc, extensions })
}

const sourcesAt = (state: EditorState, pos = state.doc.length) =>
  state.languageDataAt<CompletionSource>('autocomplete', pos)

async function labels(
  source: CompletionSource,
  state: EditorState,
  pos = state.doc.length
) {
  const result = (await source(
    new CompletionContext(state, pos, true)
  )) as CompletionResult | null
  return (result?.options ?? []).map((o) => o.label)
}

describe('#13: languageDataAt("autocomplete") is the configured TJS source', () => {
  // Apparatus: the probe must be able to see the JS sources at all, or "they are
  // absent" below would pass vacuously.
  it('apparatus: plain javascript() registers its own sources as language data', () => {
    const sources = sourcesAt(stateFor('const x = 1\n', javascript()))
    expect(sources.length).toBeGreaterThan(0)
    expect(sources).toContain(localCompletionSource)
  })

  for (const ext of EXTENSIONS) {
    for (const d of DIALECTS) {
      describe(`${ext.name} (${d.name})`, () => {
        const extension = ext.make({
          jsx: d.jsx,
          typescript: d.typescript,
          autocomplete,
        })

        it('returns exactly one source, and it is the configured one', async () => {
          const state = stateFor('const x = 1\nmarker.', extension)
          const sources = sourcesAt(state)
          expect(sources.length).toBe(1)
          expect(await labels(sources[0], state)).toContain(
            'onlyTheConfiguredSourceKnowsThis'
          )
        })

        it("does not return javascript()'s completion sources", async () => {
          const state = stateFor('const x = 1\n', extension)
          const sources = sourcesAt(state)
          expect(sources).not.toContain(localCompletionSource)
          // javascript()'s keyword source is built per call, so it cannot be
          // compared by identity — compare by what it answers instead: its
          // `const` has no detail, ours explains itself.
          for (const s of sources) {
            const result = (await s(
              new CompletionContext(state, state.doc.length, true)
            )) as CompletionResult | null
            const consts = (result?.options ?? []).filter(
              (o) => o.label === 'const'
            )
            for (const c of consts) expect(c.detail).toBeTruthy()
          }
        })

        it('keeps the JavaScript language (highlighting, folding, indentation)', () => {
          const state = stateFor('const x = 1\n', extension)
          expect(javascriptLanguage.isActiveAt(state, 0)).toBe(true)
        })
      })
    }
  }

  it('the source is stable across states (the plugin tracks sources by identity)', () => {
    const extension = tjsEditorExtension({ autocomplete })
    const a = stateFor('const x = 1\n', extension)
    const b = a.update({ changes: { from: 0, insert: '// hi\n' } }).state
    expect(sourcesAt(b)[0]).toBe(sourcesAt(a)[0])
  })

  it('an integrator can still supply their own override without a config conflict', () => {
    // An `override` in OUR extension made any second override a hard error
    // ("Config merge conflict for field override") — the opposite of composable.
    const mine: CompletionSource = () => null
    expect(() =>
      stateFor('x', [
        tjsEditorExtension({ autocomplete }),
        autocompletion({ override: [mine] }),
      ])
    ).not.toThrow()
  })
})

describe('#13: the language support is javascript() minus its completion data', () => {
  // The fix builds the language support itself instead of calling javascript(),
  // because javascript()'s completion sources cannot be removed once added. This
  // pins the copy to the original, per dialect, so a lang-javascript release that
  // adds language data or an input handler to javascript() fails here instead of
  // silently going missing from our editor. (A keymap or view plugin added there
  // would not be seen: these are the kinds of extension javascript() adds today.)
  for (const d of DIALECTS) {
    it(d.name, () => {
      const cfg = { jsx: d.jsx, typescript: d.typescript }
      const doc = 'const x = <div></div>\n'
      // autocompletion() on both sides: it brings its own input handler.
      const theirs = stateFor(doc, [javascript(cfg), autocompletion()])
      const ours = stateFor(doc, tjsEditorExtension(cfg))

      expect(ours.facet(language)).toBe(theirs.facet(language))

      const theirData = theirs.facet(javascriptLanguage.data)
      const ourData = ours.facet(javascriptLanguage.data)
      const onlyTheirs = theirData.filter((v) => !ourData.includes(v))
      const onlyOurs = ourData.filter((v) => !theirData.includes(v))
      expect(onlyTheirs.length).toBeGreaterThan(0) // apparatus: something differs
      for (const v of onlyTheirs)
        expect(Object.keys(v)).toEqual(['autocomplete'])
      expect(onlyOurs).toHaveLength(1)
      expect(Object.keys(onlyOurs[0])).toEqual(['autocomplete'])

      expect(new Set(ours.facet(EditorView.inputHandler))).toEqual(
        new Set(theirs.facet(EditorView.inputHandler))
      )
    })
  }
})

describe('#13: a real completion request shows each completion once', () => {
  beforeAll(() => GlobalRegistrator.register())
  afterAll(() => GlobalRegistrator.unregister())

  async function shown(doc: string, extensions: Extension) {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions,
      }),
      parent,
    })
    try {
      expect(startCompletion(view)).toBe(true)
      // The plugin debounces an explicit start (~50ms), then runs the sources.
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
        if (completionStatus(view.state) === 'active') break
      }
      return currentCompletions(view.state).map((c) => c.label)
    } finally {
      view.destroy()
      parent.remove()
    }
  }

  for (const ext of EXTENSIONS) {
    it(`${ext.name}: keywords and locals are not duplicated`, async () => {
      // `co` matches our `const` and javascript()'s `const`; `counter` is a local
      // both our scope model and localCompletionSource would offer.
      const got = await shown(
        'const counter = 1\nco',
        ext.make({ autocomplete })
      )
      expect(got).toContain('const')
      expect(got).toContain('counter')
      expect(got.filter((l) => l === 'const')).toHaveLength(1)
      expect(got.filter((l) => l === 'counter')).toHaveLength(1)
      expect(got.length).toBe(new Set(got).size)
    })
  }

  it('member completion reaches the live bindings through the real editor', async () => {
    const got = await shown(
      'const x = 1\nmarker.',
      tjsEditorExtension({ autocomplete })
    )
    expect(got).toContain('onlyTheConfiguredSourceKnowsThis')
  })
})
