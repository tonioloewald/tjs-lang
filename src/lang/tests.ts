/**
 * TJS Inline Tests
 *
 * Extracts test blocks from TJS source and generates test runners.
 *
 * Syntax (TJS):
 *   test 'description' {
 *     assert(condition)
 *     expect(a).toBe(b)
 *   }
 *
 *   test {
 *     // Anonymous test
 *   }
 *
 *   mock {
 *     // Setup code that runs before each test
 *   }
 *
 * Syntax (TypeScript - embedded in comments):
 *   /*test 'description' {
 *     expect(add(2, 3)).toBe(5)
 *   }* /
 *
 *   This syntax survives TypeScript compilation, enabling literate
 *   programming for TypeScript: tests live alongside the code they
 *   verify, extracted and executed at runtime by TJS.
 *
 *   For TS developers who don't care about TJS: you still get inline
 *   tests that live with your code, literate development, and faster
 *   debug loops. Set `safety none` and keep living in your world.
 *
 * Output:
 *   - code: Clean source with tests stripped
 *   - tests: Array of extracted test definitions
 *   - testRunner: Generated code to execute tests
 */

import { tosiUnwrapSource } from '../unwrap-boxed'
import { blankDocComments } from '../strip-comments'
import { findEmbeddedTests, findTestBlocks } from './test-blocks'

export { findTestBlocks, type TestBlockSpan } from './test-blocks'

export interface ExtractedTest {
  description: string
  body: string
  line?: number
  /** Set by `tjs()` once extension calls in `body` are rewritten, so nothing rewrites twice. */
  extensionsRewritten?: boolean
}

export interface ExtractedMock {
  body: string
  line?: number
}

export interface TestExtractionResult {
  /** Source code with tests and mocks removed */
  code: string
  /** Extracted test definitions */
  tests: ExtractedTest[]
  /** Extracted mock/setup blocks */
  mocks: ExtractedMock[]
  /** Generated test runner code */
  testRunner: string
}

/**
 * Extract embedded tests from block comments
 *
 * Syntax:
 *   /*test 'description' {
 *     assert(condition)
 *   }* /
 *
 * This allows tests to be embedded in TypeScript files that would
 * otherwise strip out `test {}` blocks during TS compilation.
 */
function extractEmbeddedTests(source: string): ExtractedTest[] {
  return findEmbeddedTests(source).map(({ description, body, line }) => ({
    description,
    body,
    line,
  }))
}

/**
 * Extract inline tests from TJS source
 *
 * Note: Signature tests (from -> return types) are handled separately by the
 * transpiler in js.ts. This function only extracts explicit test blocks.
 */
export function extractTests(source: string): TestExtractionResult {
  const tests: ExtractedTest[] = []
  const mocks: ExtractedMock[] = []

  // Scan a view with TJS doc comments (`/# … #/`) blanked, offsets preserved, and slice the
  // original. A doc comment exists to QUOTE syntax, `test '…' { }` included, so what is inside
  // one is inert (TJS-SYNTAX.md) — and its content (backticked fragments of syntax) must not
  // reach the literal scanner either. `transpile` blanks before calling here; this function is
  // also PUBLIC (tosijs-ui runs live examples' inline tests through it on raw source), and every
  // doc-site example opening with a doc block reported zero tests until this did it itself.
  const scan = blankDocComments(source)

  // First, extract embedded tests from block comments (for TS compatibility)
  // These use syntax: /*test 'description' { ... }*/
  const embeddedTests = extractEmbeddedTests(scan)
  tests.push(...embeddedTests)

  // The blocks themselves: ONE recognizer, shared with the parser (`findTestBlocks`).
  let cleanCode = ''
  let copied = 0
  for (const block of findTestBlocks(source)) {
    const body = source.slice(block.bodyStart, block.bodyEnd).trim()
    if (block.kind === 'test')
      tests.push({
        description: block.description?.trim() || `test ${tests.length + 1}`,
        body,
        line: block.line,
      })
    else mocks.push({ body, line: block.line })
    // BLANK each block in place, newlines kept: the code returned here is what the parser and
    // every later pass report positions in. Cutting the blocks out, collapsing blank lines and
    // trimming made every compile error below a test block (or below a few comment lines,
    // which arrive here already blanked) name the wrong line — see `diagnostic-lines.test.ts`.
    cleanCode +=
      source.slice(copied, block.start) +
      source.slice(block.start, block.end).replace(/[^\n]/g, ' ')
    copied = block.end
  }
  cleanCode += source.slice(copied)

  // Generate test runner
  const testRunner = generateTestRunner(tests, mocks)

  return {
    code: cleanCode,
    tests,
    mocks,
    testRunner,
  }
}

/**
 * Generate test runner code
 */
/**
 * The runner `extractTests` returns (raw bodies) and `tjs()` returns (bodies rewritten with the
 * module's TJS semantics: `==`, bool coercion, extension calls). Exported for `js.ts`.
 *
 * A rewritten body references the runtime (`__tjs_rt.Eq(…)`), which it finds in the module
 * code it runs beside (`code + testUtils + 'return ' + testRunner`): `js.ts` counts test bodies
 * when it decides what the inline runtime carries.
 */
export function generateTestRunner(
  tests: ExtractedTest[],
  mocks: ExtractedMock[],
  /** More cases to run after the test blocks (`tjs()` passes its signature examples). */
  extraCases = ''
): string {
  if (tests.length === 0 && !extraCases) {
    return '// No tests defined'
  }

  const mockSetup = mocks.map((m) => m.body).join('\n')

  const testCases = tests
    .map(
      (t, i) => `
  // Test ${i + 1}: ${t.description}
  try {
    ${mockSetup}
    await (async () => {
      ${t.body}
    })()
    __results.push({ description: ${JSON.stringify(
      t.description
    )}, passed: true })
  } catch (__e) {
    __results.push({ description: ${JSON.stringify(
      t.description
    )}, passed: false, error: __e.message })
  }`
    )
    .join('\n')

  // Note: No comment before IIFE - ASI would break `return (async...)` if comment is between
  return `(async () => {
const __results = []
const __inconclusive = []

${testCases}
${extraCases}

// Compute summary (no console output - caller handles reporting)
const __passed = __results.filter(r => r.passed).length
const __failed = __results.filter(r => !r.passed).length

// Return summary. \`inconclusive\`: examples that could not be evaluated (their call threw);
// neither passed nor failed, and kept out of \`results\`, which hosts count.
return { passed: __passed, failed: __failed, results: __results, inconclusive: __inconclusive }
})()`.trim()
}

/**
 * Test utilities - assert and expect
 * Include this in the runtime or inject it
 */
export const assertFunction = `
function assert(condition, message) {
  if (!condition) {
    throw new Error(message || 'Assertion failed')
  }
}
`

/**
 * Expect API for richer test assertions
 * Uses deep equality, handles null/undefined correctly
 */
/**
 * THE `expect` harness. There is exactly one, and this is it.
 *
 * There used to be two: this one, and a near-copy inlined into
 * `emitters/js-tests.ts`. They drifted, in both directions at once — this one had
 * `toThrow` and no `toBeNaN`, the copy had `toBeNaN` and no `toThrow`. Which matchers a
 * user got therefore depended on which entry point ran their test, and the two entry points
 * are not distinguishable from the source: `tjs test file.tjs` failed with
 * `expect(...).toThrow is not a function` on a test that passed in the playground, and the
 * mirror image for `toBeNaN`. `docs.ts` `prettifyTestBody` documents ALL of them, so both
 * halves of the divergence were documented as working.
 *
 * It went unnoticed because `tjs test <file>` only began running inline tests at all this
 * release (`9619d02`); before that it printed "No .test.tjs files found" and exited 0.
 *
 * `js-tests.ts` now injects this string. Adding a matcher here reaches every runner, and
 * `test-harness-parity.test.ts` fails if one is documented and not implemented, or
 * implemented and not documented.
 */
export const expectFunction = `
function expect(actual) {
  // A tosijs proxy (a model part, e.g. calculator.x) is checked as the value it wraps, as
  // TJS's == does: expect(calculator.x).toBe(15) must compare the number, not the proxy.
  // The unwrap is THE one (\`UNWRAP_TOSI_SOURCE\`), under names of its own.
  ${tosiUnwrapSource('__expectTv', '__expectXv')}
  actual = __expectTv(actual)
  // #21: pair-memoized past the same checks — without the memo, comparing
  // shared-reference graphs (DAGs) walked all 2^depth unfolded paths (~61s at
  // depth 30) and distinct-but-cyclic graphs recursed forever. A revisited
  // pair is assumed equal (sound: any false short-circuits every .every()
  // straight to the top, so a memoized pair either proved true or is still in
  // progress higher in this stack). Lazily allocated — primitive and flat
  // compares never touch it. Same defect family lives in four sibling copies
  // (runtime Is, emitted inline Is, js-tests __deepEqual/formatValue); keep
  // them in sync (dag-safety.test.ts).
  const deepEqual = (a, b) => {
    let seen = null
    const go = (a, b) => {
      if (a === b) return true
      if (a === null || b === null) return a === b
      if (a === undefined || b === undefined) return a === undefined && b === undefined
      if (typeof a !== typeof b) return false
      // NaN equals NaN, as in the signature-test harness and Jest's toBe (#4119)
      if (typeof a === 'number' && a !== a && b !== b) return true
      if (typeof a !== 'object') return a === b
      if (Array.isArray(a) !== Array.isArray(b)) return false
      if (seen === null) seen = new WeakMap()
      let set = seen.get(a)
      if (set) {
        if (set.has(b)) return true
      } else {
        set = new WeakSet()
        seen.set(a, set)
      }
      set.add(b)
      if (Array.isArray(a)) {
        if (a.length !== b.length) return false
        return a.every((v, i) => go(v, b[i]))
      }
      const keysA = Object.keys(a)
      const keysB = Object.keys(b)
      if (keysA.length !== keysB.length) return false
      return keysA.every(k => go(a[k], b[k]))
    }
    return go(a, b)
  }

  // #21: raw JSON.stringify re-expands shared references — 2^depth output,
  // verified OOM at depth 28 under bun/JSC — and THROWS on true cycles,
  // eating the assertion message. Mark revisits as [shared] (collapses DAGs
  // and cycles alike) and hard-cap the output so no failure message can
  // allocate unboundedly.
  const format = (v) => {
    if (v === null) return 'null'
    if (v === undefined) return 'undefined'
    if (typeof v === 'string') return JSON.stringify(v)
    if (typeof v === 'object') {
      const seen = new WeakSet()
      let out
      try {
        out = JSON.stringify(v, (key, val) => {
          if (val !== null && typeof val === 'object') {
            if (seen.has(val)) return '[shared]'
            seen.add(val)
          }
          return val
        })
      } catch (e) {
        out = String(v)
      }
      if (typeof out === 'string' && out.length > 16384) {
        out = out.slice(0, 16384) + '…[truncated]'
      }
      return out
    }
    return String(v)
  }

  return {
    toBe(expected) {
      if (!deepEqual(actual, expected)) {
        throw new Error(\`Expected \${format(expected)} but got \${format(actual)}\`)
      }
    },
    toEqual(expected) {
      if (!deepEqual(actual, expected)) {
        throw new Error(\`Expected \${format(expected)} but got \${format(actual)}\`)
      }
    },
    toContain(item) {
      // Strings do SUBSTRING, arrays do membership — matching bun:test and jest.
      //
      // This used to be \`!Array.isArray(actual) || …\`, so a string could never pass: the
      // guard rejected it before looking at the content, and then reported
      // "Expected X to contain Y" — a CONTENT message for a TYPE refusal. Writing
      // \`expect(err.path).toContain('opts.x')\` in an example is what found it, against a
      // path that plainly did contain it.
      if (typeof actual === 'string') {
        // A non-string needle is refused on TYPE, and says so — the mirror of the defect
        // above. Reporting "Expected X to contain 234" would describe a comparison that
        // never happened.
        if (typeof item !== 'string') {
          throw new Error(
            \`toContain on a string needs a string needle, got \${typeof item} (\${format(item)})\`
          )
        }
        if (actual.indexOf(item) === -1) {
          throw new Error(\`Expected \${format(actual)} to contain \${format(item)}\`)
        }
        return
      }
      if (!Array.isArray(actual)) {
        throw new Error(
          \`toContain expects a string or an array, got \${typeof actual} (\${format(actual)})\`
        )
      }
      if (!actual.some(v => deepEqual(v, item))) {
        throw new Error(\`Expected \${format(actual)} to contain \${format(item)}\`)
      }
    },
    toThrow(message) {
      let threw = false
      let thrownMessage = ''
      try {
        if (typeof actual === 'function') actual()
      } catch (e) {
        threw = true
        thrownMessage = e.message || String(e)
      }
      if (!threw) {
        throw new Error('Expected function to throw but it did not')
      }
      if (message && !thrownMessage.includes(message)) {
        throw new Error(\`Expected error containing "\${message}" but got "\${thrownMessage}"\`)
      }
    },
    toBeTruthy() {
      if (!actual) {
        throw new Error(\`Expected \${format(actual)} to be truthy\`)
      }
    },
    toBeFalsy() {
      if (actual) {
        throw new Error(\`Expected \${format(actual)} to be falsy\`)
      }
    },
    toBeNull() {
      if (actual !== null) {
        throw new Error(\`Expected null but got \${format(actual)}\`)
      }
    },
    toBeUndefined() {
      if (actual !== undefined) {
        throw new Error(\`Expected undefined but got \${format(actual)}\`)
      }
    },
    toBeGreaterThan(n) {
      if (!(actual > n)) {
        throw new Error(\`Expected \${format(actual)} to be greater than \${n}\`)
      }
    },
    toBeLessThan(n) {
      if (!(actual < n)) {
        throw new Error(\`Expected \${format(actual)} to be less than \${n}\`)
      }
    },
    toBeNaN() {
      if (typeof actual !== 'number' || !Number.isNaN(actual)) {
        throw new Error(\`Expected NaN but got \${format(actual)}\`)
      }
    }
  }
}
`

/**
 * Combined test utilities (assert + expect)
 */
export const testUtils = assertFunction + '\n' + expectFunction

/**
 * Questions/Notes:
 *
 * Q1: Should mocks be scoped per-test or shared?
 *     Current: Each test runs all mocks before executing
 *
 * Q2: Should we support test.only / test.skip?
 *     Easy to add with syntax: test.only('...') { } or test.skip('...') { }
 *
 * Q3: Integration with playground?
 *     Playground could run extractTests() and show test results in a panel
 *
 * Q4: DOM tests - test.browser('desc') { }?
 *     SHELVED: Plan is to run tests in actual browser (playground)
 *     Happy-DOM is ~1MB packed, too heavy to bundle
 *     If needed later: lazy-load happy-dom only for Node/Bun DOM tests
 */
