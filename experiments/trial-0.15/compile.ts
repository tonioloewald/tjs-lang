/**
 * Enough of docs/tjs-0.15.md to run the trial's one file. THROWAWAY: it reads signatures and nothing else,
 * it isn't the start of the compiler, and what it doesn't know it refuses.
 */
import { parseExpressionAt, tokenizer } from 'acorn'

const ES = { ecmaVersion: 'latest', sourceType: 'module' } as const
const NAME = /[A-Za-z_$][\w$]*/y

/** `whole?` as JavaScript has it: `isWhole`. */
const inJavaScript = (rule: string) =>
  `is${rule[0].toUpperCase()}${rule.slice(1)}`

class Reader {
  at = 0
  constructor(readonly text: string) {}
  fail(want: string): never {
    const line = this.text.slice(0, this.at).split('\n').length
    const here = this.text.slice(this.at, this.at + 20)
    throw new SyntaxError(`line ${line}: ${want}, not ${JSON.stringify(here)}`)
  }
  space() {
    while (/\s/.test(this.text[this.at] ?? '')) this.at++
  }
  has(sign: string) {
    this.space()
    if (!this.text.startsWith(sign, this.at)) return false
    this.at += sign.length
    return true
  }
  need(sign: string) {
    if (!this.has(sign)) this.fail(`expected ${sign}`)
  }
  name(): string | undefined {
    this.space()
    NAME.lastIndex = this.at
    const found = NAME.exec(this.text)?.[0]
    if (found) this.at += found.length
    return found
  }
  /** Things with commas between, up to `end`; one may trail. */
  list<T>(end: string, one: () => T): T[] {
    const all: T[] = []
    while (!this.has(end)) {
      all.push(one())
      if (!this.has(',')) {
        this.need(end)
        break
      }
    }
    return all
  }
  /** An example, its rule, and `| null`, as the JavaScript that `examples.js` reads. */
  type(): string {
    let js = this.example()
    const start = this.at
    const rule = this.name()
    if (rule && this.text[this.at] === '?') {
      this.at++
      js = `ruled(${js}, '${rule}?', ${inJavaScript(rule)})`
    } else this.at = start
    let nothing = false
    while (this.has('|')) {
      const other = this.at
      if (this.name() === 'null') nothing = true
      else {
        // `true | false` is one kind, said twice
        this.at = other
        const also = this.example()
        if (![js, also].every((e) => /^(?:true|false)$/.test(e)))
          this.fail('expected null: two kinds are more than the trial reads')
      }
    }
    if (nothing) js = `orNothing(${js})`
    return js
  }
  example(): string {
    if (this.has('['))
      return `[${this.list(']', () => this.type()).join(', ')}]`
    if (this.has('{'))
      return `{ ${this.list('}', () => {
        const key = this.name() ?? this.fail('expected a name')
        this.need(':')
        return `${key}: ${this.type()}`
      }).join(', ')} }`
    this.space()
    const literal = /'(?:[^'\\\n]|\\.)*'|-?\d[\d.]*|true\b|false\b/y
    literal.lastIndex = this.at
    const found =
      literal.exec(this.text)?.[0] ?? this.fail('expected an example')
    this.at += found.length
    return found
  }
  expression(): string {
    this.space()
    const read: any = parseExpressionAt(this.text, this.at, ES)
    // it reads past a comma, to the next parameter
    const { start, end } = read.expressions?.[0] ?? read
    this.at = end
    return this.text.slice(start, end)
  }
}

/** `==` never converts, and takes null for undefined. */
function equality(js: string): string {
  const tokens = [...tokenizer(js, ES)]
  let out = js
  for (let i = tokens.length - 1; i >= 0; i--) {
    const { value, start, end } = tokens[i] as any
    if (value !== '==' && value !== '!=') continue
    const beside = [tokens[i - 1], tokens[i + 1]].map((t) => t?.type.label)
    if (!beside.includes('null'))
      out = `${out.slice(0, start)}${value}=${out.slice(end)}`
  }
  return out
}

/** The JavaScript module, with its signatures as data so that they can be run. */
export function compile(source: string, runtime = './examples.js'): string {
  const signatures: string[] = []
  let out = ''
  let last = 0
  const declared = /^(export )?function ([A-Za-z_$][\w$]*)(\??)\(/gm
  for (let m; (m = declared.exec(source)); ) {
    const [whole, exported = '', name, rule] = m
    const reader = new Reader(source)
    reader.at = m.index + whole.length
    const takes: string[] = []
    const header = reader.list(')', () => {
      const parameter = reader.name() ?? reader.fail('expected a name')
      if (reader.has('=')) {
        const value = reader.expression()
        takes.push(`${parameter}: ${value}`)
        return `${parameter} = ${value}`
      }
      reader.need(':')
      takes.push(`${parameter}: ${reader.type()}`)
      return parameter
    })
    const gives = reader.has(':') ? reader.type() : rule ? 'true' : undefined
    if (exported && gives === undefined)
      reader.fail(`${name} is exported, so it says what it gives: expected :`)
    reader.need('{')
    const js = rule ? inJavaScript(name) : name
    const names = takes.map((t) => t.slice(0, t.indexOf(':'))).join(', ')
    signatures.push(
      `  ${js}: { takes: { ${takes.join(
        ', '
      )} }, gives: ${gives}, run: ${js} },`
    )
    out += `${source.slice(
      last,
      m.index
    )}${exported}function ${js}(${header.join(', ')}) {${
      exported
        ? `\n  check('${name}', SIGNATURES.${js}.takes, { ${names} })`
        : ''
    }`
    last = declared.lastIndex = reader.at
  }
  return `import { check, orNothing, ruled } from ${JSON.stringify(runtime)}
${equality(out + source.slice(last))}
export const SIGNATURES = {
${signatures.join('\n')}
}
`
}
