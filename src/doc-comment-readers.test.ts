/**
 * No reader of a TJS or AJS file reads a doc comment's text as code (0.14.7 review, M4).
 *
 * To the compiler a `/# … #/` doc comment is a comment. To a JavaScript lexer it is PROSE
 * read as code: an apostrophe in it opens a string that runs to the next apostrophe in the
 * file, a backtick opens a template, a block-comment opener opens a comment. #5190 fixed that
 * for the scan that FINDS doc comments. Every other reader of a file's raw text still lexed the
 * prose. Measured at that commit with ONE apostrophe in a doc comment: `tjs()` itself refused
 * the file if a string further down held `//` (any URL: "Unterminated string constant"),
 * because it stripped line comments before it blanked doc comments; `tjs emit`'s sidecar
 * markdown lost every function below the comment and the `.d.ts` lost its JSDoc; `tjs run`
 * printed a warning that `// tjs-ignore` silences under `tjs check`; `Eval` refused a snippet;
 * `graduate` left a file unconverted. An even number of apostrophes hid most of it.
 *
 * THE RULE. A function that is handed a file's text blanks its doc comments first
 * (`blankDocComments`: offsets and lines kept). The JavaScript lexer (`scanLiterals` and its
 * views in `strip-comments.ts`), acorn and every regex then read a text in which a doc comment
 * is whitespace, which is what the compiler compiles.
 *
 * The lexer itself is NOT made doc-comment-aware, and that is a decision, not an omission:
 *   - it also reads text that is not TJS (TypeScript in `fromTS`, third-party JavaScript in
 *     the import resolver, the compiler's own intermediate and emitted text), and the doc
 *     comment rule misreads valid JavaScript there: in `if (x) /#b/.test(s)` the `/` follows a
 *     `)`, so the lexer takes it for a division, and a `#/` on a later line then closes a
 *     "doc comment" (measured at the end of this file);
 *   - acorn (`switchToGiven`) and the plain regexes in `generateDocs` and `generateDTS` do not
 *     go through the lexer, so they need the text blanked whatever the lexer knows.
 *
 * Three checks:
 *   1. BEHAVIOUR. Every reader runs on a file whose doc comment holds (a) an odd number of
 *      apostrophes, (b) an even number, (c) one backtick, (d) a block-comment opener, (e) a
 *      line-comment opener, (f) the syntax a doc comment is there to quote, and must return
 *      what it returns for the same file with that text replaced by harmless text of the same
 *      length. Same length, so offsets and lines are compared too.
 *   2. EXPORTS. Every function exported by the language entry points, the editor entry point
 *      and the reader modules is classified here, by name: a reader (it has a row), or not
 *      (with the reason). An export added later fails until it is classified.
 *   3. IMPORTERS. Every module that imports one of the lexer's views says where its text had
 *      its doc comments blanked. Parsed, by readdir, so a new module fails by name.
 *
 * And three smaller ones: blank to a reader is not gone from the file (a rewrite keeps the
 * comment); `tjs run` and `tjs check` agree, through the real CLI too; and a plain JavaScript
 * file is read as it stands.
 *
 * KNOWN BLIND, and held here as such: `collectScopeSymbols` in `tjs-lang/editors` (see
 * `KNOWN_BLIND` for why this change could not reach it). It fails the day it is fixed.
 *
 * WHAT IT CANNOT SEE: a reader that is not exported from a module listed in `MODULES`; a
 * function in a module already listed as `blanks` that forgets to; a reader that takes a file
 * PATH (the CLI commands: they are covered through `checkSource`, `reportWarnings`,
 * `transpileTjsFile` and one subprocess row); the editors' own tokenizers
 * (`editors/codemirror`), which do not know doc comments at all.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import ts from 'typescript'

import * as lang from './lang/index'
import * as transpilerEntry from './lang/transpiler'
import * as browserEntry from './lang/browser'
import * as coreEntry from './lang/core'
import * as editorsEntry from '../editors/index'
import * as stripComments from './strip-comments'
import * as moduleConstantsModule from './lang/module-constants'
import * as declaredClasses from './lang/declared-classes'
import * as dialect from './lang/dialect'
import * as sourceAlign from './lang/source-align'
import * as testBlocks from './lang/test-blocks'
import * as tjsIgnore from './lang/tjs-ignore'
import * as tests from './lang/tests'
import * as docs from './lang/docs'
import * as dts from './lang/emitters/dts'
import * as graduateModule from './lang/graduate'
import * as switchToGivenModule from './lang/switch-to-given'
import * as cliWarnings from './cli/warnings'
import * as checkReport from './cli/check-report'
import * as emitterJs from './lang/emitters/js'
import * as emitterAst from './lang/emitters/ast'
import * as parser from './lang/parser'
import * as parserAgent from './lang/parser-agent'
import * as linter from './lang/linter'
import * as evalModule from './lang/eval'
import * as moduleLoader from './lang/module-loader'
import * as transpileFile from './bun-plugin/transpile-file'
import { AgentVM } from './vm/vm'

const ROOT = join(import.meta.dir, '..')

// ---------------------------------------------------------------------------------------
// What a doc comment may hold, and the harmless text each is compared with.
// ---------------------------------------------------------------------------------------

interface Variant {
  what: string
  /** What the doc comment holds. */
  prose: string
  /** Harmless text of the same length, with the same line breaks. */
  twin: string
}

/**
 * The four the review names, and a fifth it did not: a line-comment opener, which is what
 * any URL in a doc comment holds. The twin replaces only the hostile characters.
 */
const LEXICAL: Variant[] = [
  ['an odd number of apostrophes', "what it's for, and nothing else"],
  ['an even number of apostrophes', "it's what it's for"],
  ['one backtick', 'a backtick is ` and it opens a template'],
  ['a block-comment opener', 'a block comment opens with /* and'],
  ['a line-comment opener', 'the rest is at https://example.com/shelf'],
].map(([what, prose]) => ({
  what,
  prose,
  twin: prose.replace(/['`]/g, '_').replace(/\/[*/]/g, '__'),
}))

/**
 * The last is the same class too: a doc comment exists to QUOTE syntax, so what it quotes must
 * be as inert to every reader as it is to the compiler. Here the words are the hazard, so the
 * twin replaces every one of them.
 */
const QUOTED = [
  'export function ghost(a: 1): 1 { return LIMIT }',
  'class Ghost { constructor() {} }',
  'const ghoul = new Ghost()',
  '/* tjs <- ghost.ts */',
  "/*test 'ghost' { expect(1).toBe(2) }*/",
  '// tjs-ignore switch-advisory: quoted, so it silences nothing',
  "test 'ghost' { expect(1).toBe(2) }",
  'switch (LIMIT) { case 1: break }',
  'return ghoul',
].join('\n')

const VARIANTS: Variant[] = [
  ...LEXICAL,
  {
    what: 'the syntax it documents',
    prose: QUOTED,
    twin: QUOTED.replace(/\S/g, 'x'),
  },
]

/**
 * A TJS module with something for every reader to find BELOW the doc comment. The comment
 * closes on its last line of text, so a reader that takes `//` in it for a line comment loses
 * the close; and a string further down holds `//`, which a reader that lost its place in an
 * apostrophe takes for a comment.
 */
const tjsFile = (prose: string) => `/#
# A shelf

${prose} #/
const LIMIT = 10
export const HOME = 'https://example.com/shelf'

Type Name {
  description: 'a name'
  example: 'Ada'
}

/**
 * Adds two numbers.
 */
export function add(a: 1, b: 2): 3 {
  return a + b
}

/#
second
#/
export function greet(name: 'Ada'): 'Hello, Ada' {
  const spare = 1
  return name.length < LIMIT ? 'Hello, ' + name : name
}

class Point {
  constructor(x: 0) {
    this.x = x
  }
}

export function pick(kind: 'a'): 1 {
  // tjs-ignore switch-advisory: this file is about the comment at the top
  switch (kind) {
    case 'a':
      return 1
    default:
      return 2
  }
}

/*test 'embedded' {
  expect(add(2, 2)).toBe(4)
}*/

test 'adds' {
  expect(add(1, 2)).toBe(3)
}
`

/** AJS has doc comments too (`preprocessAgentSource` blanks them). */
const ajsFile = (prose: string) => `/#
${prose}
#/
function double(n: 2) {
  /#
  second
  #/
  let twice = n * 2
  return { twice }
}
`

/** A converted file: the marker below the doc comment is what gives it JS semantics. */
const convertedFile = (prose: string) => `/#
${prose}
#/
/* tjs <- shelf.ts */
export function add(a: 0.0, b: 0.0): 0.0 {
  return a + b
}
`

/** A converted file `graduate` can take all the way to native TJS. */
const graduatingFile = (prose: string) => `/* tjs <- shape.ts */
/#
${prose}
#/
class Point {
  constructor(x: 0.0) {
    this.x = x
  }
}

export function make(kind: 'a'): 0.0 {
  switch (kind) {
    case 'a':
      return new Point(1).x
    default:
      return new Point(2).x
  }
}
`

/** Source whose preprocessed offsets are its own, so a parsed node indexes the raw text. */
const jsdocFile = (prose: string) => `/#
${prose}
#/
/**
 * Adds two numbers.
 */
function add(a, b) {
  return a + b
}
`

/** Snippets for `Eval`: statements (it returns), and an expression. */
const statements = (prose: string) => `/#\n${prose}\n#/\nreturn a + b`
const expression = (prose: string) => `/#\n${prose}\n#/\na + b`

// ---------------------------------------------------------------------------------------
// Comparing what two runs returned.
// ---------------------------------------------------------------------------------------

function serialize(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v) => {
      if (v instanceof Map) return { $map: [...v] }
      if (v instanceof Set) return { $set: [...v] }
      if (v instanceof RegExp) return { $regex: String(v) }
      if (typeof v === 'function') return '[function]'
      if (typeof v === 'bigint') return `${v}n`
      return v
    }) ?? 'undefined'
  )
}

/**
 * What a reader returned for a doc comment holding `prose`, with the prose itself written as
 * `twin`: a reader may hand the comment's text back (`extractDocComments`, `extractTests`),
 * and that is not a difference.
 */
async function outcome(
  run: (prose: string) => unknown,
  prose: string,
  twin: string
): Promise<string> {
  let text: string
  try {
    text = serialize(await run(prose))
  } catch (e: any) {
    text = `THREW ${e?.message ?? e}`
  }
  const quoted = (s: string) => JSON.stringify(s).slice(1, -1)
  return text.split(quoted(prose)).join(quoted(twin))
}

/** Everything `console.error` is given while `fn` runs. */
function stderrOf(fn: () => void): string[] {
  const lines: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => void lines.push(args.join(' '))
  try {
    fn()
  } finally {
    console.error = original
  }
  return lines
}

const scratch = mkdtempSync(join(tmpdir(), 'tjs-doc-readers-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
/** A path for readers that resolve imports against the file's directory. */
const SHELF = join(scratch, 'shelf.tjs')

const transpiled = (source: string) => lang.tjs(source, { runTests: false })

/** The line of the fixture's `switch`, which is where its advisory is reported. */
const switchLine = (source: string) =>
  source.slice(0, source.indexOf('switch (kind)')).split('\n').length

// ---------------------------------------------------------------------------------------
// 1 + 2. The readers, by exported name. `fn` is the exported function (a name exported by two
// entry points as two functions gets a row for each); `p` is what the doc comment holds.
// ---------------------------------------------------------------------------------------

type Run = (fn: any, p: string) => unknown

const READERS: Record<string, Run> = {
  // --- the compiler -------------------------------------------------------------------
  tjs: (fn, p) => fn(tjsFile(p), { runTests: false }),
  transpileToJS: (fn, p) => fn(tjsFile(p), { runTests: false }),
  tjsWithCache: (fn, p) =>
    fn(tjsFile(p), { runTests: false }, new lang.MetadataCache()),
  // what `tjs run` and the Bun plugin compile a file with
  transpileTjsFile: (fn, p) => fn(SHELF, tjsFile(p), { runTests: false }),
  parse: (fn, p) => fn(tjsFile(p), { dangerouslySkipTests: true }),
  preprocess: (fn, p) => fn(tjsFile(p), { dangerouslySkipTests: true }),
  lint: (fn, p) => fn(tjsFile(p)),
  extractTests: (fn, p) => fn(tjsFile(p)),
  findTestBlocks: (fn, p) => fn(tjsFile(p)),
  findEmbeddedTests: (fn, p) => fn(tjsFile(p)),
  extractTDoc: (fn, p) => {
    const source = jsdocFile(p)
    const { ast } = lang.parse(source, { dangerouslySkipTests: true })
    return fn(
      source,
      ast.body.find((n: any) => n.type === 'FunctionDeclaration')
    )
  },
  // --- what `tjs emit` writes beside the JavaScript ------------------------------------
  generateDocs: (fn, p) => fn(tjsFile(p)),
  generateDocsMarkdown: (fn, p) => fn(tjsFile(p), transpiled(tjsFile(p)).types),
  generateDTS: (fn, p) => fn(transpiled(tjsFile(p)), tjsFile(p)),
  // --- the doc comments themselves ------------------------------------------------------
  findDocCommentSpans: (fn, p) => fn(tjsFile(p)),
  extractDocComments: (fn, p) => fn(tjsFile(p)),
  blankDocComments: (fn, p) => fn(tjsFile(p)),
  // --- which language is this: a real marker below the comment, and a file with none -------
  hasConversionMarker: (fn, p) => [fn(convertedFile(p)), fn(tjsFile(p))],
  dialectForSource: (fn, p) => [
    fn('shelf.tjs', convertedFile(p)),
    fn('shelf.tjs', tjsFile(p)),
  ],
  // --- converted file to native TJS -----------------------------------------------------
  graduate: (fn, p) => fn(graduatingFile(p)),
  switchToGiven: (fn, p) => fn(graduatingFile(p)),
  dropRedundantNew: (fn, p) => fn(graduatingFile(p)),
  declaredClassNames: (fn, p) => fn(tjsFile(p)),
  // --- passes of the compiler, called on a raw file --------------------------------------
  moduleConstants: (fn, p) => fn(tjsFile(p)),
  moduleJsonConstants: (fn, p) => fn(tjsFile(p)),
  atTopLevel: (fn, p) => {
    const source = tjsFile(p)
    let bits = ''
    for (let at = 0; at <= source.length; at++)
      bits += fn(source, at) ? '1' : '0'
    return bits
  },
  alignSources: (fn, p) => {
    const source = tjsFile(p)
    const processed = lang.preprocess(source, {
      dangerouslySkipTests: true,
    }).source
    const alignment = fn(source, processed)
    const offsets: Array<number | undefined> = []
    for (let at = 0; at < processed.length; at++)
      offsets.push(alignment.userOffset(at))
    return { offsets, unmatched: [...alignment.unmatchedUserNames].sort() }
  },
  // --- suppressions: `tjs check`, `tjs run` and `tjs emit` -------------------------------
  applySuppressions: (fn, p) => {
    const source = tjsFile(p)
    return fn(
      [
        {
          code: 'switch-advisory',
          line: switchLine(source),
          severity: 'warning',
        },
      ],
      source
    )
  },
  checkSource: (fn, p) => fn(tjsFile(p), SHELF),
  reportWarnings: (fn, p) => {
    const source = tjsFile(p)
    const { diagnostics } = transpiled(source)
    return stderrOf(() => fn(SHELF, diagnostics, source))
  },
  // --- AJS --------------------------------------------------------------------------------
  transpile: (fn, p) => fn(ajsFile(p)),
  transpileWithCache: (fn, p) => fn(ajsFile(p), {}, new lang.MetadataCache()),
  ajs: (fn, p) => fn(ajsFile(p)),
  parseAgentSource: (fn, p) => fn(ajsFile(p)),
  preprocessAgentSource: (fn, p) => fn(ajsFile(p)),
  createAgent: async (fn, p) => {
    const agent = fn(ajsFile(p), new AgentVM())
    return {
      signature: agent.signature,
      ast: agent.ast,
      ran: await agent({ n: 4 }),
    }
  },
  Eval: async (fn, p) => {
    const run = async (code: string) =>
      (await fn({ code, context: { a: 1, b: 2 } })).result ?? 'no result'
    return [await run(statements(p)), await run(expression(p))]
  },
  SafeFunction: async (fn, p) => {
    const safe = await fn({ body: statements(p), params: ['a', 'b'] })
    return (await safe(1, 2)).result ?? 'no result'
  },
}

/**
 * Readers this file knows to be BLIND, with the reason nothing here fixes them. Each must
 * still differ on some variant: when one stops differing, this fails and the name moves to
 * `READERS`, so a fix cannot go unrecorded and the gap cannot be forgotten.
 */
const KNOWN_BLIND: Record<string, { run: Run; why: string }> = {
  collectScopeSymbols: {
    run: (fn, p) => fn(tjsFile(p)),
    why:
      'it parses with acorn-loose, which reads a backtick or a block-comment opener in a ' +
      'doc comment as the start of a literal. The editors tree cannot import the lexer ' +
      '(tsconfig.editors.json has rootDir `editors`, so `../src/strip-comments` is TS6059), ' +
      'and it has no tokenizer of its own that knows a doc comment.',
  },
  scopeCaptureEpilogue: {
    run: (fn, p) => fn(tjsFile(p), 'capture'),
    why: 'it is built from collectScopeSymbols',
  },
}

/** The lexer and the views built on it: each reads a doc comment's text as code. */
const LEXER_VIEWS = [
  'scanLiterals',
  'maskLiterals',
  'maskLiteralsKeepComments',
  'stripComments',
  'stripLineComments',
  'blankSignatureComments',
  'commentRanges',
  'splitTopLevel',
  'splitTopLevelTrimmed',
  'findUnsafeSpans',
  'maskUnsafe',
  'unsafeRuleSpans',
  'stripUnsafeMarkers',
  'trimTrailingWhitespace',
  'isRegexStart',
  'findRegexEnd',
]

/** Exported functions that are not handed a TJS or AJS file's text, and why. */
const NOT_READERS: Record<string, string[]> = {
  'the JavaScript lexer and its views: they read text whose doc comments a reader has already blanked. A doc comment IS code to them, which the apparatus rows rely on':
    LEXER_VIEWS,
  'takes a view or a fragment its caller built, or no source at all': [
    'matchingBrace',
    'isEscapedAt',
    'hashbangOf',
    'commentSafe',
    'blankKeepingNewlines',
    'countNewlines',
    'keepLineCount',
    'replaceKeepingLines',
    'clearLiteralCache',
    'clearMaskCache',
    'constructsDeclaredClass',
    'newExpressionPattern',
    'generateTestRunner',
    'prettifyTestBody',
  ],
  'reads a file NAME, not its text': [
    'dialectForFilename',
    'sourceKindForFilename',
  ],
  'reads the file at a path and hands its text to a reader above (`checkSource`, `parse`)':
    ['checkFile', 'ModuleLoader', 'inMemoryFileSystem'],
  'asks only whether the text holds the word `wasm`, to decide whether imports are worth loading: a mention in prose costs time, never a result':
    ['moduleLoaderFor'],
  'hashes every byte: a different comment is a different file': [
    'hashSource',
    'hashSourceSync',
  ],
  'takes EMITTED JavaScript, which has no doc comments (the compiler blanked them)':
    ['stripModuleSyntax', 'stripTjsPreamble', 'stripExports'],
  'takes a parsed program, a parsed function or a report, not text': [
    'validateSingleFunction',
    'extractFunctions',
    'getToolDefinitions',
    'toolParameters',
    'extractLiteralValue',
    'getLocation',
    'createChildContext',
    'lookupVariable',
    'parseParameter',
    'fromError',
    'hasErrors',
    'warningCount',
  ],
  'takes the parsed function and the text `parseAgentSource` returned with it, already blanked; reached through `transpile`, above':
    ['transformFunction', 'transformBlock', 'transformStatement'],
  'a helper of the emitter or the linter, handed the text `preprocess` returned (`originalSource`, already blanked), a test body, or the emitted JavaScript':
    [
      'extractFunctionReturnType',
      'transformExtensionCalls',
      'extensionDispatchers',
      'prepareTestImports',
      'emittedModuleError',
      'generateInlineValidation',
      'generateInlineWrapper',
      'fullPrelude',
      'jsdocDescription',
    ],
  'takes a `$predicate` source, which is JavaScript handed straight to acorn: a doc comment there is a syntax error, not prose':
    [
      'verifyPredicate',
      'compilePredicate',
      'emitVerifiedPredicate',
      'createPredicateEvaluator',
      'trustPredicate',
      'isTrustedPredicate',
      'suggest',
      'effectfulFromAtoms',
      'formatPredicateDiagnostics',
      'canonicalizePredicate',
      'predicateKey',
      'compilePredicateSchema',
      'validatePredicateSchema',
      'PredicateFuelExhausted',
      'PredicateNotVerifiedError',
    ],
  'takes a type, an example value or one annotation, not a file': [
    'typeDescriptorToTS',
    'typeDescriptorToJSONSchema',
    'exampleToJSONSchema',
    'functionMetaToJSONSchema',
    'inferTypeFromValue',
    'parseReturnType',
    'typeForName',
    'typeNameExample',
    'typeToString',
    'typeArgumentSource',
    'isDictDefaultParam',
    'isTypeNameAnnotation',
    'literalUnionValues',
    'refuseNonNegativeDecimal',
    'Schema',
  ],
  'the runtime, wasm, caches, diagnostics and error classes: values, blocks and codes':
    [
      'checkType',
      'validateArgs',
      'wrap',
      'error',
      'isError',
      'typeOf',
      'installRuntime',
      'emitRuntimeWrapper',
      'wasmReady',
      'isWasmEnabled',
      'setWasmEnabled',
      'wasmStatus',
      'compileToWasm',
      'instantiateWasm',
      'registerWasmBlock',
      'compileWasmBlocks',
      'MetadataCache',
      'TestImportCache',
      'getGlobalCache',
      'setGlobalCache',
      'diagnosticText',
      'isDiagnosticCode',
      'SyntaxError',
      'TranspileError',
      'TypeError',
      'introspectValue',
    ],
}

/** Every module whose exported functions are classified above. */
const MODULES: Record<string, Record<string, unknown>> = {
  'src/lang/index.ts': lang,
  'src/lang/transpiler.ts': transpilerEntry,
  'src/lang/browser.ts': browserEntry,
  'src/lang/core.ts': coreEntry,
  'editors/index.ts': editorsEntry,
  'src/strip-comments.ts': stripComments,
  'src/lang/module-constants.ts': moduleConstantsModule,
  'src/lang/declared-classes.ts': declaredClasses,
  'src/lang/dialect.ts': dialect,
  'src/lang/source-align.ts': sourceAlign,
  'src/lang/test-blocks.ts': testBlocks,
  'src/lang/tjs-ignore.ts': tjsIgnore,
  'src/lang/tests.ts': tests,
  'src/lang/docs.ts': docs,
  'src/lang/emitters/dts.ts': dts,
  'src/lang/graduate.ts': graduateModule,
  'src/lang/switch-to-given.ts': switchToGivenModule,
  'src/cli/warnings.ts': cliWarnings,
  'src/cli/check-report.ts': checkReport,
  // the modules the entry points above are built from, for what they export besides
  'src/lang/emitters/js.ts': emitterJs,
  'src/lang/emitters/ast.ts': emitterAst,
  'src/lang/parser.ts': parser,
  'src/lang/parser-agent.ts': parserAgent,
  'src/lang/linter.ts': linter,
  'src/lang/eval.ts': evalModule,
  'src/lang/module-loader.ts': moduleLoader,
  'src/bun-plugin/transpile-file.ts': transpileFile,
}

/** name -> each DISTINCT function exported under it, and the modules that export it. */
const exported = new Map<string, Array<{ fn: unknown; from: string[] }>>()
for (const [path, module] of Object.entries(MODULES))
  for (const [name, value] of Object.entries(module)) {
    if (typeof value !== 'function') continue
    const sameName = exported.get(name) ?? []
    const same = sameName.find((e) => e.fn === value)
    if (same) same.from.push(path)
    else sameName.push({ fn: value, from: [path] })
    exported.set(name, sameName)
  }

describe('apparatus', () => {
  // If the raw lexer read the two files the same way, the rows below would pass with no fix.
  for (const { what, prose, twin } of LEXICAL)
    it(`${what}: the JavaScript lexer reads the two files differently`, () => {
      expect(twin.length).toBe(prose.length)
      expect(twin).not.toBe(prose)
      const read = (p: string) =>
        serialize(stripComments.scanLiterals(tjsFile(p)))
      expect(read(prose)).not.toBe(read(twin))
      // and the comment is one the compiler recognises, text and all
      expect(stripComments.extractDocComments(tjsFile(prose))[0]).toContain(
        prose
      )
    })

  it('the quoted syntax is a doc comment too, and its twin has no word of it', () => {
    const { prose, twin } = VARIANTS[VARIANTS.length - 1]
    expect(twin.length).toBe(prose.length)
    expect(twin.split('\n').length).toBe(prose.split('\n').length)
    expect(/[a-wyz]/i.test(twin)).toBe(false)
    expect(stripComments.extractDocComments(tjsFile(prose))[0]).toContain(prose)
  })

  it('the fixtures give every kind of reader something to lose', async () => {
    const source = tjsFile('plain')
    const found = lang.generateDocs(source).items
    expect(
      found.map((i) => (i.type === 'doc' ? 'doc' : i.name)).join(' ')
    ).toBe('doc add greet Point pick')
    const declarations = lang.generateDTS(transpiled(source), source)
    expect(declarations).toContain('/** Adds two numbers. */')
    expect(declarations).toContain('/** a name */')
    expect(testBlocks.findTestBlocks(source).length).toBe(1)
    expect(testBlocks.findEmbeddedTests(source).length).toBe(1)
    // the pass knows the constant (it refuses it, for being read outside a predicate)
    expect([
      ...moduleConstantsModule.moduleConstants(source).refused.keys(),
    ]).toEqual(['LIMIT'])
    expect(declaredClasses.declaredClassNames(source)).toEqual(['Point'])
    expect(lang.lint(source).diagnostics.map((d) => d.rule)).toContain(
      'no-unused-vars'
    )
    // the compiler warns about the `switch`, and the comment above it silences that
    expect(transpiled(source).diagnostics?.map((d) => d.code)).toEqual([
      'switch-advisory',
    ])
    expect(lang.hasConversionMarker(convertedFile('plain'))).toBe(true)
    expect(lang.hasConversionMarker(source)).toBe(false)
    const graduated = lang.graduate(graduatingFile('plain'))
    expect(graduated.upgraded).toBe(1)
    expect(graduated.code).not.toContain('new Point')
    expect(
      (await lang.Eval({ code: statements('plain'), context: { a: 1, b: 2 } }))
        .result
    ).toBe(3)
    expect(
      editorsEntry.collectScopeSymbols(source).map((s) => s.name)
    ).toContain('LIMIT')
  })
})

describe('1. a reader returns the same thing whatever a doc comment holds', () => {
  for (const [name, run] of Object.entries(READERS)) {
    const functions = exported.get(name) ?? []
    for (const { fn, from } of functions) {
      const label = functions.length > 1 ? `${name} (${from[0]})` : name
      for (const { what, prose, twin } of VARIANTS)
        it(`${label}: ${what}`, async () => {
          const reader = (p: string) => run(fn, p)
          const expected = await outcome(reader, twin, twin)
          // a reader that throws on the harmless file is not being tested
          expect(expected.startsWith('THREW')).toBe(false)
          expect(await outcome(reader, prose, twin)).toBe(expected)
        })
    }
  }
})

describe('a doc comment that a rewrite passes over is kept, text and all', () => {
  // Blank to the parser is not gone from the file: `switchToGiven` carries the comments
  // between two arms across, and a doc comment there is one of them.
  it('switchToGiven: between the arms of a switch', () => {
    const source = `function pick(kind) {
  switch (kind) {
    case 'a':
      return 1
    /#
    it's the rest: \`switch (x) { case 1: }\`
    #/
    default:
      return 2
  }
}
`
    const { code, rewritten } = lang.switchToGiven(source)
    expect(rewritten).toBe(1)
    expect(code).toContain('given kind {')
    expect(code).toContain("it's the rest: `switch (x) { case 1: }`")
    expect(stripComments.extractDocComments(code)).toEqual(
      stripComments.extractDocComments(source)
    )
    // and what it wrote compiles
    expect(() => transpiled(code)).not.toThrow()
  })

  it('dropRedundantNew: a `new` the comment quotes is the comment`s', () => {
    const source = graduatingFile('const p = new Point(1)')
    const code = declaredClasses.dropRedundantNew(source)
    expect(code).toContain('/#\nconst p = new Point(1)\n#/')
    expect(code).toContain('return Point(1).x')
  })
})

describe('tjs run and tjs check agree about a suppressed warning', () => {
  for (const { what, prose } of VARIANTS)
    it(what, async () => {
      const source = tjsFile(prose)
      // `tjs check`: the advisory is suppressed, by the comment above the `switch`
      const report = await checkReport.checkSource(source, SHELF)
      expect(report.diagnostics.map((d) => d.code)).not.toContain(
        'switch-advisory'
      )
      expect(report.suppressed.map((s) => s.code)).toEqual(['switch-advisory'])
      // `tjs run` and `tjs emit` print through `reportWarnings`: it prints nothing
      const printed = stderrOf(() =>
        cliWarnings.reportWarnings(
          SHELF,
          transpiled(source).diagnostics,
          source
        )
      )
      expect(printed).toEqual([])
    })

  it('through the real CLI, with one apostrophe in the doc comment', async () => {
    const file = join(scratch, 'apostrophe.tjs')
    writeFileSync(file, tjsFile(LEXICAL[0].prose))
    const cli = async (command: string) => {
      const proc = Bun.spawn(
        ['bun', join(ROOT, 'src/cli/tjs.ts'), command, file],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }
      )
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code: await proc.exited, text: out + err }
    }
    const [check, run] = await Promise.all([cli('check'), cli('run')])
    // `check` says it was suppressed and does not report it
    expect(check.text).toContain('suppressed by tjs-ignore (switch-advisory')
    expect(check.text).not.toMatch(/⚠.*switch-advisory/)
    expect(check.code).toBe(0)
    // `run` used to print it, as a warning, with the suppression right above the `switch`
    expect(run.text).not.toContain('switch-advisory')
    expect(run.code).toBe(0)
  })
})

describe('a plain JavaScript file is read as it stands: `/#` opens no comment there', () => {
  // Valid JavaScript that the doc comment rule misreads: a regex that opens with `#`, as a
  // statement after `if (…)`, and a `#/` further down, here in the suppression itself.
  const js = [
    'export function probe(s, x) {',
    '  if (x) /#a/.test(s)',
    '  // tjs-ignore no-unused-vars: left in for the #/ route',
    '  const spare = 1',
    '  return s',
    '}',
    '',
  ].join('\n')
  const unused = { code: 'no-unused-vars', line: 4, severity: 'warning' }

  it('the file is JavaScript, and the rule would take its regex for a doc comment', () => {
    expect(() => new Function(js.replace('export ', ''))).not.toThrow()
    const [[start, end]] = stripComments.findDocCommentSpans(js)
    expect(js.slice(start, end)).toContain('// tjs-ignore')
  })

  it('applySuppressions: told it is JavaScript, it reads the comment', () => {
    const read = tjsIgnore.applySuppressions([unused], js, undefined, 'js')
    expect(read.suppressed.length).toBe(1)
    // read as TJS, that comment is inside a doc comment, and is not one
    expect(tjsIgnore.applySuppressions([unused], js).suppressed).toEqual([])
  })

  it('tjs run, on a .js file, tells it so', () => {
    const printed = stderrOf(() =>
      cliWarnings.reportWarnings(
        join(scratch, 'probe.js'),
        [{ ...unused, message: 'spare is never used' } as any],
        js
      )
    )
    expect(printed).toEqual([])
  })

  it('tjs check, on a .js file, tells it so', async () => {
    const report = await checkReport.checkSource(js, join(scratch, 'probe.js'))
    // nothing reports an unused variable in plain JavaScript, so the comment is stale, and
    // saying so is how we know it was read
    expect(report.diagnostics.map((d) => [d.code, d.line])).toEqual([
      ['tjs-ignore', 3],
    ])
  })
})

describe('2. every exported function is classified', () => {
  const notReaders = new Map<string, string>()
  for (const [why, names] of Object.entries(NOT_READERS))
    for (const name of names) notReaders.set(name, why)

  it('the modules export something', () => {
    expect(exported.size).toBeGreaterThan(120)
  })

  it('each one is a reader with a row, a known-blind reader, or not a reader, with why', () => {
    const unclassified = [...exported]
      .filter(
        ([name]) =>
          !(name in READERS) && !(name in KNOWN_BLIND) && !notReaders.has(name)
      )
      .map(([name, functions]) => `${name} (${functions[0].from[0]})`)
    expect(unclassified).toEqual([])
  })

  it('and is classified once', () => {
    const lists = [
      ...Object.keys(READERS),
      ...Object.keys(KNOWN_BLIND),
      ...Object.values(NOT_READERS).flat(),
    ]
    expect(lists.filter((name, i) => lists.indexOf(name) !== i)).toEqual([])
  })

  it('no classification is stale', () => {
    const stale = [
      ...Object.keys(READERS),
      ...Object.keys(KNOWN_BLIND),
      ...notReaders.keys(),
    ].filter((name) => !exported.has(name))
    expect(stale).toEqual([])
  })

  for (const [name, { run, why }] of Object.entries(KNOWN_BLIND))
    it(`${name} is still blind: ${why.split('.')[0]}`, async () => {
      const differs: string[] = []
      for (const { fn } of exported.get(name) ?? [])
        for (const { what, prose, twin } of VARIANTS) {
          const reader = (p: string) => run(fn, p)
          if (
            (await outcome(reader, prose, twin)) !==
            (await outcome(reader, twin, twin))
          )
            differs.push(what)
        }
      // Fixed? Move it to READERS, where every variant is held.
      expect(differs.length).toBeGreaterThan(0)
    })
})

// ---------------------------------------------------------------------------------------
// 3. Who imports the lexer, and where their text was blanked.
// ---------------------------------------------------------------------------------------

type How =
  /** blanks doc comments itself, in each function that is handed a file's text */
  | 'blanks'
  /** a pass: run by `preprocess`, the emitter or the linter on text they blanked */
  | 'pass'
  /** reads text that is not TJS, where `/#` is not a comment */
  | 'not TJS'

const LEXER_IMPORTERS: Record<string, [How, string]> = {
  'src/lang/parser.ts': ['blanks', '`preprocess`, first thing'],
  'src/lang/parser-agent.ts': [
    'blanks',
    '`preprocessAgentSource`, first thing',
  ],
  'src/lang/emitters/js.ts': ['blanks', '`transpileToJS`, before the tests'],
  'src/lang/rt-namespace.ts': ['blanks', '`isCompiledOutput`'],
  'src/lang/test-blocks.ts': ['blanks', 'both finders'],
  'src/lang/docs.ts': ['blanks', '`generateDocs`'],
  'src/lang/emitters/dts.ts': ['blanks', '`generateDTS`'],
  'src/lang/tjs-ignore.ts': ['blanks', '`applySuppressions`'],
  'src/lang/module-constants.ts': ['blanks', 'the computation all three share'],
  'src/lang/declared-classes.ts': ['blanks', 'where it masks the text itself'],
  'src/lang/dialect.ts': ['blanks', '`hasConversionMarker`'],
  'src/lang/source-align.ts': ['blanks', "the user's side of `alignSources`"],
  'src/lang/switch-to-given.ts': ['blanks', 'before acorn-loose reads it'],
  'src/lang/eval.ts': ['blanks', 'before deciding expression or statements'],
  'src/lang/parser-transforms.ts': ['pass', 'the transforms of `preprocess`'],
  'src/lang/parser-params.ts': ['pass', 'parameter lists, from `preprocess`'],
  'src/lang/given-transform.ts': ['pass', 'a transform of `preprocess`'],
  'src/lang/expression-context.ts': ['pass', 'called by the transforms'],
  'src/lang/example-reader.ts': ['pass', 'an example inside a declaration'],
  'src/lang/literal-value.ts': ['pass', 'one expression'],
  'src/lang/emitters/js-tests.ts': ['pass', 'test bodies, after extraction'],
  'src/lang/linter.ts': ['pass', 'lints what `parse` returned'],
  'src/lang/emitters/from-ts.ts': [
    'not TJS',
    'TypeScript, and the TJS it writes keeps its block comments',
  ],
  'src/import-resolver/resolve.ts': ['not TJS', 'JavaScript from a CDN'],
  'scripts/to-ts/syntax.ts': ['blanks', '`toTypeScriptSyntax`, first thing'],
  'scripts/to-ts/repo.ts': ['blanks', 'where it reads which `Type`s there are'],
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (
      name.endsWith('.ts') &&
      !name.endsWith('.test.ts') &&
      !name.endsWith('.d.ts')
    )
      out.push(full)
  }
  return out
}

/** What `file` imports (or re-exports) from `strip-comments`, by parsing it. */
function importedFromLexer(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  if (!text.includes('strip-comments')) return []
  const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  for (const statement of parsed.statements) {
    if (
      !ts.isImportDeclaration(statement) &&
      !ts.isExportDeclaration(statement)
    )
      continue
    const from = statement.moduleSpecifier
    if (!from || !ts.isStringLiteral(from)) continue
    if (!/(^|\/)strip-comments(\.ts|\.js)?$/.test(from.text)) continue
    const bindings = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings
      : statement.exportClause
    // a default import, a namespace import or `export *`: everything
    if (!bindings || !('elements' in bindings)) names.push('*')
    else
      for (const element of bindings.elements)
        names.push((element.propertyName ?? element.name).text)
  }
  return names
}

describe('3. every importer of the lexer says where its text was blanked', () => {
  const importers = new Map<string, string[]>()
  for (const dir of ['src', 'editors', 'bin', 'scripts', 'demo/src', 'site'])
    for (const file of sourceFiles(join(ROOT, dir))) {
      const names = importedFromLexer(file)
      if (names.some((n) => n === '*' || LEXER_VIEWS.includes(n)))
        importers.set(relative(ROOT, file), names)
    }
  const blanks = (file: string) =>
    (importers.get(file) ?? []).some(
      (n) => n === 'blankDocComments' || n === 'findDocCommentSpans'
    )

  it('the scan finds the importers', () => {
    expect(importers.size).toBeGreaterThan(15)
    expect(importers.has('src/lang/parser-transforms.ts')).toBe(true)
    // and reads names through an alias, and a re-export
    expect(importedFromLexer(join(ROOT, 'src/lang/index.ts'))).toContain(
      'findDocCommentSpans'
    )
  })

  it('each is listed, and nothing listed has stopped importing it', () => {
    expect([...importers.keys()].sort()).toEqual(
      Object.keys(LEXER_IMPORTERS).sort()
    )
  })

  it('one that says it blanks imports what does the blanking', () => {
    expect(
      Object.entries(LEXER_IMPORTERS)
        .filter(([file, [how]]) => how === 'blanks' && !blanks(file))
        .map(([file]) => file)
    ).toEqual([])
  })

  it('one that reads another language never blanks: `/#` is not a comment there', () => {
    expect(
      Object.entries(LEXER_IMPORTERS)
        .filter(([file, [how]]) => how === 'not TJS' && blanks(file))
        .map(([file]) => file)
    ).toEqual([])
  })

  // Why the lexer is not simply made doc-comment-aware. This is valid JavaScript: a regex
  // that opens with `#`, as a statement after `if (…)`, and a `#/` in a string further down.
  it('the doc comment rule claims valid JavaScript, which is why the lexer does not apply it', () => {
    const js =
      "let s = 'a#b', hit = 0\nif (s) /#b/.test(s) && hit++\nconst route = '#/'\n"
    expect(() => new Function(js)).not.toThrow()
    // the rule, applied to text that is not TJS, takes the regex for an opener
    expect(stripComments.findDocCommentSpans(js).length).toBe(1)
    // the lexer, which does not apply it, sees every string the file has
    expect(
      stripComments
        .scanLiterals(js)
        .map((r) => js.slice(r.start, r.end))
        .filter((t) => t.startsWith("'"))
    ).toEqual(["'a#b'", "'#/'"])
  })

  // KNOWN, older than this file and not fixed with it: the COMPILER applies the rule to
  // every file, plain JavaScript included (`preprocess`, `extractTests` and `findTestBlocks`
  // blank without asking the dialect), so it refuses that valid JavaScript. A subset
  // violation (PRINCIPLES.md invariant 1). This row fails the day either dialect compiles it:
  // delete the dialect that does, and the row when both do.
  it('KNOWN: tjs() refuses that JavaScript, in both dialects', () => {
    const js =
      "let s = 'a#b', hit = 0\nif (s) /#b/.test(s) && hit++\nexport const route = '#/'\n"
    for (const dialect of ['js', 'tjs'] as const)
      expect(() => lang.tjs(js, { dialect, runTests: false })).toThrow(
        'Unterminated string constant'
      )
  })
})
