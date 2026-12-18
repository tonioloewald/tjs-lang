/**
 * A declaration's DESCRIPTION is a string literal, and it means what JavaScript says it means,
 * whichever quote it is written with (#5185).
 *
 * `Type`, `Generic`, `FunctionPredicate`, `Union` and `Enum` each take a description, in the
 * header (`Type T 'text' { … }`) or as a member (`description: 'text'`). Every one of them
 * emitted the source text between single quotes unchanged, and the member forms found the
 * string with a lazy regex that stopped at the first quote character:
 *
 *     description: 'it\'s'     ->  Type('it\', …)     Unterminated string constant
 *     description: "it's"      ->  Type('it's', …)    Unexpected token
 *
 * A description is prose, so an apostrophe is the likeliest character in it.
 *
 * Two checks:
 *   - every form × every quote × a set of awkward texts: the module compiles, parses and runs,
 *     and the type's `description` is the VALUE JavaScript gives that literal;
 *   - `inSingleQuotes` itself, over generated literals, against JavaScript reading the
 *     original (the oracle is the host's own parser, not our code).
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { createRuntime } from './runtime'
import { inSingleQuotes } from './parser-transforms'

/** What JavaScript says a literal's value is. Test-only: the literal is ours. */
const valueOf = (literal: string): string =>
  new Function(`return ${literal}`)() as string

/** Run emitted code and return one of its top-level bindings. */
function binding(code: string, name: string): any {
  const g = globalThis as any
  const saved = g.__tjs
  g.__tjs = createRuntime()
  try {
    return new Function(`${code}\nreturn ${name}`)()
  } finally {
    g.__tjs = saved
  }
}

/** Each declaration form, given the description literal as written. */
const FORMS: Record<string, (literal: string) => string> = {
  'Type, header': (d) => `Type X ${d} {\n  example: 0\n}`,
  'Type, header and default': (d) => `Type X ${d} = 0`,
  'Type, member': (d) => `Type X {\n  description: ${d}\n  example: 0\n}`,
  'Type, member with a predicate': (d) =>
    `Type X {\n  description: ${d}\n  example: 1\n  predicate(x) { return x > 0 }\n}`,
  'Type, member after the example': (d) =>
    `Type X {\n  example: 0\n  description: ${d}\n}`,
  'Generic, member': (d) =>
    `Generic X<T> {\n  description: ${d}\n  predicate(x, T) { return T(x.v) }\n}`,
  'FunctionPredicate, member': (d) =>
    `FunctionPredicate X {\n  description: ${d}\n  params: { a: 0 }\n  returns: 0\n}`,
  'Union, header': (d) => `Union X ${d} 'a' | 'b'`,
  'Enum, header': (d) => `Enum X ${d} { A, B }`,
}

/** Texts as they would be written between each kind of quote. */
const LITERALS: string[] = [
  // the report, and its neighbours
  `'it\\'s'`,
  `"it's"`,
  "`it's`",
  // the other quote characters, bare and escaped
  `'say "hi"'`,
  `"say \\"hi\\""`,
  '`say "hi"`',
  "'a ` backtick'",
  '"a ` backtick"',
  '`a \\` backtick`',
  // all three at once
  `'it\\'s a "mix" of \`all\`'`,
  `"it's a \\"mix\\" of \`all\`"`,
  '`it\'s a "mix" of \\`all\\``',
  // escapes keep their meaning
  `'tab\\there'`,
  `"line\\nbreak"`,
  `'back\\\\slash'`,
  `"ends in a backslash\\\\"`,
  `'unicode \\u00e9 \\u{1F600}'`,
  // an odd number, and several
  `"it's what it's for, isn't it"`,
  // words the block scanners look for
  `'the example: here'`,
  `"its description: 'nested'"`,
  `'a } brace and a { brace'`,
  // empty
  `''`,
  `""`,
]

describe('a description means what its literal means, in every form', () => {
  for (const [form, write] of Object.entries(FORMS))
    for (const literal of LITERALS)
      it(`${form}: ${literal}`, () => {
        const source = write(literal) + '\n'
        const out = tjs(source)
        const x = binding(out.code, 'X')
        // an empty description falls back to nothing surprising: it is the empty string
        expect(x.description).toBe(valueOf(literal))
      })

  it('a template may span lines, and its line break is a line break', () => {
    for (const [form, write] of Object.entries(FORMS)) {
      const out = tjs(write("`two\nlines, and it's fine`") + '\n')
      expect([form, binding(out.code, 'X').description]).toEqual([
        form,
        "two\nlines, and it's fine",
      ])
    }
  })

  it('a ${ in a template description is text, as it always was', () => {
    const out = tjs('Type X `costs ${n}` {\n  example: 0\n}\n')
    expect(binding(out.code, 'X').description).toBe('costs ${n}')
  })

  it("a member named description inside the EXAMPLE is the example's, not the type's", () => {
    const out = tjs(
      "Type X {\n  example: { description: 'a field', n: 0 }\n}\n"
    )
    expect(binding(out.code, 'X').description).toBe('X')
  })

  it('the report from the card, verbatim', () => {
    const out = tjs("Type T {\n  description: 'it\\'s'\n  example: 0\n}\n")
    expect(binding(out.code, 'T').description).toBe("it's")
  })

  it('what was already right is emitted byte for byte as before', () => {
    // single-quoted text was spliced unchanged, and still is
    expect(tjs("Type X 'plain' {\n  example: 0\n}\n").code).toContain(
      "('plain', "
    )
    expect(
      tjs("Type X {\n  description: 'tab\\there'\n  example: 0\n}\n").code
    ).toContain("('tab\\there', ")
  })
})

describe('a block ends at its OWN brace', () => {
  // Found by the table above: each block's end was counted over the raw source, so a brace
  // in a string, a regex or a comment ended the block early (or late).
  const BLOCKS: Record<string, string> = {
    'Type: a string in its predicate':
      "Type X {\n  example: 'a'\n  predicate(x) { return x !== '}' }\n}",
    'Type: a comment': 'Type X {\n  // a } in a comment\n  example: 0\n}',
    'Type: a regex in its predicate':
      "Type X {\n  example: 'a'\n  predicate(x) { return !/[}]/.test(x) }\n}",
    'Type: an opening brace in a string':
      "Type X {\n  description: 'opens with {'\n  example: 0\n}",
    'Generic: a string in its predicate':
      "Generic X<T> {\n  description: 'box'\n  predicate(x, T) { return x.k !== '{' && T(x.v) }\n}",
    'FunctionPredicate: a comment':
      'FunctionPredicate X {\n  // takes a }\n  params: { a: 0 }\n  returns: 0\n}',
    // a member's own braces were counted over the raw text too (0.14.7 review, m5)
    'FunctionPredicate: a closing brace in a params string':
      "FunctionPredicate X {\n  params: { close: '}', n: 0 }\n  returns: 0\n}",
    'FunctionPredicate: an opening brace in a params string':
      "FunctionPredicate X {\n  params: { open: '{', n: 0 }\n  returns: 0\n}",
    'Enum: braces as values': "Enum X 'e' {\n  Open = '{',\n  Close = '}'\n}",
    // unbalanced, so a count over the raw text ends the block inside the string
    'Enum: one closing brace as a value':
      "Enum X 'e' {\n  Close = '}',\n  Other = 'x'\n}",
    'Enum: a comment': "Enum X 'e' {\n  A, // not the end }\n  B\n}",
  }
  for (const [what, block] of Object.entries(BLOCKS))
    it(what, () => {
      // the declaration after the block is the evidence: it is still a declaration
      const out = tjs(`${block}\nconst after = 'still here'\n`)
      expect(binding(out.code, 'after')).toBe('still here')
      expect(typeof binding(out.code, 'X')).toBe('function')
    })
})

describe("a FunctionPredicate's params are its own", () => {
  it('whole, with a brace in a string', () => {
    const { code } = tjs(
      "FunctionPredicate X {\n  params: { close: '}', n: 0 }\n  returns: 0\n}\n"
    )
    expect(code).toContain("params: { close: '}', n: 0 }, returns: 0")
  })

  it('the top-level member, not a `params:` nested in another member', () => {
    // the first `params: {` anywhere in the block used to be taken
    const { code } = tjs(
      "FunctionPredicate X {\n  returns: { params: { inner: true } }\n  params: { outer: '' }\n}\n"
    )
    expect(code).toContain(
      "params: { outer: '' }, returns: { params: { inner: true } }"
    )
  })
})

describe('inSingleQuotes agrees with JavaScript', () => {
  /** Seeded text over the characters that matter, valid between `quote`. */
  function literals(n: number, quote: string, seed = 7): string[] {
    let x = seed
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const parts = [
      ...["'", '"', '`', "\\'", '\\"', '\\`', '\\\\', '\\n', '\\t', '\\u0041'],
      ...['a', ' ', '$', '{', '}', '#', '/', "it's", '\\\n', '\\\r\n'],
      // a raw line break is only legal in a template
      ...(quote === '`' ? ['\n', '\r\n', '\r'] : []),
    ]
    const out: string[] = []
    while (out.length < n) {
      let raw = ''
      const len = Math.floor(rnd() * 10)
      for (let m = 0; m < len; m++) {
        const part = parts[Math.floor(rnd() * parts.length)]
        // the literal's own quote has to be escaped to be inside it (an escape already is)
        raw += part.startsWith('\\')
          ? part
          : part.split(quote).join('\\' + quote)
      }
      // `${` opens a substitution in a template: text there by our rule, code by JavaScript's
      if (quote === '`' && raw.includes('${')) continue
      out.push(raw)
    }
    return out
  }

  for (const quote of ["'", '"', '`'])
    it(`over 5,000 literals written with ${quote}`, () => {
      let checked = 0
      let changed = 0
      for (const raw of literals(5_000, quote)) {
        const expected = valueOf(quote + raw + quote)
        const rewritten = inSingleQuotes(raw, quote)
        if (rewritten !== raw) changed++
        expect({ raw, got: valueOf(`'${rewritten}'`) }).toEqual({
          raw,
          got: expected,
        })
        checked++
      }
      expect(checked).toBe(5_000)
      // Apparatus: the corpus has to make the function DO something for the other two quotes
      if (quote !== "'") expect(changed).toBeGreaterThan(500)
      else expect(changed).toBe(0)
    })
})
