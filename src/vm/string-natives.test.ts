/**
 * Every engine string scan in the VM and the batteries is listed, with why it cannot be made
 * slow by a guest (0.14.7).
 *
 * The engines' string built-ins are not all linear. Forward search takes haystack × needle for
 * a long needle with its mismatch in the middle; normalization and collation are worse than
 * linear in a run of combining marks. The VM hands a guest's strings to none of them now
 * without a bound: search goes through `searcher`, and `normalize` and `localeCompare` refuse
 * what they cannot do quickly (`string-methods.ts`).
 *
 * That was found by going down the METHOD TABLE, and it missed one: `parseReplacement`, the
 * VM's own code, called `indexOf('>')` once for every `$<` in a guest's replacement template
 * (15 s for 641 fuel). A sweep of what guests may call does not see what the VM calls on their
 * behalf. So this scan enumerates by CONSTRUCTION: every call of a searching, replacing,
 * normalizing or collating String method, on a receiver the type checker cannot prove is not a
 * string, in every shipped file of src/vm and src/batteries (readdir). Each is listed with the
 * reason its operands are bounded or are the host's. An entry covers a COUNT of sites, and a
 * stale entry fails.
 *
 * The list paid for itself the day it was written. Filling in the reasons found a second hole,
 * in a place no sweep of the method table reaches: the URL check every `httpFetch` goes through
 * stripped trailing dots with `/\.+$/`, which retries from every dot when the run does not end
 * the string. A hostname of 80,000 dots and a letter took 2.3 s on 30 fuel, in a VM with no
 * fetch configured at all. So the REGEX LITERALS in these files are listed too, each with why
 * it is linear on what it is given, and every one is also TIMED on long runs of the characters
 * it mentions, at two sizes: a pattern that slows faster than its input fails, whatever the
 * reason beside it says.
 *
 * What it cannot see: a method reached through an alias or `.call`, a scan a library does
 * internally, a RegExp built at run time (`regex-doors.test.ts` holds that there are none), and
 * code outside these two directories. `startsWith` and `endsWith` are not listed: they read at
 * most the length of their argument, once.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { isBlockedUrl } from './runtime'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..', '..')
const SHIPPED_DIRS = ['src/vm', 'src/batteries']
const FILES = SHIPPED_DIRS.flatMap((dir) =>
  (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter(
      (f) =>
        f.endsWith('.ts') &&
        !f.endsWith('.d.ts') &&
        !/\.(test|probe|bench)\.ts$/.test(f) &&
        !f.includes('ast-fixtures')
    )
    .map((f) => `${dir}/${f}`)
)

/** The String methods whose cost depends on more than the length of what they are called on. */
const SCANS = new Set([
  'indexOf',
  'lastIndexOf',
  'includes',
  'search',
  'match',
  'matchAll',
  'split',
  'replace',
  'replaceAll',
  'normalize',
  'localeCompare',
])

const HOST =
  "the host's or the VM's own text (a name, an op, a URL, a message), not a guest's string"
const SHORT_LITERAL =
  'a guest string searched for a short literal: the engine is linear in the receiver there, and the caller paid for its length'

/** `file › enclosing › method › receiver` → how many such sites, and why no guest makes it slow. */
const ALLOWED: Record<string, { n: number; why: string }> = {
  // --- the three the VM is built on
  'src/vm/string-methods.ts › searcher › indexOf › s': {
    n: 1,
    why: 'THE bounded engine search: only for a needle of at most NATIVE_NEEDLE_MAX characters, where the engine is linear in the haystack, charged for the haystack before it runs',
  },
  'src/vm/string-methods.ts › normalize › normalize › s': {
    n: 1,
    why: 'THE bounded normalize: boundedMarks has refused a run of more than MARK_RUN_MAX marks and charged the rest (string-reorder.test.ts times every mark)',
  },
  'src/vm/string-methods.ts › localeCompare › localeCompare › s': {
    n: 1,
    why: 'THE bounded compare: both strings are at most LOCALE_COMPARE_MAX characters and hold no run over MARK_RUN_MAX, charged first',
  },
  'src/vm/string-methods.ts › boundedMarks › matchAll › s': {
    n: 1,
    why: 'the mark scan itself: one character class with a bounded count, so each character is read a bounded number of times; charged a flat rate per character first',
  },
  'src/vm/string-methods.ts › close › indexOf › repl': {
    n: 1,
    why: "a replacement template searched for one '>': a hit is skipped past and a miss ends the looking (noClose), so the template is scanned once in total; this was the scan that ran once per `$<` (review B1)",
  },
  // --- the regex engine's own tables and a pattern's flags
  'src/vm/regex.ts › decodeFolds › split › text': {
    n: 1,
    why: 'the generated case-fold table (regex-folds.ts), a constant of ours',
  },
  'src/vm/regex.ts › ds › split › cls': {
    n: 1,
    why: 'one entry of that same generated table',
  },
  // (the key is the literal's SOURCE text, which writes its backslash twice)
  "src/vm/regex.ts › U_IDENTITY_ESCAPES › split › '^$\\\\.*+?()[]{}|/'": {
    n: 1,
    why: 'a string literal of ours, split once at load',
  },
  'src/vm/regex.ts › flags › includes › flagText': {
    n: 6,
    why: "a pattern's flags searched for one letter: linear in the flags, which compileRegex has already matched against /^[gimsuy]*$/ and charged",
  },
  'src/vm/regex.ts › re › includes › flagText': {
    n: 1,
    why: "a pattern's flags searched for one letter: linear in the flags, which compileRegex has already matched against /^[gimsuy]*$/ and charged",
  },
  // --- the fetch destination checks: a guest's URL, searched for short literals
  'src/vm/runtime.ts › halves › split › h': {
    n: 1,
    why: "an IPv6 literal from a parsed URL (the parser has normalized it: at most 45 characters), split on '::'",
  },
  'src/vm/runtime.ts › head › split › halves[0]': {
    n: 1,
    why: "half of that IPv6 literal, split on ':'",
  },
  'src/vm/runtime.ts › tail › split › halves[1]': {
    n: 1,
    why: "half of that IPv6 literal, split on ':'",
  },
  'src/vm/runtime.ts › colon › lastIndexOf › e': {
    n: 1,
    why: "an entry of the HOST's allowlist searched for ':', not a guest's string",
  },
  'src/vm/runtime.ts › fetch › includes › contentType': {
    n: 1,
    why: "a response's content-type header searched for a short literal: linear in the header, which the world sent and the host's fetch bounded",
  },
  // --- v1 names (a bare string in a persisted v1 AST): searched for '.'
  'src/vm/runtime.ts › resolveName › replace › val': {
    n: 1,
    why: SHORT_LITERAL,
  },
  'src/vm/runtime.ts › resolveName › includes › val': {
    n: 2,
    why: SHORT_LITERAL,
  },
  'src/vm/runtime.ts › parts › split › val': {
    n: 1,
    why: "a v1 name split on '.': linear, and its parts are walked once; the name is text of the AST, bounded by what admission took",
  },
  'src/vm/runtime.ts › resolveName › split › val': {
    n: 2,
    why: "a v1 name split on '.' for an error message, after the lookup failed: linear in the name",
  },
  'src/vm/runtime.ts › receiverRoot › split › node': {
    n: 1,
    why: "a v1 name split on '.' to find its root: linear in the name",
  },
  // --- dates
  'src/vm/runtime.ts › format › split › d.toISOString()': {
    n: 2,
    why: "the engine's own ISO text for a Date, 24 characters",
  },
  "src/vm/runtime.ts › format › split › d.toISOString().split('T')[1]": {
    n: 1,
    why: "the engine's own ISO text for a Date, 24 characters",
  },
  "src/vm/runtime.ts › format › replace › fmt .replace('YYYY', String(d.getUTCFullYear())) .replace('M":
    { n: 4, why: SHORT_LITERAL },
  "src/vm/runtime.ts › format › replace › fmt .replace('YYYY', String(d.getUTCFullYear()))":
    { n: 1, why: SHORT_LITERAL },
  'src/vm/runtime.ts › format › replace › fmt': { n: 1, why: SHORT_LITERAL },
  // --- the template atom
  'src/vm/runtime.ts › template › matchAll › resolvedTmpl': {
    n: 1,
    why: 'a guest template scanned with /\\{\\{(\\w+)\\}\\}/g (listed below: linear), its length charged by stringFormBound first',
  },
  'src/vm/runtime.ts › template › replace › resolvedTmpl': {
    n: 1,
    why: 'the same template and pattern; every placeholder was charged by stringFormBound and allocate() before the string is built',
  },
  // --- the VM's own words
  'src/vm/runtime.ts › membraneValueFrom › replace › r.reason': {
    n: 1,
    why: HOST,
  },
  'src/vm/runtime.ts › methodGate › replace › kind': { n: 1, why: HOST },
  'src/vm/runtime.ts › checkArgs › replace › type': { n: 2, why: HOST },
  'src/vm/vm.ts › run › includes › e.message': {
    n: 2,
    why: "an error's message searched for a short literal of ours: linear, and the message was capped where it entered",
  },
  // --- the vision battery's image URLs
  'src/vm/atoms/batteries.ts › comma › indexOf › img': {
    n: 1,
    why: "a guest's data URL searched for ',': a one-character needle, linear, on a string the egress copy already bounded",
  },
  "src/vm/atoms/batteries.ts › params › split › (comma < 0 ? '' : img.slice(5, comma))":
    {
      n: 1,
      why: "the media-type part of that data URL split on ';': linear in it",
    },
  'src/vm/atoms/batteries.ts › admitImageUrls › split › reduceThrown(e)': {
    n: 1,
    why: 'an error message already reduced to a capped string, split on a short literal',
  },
}

const BOUNDED_AHEAD =
  "the regex PARSER looking at most a fixed number of characters ahead in a guest's pattern (`ahead(st, i, n)`), anchored at its start"
const HOST_TEXT =
  "matched against the VM's or the host's own text, not a guest's string"
const PREFIX =
  'anchored at the start and reading a fixed number of characters: constant time'

/** `file › enclosing › /source/flags` → how many, and why it is linear on what it is given. */
const REGEXES: Record<string, { n: number; why: string }> = {
  'src/vm/regex.ts › m › /^\\{(\\d+)(,(\\d*))?\\}/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/vm/regex.ts › parseAtom › /^\\{\\d+(,\\d*)?\\}/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/vm/regex.ts › m › /^\\?<([A-Za-z_$][\\w$]*)>/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/vm/regex.ts › m › /^[0-9a-fA-F]{2}/': { n: 1, why: BOUNDED_AHEAD },
  'src/vm/regex.ts › m › /^\\{([0-9a-fA-F]{1,6})\\}/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/vm/regex.ts › m › /^[0-9a-fA-F]{4}/': { n: 1, why: BOUNDED_AHEAD },
  'src/vm/regex.ts › low › /^\\\\u([dD][c-fC-F][0-9a-fA-F]{2})/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/vm/regex.ts › charEscape › /[1-9]/': {
    n: 1,
    why: 'tested against ONE character',
  },
  'src/vm/regex.ts › compileRegex › /^[gimsuy]*$/': {
    n: 1,
    why: "a guest's flags: one class, anchored at both ends, so one pass and one failure",
  },
  'src/vm/string-methods.ts › NONSTARTER_RUN › /[\\p{M}\\uFF9E\\uFF9F]{4,31}/gu':
    {
      n: 1,
      why: "the mark scan over a guest's string: one class with a bounded count, so a character is read at most a fixed number of times; charged per character before it runs",
    },
  'src/vm/runtime.ts › membraneValueFrom › /capability return/g': {
    n: 1,
    why: HOST_TEXT,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^127\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^10\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^192\\.168\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^172\\.(1[6-9]|2\\d|3[01])\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^169\\.254\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^0\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\./':
    { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^192\\.0\\.0\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^198\\.1[89]\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^(22[4-9]|2[3-5]\\d)\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › dotted › /^(.*:)(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/':
    {
      n: 1,
      why: "an IPv6 literal from a parsed URL, at most 45 characters; and anchored at the start, so `.*` gives back one ':' at a time and each try reads at most 15 characters",
    },
  'src/vm/runtime.ts › out › /^[0-9a-f]{1,4}$/': {
    n: 1,
    why: 'one group of that IPv6 literal: anchored, at most four characters',
  },
  'src/vm/runtime.ts › template › /\\{\\{(\\w+)\\}\\}/g': {
    n: 2,
    why: "a guest's template: a try starts only at `{{`, reads the word that follows and gives it back once; `{` is not a word character, so no two tries read the same word, and the whole is one pass",
  },
  'src/vm/runtime.ts › hasPort › /^\\d+$/': {
    n: 1,
    why: "the port of an entry in the HOST's allowlist",
  },
  'src/vm/runtime.ts › isHostlessRelative › /[\\\\\\t\\n\\r]/': {
    n: 1,
    why: "a guest's URL searched for any ONE of four characters: one class, no repetition, one pass",
  },
  'src/vm/vm.ts › outOfFuel › /-byte membrane budget/': {
    n: 1,
    why: HOST_TEXT,
  },
  'src/vm/atoms/batteries.ts › admitImageUrls › /^image\\/[a-z0-9.+-]+$/': {
    n: 1,
    why: "the media type of a guest's data URL: one class, anchored at both ends, so one pass and one failure",
  },
  'src/batteries/audit.ts › looksLikeVisionModel › /(-vl|vl-|vision|llava|pixtral|gemma-?[3-9]|qwen[\\d.]*-vl)/i':
    {
      n: 1,
      why: "a model id reported by the host's own model server; the one repetition reads digits that follow `qwen`, which no other try can start inside",
    },
  'src/batteries/audit.ts › isEmbeddingModel › /embed/i': {
    n: 1,
    why: "a model id reported by the host's own model server, searched for a literal",
  },
}

function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isPropertyDeclaration(p)) &&
      p.name
    )
      return p.name.getText()
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name))
      return p.name.text
    if (ts.isClassDeclaration(p) && p.name) return p.name.text
  }
  return '<module>'
}

/** Every such call in `files`, as `file › fn › method › receiver` → count. */
export function scan(files: string[], root = ROOT): Record<string, number> {
  const cfgPath = ts.findConfigFile(ROOT, ts.sys.fileExists, 'tsconfig.json')!
  const cfg = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfgPath, ts.sys.readFile).config,
    ts.sys,
    ROOT
  )
  const program = ts.createProgram(
    files.map((f) => join(root, f)),
    cfg.options
  )
  const checker = program.getTypeChecker()
  // a receiver that IS a string, or that the checker cannot rule out as one
  const STRINGY =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.Any |
    ts.TypeFlags.Unknown |
    ts.TypeFlags.TypeParameter
  const maybeString = (e: ts.Expression): boolean => {
    const t = checker.getTypeAtLocation(e)
    return t.isUnion()
      ? t.types.some((u) => u.flags & STRINGY)
      : !!(t.flags & STRINGY)
  }
  const out: Record<string, number> = {}
  for (const f of files) {
    const sf = program.getSourceFile(join(root, f))!
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        (ts.isPropertyAccessExpression(n.expression) ||
          ts.isPropertyAccessChain(n.expression)) &&
        SCANS.has(n.expression.name.text) &&
        maybeString(n.expression.expression)
      ) {
        const receiver = n.expression.expression
          .getText(sf)
          .replace(/\s+/g, ' ')
          .slice(0, 60)
        const key = `${f} › ${enclosingName(n)} › ${
          n.expression.name.text
        } › ${receiver}`
        out[key] = (out[key] ?? 0) + 1
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** Every regex literal in `files`, as `file › fn › /source/flags` → count. */
function regexLiterals(files: string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const f of files) {
    const sf = ts.createSourceFile(
      f,
      readFileSync(join(ROOT, f), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const visit = (n: ts.Node) => {
      if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
        const key = `${f} › ${enclosingName(n)} › ${n.getText(sf)}`
        out[key] = (out[key] ?? 0) + 1
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** The pattern a listed literal is, rebuilt, to be timed. (Test-only: the text is ours.) */
function regexOf(key: string): RegExp {
  const literal = key.slice(key.indexOf(' › /') + 3)
  const close = literal.lastIndexOf('/')
  return new RegExp(literal.slice(1, close), literal.slice(close + 1))
}

/**
 * Inputs that make a careless pattern slow: a long run of one character the pattern mentions,
 * alone, then followed by, and then preceded by, a character it does not expect.
 */
function hostileInputs(re: RegExp, n: number): string[] {
  const mentioned = new Set<string>(['a', '1', '.', ' ', ':', '{', '\u0301'])
  const source = re.source
    .replace(/\\d/g, '1')
    .replace(/\\w/g, 'a')
    .replace(/\\s/g, ' ')
    .replace(/\\(.)/g, '$1')
  for (const c of source) if (mentioned.size < 24) mentioned.add(c)
  const out: string[] = []
  for (const c of mentioned) {
    const run = c.repeat(n)
    out.push(run, run + '\u0000', '\u0000' + run, `{{${run}`, `${run}:1.2.3.x`)
  }
  return out
}

describe('no engine string scan takes a guest string without a bound', () => {
  const found = scan(FILES)

  it('the scan sees the sites (apparatus)', () => {
    expect(FILES).toContain('src/vm/string-methods.ts')
    expect(FILES).toContain('src/batteries/store.ts')
    // the three the VM is built on: the bounded native search, and the two bounded natives
    const inStringMethods = Object.keys(found).filter((k) =>
      k.startsWith('src/vm/string-methods.ts')
    )
    expect(inStringMethods.some((k) => k.includes('› indexOf ›'))).toBe(true)
    expect(inStringMethods.some((k) => k.includes('› normalize ›'))).toBe(true)
    expect(inStringMethods.some((k) => k.includes('› localeCompare ›'))).toBe(
      true
    )
    expect(Object.keys(found).length).toBeGreaterThan(20)
  })

  it('it tells a string from an array (apparatus)', () => {
    // a scratch file OUTSIDE the repo, checked the same way: string receivers, arrays, an any
    const dir = mkdtempSync(join(tmpdir(), 'string-natives-'))
    try {
      writeFileSync(
        join(dir, 'probe.ts'),
        `export const a = (s: string, xs: number[], u: any, t: 'x' | 'y') =>\n  [s.indexOf('q'), xs.indexOf(1), u.includes('q'), t.localeCompare('z'), xs.includes(2), s.startsWith('q')]\n`
      )
      const got = Object.entries(scan(['probe.ts'], dir))
      expect(
        got
          .map(([k, n]) => `${k.split(' › ').slice(2).join(' › ')} ${n}`)
          .sort()
      ).toEqual(['includes › u 1', 'indexOf › s 1', 'localeCompare › t 1'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('every site is listed, at its count', () => {
    const unlisted = Object.entries(found)
      .filter(([k, n]) => ALLOWED[k]?.n !== n)
      .map(([k, n]) => `${k} (${n})`)
    expect(unlisted).toEqual([])
  })

  it('no stale entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !(k in found))).toEqual([])
  })

  it('every reason is a reason', () => {
    for (const [k, { why }] of Object.entries({ ...ALLOWED, ...REGEXES }))
      expect([k, why.length > 25]).toEqual([k, true])
    expect([HOST.length, SHORT_LITERAL.length].every((n) => n > 25)).toBe(true)
  })
})

describe('every regex literal in the VM is linear on what it is given', () => {
  const found = regexLiterals(FILES)

  it('the scan sees them (apparatus)', () => {
    expect(Object.keys(found).length).toBeGreaterThan(20)
    expect(Object.keys(found).some((k) => k.includes('NONSTARTER_RUN'))).toBe(
      true
    )
  })

  it('every literal is listed, at its count', () => {
    const unlisted = Object.entries(found)
      .filter(([k, n]) => REGEXES[k]?.n !== n)
      .map(([k, n]) => `${k} (${n})`)
    expect(unlisted).toEqual([])
  })

  it('no stale entry', () => {
    expect(Object.keys(REGEXES).filter((k) => !(k in found))).toEqual([])
  })

  // The reasons are argument; this is measurement. A pattern that backtracks takes 16 times as
  // long on four times the input, and at these sizes that is seconds against microseconds.
  const [SMALL, LARGE] = [20_000, 80_000]
  const timeOf = (re: RegExp, n: number) => {
    let worst = 0
    for (const input of hostileInputs(re, n)) {
      const t = performance.now()
      re.lastIndex = 0
      re.test(input)
      input.replace(re, '')
      worst = Math.max(worst, performance.now() - t)
    }
    return worst
  }

  it('the probe catches the pattern that was there (apparatus)', () => {
    // at a quarter of the sizes below: it is the slow one, and the test should not be
    const was = /\.+$/
    const [small, large] = [timeOf(was, 5_000), timeOf(was, 20_000)]
    expect(large).toBeGreaterThan(small * 8)
    expect(large).toBeGreaterThan(50)
  }, 60_000)

  it('none slows faster than its input', () => {
    const slow: string[] = []
    for (const key of Object.keys(found)) {
      const re = regexOf(key)
      const small = timeOf(re, SMALL)
      const large = timeOf(re, LARGE)
      // four times the input: linear is about 4, a backtracking pattern 16 or more
      if (large > 50 && large > small * 8)
        slow.push(`${key}: ${small.toFixed(1)} ms -> ${large.toFixed(1)} ms`)
    }
    expect(slow).toEqual([])
  }, 120_000)
})

describe('what the list found: a URL whose hostname is a run of dots', () => {
  const dotted = (n: number) => `http://a${'.'.repeat(n)}b/`

  it('the check is one pass over the hostname', () => {
    const time = (n: number) => {
      const url = dotted(n)
      const t = performance.now()
      expect(isBlockedUrl(url)).toBe(false)
      return performance.now() - t
    }
    time(1_000)
    // 2.3 s at 80,000 before, and 14 s here; milliseconds now. (Not a million: with the
    // pattern back, that row alone ran for six minutes before it could fail.)
    expect(time(200_000)).toBeLessThan(500)
  })

  it('and it still strips them: a trailing dot is the same host', () => {
    for (const [url, blocked] of [
      ['http://localhost/', true],
      ['http://localhost./', true],
      ['http://localhost.../', true],
      ['http://metadata.google.internal./', true],
      ['http://127.0.0.1./', true],
      ['http://example.com./', false],
      ['http://example.com/', false],
      ['http://a.b..c./', false],
    ] as const)
      expect([url, isBlockedUrl(url)]).toEqual([url, blocked])
  })

  it('through the VM with nothing configured: refused at once, whatever the hostname', async () => {
    const ast = transpile(`function f({ n }) {
  const url = 'http://a' + '.'.repeat(n) + 'b/'
  const r = httpFetch({ url })
  return { r }
}`).ast
    const t = performance.now()
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast,
      { n: 100_000 },
      { timeoutMs: 100 }
    )
    expect(r.error?.message).toContain('Fetch blocked')
    expect(performance.now() - t).toBeLessThan(1_000)
  })
})
