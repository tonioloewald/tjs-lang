/**
 * The battery atoms hand a program's values to the host's models and stores, and the host's replies to the
 * program. tosijs-vm makes those crossings safe for an atom that is written as they are, and tests that;
 * these atoms are ours, so that they ARE written so is tested here. Every atom is in every row.
 */
import { describe, it, expect } from 'bun:test'
import * as batteries from '../../batteries'
import { transpile } from '../../lang/core'
import { AgentVM, batteryAtoms } from '../index'

const IMAGE = "['data:image/png;base64,AA==']"

/** How each is called, with `$` where a value of the program's own goes that may be anything. */
const CALLS: Record<string, { call: string; any?: string; reply: unknown }> = {
  storeVectorize: { call: `storeVectorize({ text: 'a' })`, reply: [1] },
  storeCreateCollection: {
    call: `storeCreateCollection({ collection: 'c' })`,
    reply: undefined,
  },
  storeVectorAdd: {
    call: `storeVectorAdd({ collection: 'c', doc: { a: 1 } })`,
    any: `storeVectorAdd({ collection: 'c', doc: $ })`,
    reply: undefined,
  },
  storeSearch: {
    call: `storeSearch({ collection: 'c', queryVector: [1] })`,
    any: `storeSearch({ collection: 'c', queryVector: [1], filter: $ })`,
    reply: [{ a: 1 }],
  },
  llmPredictBattery: {
    call: `llmPredictBattery({ user: 'u' })`,
    any: `llmPredictBattery({ user: 'u', tools: [$] })`,
    reply: { content: 'hi' },
  },
  llmVision: {
    call: `llmVision({ prompt: 'p', images: ${IMAGE} })`,
    any: `llmVision({ prompt: 'p', images: ${IMAGE}, responseFormat: $ })`,
    reply: { content: 'hi' },
  },
}

type Method = (...args: any[]) => any

/** A host whose every method is `method`. */
const host = (method: Method): any => ({
  vector: { embed: method },
  store: {
    get: method,
    set: method,
    createCollection: method,
    vectorAdd: method,
    vectorSearch: method,
  },
  llmBattery: { predict: method },
})

const vm = new AgentVM(batteryAtoms)

function run(body: string, method: Method, options = {}) {
  const { ast } = transpile(`function f() { ${body} }`, { atoms: vm.atoms })
  return vm.run(ast, {}, { capabilities: host(method), fuel: 1e6, ...options })
}

it('every battery atom is here', () => {
  expect(Object.keys(CALLS).sort()).toEqual(Object.keys(batteryAtoms).sort())
})

for (const [op, { call, any, reply }] of Object.entries(CALLS))
  describe(op, () => {
    it('tells the host when to stop', async () => {
      const signals: AbortSignal[] = []
      const { error } = await run(call, async (...args) => {
        signals.push(args.at(-1)?.signal)
        return reply
      })
      expect(error).toBeUndefined()
      expect(signals).toHaveLength(1)
      expect(signals[0]).toBeInstanceOf(AbortSignal)
    })

    it('and does when it takes too long', async () => {
      let stopped = false
      const { error } = await run(
        call,
        (...args) =>
          new Promise((_, reject) =>
            args.at(-1).signal.addEventListener('abort', () => {
              stopped = true
              reject(new Error('stopped'))
            })
          ),
        { timeoutOverrides: { [op]: 20 } }
      )
      expect(error).toBeDefined()
      expect(stopped).toBe(true)
    })

    for (const [what, bad] of Object.entries<() => unknown>({
      'a function': () => () => 1,
      'a getter': () => ({
        get content() {
          throw new Error('ran')
        },
      }),
      'an instance': () => new (class Reply {})(),
      'a Map': () => new Map(),
      'a list that holds itself': () => {
        const list: unknown[] = []
        list.push(list, () => 1)
        return list
      },
    }))
      it(`takes nothing from a host that returns ${what}`, async () => {
        const { result, error } = await run(
          `let r = ${call}; return { r }`,
          async () => bad()
        )
        // an atom that returns nothing has nothing to take, and may ignore it
        if (reply !== undefined) expect(error).toBeDefined()
        if (!error) expect(result).toEqual({ r: undefined })
        expect(String(error?.message)).not.toContain('ran')
      })

    if (any)
      it('never hands the host more than it may be sent', async () => {
        let calls = 0
        const { error } = await run(
          `let d = { k: 'x' }
           for (const i of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]) { d = { a: d, b: d } }
           ${any.replace('$', 'd')}`,
          async () => (calls++, reply)
        )
        expect(error).toBeDefined()
        expect(calls).toBe(0)
      })
  })

it('a model counts against the limit on models, whichever atom asks it', async () => {
  for (const op of ['llmPredictBattery', 'llmVision']) {
    let calls = 0
    const { error } = await run(
      `${CALLS[op].call}; ${CALLS[op].call}`,
      async () => (calls++, { content: '' }),
      { quotas: { llm: 1 } }
    )
    expect(error).toBeDefined()
    expect(calls).toBe(1)
  }
})

it('a search asks for a whole number of results, one or more', async () => {
  for (const k of ['-1', '0', '1.5', `'3'`]) {
    let calls = 0
    const { error } = await run(
      `storeSearch({ collection: 'c', queryVector: [1], k: ${k} })`,
      async () => (calls++, [])
    )
    expect(error).toBeDefined()
    expect(calls).toBe(0)
  }
})

it('the batteries hold nothing that two tenants would share', async () => {
  const [a, b] = [batteries.createBatteries(), batteries.createBatteries()]
  await a.store.set('k', 1)
  expect(await b.store.get('k')).toBeFalsy()
  expect(a.clock.now()).toBeCloseTo(Date.now(), -4)
  const n = a.random.next()
  expect(n >= 0 && n < 1).toBe(true)
})
