/**
 * E2E tests for playground example markdown files.
 *
 * Loads examples directly from guides/examples/ and verifies:
 * - TJS examples transpile without errors
 * - AJS examples parse without errors
 * - Metadata and structure are valid
 */

import { describe, test, expect } from 'bun:test'
import { loadExamples, loadExample } from './test-examples'
import { tjs } from './lang'
import { transpile } from './index'
import { existsSync } from 'fs'
import { dirname, join } from 'path'
import { moduleLoaderFor } from './lang/module-loader'

const ROOT = join(import.meta.dir, '..')

const tjsExamples = loadExamples(join(ROOT, 'guides/examples/tjs'))
const ajsExamples = loadExamples(join(ROOT, 'guides/examples/ajs'))

describe('loadExample helper', () => {
  test('extracts metadata, title, language, and code', () => {
    // A page that is still a runnable example (hello-tjs became a static chapter).
    const ex = loadExample(join(ROOT, 'guides/examples/tjs/honest-equality.md'))
    expect(ex.title).toBeTruthy()
    expect(ex.code).toBeTruthy()
    expect(ex.language).toBe('tjs')
    expect(ex.metadata.section).toBe('tjs')
    expect(ex.metadata.type).toBe('example')
  })

  test('extracts description', () => {
    const ex = loadExample(join(ROOT, 'guides/examples/ajs/hello-world.md'))
    expect(ex.description).toContain('smallest complete one')
  })
})

describe('TJS examples transpile', () => {
  for (const ex of tjsExamples) {
    if (ex.language !== 'tjs') continue

    test(`${ex.title} (${ex.path.split('/').pop()})`, () => {
      // Transpiles without throwing. NOT `code.length > 0`, which measured the wrong thing:
      // an example that is entirely `test` blocks legitimately emits nothing once they are
      // extracted, and the old assertion only passed because `/*# … */` doc comments were
      // valid JavaScript and therefore SHIPPED INTO THE EMITTED OUTPUT. `js-footgun-fixes`
      // emitted 265 characters, all of them comment and none of them code. Now that `/# … #/`
      // is blanked, the same file emits nothing — correctly — and the assertion went red for
      // an improvement.
      const result = tjs(ex.code, { runTests: false })
      expect(result.code).toBeDefined()
      expect(typeof result.code).toBe('string')
    })
  }
})

describe('TJS examples with inline tests', () => {
  // An example's tests run with its imports loaded, as `tjs check` and the page run them
  // (`moduleLoaderFor`, 0.14.1).
  //
  // Until 2026-12-25 six pages were skipped here as "uses imports". That stopped being a
  // reason when imports became loadable: Built-in Types and Predicate Types have tests that
  // pass once `tjs-lang` is loaded, two of the six have no tests at all, and without a
  // loader the other tests were not failing anyway, only inconclusive (#4628). A skip list
  // has hidden a real failure here before: 'Schema Validation' sat on it with no imports
  // at all, and shipped a failing signature example to the live playground.
  //
  // What is left is a page whose import is a package this repository does not install. Its
  // tests cannot run here, so they are inconclusive. Each is listed with the package, and
  // the list is held to its reason both ways.
  const NOT_INSTALLED: Record<string, string> = {
    'Date Formatting (with import)': 'date-fns',
    'Lodash Utilities (with import)': 'lodash-es',
  }

  test('every page listed as unrunnable imports a package that is not installed', () => {
    const stale = Object.entries(NOT_INSTALLED).filter(([title, pkg]) => {
      const ex = tjsExamples.find((e) => e.title === title)
      // an entry naming a page that no longer exists is stale too
      if (!ex?.code) return true
      const imported = new RegExp(
        `^\\s*import\\s[^\\n]*from\\s+['"]${pkg}['"]`,
        'm'
      ).test(ex.code)
      return !imported || existsSync(join(ROOT, 'node_modules', pkg))
    })
    expect(stale.map(([title]) => title)).toEqual([])
  })

  for (const ex of tjsExamples) {
    if (ex.language !== 'tjs') continue

    test(`${ex.title} tests pass`, () => {
      // a label beside the page, so a relative import resolves from where the page is
      const file = join(dirname(ex.path), 'example.tjs')
      // the module runs during the test run, and what it prints is not this lane's output
      const log = console.log
      console.log = () => {}
      let results: any[]
      try {
        results =
          tjs(ex.code, {
            runTests: 'report',
            filename: file,
            moduleLoader: moduleLoaderFor(file, ex.code, file),
          }).testResults || []
      } finally {
        console.log = log
      }
      // inconclusive is not a failure: an async signature example runs on the page (#3826)
      const failures = results.filter((t: any) => !t.passed && !t.inconclusive)
      if (failures.length > 0) {
        const msgs = failures.map((f: any) => `${f.description}: ${f.error}`)
        throw new Error(`Test failures:\n${msgs.join('\n')}`)
      }
      // A test that could not run because an IMPORT could not be loaded is one this lane
      // should have run, unless the page is listed above (and a listed page must be one).
      const unloaded = results.some(
        (t: any) => t.inconclusive && /could not be loaded/.test(t.error ?? '')
      )
      expect({ title: ex.title, unloaded }).toEqual({
        title: ex.title,
        unloaded: ex.title in NOT_INSTALLED,
      })
    })
  }
})

describe('AJS examples parse', () => {
  for (const ex of ajsExamples) {
    if (!ex.code) continue

    test(`${ex.title} (${ex.path.split('/').pop()})`, () => {
      const result = transpile(ex.code)
      expect(result.ast).toBeDefined()
      expect(result.error).toBeUndefined()
    })
  }
})

describe('Example metadata', () => {
  const allExamples = [...tjsExamples, ...ajsExamples]

  test('all examples have titles', () => {
    for (const ex of allExamples) {
      expect(ex.title).toBeTruthy()
    }
  })

  test('all examples have section metadata', () => {
    for (const ex of allExamples) {
      if (!ex.metadata.section) continue // some may be docs, not examples
      expect(['tjs', 'ajs']).toContain(ex.metadata.section)
    }
  })

  test('all examples have code blocks', () => {
    for (const ex of allExamples) {
      expect(ex.code.length).toBeGreaterThan(0)
    }
  })

  test('TJS examples use ```tjs fence', () => {
    for (const ex of tjsExamples) {
      if (ex.metadata.section !== 'tjs') continue
      // Allow 'javascript' for non-TJS code (e.g. React comparison)
      if (ex.language === 'javascript') continue
      expect(ex.language).toBe('tjs')
    }
  })

  test('AJS examples use ```ajs fence', () => {
    for (const ex of ajsExamples) {
      expect(ex.language).toBe('ajs')
    }
  })
})
