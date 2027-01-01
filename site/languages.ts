/**
 * The languages of this site's examples and editors that tosijs-ui doesn't bring: `tjs`, and `ts`
 * converted to TJS. (`ajs` runs on the VM: see entry.ts.) Until tosijs-ui 1.23 it has a `tjs` of its
 * own, which these replace (Virta #6082).
 *
 * The compilers are files of this build, `/tjs-lang/*.js`, and load when an example on the page
 * first needs one. `prebuild` in tjs-site.config.ts puts them there.
 */
import { registerDialect } from 'tosijs-ui/live-example'
import { registerEditorMode } from 'tosijs-ui/code-editor'
import type * as Browser from '../src/lang/browser'
import type * as FromTS from '../src/lang/browser-from-ts'

const file = (name: string) => import(`/tjs-lang/${name}.js`)
const compiler = (): Promise<typeof Browser> => file('tjs-browser')
const converter = (): Promise<typeof FromTS> => file('tjs-browser-from-ts')

/** An example's `test` blocks run in its panel, and not while it compiles. */
const runTests = false

/**
 * A function for entry.ts to call, and not what importing this file does: package.json's `sideEffects`
 * lets a bundler drop a file that nothing is taken from, and it dropped this one without a word.
 */
export function registerLanguages() {
  registerDialect('tjs', {
    label: 'TJS',
    async transform(source) {
      return (await compiler()).tjs(source, { dialect: 'tjs', runTests })
    },
    async docs(source) {
      const { tjs, generateDocsMarkdown } = await compiler()
      const { types } = tjs(source, { dialect: 'tjs', runTests })
      // With nothing declared the generator says so in a sentence, which isn't worth a tab.
      return types && Object.keys(types).length
        ? generateDocsMarkdown(source, types)
        : ''
    },
  })

  // The pages under guides/examples/ts show the checks that a converted file makes. As plain
  // TypeScript, which is tosijs-ui's own `ts`, they would show none.
  registerDialect('ts', {
    label: 'TypeScript',
    editorMode: 'typescript',
    async transform(source) {
      const [{ tjs }, { fromTS }] = await Promise.all([compiler(), converter()])
      // No `dialect`: what the converter writes says which it is, and has JavaScript's semantics.
      return tjs((await fromTS(source, { emitTJS: true })).code, { runTests })
    },
  })

  registerEditorMode('tjs', async () =>
    (await import('../editors/codemirror/ajs-language')).tjsEditorExtension({
      typescript: true,
    })
  )
  registerEditorMode('ajs', async () =>
    (await import('../editors/codemirror/ajs-language')).ajsEditorExtension()
  )
}
