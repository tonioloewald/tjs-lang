/**
 * `guest-admission.ts` is a COPY of the VM's rule for what a model server may be sent, and
 * this is what holds it to the original.
 *
 * The battery atoms are written on the VM's public surface, which has no function for
 * admitting a schema an agent wrote. So the battery carries the VM's closed schema dialect and
 * the two shapes that take a schema to a model. Two copies of a closed list drift, and a drift
 * here is a keyword the VM stopped admitting that the battery still forwards. Three checks:
 *
 *   1. TEXT: every copied declaration is the same text in both files (parsed, comments and
 *      `export` aside). A change in the VM that is not made here fails by name.
 *   2. COVERAGE of that list: everything the copied functions use is itself copied, imported
 *      or written for the battery, so no helper can differ unseen.
 *   3. BEHAVIOUR: the core `llmPredict` (the VM's functions) and `llmPredictBattery` (the
 *      battery's) give the same verdict, and the same message, over a corpus of tool and
 *      response-format shapes, good and bad.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentVM } from '../vm/vm'
import { EMOJI_PATTERN } from '../vm/schema-kit'
import { GUEST_FORMATS, GUEST_SCHEMA_KEYWORD_NAMES } from '../vm/runtime'
import { batteryAtoms } from './atoms'

const ROOT = join(import.meta.dir, '..', '..')
const VM = 'src/vm/runtime.ts'
const BATTERY = 'src/batteries/guest-admission.ts'

/** The declarations the battery copies from the VM, word for word. */
const COPIED = [
  'quoted',
  'LIBRARY_PATTERNS',
  'SCHEMA_TYPES',
  'GUEST_SCHEMA_MAX_NODES',
  'GUEST_SCHEMA_MAX_DEPTH',
  'SchemaWalk',
  'refuseSchema',
  'countSchemaNode',
  'schemaEntries',
  'schemaArray',
  'admitPrimitive',
  'admitJson',
  'admitSchemaNode',
  'sub',
  'finiteNumber',
  'aString',
  'GUEST_SCHEMA_KEYWORDS',
  'URI_REFUSAL',
  'GUEST_FORMATS',
  'admitResponseFormat',
  'admitTools',
]
/** Written for the battery: each with why it is not the VM's text. */
const OWN: Record<string, string> = {
  EMOJI_PATTERN:
    "the VM's is exported by its schema kit, which is not public; held equal below",
  admitGuestSchema:
    "the VM's also unwraps a builder a host passed and returns the node count; an atom input is a plain copy",
}

/** Every top-level declaration of a file: its text without comments or `export`. */
function declarations(file: string): Map<string, string> {
  const text = readFileSync(join(ROOT, file), 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const out = new Map<string, string>()
  for (const st of sf.statements) {
    let name: string | undefined
    if (ts.isFunctionDeclaration(st) || ts.isInterfaceDeclaration(st))
      name = st.name?.text
    else if (ts.isVariableStatement(st)) {
      const d = st.declarationList.declarations[0]
      if (ts.isIdentifier(d.name)) name = d.name.text
    }
    if (!name) continue
    const body = st.getText(sf).replace(/^export\s+/, '')
    // overloads share a name: keep them all, in order
    out.set(name, out.has(name) ? `${out.get(name)}\n${body}` : body)
  }
  return out
}

describe("the battery's admission rule is the VM's", () => {
  const vm = declarations(VM)
  const battery = declarations(BATTERY)

  it('apparatus: the parse finds the declarations, and tells two texts apart', () => {
    expect(vm.get('admitTools')).toContain("refuse('tools must be an array')")
    expect(vm.get('admitTools')).not.toBe(vm.get('admitResponseFormat'))
    expect(vm.get('GUEST_SCHEMA_KEYWORDS')!.length).toBeGreaterThan(1000)
  })

  it('every copied declaration is the same text in both files', () => {
    const differing = COPIED.filter(
      (name) => !vm.has(name) || vm.get(name) !== battery.get(name)
    )
    expect(differing).toEqual([])
  })

  it('every declaration in the battery file is copied or written for it, and none is stale', () => {
    const listed = new Set([...COPIED, ...Object.keys(OWN)])
    expect([...battery.keys()].filter((n) => !listed.has(n))).toEqual([])
    expect([...listed].filter((n) => !battery.has(n))).toEqual([])
    for (const why of Object.values(OWN)) expect(why.length).toBeGreaterThan(25)
  })

  it('what the copies use is in the file: nothing they name is left to differ', () => {
    // every identifier a copied declaration reads is a declaration of the file, a parameter
    // or local of its own, a global, or the one import
    const text = readFileSync(join(ROOT, BATTERY), 'utf8')
    const sf = ts.createSourceFile(BATTERY, text, ts.ScriptTarget.Latest, true)
    const imported = new Set<string>()
    for (const st of sf.statements)
      if (ts.isImportDeclaration(st))
        st.importClause?.namedBindings?.forEachChild((b: any) =>
          imported.add(b.name.text)
        )
    expect([...imported]).toEqual(['AgentError'])
    const program = ts.createProgram([join(ROOT, BATTERY)], {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    })
    const checker = program.getTypeChecker()
    const psf = program.getSourceFile(join(ROOT, BATTERY))!
    const outside: string[] = []
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n)) {
        const symbol = checker.getSymbolAtLocation(n)
        for (const d of symbol?.declarations ?? []) {
          const from = d.getSourceFile()
          if (from === psf || from.isDeclarationFile) continue
          // declared in another source file: only the VM's AgentError, by the import
          if (!imported.has(n.text)) outside.push(n.text)
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(psf)
    expect(outside).toEqual([])
  })

  it("the emoji pattern, the formats and the keywords are the VM's", async () => {
    const mod: any = await import('./guest-admission')
    expect(battery.get('EMOJI_PATTERN')).toContain(
      JSON.stringify(EMOJI_PATTERN).slice(1, -1)
    )
    // behaviour, not text: each of the VM's keywords and formats is admitted, one more is not
    const admit = (schema: unknown) =>
      mod.admitTools(
        [{ type: 'function', function: { name: 'f', parameters: schema } }],
        't'
      )
    for (const format of GUEST_FORMATS)
      expect(() => admit({ type: 'string', format })).not.toThrow()
    expect(() => admit({ type: 'string', format: 'uri' })).toThrow(/uri/)
    expect(() => admit({ type: 'string', format: 'hostname' })).toThrow()
    expect(() =>
      admit({ type: 'string', pattern: EMOJI_PATTERN })
    ).not.toThrow()
    expect(() => admit({ type: 'string', pattern: '^(a+)+$' })).toThrow(
      /regular expression/
    )
    const text = battery.get('GUEST_SCHEMA_KEYWORDS')!
    for (const k of GUEST_SCHEMA_KEYWORD_NAMES)
      expect([k, text.includes(k)]).toEqual([k, true])
  })
})

describe('the same verdict from the VM and from the battery', () => {
  // ONE corpus through both doors. The core atom reaches the VM's functions; the battery atom
  // reaches the copies. Messages are compared with the atom's name removed.
  const tool = (fn: unknown) => [{ type: 'function', function: fn }]
  const format = (js: unknown) => ({ type: 'json_schema', json_schema: js })
  const deep = (n: number): any =>
    n === 0 ? { type: 'string' } : { type: 'array', items: deep(n - 1) }
  const wide = (n: number) => ({
    type: 'object',
    properties: Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`p${i}`, { type: 'number' }])
    ),
  })
  const SCHEMAS: Array<[string, unknown]> = [
    ['plain object', { type: 'object', properties: { a: { type: 'string' } } }],
    [
      'required and enum',
      {
        type: 'object',
        required: ['a'],
        properties: { a: { enum: ['x', 1, null] } },
      },
    ],
    ['a pattern', { type: 'string', pattern: '^(a+)+$' }],
    ['the emoji pattern', { type: 'string', pattern: EMOJI_PATTERN }],
    ['patternProperties', { type: 'object', patternProperties: { '^a': {} } }],
    ['$ref', { $ref: '#/x' }],
    ['$predicate', { $predicate: 'x => true' }],
    ['format uri', { type: 'string', format: 'uri' }],
    ['format email', { type: 'string', format: 'email' }],
    ['an unknown format', { type: 'string', format: 'regex' }],
    ['a type that is not one', { type: 'function' }],
    ['a type list', { type: ['string', 'null'] }],
    ['required not strings', { required: [1] }],
    ['enum of objects', { enum: [{}] }],
    ['minimum not finite', { minimum: 'x' }],
    ['default data', { default: { a: [1, { b: null }] } }],
    ['boolean schemas', { properties: { a: true, b: false } }],
    ['items as a list', { items: [{ type: 'string' }, { type: 'number' }] }],
    [
      'anyOf and oneOf',
      { anyOf: [{ type: 'string' }], oneOf: [{ type: 'number' }] },
    ],
    ['allOf (not in the dialect)', { allOf: [{ type: 'string' }] }],
    ['not a schema object', 5],
    ['an array for a schema', [{ type: 'string' }]],
    ['nested 64 deep', deep(63)],
    ['nested past the depth cap', deep(70)],
    ['10,001 properties', wide(10_001)],
    ['x-tjs-undefined', { 'x-tjs-undefined': true }],
    ['x-tjs-undefined not a boolean', { 'x-tjs-undefined': 1 }],
    ['title and description', { title: 't', description: 'd' }],
    ['a description that is not text', { description: ['d'] }],
  ]
  const TOOLS: Array<[string, unknown]> = [
    ...SCHEMAS.map(
      ([name, schema]) =>
        [
          `tool parameters: ${name}`,
          tool({ name: 'f', parameters: schema }),
        ] as [string, unknown]
    ),
    ['no tools', undefined],
    ['null tools', null],
    ['an empty list', []],
    ['tools not an array', { type: 'function' }],
    ['a tool that is not a function', [{ type: 'retrieval' }]],
    ['a flattened tool', [{ type: 'function', name: 'f', parameters: {} }]],
    [
      'an extra key on a tool',
      [{ type: 'function', function: { name: 'f' }, x: 1 }],
    ],
    ['input_schema', tool({ name: 'f', input_schema: {} })],
    ['no name', tool({ parameters: {} })],
    ['a name that is not text', tool({ name: 5 })],
    ['a description that is not text', tool({ name: 'f', description: ['x'] })],
    ['strict that is not a boolean', tool({ name: 'f', strict: 'yes' })],
    [
      'null description and strict',
      tool({ name: 'f', description: null, strict: null }),
    ],
    [
      'a tool with no parameters',
      tool({ name: 'f', description: 'd', strict: true }),
    ],
    ['a null tool', [null]],
  ]
  const FORMATS: Array<[string, unknown]> = [
    ...SCHEMAS.map(
      ([name, schema]) =>
        [`format schema: ${name}`, format({ name: 'r', schema })] as [
          string,
          unknown
        ]
    ),
    ['no format', undefined],
    ['null format', null],
    ['text', { type: 'text' }],
    ['json_object', { type: 'json_object' }],
    ['json_object with a schema', { type: 'json_object', schema: {} }],
    ['an unknown type', { type: 'grammar', grammar: 'root ::= "a"' }],
    [
      'json_schema with an extra key',
      { type: 'json_schema', json_schema: {}, x: 1 },
    ],
    ['json_schema with no body', { type: 'json_schema' }],
    [
      'json_schema with an unknown field',
      format({ name: 'r', schema: {}, regex: 'a' }),
    ],
    ['a name that is not text', format({ name: 5, schema: {} })],
    ['a description that is not text', format({ description: {}, schema: {} })],
    ['strict that is not a boolean', format({ strict: 1, schema: {} })],
    ['not an object', 'json'],
  ]

  /** One call through an atom: what the model was handed, or why it was refused. */
  async function through(
    atom: 'llmPredict' | 'llmPredictBattery',
    field: 'tools' | 'responseFormat',
    value: unknown
  ): Promise<{ sent?: unknown; refused?: string }> {
    let sent: unknown
    const capabilities = {
      llm: {
        // the core atom's reply is text
        predict: async (_prompt: string, options: any) => {
          sent = options?.[field]
          return 'ok'
        },
      },
      llmBattery: {
        // the battery's is a chat message
        predict: async (
          _s: string,
          _u: unknown,
          tools: unknown,
          fmt: unknown
        ) => {
          sent = field === 'tools' ? tools : fmt
          return { role: 'assistant', content: 'ok' }
        },
      },
    }
    const step =
      atom === 'llmPredict'
        ? {
            op: 'llmPredict',
            prompt: 'p',
            options: { [field]: value },
            result: 'r',
          }
        : { op: 'llmPredictBattery', user: 'p', [field]: value, result: 'r' }
    // HAND-BUILT (v1): the corpus holds values the transpiler would refuse or cannot write
    // (an `undefined` field, a `$ref` key), and the question is the atom's, not the language's
    const ast = { op: 'seq', steps: [step, { op: 'return', schema: {} }] }
    const r = await new AgentVM(batteryAtoms, { coreAtoms: 'all' }).run(
      ast as any,
      {},
      { fuel: 1e7, capabilities }
    )
    return r.error
      ? { refused: String(r.error.message).split(atom).join('<atom>') }
      : { sent }
  }

  it('apparatus: both doors refuse a pattern, admit a plain schema, and forward it', async () => {
    const good = tool({ name: 'f', parameters: { type: 'object' } })
    for (const atom of ['llmPredict', 'llmPredictBattery'] as const) {
      expect((await through(atom, 'tools', good)).sent).toEqual(good)
      expect(
        (
          await through(
            atom,
            'tools',
            tool({ name: 'f', parameters: { pattern: 'a' } })
          )
        ).refused
      ).toMatch(/regular expression/)
    }
  })

  /**
   * Rows the battery atom's DECLARED input schema refuses before its body runs (`tools` is
   * declared an array): refused by both, in different words. Any other row gives one message.
   */
  const DECLARED_FIRST = new Set(['tools not an array'])
  const DECLARED = /its input does not have the shape the atom declares/

  for (const [field, corpus] of [
    ['tools', TOOLS],
    ['responseFormat', FORMATS],
  ] as const)
    it(`${field}: ${corpus.length} shapes, one verdict each`, async () => {
      let refused = 0
      let admitted = 0
      const declaredFirst: string[] = []
      for (const [name, value] of corpus) {
        const vm = await through('llmPredict', field, value)
        const battery = await through('llmPredictBattery', field, value)
        if (vm.refused && battery.refused && DECLARED.test(battery.refused))
          declaredFirst.push(name)
        else expect([name, battery]).toEqual([name, vm])
        if (vm.refused) refused++
        else admitted++
      }
      expect(declaredFirst).toEqual(
        field === 'tools' ? [...DECLARED_FIRST] : []
      )
      // the corpus exercises both verdicts, or it proves little
      expect(refused).toBeGreaterThan(10)
      expect(admitted).toBeGreaterThan(10)
    })
})
