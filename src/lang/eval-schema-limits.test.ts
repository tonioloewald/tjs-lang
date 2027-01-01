/** The two limits on a schema are options of `Eval` and `SafeFunction`, as their error says they are. */
import { describe, it, expect } from 'bun:test'
import { Eval, SafeFunction } from './eval'

const nested = (levels: number) =>
  JSON.stringify(
    Array.from({ length: levels }).reduce(
      (items: object) => ({ type: 'array', items }),
      { type: 'string' }
    )
  )
const code = `Schema.isValid([], ${nested(40)})`

describe('a deep or a large schema', () => {
  for (const [name, run] of Object.entries({
    Eval: (options: object) => Eval({ code, ...options }),
    SafeFunction: async (options: object) =>
      (await SafeFunction({ body: `return ${code}`, ...options }))(),
  })) {
    it(`${name}: is refused, and runs when the host allows it`, async () => {
      expect((await run({})).error?.message).toContain('maxSchemaDepth')
      expect(await run({ maxSchemaDepth: 64 })).toMatchObject({ result: true })
      const small = await run({ maxSchemaDepth: 64, maxSchemaSize: 10 })
      expect(small.error?.message).toContain('maxSchemaSize')
    })
  }
})
