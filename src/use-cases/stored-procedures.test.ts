/**
 * Stored Procedures Test Suite
 *
 * Tests for the procedure store functionality:
 * - Store AST, get token
 * - Call by token via runOn(vm, )
 * - Call by token via agentRun
 * - Sub-agent receives and calls token
 * - Expiry handling
 * - Cleanup functions
 *
 * The store is the HOST's, passed as `capabilities.procedures` (#4897): every run here goes through
 * `runOn`, which adds this test's store. Its clock is the test's, so expiry is a step, not a sleep.
 */

import { describe, it, expect, beforeEach } from 'bun:test'
import { AgentVM, ajs, defineAtom } from '../index'
import { s } from 'tosijs-schema'
import {
  createProcedureStore,
  PROCEDURE_TOKEN_PREFIX,
  type ProcedureStore,
} from '../vm/runtime'

let now = 0
let procedures: ProcedureStore
/** vm.run with this test's procedure store added to whatever capabilities the call passes. */
const runOn = (vm: AgentVM<any>, ast: any, args: any, opts: any = {}) =>
  vm.run(ast, args, {
    ...opts,
    capabilities: { procedures, ...(opts.capabilities ?? {}) },
  })

describe('Stored Procedures', () => {
  let vm: AgentVM<object>

  beforeEach(() => {
    vm = new AgentVM({}, { coreAtoms: 'all' })
    now = 1_000_000
    procedures = createProcedureStore({ clock: { now: () => now } })
  })

  describe('storeProcedure', () => {
    it('stores an AST and returns a token', async () => {
      const subAgent = ajs`
        function add({ a, b }) {
          return { sum: a + b }
        }
      `

      const storeAgent = ajs`
        function storeIt({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result } = await runOn(vm, storeAgent, { ast: subAgent })

      expect(result.token).toBeDefined()
      expect(result.token.startsWith(PROCEDURE_TOKEN_PREFIX)).toBe(true)
      expect(await procedures.get(result.token)).toBeDefined()
    })

    it('respects custom TTL', async () => {
      const subAgent = ajs`
        function noop({}) {
          return {}
        }
      `

      const storeAgent = ajs`
        function storeWithTtl({ ast, ttl }) {
          let token = storeProcedure({ ast, ttl })
          return { token }
        }
      `

      const { result } = await runOn(vm, storeAgent, {
        ast: subAgent,
        ttl: 5000,
      })

      now += 5000
      expect(await procedures.get(result.token)).toBeDefined()
      now += 1
      expect(await procedures.get(result.token)).toBeUndefined()
    })

    it('rejects ASTs that are too large', async () => {
      // A large AST of DISTINCT steps, so the procedure store's size check is what refuses it
      // (a shared step would also be measured at its serialized size, once per reference).
      const largeAst = {
        op: 'seq',
        steps: Array.from({ length: 1000 }, () => ({
          op: 'varSet',
          key: 'x',
          value: 'a'.repeat(200),
        })),
      }

      const storeAgent = ajs`
        function storeSmall({ ast, maxSize }) {
          let token = storeProcedure({ ast, maxSize })
          return { token }
        }
      `

      const { error } = await runOn(vm, storeAgent, {
        ast: largeAst,
        maxSize: 1000, // 1KB limit
      })

      expect(error).toBeDefined()
      expect(error?.message).toContain('too large')
    })

    it('rejects invalid AST (no op property)', async () => {
      const storeAgent = ajs`
        function storeInvalid({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { error } = await runOn(vm, storeAgent, { ast: { notAnAst: true } })

      expect(error).toBeDefined()
      expect(error?.message).toContain('Invalid AST')
    })
  })

  describe('runOn(vm, ) with token', () => {
    it('executes a stored procedure by token', async () => {
      const subAgent = ajs`
        function multiply({ x, y }) {
          return { product: x * y }
        }
      `

      // Store the procedure
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result: storeResult } = await runOn(vm, storeAgent, {
        ast: subAgent,
      })
      const token = storeResult.token

      // Call via token
      const { result } = await runOn(vm, token, { x: 6, y: 7 })

      expect(result).toEqual({ product: 42 })
    })

    it('rejects a string that is not a token: the VM takes no source', async () => {
      // Until 0.15 a string that was no token was transpiled as AJS source. It is refused.
      await expect(runOn(vm, 'not-valid-ajs', {})).rejects.toThrow(
        /AgentVM runs an AST, not source/
      )
    })

    it('rejects expired tokens', async () => {
      const subAgent = ajs`
        function noop({}) {
          return {}
        }
      `

      // Store with very short TTL
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast, ttl: 1 })
          return { token }
        }
      `

      const { result: storeResult } = await runOn(vm, storeAgent, {
        ast: subAgent,
      })
      const token = storeResult.token

      now += 2

      // Should fail
      await expect(runOn(vm, token, {})).rejects.toThrow('expired')
    })

    it('rejects non-existent tokens', async () => {
      await expect(runOn(vm, 'proc_nonexistent', {})).rejects.toThrow(
        'not found'
      )
    })
  })

  describe('agentRun with token', () => {
    it('calls a stored procedure from within an agent', async () => {
      const subAgent = ajs`
        function greet({ name }) {
          return { greeting: 'Hello, ' + name + '!' }
        }
      `

      // Store the procedure
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result: storeResult } = await runOn(vm, storeAgent, {
        ast: subAgent,
      })
      const token = storeResult.token

      // Call from another agent
      const callerAgent = ajs`
        function callIt({ token, name }) {
          let result = agentRun({ agentId: token, input: { name } })
          return { greeting: result.greeting }
        }
      `

      const { result } = await runOn(vm, callerAgent, { token, name: 'World' })

      expect(result.greeting).toBe('Hello, World!')
    })

    it('passes a token to a sub-agent which calls it', async () => {
      const workerAgent = ajs`
        function worker({ value }) {
          return { doubled: value * 2 }
        }
      `

      // Store the worker
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result: storeResult } = await runOn(vm, storeAgent, {
        ast: workerAgent,
      })
      const workerToken = storeResult.token

      // Orchestrator that receives a token and calls it
      const orchestratorAgent = ajs`
        function orchestrate({ workerToken, values }) {
          let results = []
          for (let v of values) {
            let r = agentRun({ agentId: workerToken, input: { value: v } })
            results.push(r.doubled)
          }
          return { results }
        }
      `

      const { result } = await runOn(vm, orchestratorAgent, {
        workerToken,
        values: [1, 2, 3, 4, 5],
      })

      expect(result).toEqual({ results: [2, 4, 6, 8, 10] })
    })

    it('can pass AST directly to agentRun', async () => {
      const subAgent = ajs`
        function square({ n }) {
          return { squared: n * n }
        }
      `

      const callerAgent = ajs`
        function callDirect({ ast, n }) {
          let result = agentRun({ agentId: ast, input: { n } })
          return { squared: result.squared }
        }
      `

      const { result } = await runOn(vm, callerAgent, { ast: subAgent, n: 5 })

      expect(result.squared).toBe(25)
    })
  })

  describe('releaseProcedure', () => {
    it('removes a stored procedure', async () => {
      const subAgent = ajs`
        function noop({}) {
          return {}
        }
      `

      const storeAndRelease = ajs`
        function test({ ast }) {
          let token = storeProcedure({ ast })
          let released = releaseProcedure({ token })
          return { token, released }
        }
      `

      const { result } = await runOn(vm, storeAndRelease, { ast: subAgent })

      expect(result.released).toBe(true)
      expect(await procedures.get(result.token)).toBeUndefined()
    })

    it('returns false for non-existent tokens', async () => {
      const releaseAgent = ajs`
        function release({ token }) {
          let released = releaseProcedure({ token })
          return { released }
        }
      `

      const { result } = await runOn(vm, releaseAgent, {
        token: 'proc_nonexistent',
      })

      expect(result.released).toBe(false)
    })
  })

  describe('clearExpiredProcedures', () => {
    it('clears expired procedures', async () => {
      const subAgent = ajs`
        function noop({}) {
          return {}
        }
      `

      // Store with very short TTL
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast, ttl: 1 })
          return { token }
        }
      `

      // Store a few
      await runOn(vm, storeAgent, { ast: subAgent })
      await runOn(vm, storeAgent, { ast: subAgent })
      await runOn(vm, storeAgent, { ast: subAgent })

      now += 2

      // Clear
      const clearAgent = ajs`
        function clear({}) {
          let cleared = clearExpiredProcedures({})
          return { cleared }
        }
      `

      const { result } = await runOn(vm, clearAgent, {})

      expect(result.cleared).toBe(3)
      expect(await procedures.sweep()).toBe(0)
    })

    it('does not clear non-expired procedures', async () => {
      const subAgent = ajs`
        function noop({}) {
          return {}
        }
      `

      // Store with long TTL
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast, ttl: 60000 })
          return { token }
        }
      `

      const a = (await runOn(vm, storeAgent, { ast: subAgent })).result.token
      const b = (await runOn(vm, storeAgent, { ast: subAgent })).result.token

      const clearAgent = ajs`
        function clear({}) {
          let cleared = clearExpiredProcedures({})
          return { cleared }
        }
      `

      const { result } = await runOn(vm, clearAgent, {})

      expect(result.cleared).toBe(0)
      expect(await procedures.get(a)).toBeDefined()
      expect(await procedures.get(b)).toBeDefined()
    })
  })

  describe('token as function pointer', () => {
    it('can store and retrieve multiple procedures', async () => {
      const addAgent = ajs`
        function add({ a, b }) {
          return { result: a + b }
        }
      `

      const multiplyAgent = ajs`
        function multiply({ a, b }) {
          return { result: a * b }
        }
      `

      const subtractAgent = ajs`
        function subtract({ a, b }) {
          return { result: a - b }
        }
      `

      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result: r1 } = await runOn(vm, storeAgent, { ast: addAgent })
      const { result: r2 } = await runOn(vm, storeAgent, { ast: multiplyAgent })
      const { result: r3 } = await runOn(vm, storeAgent, { ast: subtractAgent })

      // Dispatch table pattern
      const dispatchAgent = ajs`
        function dispatch({ ops, a, b }) {
          let results = []
          for (let token of ops) {
            let r = agentRun({ agentId: token, input: { a, b } })
            results.push(r.result)
          }
          return { results }
        }
      `

      const { result } = await runOn(vm, dispatchAgent, {
        ops: [r1.token, r2.token, r3.token],
        a: 10,
        b: 3,
      })

      expect(result.results).toEqual([13, 30, 7]) // 10+3, 10*3, 10-3
    })
  })

  describe('security: caller context isolation', () => {
    // Define an atom that checks permissions from context
    const secureAction = defineAtom(
      'secureAction',
      s.object({ action: s.string }),
      s.object({ action: s.string, authorized: s.boolean, user: s.string }),
      async (input, ctx) => {
        const permissions = ctx.context?.permissions ?? []
        const user = ctx.context?.user ?? 'anonymous'
        if (!permissions.includes('admin')) {
          throw new Error('Admin permission required')
        }
        return { action: input.action, authorized: true, user }
      },
      { docs: 'Action requiring admin permission', cost: 1 }
    )

    it('stored procedure uses caller context, not storer context', async () => {
      // VM with custom secure atom
      const vm = new AgentVM({ secureAction }, { coreAtoms: 'all' })

      // Agent that calls secureAction
      const secureAgent = ajs`
        function doSecure({ action }) {
          let result = secureAction({ action })
          return result
        }
      `

      // Store the procedure as "admin" user with admin permissions
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      // Admin stores the procedure
      const { result: storeResult } = await runOn(
        vm,
        storeAgent,
        { ast: secureAgent },
        {
          context: {
            user: 'admin-user',
            permissions: ['admin', 'read', 'write'],
          },
        }
      )

      const token = storeResult.token

      // Regular user (no admin) tries to call the stored procedure
      // Should FAIL - the procedure doesn't inherit admin's permissions
      const { error: unprivError } = await runOn(
        vm,
        token,
        { action: 'delete-everything' },
        {
          context: {
            user: 'regular-user',
            permissions: ['read'],
          },
        }
      )

      expect(unprivError).toBeDefined()
      expect(unprivError?.message).toContain('Admin permission required')

      // Admin user calls the same stored procedure
      // Should SUCCEED - using caller's (admin's) context
      const { result, error } = await runOn(
        vm,
        token,
        { action: 'delete-everything' },
        {
          context: {
            user: 'another-admin',
            permissions: ['admin', 'read'],
          },
        }
      )

      expect(error).toBeUndefined()
      expect(result.authorized).toBe(true)
      expect(result.user).toBe('another-admin') // Proves caller's context is used
    })

    it('agentRun with token uses caller context', async () => {
      const vm = new AgentVM({ secureAction }, { coreAtoms: 'all' })

      // Agent that calls secureAction
      const secureAgent = ajs`
        function doSecure({ action }) {
          let result = secureAction({ action })
          return result
        }
      `

      // Store the procedure
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result: storeResult } = await runOn(vm, storeAgent, {
        ast: secureAgent,
      })
      const token = storeResult.token

      // Orchestrator that calls the stored procedure via agentRun
      const orchestrator = ajs`
        function orchestrate({ token, action }) {
          let result = agentRun({ agentId: token, input: { action } })
          return result
        }
      `

      // Call without admin permissions - should fail
      const { error: unprivError } = await runOn(
        vm,
        orchestrator,
        { token, action: 'nuke-it' },
        {
          context: {
            user: 'unprivileged',
            permissions: ['read'],
          },
        }
      )

      expect(unprivError).toBeDefined()
      expect(unprivError?.message).toContain('Admin permission required')

      // Call with admin permissions - should succeed
      const { result, error } = await runOn(
        vm,
        orchestrator,
        { token, action: 'nuke-it' },
        {
          context: {
            user: 'super-admin',
            permissions: ['admin'],
          },
        }
      )

      expect(error).toBeUndefined()
      expect(result.authorized).toBe(true)
      expect(result.user).toBe('super-admin')
    })

    it('capability restrictions apply at call time, not store time', async () => {
      let fetchCallCount = 0

      const vm = new AgentVM({}, { coreAtoms: 'all' })

      // Agent that tries to fetch
      const fetchAgent = ajs`
        function doFetch({ url }) {
          let data = httpFetch({ url })
          return { data }
        }
      `

      // Store the procedure with permissive capabilities
      const storeAgent = ajs`
        function store({ ast }) {
          let token = storeProcedure({ ast })
          return { token }
        }
      `

      const { result: storeResult } = await runOn(
        vm,
        storeAgent,
        { ast: fetchAgent },
        {
          capabilities: {
            fetch: async (_url: string) => {
              fetchCallCount++
              return 'allowed-data'
            },
          },
        }
      )

      const token = storeResult.token

      // Call with restricted capabilities (fetch throws)
      const { error } = await runOn(
        vm,
        token,
        { url: 'https://evil.com' },
        {
          capabilities: {
            fetch: async () => {
              throw new Error('Fetch not allowed')
            },
          },
        }
      )

      expect(error).toBeDefined()
      expect(error?.message).toContain('Fetch not allowed')
      expect(fetchCallCount).toBe(0) // The permissive fetch was never called
    })
  })
})
