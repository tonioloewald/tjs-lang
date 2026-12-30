/**
 * A CALLBACK VISITS AS MANY ITEMS AS THE LIST HAD WHEN IT WAS CALLED (#6151).
 *
 * `map`, `filter`, `find` and `reduce` walked the list as it grew: a `reduce` that added to its own list went on
 * over what it added, and one that always added ran out of fuel. Each row runs in the VM and as plain JavaScript,
 * and the two must agree. `for...of` does read a list as it grows, so it is here as well.
 */
import { describe, expect, it } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

/** What is done to the list from inside, as an expression: a `filter` or `find` callback is one. */
const CHANGES = {
  'adds one': 'xs.push(9)',
  'adds one in front': 'xs.unshift(9)',
  'takes the last': 'xs.pop()',
  'takes the first': 'xs.shift()',
  'takes the middle': 'xs.splice(1, 1)',
  'empties it': 'xs.splice(0, 9)',
  'changes a later one': 'xs.fill(7, 2)',
}
const USES: Record<string, (change: string) => string> = {
  map: (c) => `const r = xs.map((x) => { ${c}\n return [x] })`,
  'map, of an expression': (c) =>
    `const r = xs.map((x) => [x, ${c} === 0].length)`,
  filter: (c) => `const r = xs.filter((x) => [${c}, x][1] !== 2)`,
  // (`find` gives null for none, where JavaScript gives undefined: #6152)
  'find, and it is there': (c) =>
    `const found = xs.find((x) => [${c}, x][1] === 3)\n const r = found ?? 'none'`,
  'find, one that was added': (c) =>
    `const found = xs.find((x) => [${c}, x][1] === 9)\n const r = found ?? 'none'`,
  reduce: (c) =>
    `const r = xs.reduce((a, x) => { ${c}\n a.push(x)\n return a }, [])`,
  'for...of': (c) =>
    `const r = []\n for (const x of xs) { if (r.length < 8) { ${c} }\n r.push(x) }`,
}

const run = async (ast: unknown, args = {}) =>
  new AgentVM().run(ast as any, args, { fuel: 1000 })

describe('a callback that changes the list it is called on', () => {
  for (const [use, write] of Object.entries(USES))
    for (const [what, change] of Object.entries(CHANGES))
      it(`${use}: ${what}`, async () => {
        const body = `const xs = [1, 2, 3, 4]\n ${write(
          change
        )}\n return { r, n: xs.length }`
        const js = new Function(body)()
        const { result, error } = await run(
          transpile(`function f() {\n ${body}\n}`).ast
        )
        expect(error).toBeUndefined()
        // (a gap at the end of what `map` made is null here, as it is in JSON)
        expect(result).toEqual(JSON.parse(JSON.stringify(js)))
      })

  it('apparatus: JavaScript doesn’t visit what is added, and `for...of` does', () => {
    const count = (use: string) =>
      new Function(
        `const xs = [1, 2, 3, 4]\n ${USES[use]('xs.push(9)')}\n return r.length`
      )()
    expect([count('map'), count('reduce'), count('for...of')]).toEqual([
      4, 4, 12,
    ])
  })
})

it('a stored program of the old format follows the list, since it may have been a `for...of`', async () => {
  // built by hand: before 0.14 the transpiler wrote `for (const x of xs)` as this, with nothing to say so
  const { result, error } = await run({
    op: 'seq',
    steps: [
      { op: 'varSet', key: 'xs', value: [1, 2] },
      { op: 'varSet', key: 'seen', value: 0 },
      {
        op: 'map',
        items: 'xs',
        as: 'x',
        steps: [
          {
            op: 'if',
            condition: {
              $expr: 'binary',
              op: '<',
              left: {
                $expr: 'member',
                object: { $expr: 'ident', name: 'xs' },
                property: 'length',
              },
              right: { $expr: 'literal', value: 5 },
            },
            then: [{ op: 'push', list: 'xs', item: 9 }],
          },
        ],
        result: 'visited',
      },
      { op: 'varGet', key: 'visited', result: 'visited' },
      {
        op: 'return',
        schema: { type: 'object', properties: { visited: {} } },
      },
    ],
  })
  expect(error).toBeUndefined()
  expect((result as any).visited.length).toBe(5)
})
