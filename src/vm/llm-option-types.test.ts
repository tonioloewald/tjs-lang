/**
 * `llmPredict`'s options and the LLM request fields are TYPED, not only named (0.14.5 re-review 2
 * X1, re-review 3 F4). An untyped field carried any guest value to a model server, and a provider
 * put `model` in a URL. One row per typed field, and `null` pinned as absent.
 */
import { describe, it, expect } from 'bun:test'
import { AgentVM } from './vm'
import { admitTools, admitResponseFormat } from './runtime'

const run = async (options: unknown) => {
  let seen: unknown
  const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
    {
      $ajs: 2,
      op: 'seq',
      steps: [
        {
          op: 'llmPredict',
          prompt: 'p',
          options: { $expr: 'ident', name: 'o' },
        },
      ],
    } as any,
    { o: options },
    {
      fuel: 1000,
      capabilities: {
        llm: {
          predict: async (_p: string, o: unknown) => {
            seen = o
            return 'ok'
          },
        },
      },
    }
  )
  return { error: r.error?.message, seen }
}

describe('llmPredict option types', () => {
  for (const [field, bad] of [
    ['model', 5],
    ['model', ['a']],
    ['temperature', '0.7'],
    ['topP', NaN],
    ['top_p', Infinity],
    ['maxTokens', 100.5],
    ['max_tokens', '100'],
    ['seed', 1.5],
    ['stop', [1]],
    ['stop', Array.from({ length: 17 }, () => 'x')],
  ] as const)
    it(`${field}: ${JSON.stringify(bad)?.slice(
      0,
      30
    )} is refused`, async () => {
      const r = await run({ [field]: bad })
      expect(String(r.error)).toMatch(
        new RegExp(`option '${field}' has the wrong type`)
      )
      expect(r.seen).toBeUndefined()
    })

  it('the right types pass', async () => {
    const r = await run({
      model: 'm',
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 100,
      seed: 3,
      stop: ['\n'],
    })
    expect(r.error).toBeUndefined()
    expect(r.seen).toBeDefined()
  })

  it('null means absent', async () => {
    const r = await run({ model: null, temperature: null, stop: null })
    expect(r.error).toBeUndefined()
  })
})

describe('the LLM request fields are typed', () => {
  const tool = (fn: Record<string, unknown>) => [
    { type: 'function', function: { name: 'f', ...fn } },
  ]
  const format = (js: Record<string, unknown>) => ({
    type: 'json_schema',
    json_schema: { name: 'n', schema: { type: 'object' }, ...js },
  })
  for (const [what, call] of [
    [
      "a tool's description",
      () => admitTools(tool({ description: ['x'] }), 't'),
    ],
    ["a tool's strict", () => admitTools(tool({ strict: 'yes' }), 't')],
    ['json_schema.name', () => admitResponseFormat(format({ name: 5 }), 't')],
    [
      'json_schema.description',
      () => admitResponseFormat(format({ description: {} }), 't'),
    ],
    [
      'json_schema.strict',
      () => admitResponseFormat(format({ strict: 1 }), 't'),
    ],
  ] as const)
    it(`${what} of the wrong type is refused`, () => {
      expect(call).toThrow(/must be a (string|boolean)/)
    })
  it('null means absent there too', () => {
    expect(() =>
      admitTools(tool({ description: null, strict: null }), 't')
    ).not.toThrow()
    expect(() =>
      admitResponseFormat(format({ description: null, strict: null }), 't')
    ).not.toThrow()
  })
})
