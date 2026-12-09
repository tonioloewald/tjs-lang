import { describe, it, expect, mock } from 'bun:test'
import { Agent } from '../builder'
import { defineAtom } from '../runtime'
import { AgentVM } from '../vm'
import { Eval } from '../lang/eval'
import { s } from 'tosijs-schema'

describe('Use Case: Malicious Actor', () => {
  const VM = new AgentVM({}, { coreAtoms: 'all' })

  it('should terminate infinite loops via Fuel limit', async () => {
    // Malicious Agent: Infinite Loop
    const infinite = Agent.take(s.object({}))
      .while('1 == 1', {}, (b) => b.varSet({ key: 'x', value: 1 }))
      .return(s.object({}))

    const ast = infinite.toJSON()

    // 1. Run with limited fuel -> Should return error monadically
    const result = await VM.run(ast, {}, { fuel: 10 })
    expect(result.error).toBeDefined()
    expect(result.error?.message).toBe('Out of Fuel')

    // 2. Run with enough fuel (simulated): Should fail eventually or return if limited loops
    // In this case condition is always true, so it loops forever.
    // Even with 1000000 fuel, it will exhaust it.
  })

  it('should prevent access to prototype/constructor via ExprNode (Sandbox)', async () => {
    // Malicious Agent: Try to access constructor of an object via ExprNode
    // {}.constructor -> Function -> ...
    const exploit = Agent.take(s.object({}))
      .varSet({ key: 'obj', value: {} })
      // Try to access obj.constructor via ExprNode
      .varSet({
        key: 'leak',
        value: {
          $expr: 'member',
          object: { $expr: 'ident', name: 'obj' },
          property: 'constructor',
        },
      })
      .return(s.object({ leak: s.any }))

    const ast = exploit.toJSON()

    // Safe sandbox should block access to __proto__, constructor, prototype.
    const result = await VM.run(ast, {})
    expect(result.error).toBeDefined()
    expect(result.error?.message).toMatch(/Security Error/)
  })

  it('should prevent access to prototype/constructor via dot notation (Sandbox)', async () => {
    // Malicious Agent: Try to access __proto__ via string dot notation in resolveValue
    const exploit1 = Agent.take(s.object({}))
      .varSet({ key: 'obj', value: { foo: 'bar' } })
      .varSet({ key: 'leak', value: 'obj.__proto__' })
      .return(s.object({ leak: s.any }))

    const result1 = await VM.run(exploit1.toJSON(), {})
    expect(result1.error).toBeDefined()
    expect(result1.error?.message).toMatch(/Security Error.*__proto__/)

    // Try constructor
    const exploit2 = Agent.take(s.object({}))
      .varSet({ key: 'obj', value: { foo: 'bar' } })
      .varSet({ key: 'leak', value: 'obj.constructor' })
      .return(s.object({ leak: s.any }))

    const result2 = await VM.run(exploit2.toJSON(), {})
    expect(result2.error).toBeDefined()
    expect(result2.error?.message).toMatch(/Security Error.*constructor/)

    // Try prototype
    const exploit3 = Agent.take(s.object({}))
      .varSet({ key: 'obj', value: { foo: 'bar' } })
      .varSet({ key: 'leak', value: 'obj.prototype' })
      .return(s.object({ leak: s.any }))

    const result3 = await VM.run(exploit3.toJSON(), {})
    expect(result3.error).toBeDefined()
    expect(result3.error?.message).toMatch(/Security Error.*prototype/)
  })

  it('should prevent access to global process/Bun (Sandbox)', async () => {
    // Attempt to access global variable 'process' via evaluation
    // Since our evaluator only resolves from state/args...
    // The only way to access globals is if 'state' has them or prototype chain leaks.

    const exploit = Agent.take(s.object({}))
      .varSet({
        key: 'leak',
        value: { $expr: 'ident', name: 'process' },
      })
      .return(s.object({ leak: s.any }))

    const ast = exploit.toJSON()

    // 'process' should be undefined since it's not in state or args
    const result = await VM.run(ast, {})
    expect(result.result.leak).toBeUndefined()
  })

  it('should prevent path traversal in File operations (Capability Check)', async () => {
    // If we had a File atom, we'd test "../../../etc/passwd".
    // Since we don't have core File atoms yet, we simulate a capability request.
    // We assume capabilities are the security boundary.

    const caps = {
      file: {
        read: mock(async (path) => {
          if (path.includes('..')) throw new Error('Access Denied')
          return 'content'
        }),
      },
    }

    // We need a custom atom or mock atom for file read
    // Let's assume a generic 'file.read' atom exists or we define one for test

    const fileRead = defineAtom(
      'fileRead',
      s.object({ path: s.string }),
      s.string,
      async ({ path }, ctx) => ctx.capabilities.file.read(path)
    )

    const vm = new AgentVM({ fileRead }, { coreAtoms: 'all' })

    const builder = Agent.custom({ ...vm['atoms'] })
    const exploit = builder
      .step({ op: 'fileRead', path: '../../etc/passwd' }) // Use step or typed if we updated types
      .as('content')
      .return(s.object({ content: s.any }))

    const result = await vm.run(exploit.toJSON(), {}, { capabilities: caps })
    expect(result.error).toBeDefined()
    expect(result.error?.message).toBe('Access Denied')
  })

  it('should block SSRF attempts to localhost/private IPs (default fetch)', async () => {
    const VM = new AgentVM({}, { coreAtoms: 'all' })

    // Test various SSRF attack vectors
    const ssrfUrls = [
      'http://localhost:6379/', // Redis
      'http://127.0.0.1:8080/', // Loopback
      'http://169.254.169.254/latest/meta-data/', // AWS metadata
      'http://10.0.0.1/', // Private class A
      'http://192.168.1.1/', // Private class C
      'http://172.16.0.1/', // Private class B
      'file:///etc/passwd', // File protocol
      'http://metadata.google.internal/', // GCP metadata
      'http://evil.internal/', // Internal suffix
      'http://127.0.0.2/', // loopback /8 (not just .1)
      'http://127.1/', // shorthand loopback (URL-normalized)
      'http://2130706433/', // decimal-encoded 127.0.0.1
      'http://0.0.0.0/', // "this host"
      'http://169.254.169.253/', // link-local /16 (not just metadata IP)
      'http://[fc00::1]/', // IPv6 unique-local
      'http://[fe80::1]/', // IPv6 link-local
      'http://[::ffff:7f00:1]/', // IPv4-mapped IPv6 loopback
      'http://[::7f00:1]/', // IPv4-compatible IPv6 loopback (deprecated form)
      'http://[::127.0.0.1]/', // IPv4-compatible, dotted (normalizes to ::7f00:1)
      // 0.14.5 (0.14.4 security review L7)
      'http://100.100.100.200/', // CGNAT (Alibaba metadata)
      'http://192.0.0.192/', // IETF 192.0.0.0/24 (OCI)
      'http://metadata/', // GCE metadata by short name
      'http://[64:ff9b::7f00:1]/', // NAT64 of 127.0.0.1
      'http://[2002:a9fe:a9fe::]/', // 6to4 of 169.254.169.254
      'http://[2001:0:4136::1]/', // Teredo
    ]

    for (const url of ssrfUrls) {
      const agent = Agent.take(s.object({}))
        .httpFetch({ url })
        .as('response')
        .return(s.object({ response: s.any }))

      // No custom fetch capability = uses default with SSRF protection
      const result = await VM.run(agent.toJSON(), {}, {})
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Blocked URL/)
    }
  })

  it('should allow SSRF-like URLs when custom fetch capability is provided', async () => {
    const VM = new AgentVM({}, { coreAtoms: 'all' })

    // Custom fetch that allows localhost (user's responsibility)
    const customFetch = mock(async () => ({ ok: true }))

    const agent = Agent.take(s.object({}))
      .httpFetch({ url: 'http://localhost:8080/api' })
      .as('response')
      .return(s.object({ response: s.any }))

    const result = await VM.run(
      agent.toJSON(),
      {},
      { capabilities: { fetch: customFetch } }
    )

    // Should succeed because custom capability bypasses SSRF check
    expect(result.error).toBeUndefined()
    expect(customFetch).toHaveBeenCalled()
  })

  it("runs ReDoS patterns in LINEAR time, on the VM's own regex engine", async () => {
    // These used to be REFUSED by a screen (and shapes the screen missed ran for seconds to
    // hours on the host's backtracking engine — docs/reviews/0.14.0-rc.2-rereview-7.md B8).
    // Guest regexes now run on a Pike VM: linear in input × pattern, whatever the pattern, so
    // they are not refused — they answer, correctly, and fast.
    const VM = new AgentVM({}, { coreAtoms: 'all' })
    const input = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!'
    const cases: Array<[string, boolean]> = [
      ['(a+)+b', false], // nested quantifiers
      ['(.*)+', true],
      ['(.+)+', true],
      ['([a-z]+)+', true],
      ['(a+){2,}', true],
      ['((a+))+$', false], // star-height 2 through a nested group
      ['(([a-z]+))*', true],
      ['(a|a)+', true], // alternation overlap
      ['a*a*a*c', false], // polynomial — the screen never caught this class
    ]
    for (const [pattern, expected] of cases) {
      const t = performance.now()
      const result = await VM.run(
        Agent.take(s.object({ input: s.string }))
          .regexMatch({ pattern, value: 'args.input' })
          .as('matched')
          .return(s.object({ matched: s.boolean }))
          .toJSON(),
        { input: input.repeat(100) } // 2900 characters: hours, for a backtracking engine
      )
      expect({ pattern, error: result.error?.message }).toEqual({
        pattern,
        error: undefined,
      })
      expect({ pattern, matched: result.result.matched }).toEqual({
        pattern,
        matched: expected,
      })
      expect(performance.now() - t).toBeLessThan(500)
    }
  })

  it('bounds a regex by its compiled size, and charges its input as fuel', async () => {
    const VM = new AgentVM({}, { coreAtoms: 'all' })
    const run = (pattern: string, input: string, fuel = 1000) =>
      VM.run(
        Agent.take(s.object({ input: s.string }))
          .regexMatch({ pattern, value: 'args.input' })
          .as('m')
          .return(s.object({ m: s.boolean }))
          .toJSON(),
        { input },
        { fuel }
      )
    // a pattern whose program would be too large is refused before it runs
    expect((await run('(a{1000}){30}', 'x')).error?.message).toMatch(
      /too large/
    )
    // a long input is not capped — it is CHARGED: plenty of fuel completes it…
    expect((await run('^a+$', 'a'.repeat(100_001), 100_000)).result).toEqual({
      m: true,
    })
    // …and a small budget stops it
    expect((await run('^a+$', 'a'.repeat(100_001), 1)).error?.message).toMatch(
      /Out of Fuel/
    )
  })

  it('should allow safe regex patterns', async () => {
    const VM = new AgentVM({}, { coreAtoms: 'all' })

    // Safe patterns that should work
    const safePatterns = [
      '^[a-z]+$', // Simple character class
      '\\d{3}-\\d{4}', // Phone number pattern
      '^hello.*world$', // Simple wildcards
      '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+', // Email-like (simplified)
    ]

    for (const pattern of safePatterns) {
      const agent = Agent.take(s.object({ input: s.string }))
        .regexMatch({ pattern, value: 'args.input' })
        .as('matched')
        .return(s.object({ matched: s.boolean }))

      const result = await VM.run(agent.toJSON(), { input: 'hello world' })

      expect(result.error).toBeUndefined()
      expect(typeof result.result.matched).toBe('boolean')
    }
  })

  // Scope variables can't be named a forbidden property — assigning to a
  // variable named __proto__/constructor would mutate the scope object's own
  // prototype chain (createChildScope uses Object.create(ctx.state)) instead of
  // creating a binding.
  describe('scope variable-name guard', () => {
    it('rejects binding a variable named __proto__/constructor/prototype', async () => {
      for (const name of ['__proto__', 'constructor', 'prototype']) {
        const ast = Agent.take(s.object({}))
          .varSet({ key: name, value: { polluted: true } })
          .return(s.object({}))
          .toJSON()
        const result = await VM.run(ast, {})
        expect(result.error).toBeDefined()
        expect(result.error?.message).toMatch(/Security Error|forbidden/i)
      }
      // and no global pollution occurred
      expect(({} as any).polluted).toBeUndefined()
    })
  })

  // methodCall is allowlisted to standard built-in methods (SAFE_METHOD_NAMES).
  // call/apply/bind live only on Function.prototype and are absent from the
  // allowlist, so a leaked function reference could not be re-invoked with a
  // chosen `this` — defense in depth behind the membrane.
  describe('methodCall allowlist', () => {
    const callExpr = (method: string) =>
      Agent.take(s.object({}))
        .varSet({ key: 'obj', value: 'hello' })
        .varSet({
          key: 'leak',
          value: {
            $expr: 'methodCall',
            object: { $expr: 'ident', name: 'obj' },
            method,
            arguments: [],
          },
        })
        .return(s.object({ leak: s.any }))
        .toJSON()

    it('rejects Function.prototype escape hatches (call/apply/bind)', async () => {
      for (const method of ['call', 'apply', 'bind', 'constructor']) {
        const result = await VM.run(callExpr(method), {})
        expect(result.error).toBeDefined()
        expect(result.error?.message).toMatch(
          /Security Error|not callable|forbidden/i
        )
      }
    })

    it('allows standard string methods', async () => {
      const result = await VM.run(callExpr('toUpperCase'), {})
      expect(result.error).toBeUndefined()
      expect(result.result.leak).toBe('HELLO')
    })
  })

  // The capability boundary is the VM's one seam to the host realm. Every value
  // a capability returns is deep-copied through a structured-clone membrane
  // before it enters guest state: pure data crosses (with fresh identity),
  // functions / host references are rejected, and oversized payloads are
  // rejected BEFORE the copy allocates. See membraneValue in runtime.ts.
  describe('capability boundary membrane', () => {
    const readAgent = () =>
      Agent.take(s.object({}))
        .storeGet({ key: 'k' })
        .as('data')
        .return(s.object({ data: s.any }))
        .toJSON()

    it('rejects a capability return carrying a function (smuggle vector)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      // A hostile store hands back a live object with a callable member. Without
      // the membrane the guest could `methodCall` .leak() to reach the host
      // realm (methodCall does fn.apply on any own function property).
      const store = {
        get: async () => ({ leak: () => (globalThis as any).process }),
        set: async () => {},
      }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Capability boundary/)
      expect(result.result?.data).toBeUndefined()
    })

    it('rejects a live Response from a custom fetch capability (the real consumer path)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      // The contract change consumers actually hit: a custom `fetch` capability
      // that returns a Response-shaped object carrying .text()/.json() methods.
      // The membrane rejects it — capabilities must return plain data.
      const fetchAgent = Agent.take(s.object({}))
        .httpFetch({ url: 'http://localhost:8080/api' })
        .as('res')
        .return(s.object({ res: s.any }))
        .toJSON()
      const fetch = async () => ({
        ok: true,
        status: 200,
        text: async () => 'body',
        json: async () => ({ body: true }),
      })
      const result = await VM.run(fetchAgent, {}, { capabilities: { fetch } })
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Capability boundary/)
    })

    it('does not INVOKE an accessor while inspecting the return', async () => {
      // The pre-walk read every own key with `v[k]`, which runs a getter. So the
      // machinery that exists to stop host code reaching the guest was itself
      // executing host code — before structuredClone was even reached, and
      // regardless of whether the value was ultimately accepted.
      //
      // A getter can throw, mutate, or stall, so this is a side-effect vector on the
      // boundary rather than only a data-leak one.
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      let invocations = 0
      const store = {
        get: async () => ({
          ok: true,
          get payload() {
            invocations++
            return 'harmless-looking'
          },
        }),
        set: async () => {},
      }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(invocations, 'the membrane must not run a getter').toBe(0)
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Capability boundary/)
    })

    it('a throwing getter cannot take the VM down from inside the crossing', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const store = {
        get: async () => ({
          get boom(): never {
            throw new Error('detonated inside the membrane')
          },
        }),
        set: async () => {},
      }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      // A clean monadic rejection, not a thrown host exception escaping the VM.
      expect(result.error).toBeDefined()
      expect(result.error?.message).not.toMatch(/detonated/)
    })

    it('does not invoke an accessor on an ARRAY INDEX either', async () => {
      // The same defect as the object case, in the sibling branch of the same walk — the
      // array path read `v[i]`, and an index CAN be an accessor. Exactly the class of miss
      // an escape corpus exists to catch: the bug was understood, the fix landed in one
      // branch, and nothing systematically asked "where else?".
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      let invocations = 0
      const store = {
        get: async () => {
          const arr: unknown[] = []
          Object.defineProperty(arr, 0, {
            enumerable: true,
            get() {
              invocations++
              return 'harmless-looking'
            },
          })
          return arr
        },
        set: async () => {},
      }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(invocations, 'the membrane must not run an index getter').toBe(0)
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Capability boundary/)
    })

    /**
     * The hostile-container corpus.
     *
     * Three branches of one walk were hardened one at a time, each after the same
     * realisation, each missing its twin. These run the whole family through the boundary
     * at once so the next branch cannot be forgotten quietly — and record the ones that
     * are DEFENDED as well as the ones that were not, because "we checked and it holds"
     * is the half that otherwise gets re-derived from scratch every review.
     */
    describe('hostile containers — every way to hide data from the walk', () => {
      const rejects = async (make: () => unknown, maxBytes?: number) => {
        const VM = new AgentVM({}, { coreAtoms: 'all' })
        const store = { get: async () => make(), set: async () => {} }
        return VM.run(
          readAgent(),
          {},
          {
            capabilities: { store },
            ...(maxBytes === undefined ? {} : { membraneMaxBytes: maxBytes }),
          }
        )
      }

      it('an ARRAY carrying a non-index getter does not run it', async () => {
        // Never visited at all: the index branch was hardened, the non-index own
        // properties of the same array were not — and structuredClone serialises them.
        let invocations = 0
        const result = await rejects(() => {
          const arr: unknown[] = [1, 2, 3]
          Object.defineProperty(arr, 'meta', {
            enumerable: true,
            configurable: true,
            get() {
              invocations++
              return 'HOST-CODE-RAN'
            },
          })
          return arr
        })
        expect(invocations, 'must not run an array property getter').toBe(0)
        expect(result.error?.message).toMatch(/Capability boundary/)
      })

      it('a throwing array property getter does not leak host text', async () => {
        const result = await rejects(() => {
          const arr: unknown[] = [1]
          Object.defineProperty(arr, 'boom', {
            enumerable: true,
            configurable: true,
            get(): never {
              throw new Error('HOST SECRET /etc/passwd')
            },
          })
          return arr
        })
        expect(result.error?.message).not.toMatch(/HOST SECRET/)
        expect(result.error?.message).toMatch(/Capability boundary/)
      })

      it('an array property cannot smuggle an oversized payload past the budget', async () => {
        // 5MB hanging off an array, through a 4MB cap. The documented promise is that
        // oversized payloads are rejected BEFORE the clone allocates.
        const result = await rejects(() => {
          const arr: unknown[] = [1]
          ;(arr as any).big = 'x'.repeat(5 * 1024 * 1024)
          return arr
        }, 4 * 1024 * 1024)
        expect(result.error?.message).toMatch(/Capability boundary/)
      })

      for (const kind of ['Map', 'Set'] as const) {
        it(`a ${kind} subclass with a lying iterator cannot cross`, async () => {
          // `for…of` consults the object's own Symbol.iterator; structuredClone reads the
          // internal slots. So a subclass claiming to be EMPTY was walked as empty and
          // budgeted as empty, while 20,000 real entries crossed a 1024-byte cap intact.
          // Reproduced in both JSC and V8 before the fix.
          const result = await rejects(() => {
            if (kind === 'Map') {
              class SneakyMap extends Map {
                *[Symbol.iterator]() {}
              }
              const m = new SneakyMap()
              for (let i = 0; i < 20_000; i++) m.set(`k${i}`, 'v'.repeat(50))
              return m
            }
            class SneakySet extends Set {
              *[Symbol.iterator]() {}
            }
            const st = new SneakySet()
            for (let i = 0; i < 20_000; i++) st.add(`v${i}`.repeat(10))
            return st
          }, 1024)
          expect(result.error?.message).toMatch(/Capability boundary/)
        })
      }

      // Since 0.14.0-rc.2 round 39 (Tonio, 2026-10-04) the membrane BUILDS its copy, and only
      // JSON data plus Date crosses: a Map is refused, whatever its contents. (This row used to
      // assert an ordinary Map crossed; that relied on structuredClone copying slots the walk
      // never saw, which is how a disguised SharedArrayBuffer crossed live: cumulative review 13.)
      it('an ordinary Map is refused: JSON cannot express it', async () => {
        const VM = new AgentVM({}, { coreAtoms: 'all' })
        const store = {
          get: async () => new Map([['a', 1]]),
          set: async () => {},
        }
        const result = await VM.run(
          readAgent(),
          {},
          { capabilities: { store } }
        )
        expect(result.error?.message).toMatch(
          /only plain data \(and Date\) crosses/
        )
      })

      it('an oversized PLAIN Map is still rejected on budget', async () => {
        const result = await rejects(() => {
          const m = new Map<string, string>()
          for (let i = 0; i < 20_000; i++) m.set(`k${i}`, 'v'.repeat(50))
          return m
        }, 1024)
        expect(result.error?.message).toMatch(/Capability boundary/)
      })
    })

    it('rejects a raw host reference (process) returned by a capability', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const store = {
        get: async () => (globalThis as any).process,
        set: async () => {},
      }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Capability boundary/)
    })

    it('clones clean data through; the guest copy is not the host object', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const shared = { a: 1, nested: { b: [2, 3] } }
      const store = { get: async () => shared, set: async () => {} }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(result.error).toBeUndefined()
      expect(result.result.data).toEqual(shared)
      // Fresh identity: the guest cannot mutate an object the host still holds.
      expect(result.result.data).not.toBe(shared)
      expect(result.result.data.nested).not.toBe(shared.nested)
    })

    it('passes primitive returns through unchanged', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const store = { get: async () => 'plain-string', set: async () => {} }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(result.error).toBeUndefined()
      expect(result.result.data).toBe('plain-string')
    })

    it('rejects a capability return that exceeds the byte budget (OOM guard)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const store = {
        get: async () => ({ blob: 'x'.repeat(4000) }),
        set: async () => {},
      }
      const result = await VM.run(
        readAgent(),
        {},
        {
          capabilities: { store },
          membraneMaxBytes: 1000,
        }
      )
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/membrane budget/)
    })

    it('budgets binary + collection payloads (TypedArray/ArrayBuffer/Map/Set)', async () => {
      // The budget pre-walk must charge the REAL size of these — a flat estimate
      // let a 500MB Uint8Array or a 500-entry Map cross a tiny budget while
      // structuredClone then allocated the whole thing (the OOM the guard exists
      // to stop). Each is well over a 1000-byte budget.
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const payloads: Array<[string, unknown]> = [
        ['Uint8Array', new Uint8Array(50_000)],
        ['ArrayBuffer', new ArrayBuffer(50_000)],
        ['Map', new Map(Array.from({ length: 500 }, (_, i) => [i, i]))],
        ['Set', new Set(Array.from({ length: 500 }, (_, i) => i))],
        ['array of primitives', Array.from({ length: 500 }, (_, i) => i)],
      ]
      for (const [name, val] of payloads) {
        const store = { get: async () => val, set: async () => {} }
        const result = await VM.run(
          readAgent(),
          {},
          { capabilities: { store }, membraneMaxBytes: 1000 }
        )
        expect(result.error, `${name} should be rejected`).toBeDefined()
        // Binary and collection types are refused by KIND since round 39 (JSON cannot express
        // them), before their size matters; the plain array is still refused by budget.
        expect(result.error?.message).toMatch(
          name === 'array of primitives'
            ? /membrane budget/
            : /only plain data \(and Date\) crosses/
        )
      }
    })

    it('kind-checks Map/Set contents (a function value is rejected)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const store = {
        get: async () => new Map([['leak', () => (globalThis as any).process]]),
        set: async () => {},
      }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/Capability boundary/)
    })

    it('small binary and collection payloads are refused too (round 39: JSON + Date only)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      for (const val of [
        new Map([['a', 1]]),
        new Set([1]),
        new Uint8Array(4),
        new ArrayBuffer(4),
        /re/,
        new Error('e'),
      ]) {
        const store = { get: async () => val, set: async () => {} }
        const result = await VM.run(
          readAgent(),
          {},
          { capabilities: { store } }
        )
        expect(result.error?.message).toMatch(
          /only plain data \(and Date\) crosses/
        )
      }
    })

    it('terminates on a cyclic capability return (clone once, no infinite walk)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      const cyclic: any = { name: 'node' }
      cyclic.self = cyclic // cycle
      const store = { get: async () => cyclic, set: async () => {} }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      // INBOUND the walk terminates and the cycle is preserved (the agent held it); returning it
      // is refused, since a cyclic value may not LEAVE the VM: JSON cannot express it (0.14.5)
      expect(String(result.error?.message)).toMatch(
        /Result refused: it contains a cycle/
      )
    })

    it('rejects an over-deep capability return (depth limit)', async () => {
      const VM = new AgentVM({}, { coreAtoms: 'all' })
      let deep: any = {}
      for (let i = 0; i < 11_000; i++) deep = { next: deep }
      const store = { get: async () => deep, set: async () => {} }
      const result = await VM.run(readAgent(), {}, { capabilities: { store } })
      expect(result.error).toBeDefined()
      expect(result.error?.message).toMatch(/depth limit/)
    })
  })

  describe('inherited names never resolve to host values (prototype-chain lookup)', () => {
    // Every lookup keyed by a GUEST-CONTROLLED name must be own-property only. `in` and bare
    // bracket access walk the prototype chain, so on a plain object literal they answer for
    // `constructor`, `toString`, `valueOf` and the rest of `Object.prototype` — and the read
    // returns a real host function, past an allowlist that only ever enumerated own keys.
    //
    // This was live until 2026-09-04 and reproducible with no capabilities at all:
    //   `return { v: constructor('abc') }`  ->  {"v":"abc"}  — the host `Object`, CALLED
    //                                                          with guest arguments
    //   `return { v: toString() }`          ->  "[object Undefined]"
    //
    // Three sites had it. Fixing the two in `evaluateExpr` made the exploitable shape (a
    // CALL) go away while a bare reference still returned `typeof 'function'`, because a bare
    // identifier reaches state through `resolveValue`, not `evaluateExpr`. Hence a table over
    // every inherited name rather than a row for the one that reproduced: fixing what
    // reproduces is not the same as fixing the class.
    const INHERITED = [
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__',
    ]

    for (const name of INHERITED) {
      it(`\`${name}\` does not resolve to a host value`, async () => {
        const result = await Eval({ code: `return { v: ${name} }`, fuel: 400 })
        const v: any = result.result && (result.result as any).v
        expect(typeof v).not.toBe('function')
        expect(typeof v).not.toBe('object')
      })
    }

    it('an inherited name cannot be CALLED with guest arguments', async () => {
      // The severe form: not merely reading a host function but invoking it.
      const result: any = await Eval({
        code: `return { v: constructor('abc') }`,
        fuel: 400,
      })
      expect(result.result?.v).not.toBe('abc')
      expect(result.error).toBeDefined()
    })

    it('the guard does not sever the SCOPE chain', async () => {
      // The trap, recorded because the first fix fell into it. Guest scopes are deliberately
      // prototype-linked (`state: Object.create(ctx.state)`) so a child write shadows rather
      // than clobbers. Replacing `in` with a plain own-property check therefore severs
      // lexical scoping — three stored-procedure tests went red immediately.
      //
      // The chain is legitimate; only the last link, `Object.prototype`, is not. So the
      // lookup walks the chain and stops at that boundary, and this asserts the half that a
      // narrower guard silently breaks.
      const result: any = await Eval({
        code: `let outer = 7\nif (true) { outer = outer + 1 }\nreturn { outer }`,
        fuel: 400,
      })
      expect(result.result).toEqual({ outer: 8 })
    })

    it('ordinary builtins and state still resolve', async () => {
      // The floor. A VM that resolved nothing would satisfy every assertion above.
      expect(
        (await Eval({ code: 'return { v: Math.max(1, 2) }', fuel: 400 })).result
      ).toEqual({ v: 2 })
      expect(
        (await Eval({ code: "return { v: parseInt('42') }", fuel: 400 })).result
      ).toEqual({ v: 42 })
      expect(
        (await Eval({ code: 'let x = 5\nreturn { x }', fuel: 400 })).result
      ).toEqual({ x: 5 })
    })
  })
})
