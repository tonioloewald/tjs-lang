/**
 * The hosted endpoints that run guest code stay contained (0.14.5 pre-release review: the
 * containment had no test). Read from the SOURCE, transpiled and parsed, never the built .js.
 *   - every exported endpoint that runs guest code (`Eval`, `vm.run`) has an instance cap, and takes
 *     one request at a time in each instance;
 *   - no capability object handed to guest code holds a `store`;
 *   - firestore.rules lets no user write the `roles` the RBAC rules read.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as acorn from 'acorn'
import { simple, ancestor } from 'acorn-walk'
import { tjs } from '../../src/lang'

const SRC = join(import.meta.dir, 'index.tjs')
const js = tjs(readFileSync(SRC, 'utf8'), { runTests: false } as any).code
const program: any = acorn.parse(js, {
  ecmaVersion: 'latest',
  sourceType: 'module',
})

/** Names of top-level consts bound to an object literal with a numeric maxInstances ≤ 20 and
 * concurrency 1. */
const capped = new Set<string>()
simple(program, {
  VariableDeclarator(d: any) {
    if (d.id.type !== 'Identifier' || d.init?.type !== 'ObjectExpression')
      return
    const option = (name: string): unknown =>
      d.init.properties.find((q: any) => q.key?.name === name)?.value?.value
    const instances = option('maxInstances')
    if (
      typeof instances === 'number' &&
      instances <= 20 &&
      option('concurrency') === 1
    )
      capped.add(d.id.name)
  },
})

const runsGuestCode = (node: any): boolean => {
  let found = false
  simple(node, {
    CallExpression(c: any) {
      const callee = c.callee
      if (
        (callee.type === 'Identifier' && callee.name === 'Eval') ||
        (callee.type === 'MemberExpression' && callee.property.name === 'run')
      )
        found = true
    },
  })
  return found
}

describe('the hosted endpoints that run guest code', () => {
  const endpoints: Array<{ name: string; capped: boolean }> = []
  for (const st of program.body) {
    if (st.type !== 'ExportNamedDeclaration') continue
    for (const d of st.declaration?.declarations ?? []) {
      const call = d.init
      if (
        call?.type !== 'CallExpression' ||
        !['onCall', 'onRequest'].includes(call.callee.name)
      )
        continue
      const handler = call.arguments[call.arguments.length - 1]
      if (!runsGuestCode(handler)) continue
      const opts = call.arguments.length > 1 ? call.arguments[0] : undefined
      endpoints.push({
        name: d.id.name,
        capped: opts?.type === 'Identifier' && capped.has(opts.name),
      })
    }
  }

  it('are found (apparatus)', () => {
    expect(endpoints.map((e) => e.name).sort()).toEqual([
      'agentRun',
      'page',
      'run',
    ])
  })

  it('each has an instance cap', () => {
    expect(endpoints.filter((e) => !e.capped).map((e) => e.name)).toEqual([])
  })

  it('no capability object handed to guest code holds a store', () => {
    const withStore: string[] = []
    ancestor(program, {
      Property(p: any, _state: any, ancestors: any[]) {
        const key = p.key?.name ?? p.key?.value
        if (key !== 'store') return
        if (
          ancestors.some(
            (a: any) =>
              a.type === 'Property' &&
              (a.key?.name ?? a.key?.value) === 'capabilities'
          )
        )
          withStore.push(js.slice(p.start, p.end))
      },
    })
    expect(withStore).toEqual([])
  })
})

describe('firestore.rules', () => {
  const rules = readFileSync(
    join(import.meta.dir, '..', '..', 'firestore.rules'),
    'utf8'
  )
  // the users block's own rules: its nested blocks (usage logs) are their own documents
  const users = /match \/users\/\{uid\} \{([\s\S]*?)\n {4}\}/
    .exec(rules)?.[1]
    ?.replace(/\n {6}match [^{]*\{[\s\S]*?\n {6}\}/g, '')
  const allows = (users ?? '')
    .split('\n')
    .filter((l) => /^\s*allow /.test(l))
    .join('\n')
  // a rule continues on the lines after it, up to its semicolon
  const rule = (verb: string) =>
    new RegExp(`allow [^;]*\\b${verb}\\b[^;]*;`).exec(users ?? '')?.[0] ?? ''

  it('the users block is found (apparatus)', () => {
    expect(users).toBeDefined()
    expect(allows).toMatch(/allow create/)
  })
  it('a user cannot write roles: no write rule, and create and update refuse it', () => {
    expect(users).not.toMatch(/allow [^;]*\bwrite\b/)
    expect(rule('create')).toContain("!('roles' in request.resource.data)")
    expect(rule('update')).toContain(
      "affectedKeys().hasAny(['roles'])"
    )
  })
})
