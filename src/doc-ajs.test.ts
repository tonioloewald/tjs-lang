/**
 * Every AsyncJS block in the docs compiles, and every live one runs as the doc site runs it (#4170).
 *
 * `doc-snippets.test.ts` does this for TJS and reads no ```ajs fence, so the 180 blocks of the AsyncJS
 * book, its examples and DOCS-AJS.md were checked by whoever last opened the page.
 *
 * A live block gets the options its fence gives (`{"args": …}`), under the site's own caps
 * (`site/run-options.ts`). Many end in an error ON PURPOSE, so which errors a page shows is a list here:
 * a block that starts failing isn't on it, and one that stops failing leaves its line behind. One that
 * calls a model, or gets as far as the network, isn't judged past that point, and is counted.
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { transpile } from './lang/core'
import { AgentVM, systemClock, systemRandom } from './vm/index'
import { pageRunOptions } from '../site/run-options'

const ROOT = join(import.meta.dir, '..')
const pages = (dir: string) =>
  readdirSync(join(ROOT, dir))
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => `${dir}/${f}`)
const DOCS = [
  'DOCS-AJS.md',
  ...pages('guides'),
  ...pages('guides/sections'),
  ...pages('guides/ajs-book'),
  ...pages('guides/examples/ajs'),
]

interface Block {
  at: string
  doc: string
  code: string
  live: boolean
  options: Record<string, any>
}
const blocks = (doc: string): Block[] => {
  const text = readFileSync(join(ROOT, doc), 'utf8')
  const fence = /^```ajs(:[a-z]+)?[ \t]*(\{.*\})?\s*\n([\s\S]*?)^```\s*$/gm
  return [...text.matchAll(fence)].map((m) => ({
    at: `${doc}:${text.slice(0, m.index).split('\n').length}`,
    doc,
    code: m[3],
    live: m[1] !== undefined && m[1] !== ':static',
    options: m[2] ? JSON.parse(m[2]) : {},
  }))
}
const ALL = DOCS.flatMap(blocks)
const LIVE = ALL.filter((b) => b.live)

/** The errors each page's live blocks end in, in order, by how they begin: words the page itself has. */
const SHOWN: Record<string, string[]> = {
  'guides/ajs-book/ajs-calling-atoms.md': [
    'Fetch blocked: domain not in allowlist',
  ],
  'guides/ajs-book/ajs-contracts.md': [
    'Input validation failed: args do not match expected schema',
    'Input validation failed: args do not match expected schema',
    'Agent must return an object, got number',
    'Result does not match the declared result type',
    'helper shout returned a value that does not match its declared result',
    'Result does not match the declared result type',
  ],
  'guides/ajs-book/ajs-errors.md': [
    'config is not valid JSON',
    "'httpFetch': its input does not have the shape the atom declares",
  ],
  'guides/ajs-book/ajs-limits.md': [
    'Out of Fuel',
    'Out of Fuel',
    'Heap limit exceeded: guest state holds ~67MB',
    "'storeSet': the value exceeds the 4194304-byte membrane budget",
  ],
  'guides/ajs-book/ajs-sandbox.md': ['Out of Fuel'],
  'guides/examples/ajs/ajs-error-handling.md': [
    'config is not valid JSON',
    "'httpFetch': its input does not have the shape the atom declares",
  ],
  'guides/examples/ajs/fuel-limits.md': ['Out of Fuel', 'Out of Fuel'],
}

const vm = new AgentVM()
const compile = (code: string) =>
  transpile(code, { maxSourceBytes: 64 * 1024, atoms: vm.atoms as any }).ast

/** How a live block ends: 'model' and 'network' are as far as it can be taken here. */
async function ends(b: Block): Promise<string> {
  const ast = compile(b.code)
  if (JSON.stringify(ast).includes('"op":"llm')) return 'model'
  let asked = false
  const r = await vm.run(ast, b.options.args ?? {}, {
    ...pageRunOptions(b.options),
    capabilities: {
      clock: systemClock,
      random: systemRandom,
      fetch: async () => {
        asked = true
        throw new Error('there is no network in this test')
      },
    },
    context: {
      allowedFetchDomains: [
        'api.github.com',
        'itunes.apple.com',
        'api.open-meteo.com',
      ],
    },
  } as any)
  if (asked) return 'network'
  return r.error ? `error: ${r.error.message}` : 'ok'
}

describe('the AsyncJS blocks in the docs', () => {
  it('are found (apparatus)', () => {
    expect(ALL.length).toBeGreaterThan(150)
    expect(LIVE.length).toBeGreaterThan(130)
    expect(LIVE.some((b) => b.options.args)).toBe(true)
    // a fence this reads differently from the site would be skipped without a word
    const fences = DOCS.map((d) => readFileSync(join(ROOT, d), 'utf8')).join(
      '\n'
    )
    expect(ALL.length).toBe([...fences.matchAll(/^```ajs/gm)].length)
  })

  for (const b of ALL)
    it(`${b.at} compiles`, () => {
      expect(() => compile(b.code)).not.toThrow()
    })

  const byPage = Map.groupBy(LIVE, (b) => b.doc)
  for (const [doc, live] of byPage)
    it(`${doc}: ${live.length} live, ending as the page says`, async () => {
      const errors: string[] = []
      for (const b of live) {
        const end = await ends(b)
        if (end.startsWith('error: ')) errors.push(end.slice(7))
      }
      const shown = SHOWN[doc] ?? []
      expect(
        errors.map((e, i) =>
          shown[i] && e.startsWith(shown[i]) ? shown[i] : e
        )
      ).toEqual(shown)
    })

  it('and each of those errors is in the words of its page', () => {
    const words = (text: string) => text.replace(/[\s`]+/g, ' ')
    for (const [doc, errors] of Object.entries(SHOWN)) {
      const page = words(readFileSync(join(ROOT, doc), 'utf8'))
      expect(errors.filter((e) => !page.includes(words(e)))).toEqual([])
    }
  })
})
