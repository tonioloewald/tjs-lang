import { NameMap, NameSet } from './guest-key-map'
import { copyData, copyOwn } from './own-keys'
import { TABLE_FUEL } from './held-bytes'
import {
  countPaths,
  constructorHazard,
  DOOR_FREE_EXCESS,
  FUEL_PER_ALLOCATED_BYTE,
  HOST_STRING_CAP,
  MAX_HEAP_BYTES,
  JSON_CYCLE,
  JSON_TOO_DEEP,
  JsonMeasure,
  DEFAULT_MAX_DEPTH,
  mergeHazard,
  CONSTRUCTOR_HAZARD,
  QUOTA_GROUPS,
  type Atom,
  type RunResult,
  type RuntimeContext,
  coreAtoms,
  EFFECTFUL_CORE_OPS,
  AgentError,
  isProcedureToken,
  resolveProcedureToken,
  membraneValueFrom,
  recordVmEvent,
  newScopeState,
  admitGuestSchemaShape,
  VALIDATION_FUEL_PER_STEP,
  stepsPaidFrom,
  schemaReader,
  CLOCK_SLICE_MS,
  type Capabilities,
  type TraceEvent,
} from './runtime'
import { TypedBuilder, type BaseNode, type BuilderType } from '../builder'
import { isBuilder } from 'tosijs-schema'
import { checkSchema } from './schema-check'
import {
  checkAstVersion,
  astVersionOf,
  AST_VERSION_LEGACY,
} from './ast-version'
import { getTranspiler } from './transpiler-slot'
import {
  admitRunOptions,
  budgetOption,
  type RunOptions,
  sourceBytesOver,
  timerMs,
  DEFAULT_MAX_SOURCE_BYTES,
} from './admission'

/**
 * The transpiler, INJECTED rather than imported.
 *
 * `run()` accepts AJS source as well as an AST, and resolving that string used to mean a
 * static `import { transpile } from '../lang/core'` — which put the entire transpiler, acorn
 * included, inside `tjs-lang/vm`. Two costs:
 *
 *   - **Size.** 221.5 KB against 56.3 KB for the same `AgentVM` without it (minified,
 *     `tosijs-schema` external). 75% of the VM bundle was a parser.
 *   - **Attack surface.** A sandbox that parses is a sandbox whose parser is reachable from
 *     untrusted input, upstream of fuel, timeouts, capabilities and the membrane — the exact
 *     position the `test`-block leak occupied (0.13.10,
 *     `eval-no-transpile-execution.test.ts`). That leak was closed; the shape that permitted
 *     it should not survive it.
 *
 * So the dependency is now supplied by the ENTRY POINT (`./transpiler-slot`, internal). `tjs-lang/vm` calls
 * `setTranspiler(transpile)` and behaves exactly as before; `tjs-lang/vm-ast` does not, and
 * is therefore a VM that cannot parse because it contains no parser.
 *
 * **What this guarantees, stated precisely:** *no parser is present in this bundle* — not
 * *this object refuses source even when a parser is loaded*. The binding is module-level, so
 * importing both entries into one bundle shares it. That is the guarantee worth having: a
 * consumer who imported `tjs-lang/vm` already has the parser, so a per-instance refusal would
 * protect nothing it does not already have. If a per-instance guard is ever wanted, a
 * constructor option is the shape — do not quietly reinterpret this one.
 */
/**
 * Floor for the run-level default timeout. The actual default is derived from
 * the registered atoms (slowest atom × 2 — see `defaultRunTimeout`), but never
 * drops below this for a VM whose atoms are all fast.
 */
const MIN_DEFAULT_RUN_TIMEOUT_MS = 60_000

/**
 * Argument bytes one unit of fuel pays for — the rate binding the same data costs
 * (`ARRAY_FUEL_PER_ELEMENT`/`HEAP_WALK_FUEL_PER_NODE` = 0.001 fuel per ~8-byte node). The
 * run's fuel therefore bounds how much argument data it may be handed: admission is work,
 * and no work in a run is unbudgeted.
 */
export const ARG_BYTES_PER_FUEL = 8000

/** The source-parsing path's deprecation is noted once per process. */
let deprecationNoted = false

/**
 * Ceiling on run arguments whatever the fuel — the same 4MB the capability direction takes.
 *
 * It bounds pre-budget work ABSOLUTELY: the admission walk measured ~45ns/byte at its worst
 * (dense numeric arrays — a property descriptor per element, then `Object.keys` to find
 * non-index properties), so 4MB is ~180ms however much fuel the caller brings. It was 64MB,
 * and at fuel 10000 a 10MB argument cost ~2.4s before anything stopped it (0.14.0 final
 * re-review 3, B-2). A host that needs more raises `argsMaxBytes` knowingly. The structural
 * fix — a membrane that copies while it walks, so it never enumerates what it will not copy
 * — is tracked in TODO.md.
 */
export const DEFAULT_ARGS_MAX_BYTES = 4 * 1024 * 1024

export type { RunOptions } from './admission'

/** Validation of an AST's inputSchema visits at most this many argument paths. */
const MAX_VALIDATION_PATHS = 1_000_000
/**
 * ...and does at most this much work, counted as (schema nodes) × (argument paths). Validation
 * runs before the run's timer exists, so with `fuel: Infinity` a path cap alone let a 10k-node
 * schema validate 125k leaves synchronously for 8s (seventeenth re-review m2). What the check then
 * does is counted as it does it (`stepsPaidFrom`).
 */
const MAX_VALIDATION_STEPS = 100_000_000

/**
 * A merge hazard anywhere in the run's result, or undefined. The rule the membrane applies inbound,
 * applied to what goes OUT to the host (0.14.5 pre-release review, L6): `JSON.parse` gives a guest
 * an own `__proto__`, and an object literal a `constructor` holding a `prototype`; a host that
 * merges the result naively has Object.prototype polluted. Linear in the distinct objects. Guest
 * data is plain: reading it runs no host code. (The result's SIZE is `expandedBytes`, the one
 * measure every door from the VM to the host uses.)
 */
function resultHazard(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const seen = new Set<object>()
  const stack: object[] = [value as object]
  const visit = (x: unknown) => {
    if (x !== null && typeof x === 'object' && !seen.has(x as object))
      stack.push(x as object)
  }
  while (stack.length) {
    const v = stack.pop()!
    if (seen.has(v)) continue
    seen.add(v)
    // an array by index: Object.entries made a key string per index, 1.4 GB for a 7M-element
    // result (0.14.5 re-review 5, M-C)
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) visit(v[i])
      continue
    }
    for (const k of Object.keys(v)) {
      const x = (v as any)[k]
      const hazard = mergeHazard(k)
      if (hazard) return hazard
      if (constructorHazard(k, x)) return CONSTRUCTOR_HAZARD
      visit(x)
    }
  }
  return undefined
}

/**
 * How much sharing may ADD to what leaves for the host (expanded - distinct JSON bytes): what the
 * run's remaining fuel can pay for at the allocation rate, plus a little free; when fuel is
 * Infinity, 3 x maxHeapBytes; when that is Infinity too, nothing bounds it (the host turned every
 * budget off). Owner, 2026-12-07: no fixed sharing ratio.
 */
function excessAllowance(ctx: RuntimeContext): number {
  if (ctx.fuel && Number.isFinite(ctx.fuel.current))
    return (
      DOOR_FREE_EXCESS + Math.max(0, ctx.fuel.current) / FUEL_PER_ALLOCATED_BYTE
    )
  const heap = ctx.maxHeapBytes ?? 64 * 1024 * 1024
  return Number.isFinite(heap) ? 3 * heap : Infinity
}

/** Bill what sharing added (past the free part) to the run's fuel. */
function payExcess(ctx: RuntimeContext, excess: number): void {
  if (!ctx.fuel || !Number.isFinite(ctx.fuel.current)) return
  const owed = Math.max(0, excess - DOOR_FREE_EXCESS) * FUEL_PER_ALLOCATED_BYTE
  ctx.fuel.current = Math.max(0, ctx.fuel.current - owed)
}

/** Why a measured value may not go to the host, or undefined. Each reason names its limit. */
function exitVerdict(
  expanded: number,
  excess: number,
  allowance: number,
  distinctLimit: number,
  fuelBound: boolean,
  /** Bytes already going to the host with it (the result, when this is the trace). */
  alreadyOut = 0
): string | undefined {
  if (expanded === JSON_CYCLE)
    return 'it contains a cycle (a reference back to an enclosing object), which JSON cannot express'
  if (expanded === JSON_TOO_DEEP)
    return 'it nests deeper than the maxDepth run option allows (default 2,000)'
  if (expanded === Infinity)
    return distinctLimit < HOST_STRING_CAP
      ? `what it holds serializes past ${distinctLimit} bytes (8 x maxHeapBytes)`
      : `it serializes past ${HOST_STRING_CAP} bytes, longer than any string a host can build`
  if (expanded + alreadyOut > HOST_STRING_CAP)
    return alreadyOut
      ? `with the result it serializes past ${HOST_STRING_CAP} bytes, longer than any string a host can build`
      : `it serializes past ${HOST_STRING_CAP} bytes, longer than any string a host can build`
  if (excess > allowance)
    return (
      `its shared values add ${excess} bytes when serialized (a host builds one copy per path), ` +
      (fuelBound
        ? `more than the run's remaining fuel can pay for`
        : `more than 3 x maxHeapBytes`)
    )
  return undefined
}

const fuelBounded = (ctx: RuntimeContext) =>
  !!ctx.fuel && Number.isFinite(ctx.fuel.current)

export interface AgentVMOptions {
  /**
   * Which core atoms this VM has (#4897). A host atom of the same name is added either way.
   *   - `'all'` (the default): every core atom.
   *   - `'pure'`: only the core atoms that touch no capability and have no effect outside the
   *     run (none of `EFFECTFUL_CORE_OPS`: no fetch, store, LLM, sub-agents, procedures, code,
   *     random, console, cache). A host that brings its own IO atoms starts here.
   *   - a list of core atom names: exactly those. It must include `seq`, which every program
   *     runs in.
   * An atom the VM lacks is refused when a step reaches it: `Unknown Atom: <name>`.
   */
  coreAtoms?: 'all' | 'pure' | readonly string[]
}

/** The core atoms an {@link AgentVMOptions.coreAtoms} choice keeps; refuses a bad one where the VM is built. */
function chooseCoreAtoms(choice: unknown): Record<string, Atom<any, any>> {
  const all = coreAtoms as Record<string, Atom<any, any>>
  if (choice === undefined || choice === 'all') return all
  const effectful = new Set<string>(EFFECTFUL_CORE_OPS)
  if (choice === 'pure')
    return Object.fromEntries(
      Object.entries(all).filter(([op]) => !effectful.has(op))
    )
  if (!Array.isArray(choice))
    throw new Error(
      `AgentVM: coreAtoms must be 'all', 'pure' or a list of core atom names, got ${typeof choice}`
    )
  const kept: Record<string, Atom<any, any>> = {}
  for (const op of choice) {
    if (
      typeof op !== 'string' ||
      !Object.prototype.hasOwnProperty.call(all, op)
    )
      throw new Error(
        `AgentVM: coreAtoms names '${String(op)}', which is not a core atom`
      )
    kept[op] = all[op]
  }
  if (!kept.seq)
    throw new Error(
      "AgentVM: coreAtoms must include 'seq': every program runs in one"
    )
  return kept
}

export class AgentVM<M extends Record<string, Atom<any, any>>> {
  /**
   * The atoms this VM runs. Typed as every core atom plus the host's; with
   * {@link AgentVMOptions.coreAtoms} some core atoms are absent at run time.
   */
  readonly atoms: typeof coreAtoms & M

  private _defaultRunTimeout?: number

  constructor(customAtoms: M = {} as M, options: AgentVMOptions = {}) {
    if (options === null || typeof options !== 'object')
      throw new Error('AgentVM: options must be an object')
    this.atoms = {
      ...chooseCoreAtoms(options.coreAtoms),
      ...customAtoms,
    } as typeof coreAtoms & M
    // Every static atom timeout is checked where the VM is BUILT. `defineAtom` checks its own,
    // but an atom object can be written by hand; checking here means a bad one fails at
    // construction — a configuration error, reported where it was made — rather than as a
    // throw out of `vm.run` (re-review 13, F-2).
    for (const atom of Object.values(this.atoms)) {
      const raw = (atom as any).timeoutMs
      if (typeof raw !== 'function')
        budgetOption(`timeoutMs of atom '${atom.op}'`, raw, 1000)
    }
  }

  /**
   * Default run-level wall-clock timeout when `run()` is given no explicit
   * `timeoutMs`. Derived as `max(per-atom timeoutMs) × 2` over the registered
   * atoms (with headroom for an agent that chains a couple of slow calls), so
   * the run-level backstop can never be shorter than the slowest single atom's
   * own budget — otherwise that per-atom budget would be dead config (e.g.
   * `llmVision`/`llmPredictBattery` are 120s; a fixed 60s run default would kill
   * them mid-call). Atoms with `timeoutMs: 0` (no timeout, e.g. `seq`) are
   * excluded; the result is floored at {@link MIN_DEFAULT_RUN_TIMEOUT_MS}.
   * Self-adjusting: registering a slower custom atom raises the default.
   */
  get defaultRunTimeout(): number {
    if (this._defaultRunTimeout === undefined) {
      let slowest = 0
      for (const atom of Object.values(this.atoms)) {
        // undefined timeoutMs means the per-atom default (1000ms); 0 means none. A function
        // timeout exists only per call, and Infinity — like 0 — means "no per-atom limit",
        // which says nothing about how long a RUN should get: counting it made every run on
        // this VM unbounded. Validity was established by the constructor.
        const raw = (atom as any).timeoutMs
        if (typeof raw === 'function') continue
        const t: number = raw ?? 1000
        if (t > 0 && Number.isFinite(t) && t > slowest) slowest = t
      }
      this._defaultRunTimeout = Math.max(
        MIN_DEFAULT_RUN_TIMEOUT_MS,
        slowest * 2
      )
    }
    return this._defaultRunTimeout
  }

  get builder(): BuilderType<typeof coreAtoms & M> {
    return new TypedBuilder(this.atoms) as any
  }

  // Typed helper for builder
  get Agent(): BuilderType<typeof coreAtoms & M> {
    return new TypedBuilder(this.atoms) as any
  }

  /** @deprecated Use `Agent` instead */
  get A99(): BuilderType<typeof coreAtoms & M> {
    return this.Agent
  }

  resolve(op: string) {
    // OWN atoms only: `op` comes from the AST, and `this.atoms` is a plain object, so a step
    // with `op: 'toString'` (or `'__defineGetter__'`) found Object.prototype's method and failed
    // as "atom.exec is not a function" instead of "Unknown Atom".
    return Object.prototype.hasOwnProperty.call(this.atoms, op)
      ? this.atoms[op]
      : undefined
  }

  getTools(filter: 'flow' | 'all' | string[] = 'all') {
    let targetAtoms = Object.values(this.atoms)

    if (Array.isArray(filter)) {
      targetAtoms = targetAtoms.filter((a) => filter.includes(a.op))
    } else if (filter === 'flow') {
      const flowOps = [
        'seq',
        'if',
        'while',
        'return',
        'try',
        'varSet',
        'varGet',
        'scope',
      ]
      targetAtoms = targetAtoms.filter((a) => flowOps.includes(a.op))
    }

    return targetAtoms.map((atom) => ({
      type: 'function',
      function: {
        name: atom.op,
        description: atom.docs,
        parameters: isBuilder(atom.inputSchema)
          ? atom.inputSchema.schema
          : atom.inputSchema ?? {},
      },
    }))
  }

  /**
   * Run an agent: an AST, or a stored-procedure token.
   *
   * **Passing AJS SOURCE here is deprecated (0.14.0).** It still works, but the VM should never
   * be the thing that parses: parsing is the one step whose worst case is caller-controlled
   * and happens before any budget. Transpile separately — `transpile` from `tjs-lang/lang`, in
   * a worker, another process, or on the caller's machine — and run the AST with
   * `tjs-lang/vm-ast`, which contains no parser, so a bad payload can take down only the step
   * that parsed it. Source is capped at 8KB (`maxSourceBytes`) meanwhile.
   */
  async run(
    astOrToken: BaseNode | string,
    args: Record<string, any> = {},
    options: RunOptions = {}
  ): Promise<RunResult> {
    // ADMISSION, before anything is computed from the options or done with the input: every
    // budget is derived from these numbers, and `fuel: 'abc'` made the argument budget NaN
    // (0.14.0 final re-review 3, B-1). It ran AFTER the source-string transpile, so an
    // unbounded compile preceded even this check (re-review 4, B-1). See ./admission.ts.
    // Read ONCE into a frozen record; nothing below reads `options` again (re-review 15: a
    // getter answered the check one way and the run another).
    const admitted = admitRunOptions(options)
    if (typeof admitted === 'string') {
      const error = new AgentError(admitted, 'vm.run')
      return { result: error, error, fuelUsed: 0, warnings: undefined }
    }

    // Resolve string input to AST
    let ast: BaseNode
    if (typeof astOrToken === 'string') {
      if (isProcedureToken(astOrToken)) {
        // A procedure token resolves through the HOST's store, passed as a capability (#4897);
        // with none it is refused. It used to read a process-wide map any guest could write.
        ast = (await resolveProcedureToken(
          admitted.capabilities,
          astOrToken,
          'vm.run'
        )) as BaseNode
      } else {
        // AJS source code - transpile to AST
        const transpileImpl = getTranspiler()
        if (!transpileImpl)
          throw new Error(
            `This VM accepts an AST, not source: no transpiler is wired in. ` +
              `That is the point of the 'tjs-lang/vm-ast' build — it contains no parser, so ` +
              `no parser defect is reachable through it. Transpile on the CALLER's side, ` +
              `where the source is your own, and send the AST:\n\n` +
              `    import { transpile } from 'tjs-lang/lang'\n` +
              `    const { ast } = transpile(source)\n` +
              `    await vm.run(ast, args)\n\n` +
              `If you want the VM to parse for you, import 'tjs-lang/vm' instead.`
          )
        // Capped like every other source entry (Eval, SafeFunction, runCode): transpilation
        // runs before fuel or timeout, and `tjs-lang/vm` documents that it accepts source.
        const maxSource = admitted.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES
        const over = sourceBytesOver(astOrToken, maxSource)
        if (over !== null) {
          const error = new AgentError(
            `Source is ${over} bytes, over the ${maxSource}-byte limit. Transpilation runs ` +
              `BEFORE fuel and timeout apply, so oversized source is refused rather than ` +
              `metered. Raise maxSourceBytes if the source is trusted.`,
            'vm.run'
          )
          return { result: error, error, fuelUsed: 0, warnings: undefined }
        }
        // DEPRECATED path (0.14.0): the VM should never be the thing that parses. Parsing is
        // the one step whose worst case is caller-controlled and pre-budget, so a host serving
        // untrusted callers transpiles SEPARATELY (a worker, a separate process, the caller's
        // machine) and hands the AST to `tjs-lang/vm-ast`, which has no parser at all — a bad
        // payload can then take down only the step that parsed it. Still works; noted once per
        // process in the flight recorder (never on the console, never changing behaviour).
        // Counted as noted only once something actually RECORDED it — with no recorder
        // installed yet, the first call would otherwise spend it (re-review 10).
        if (!deprecationNoted)
          deprecationNoted = recordVmEvent({
            source: 'vm',
            severity: 'notice',
            message:
              'vm.run(source) is deprecated. Run ASTs with tjs-lang/vm-ast, and transpile ' +
              "OUTSIDE the VM host: on the caller's machine, or in a worker or separate process " +
              'you can afford to lose. A hostile payload then costs only the step that parsed it. ' +
              'If you must transpile untrusted source in-process, cap it: ' +
              'transpile(source, { maxSourceBytes: 8192 }) from tjs-lang/lang.',
          })
        try {
          // checked against THIS VM's atoms (twenty-third re-review)
          ast = transpileImpl(astOrToken, { atoms: this.atoms as any })
            .ast as BaseNode
        } catch (e: any) {
          throw new Error(`AJS transpilation failed: ${e.message}`, {
            cause: e,
          })
        }
      }
    } else {
      ast = astOrToken
    }

    const startFuel = admitted.fuel ?? 1000

    // Run-level wall-clock timeout. Agents are typically IO-bound; the default
    // is derived from the registered atoms (slowest × 2) so it always covers the
    // slowest atom's own budget. See `defaultRunTimeout`.
    const timeoutMs = admitted.timeoutMs ?? this.defaultRunTimeout

    // The host's capabilities object, EXACTLY as passed: never copied, wrapped or written. Three
    // rounds tried (a flat copy lost prototype members; a shadow lost the receiver, so `#private`
    // fields threw; the original wrote the default store INTO the host object, sharing it across
    // runs) — rc.2 pre-tag reviews. The VM only needed somewhere to put a default store, and that
    // belongs to the RUN: `defaultStore` below, read by `storeOf(ctx)` when the host has none.
    const hostCaps = admitted.capabilities
    if (
      hostCaps !== undefined &&
      (hostCaps === null || typeof hostCaps !== 'object')
    )
      throw new Error('vm.run: capabilities must be an object')
    const capabilities: Capabilities = hostCaps ?? {}

    // Track warnings
    const warnings: string[] = []
    // A quota key that names no atom of this VM and no group caps nothing: `{ LLM: 3 }` left
    // every model call uncapped, silently (0.14.5 pre-release review). Warned, not refused: one
    // quota table may serve VMs with different atoms.
    if (admitted.quotas)
      for (const key of Object.keys(admitted.quotas))
        if (
          !Object.prototype.hasOwnProperty.call(this.atoms, key) &&
          !Object.values(QUOTA_GROUPS).includes(key)
        )
          warnings.push(
            `quotas: '${key.slice(
              0,
              64
            )}' names no atom of this VM and no group (${[
              ...new Set(Object.values(QUOTA_GROUPS)),
            ].join(', ')}), so it caps nothing`
          )

    // The run's default in-memory store (with a warning), used only when the host gives none
    const memoryStore = new NameMap<any>() // keys are names, capped by guestStoreOf
    let warned = false
    const warn = () => {
      if (!warned) {
        warned = true
        warnings.push(
          'Using default in-memory store (not suitable for production)'
        )
      }
    }
    const defaultStore: NonNullable<Capabilities['store']> = {
      get: async (key) => {
        warn()
        return memoryStore.get(key)
      },
      set: async (key, value) => {
        warn()
        memoryStore.set(key, value)
      },
    }

    // REJECT BEFORE ACQUIRING ANYTHING.
    //
    // Both of these used to sit after the timer and the caller's abort listener were
    // created but before the `try` — so neither exit cleared the timer nor aborted the
    // controller, while the comment below claimed the `finally` "guarantees on every exit
    // path". Measured: five input-validation failures left five live timers, five root-op
    // throws left five more, and five ordinary runs left none. A pending timer also keeps
    // the event loop alive, so a host that validates a batch of agents and exits does not,
    // for up to `timeoutMs` (by default a minute or more) after the last rejection.
    //
    // Moving them up is better than widening the `try`: an argument that never runs should
    // not allocate a timer and a listener only to release them. Nothing is held here yet,
    // so nothing can leak.
    // Refuse a format this build cannot read, BEFORE inspecting its shape.
    //
    // Checked first because a future AST may legitimately have a different root: judging it by
    // today's rules would report "must be 'seq'" for something that is simply newer. And a
    // version field nobody acts on is decoration — running an AST whose format we do not
    // understand means guessing at the meaning of untrusted code, which is the one thing a
    // sandbox must not do. See src/vm/ast-version.ts.
    checkAstVersion(ast, 'AgentVM.run')

    if (ast.op !== 'seq')
      throw new Error(
        "Root AST must be 'seq'. Ensure you're passing a transpiled agent (use ajs`...` or transpile())."
      )

    // ARGUMENTS cross the same membrane as capability returns: they are host values entering
    // guest state. Without it a class instance passed as an argument arrived LIVE, and the
    // `methodCall` allowlist filters method NAMES, not owners — so `svc.slice(0)` on a host
    // object whose class defines `slice` ran host code (reached through `Eval`'s context,
    // 0.14.0). The copy keeps the data and drops the prototype, so the methods stay behind;
    // an own function or getter is rejected. Checked before the schema, which should see
    // what the guest will see.
    //
    // ADMISSION IS BUDGETED. The walk is proportional to the caller's data and runs before
    // any atom, so an uncapped one was pre-fuel work the caller controls: a 10MB request body
    // cost ~2.4s of CPU before "Out of Fuel" (0.14.0 final re-review 2, B-1 — the third block
    // of this class in one cycle, after Eval's unmeasured keys and its scan before the gate).
    // The budget is what the run's own fuel would pay to bind the same data, capped by
    // `argsMaxBytes`; the walk stops the moment it is exceeded, so a refusal is cheap. What
    // crosses is then CHARGED, at the rate binding it costs, so admission is metered like
    // everything else.
    const argsCap = admitted.argsMaxBytes ?? DEFAULT_ARGS_MAX_BYTES
    const fuelBytes = startFuel * ARG_BYTES_PER_FUEL
    // NOT bounded by the heap ceiling, deliberately: the arguments are admitted before the run
    // exists, capped by `argsMaxBytes` and by the fuel, and the ceiling applies when they are bound
    // (cumulative review 15, m2: documented in vm-budgets.md as I1's argument exception).
    const argsBudget = Math.min(argsCap, fuelBytes)
    const crossed = membraneValueFrom(
      'run argument',
      args,
      argsBudget,
      undefined,
      admitted.maxDepth ?? DEFAULT_MAX_DEPTH,
      true, // a host's string may be cut from a longer one: guest state holds a copy
      (tables) => tables <= (admitted.maxHeapBytes ?? MAX_HEAP_BYTES)
    )
    if (!crossed.ok) {
      // When the FUEL was the binding limit, the run could not pay to admit its arguments:
      // that is fuel exhaustion, and hosts detect it by that message.
      const outOfFuel =
        fuelBytes < argsCap && /-byte membrane budget/.test(crossed.reason)
      const error = new AgentError(
        outOfFuel
          ? 'Out of Fuel'
          : `Capability boundary rejected the run arguments: ${crossed.reason}`,
        'vm.run'
      )
      return {
        result: error,
        error,
        // A refusal still did the walk up to the budget: charge it, so a host's accounting
        // sees the work (it logged 0 for a cap-bound refusal).
        fuelUsed: outOfFuel
          ? startFuel
          : Math.min(startFuel, argsBudget / ARG_BYTES_PER_FUEL),
        trace: admitted.trace ? [] : undefined,
        warnings: warnings.length > 0 ? warnings : undefined,
      }
    }
    const admissionFuel =
      ((crossed.bytes ?? 0) + (crossed.tables ?? 0) * TABLE_FUEL) /
      ARG_BYTES_PER_FUEL
    // a null prototype: an argument read can find only what the caller passed (sixteenth
    // re-review B1 — `args.constructor` was the host's `Object`)
    args = copyOwn(Object.create(null) as Record<string, any>, crossed.value)

    const inputSchema = (ast as any).inputSchema
    // The AST's own schema is GUEST data: admitted before tosijs-schema compiles anything in it,
    // and before any fuel or timeout exists (rc.2 twelfth re-review B1).
    let refused: AgentError | undefined
    // Validation is (schema nodes) × (argument nodes) of work, done before the run's fuel
    // counter exists: it is added to the admission fuel the run starts by paying (fourteenth
    // re-review M3). Argument nodes are counted on the copy that crossed, per occurrence (as
    // validation visits them): a 2MB string is one node, a shared object is counted per path.
    let validationFuel = 0
    let checkedInput: unknown
    // what reading the schema takes is paid as it is read, and covered by the estimate below
    const reading = schemaReader(
      { current: Math.max(0, startFuel - admissionFuel) },
      'vm.run'
    )
    if (inputSchema)
      try {
        const admitted = admitGuestSchemaShape(inputSchema, 'vm.run', reading)
        const nodes = admitted.nodes
        checkedInput = admitted.schema
        // count only as far as the run could pay for — and never past an absolute cap: with
        // `fuel: Infinity` the bound was infinite, and cyclic arguments hung admission
        // (sixteenth re-review B3). Past the cap the arguments are too large to validate.
        const ceiling = Math.min(
          MAX_VALIDATION_PATHS,
          Math.floor(MAX_VALIDATION_STEPS / Math.max(1, nodes))
        )
        const affordable = Math.min(
          ceiling,
          Math.ceil(
            Math.max(0, startFuel - admissionFuel) /
              (nodes * VALIDATION_FUEL_PER_STEP)
          )
        )
        const paths = countPaths(args, affordable)
        if (paths > ceiling)
          throw new AgentError(
            `Arguments too large to validate against the inputSchema (over ${ceiling} paths for a ${nodes}-node schema): validate in the host, or pass fewer, smaller arguments`,
            'vm.run'
          )
        validationFuel = nodes * paths * VALIDATION_FUEL_PER_STEP
      } catch (e) {
        if (!(e instanceof AgentError)) throw e
        refused = e
      }
    // paid BEFORE the validation runs: a run that cannot afford it is refused without it
    if (!refused && admissionFuel + validationFuel >= startFuel)
      refused = new AgentError('Out of Fuel', 'vm.run')
    // The first failure's path and reason, so a host can tell WHICH argument was wrong
    // (2026-11-14: the message named no field). The run fails before any guest step, so this
    // reaches only the host; capped, since a path is built from the arguments' keys.
    let firstFailure = ''
    let checked = false
    if (inputSchema && !refused) {
      // What the check does past the estimate is paid from what the run will have left, and is
      // part of what it starts by paying: the text it reads, which no count of nodes shows.
      const left = startFuel - admissionFuel - validationFuel
      const purse = { current: left }
      checked = true
      try {
        const work = stepsPaidFrom(
          purse,
          validationFuel / VALIDATION_FUEL_PER_STEP,
          'vm.run'
        )
        work(reading.steps)
        const ok = checkSchema(
          args,
          checkedInput,
          (path, msg) => {
            if (!firstFailure) firstFailure = `${path || '(arguments)'}: ${msg}`
          },
          work
        )
        if (!ok)
          refused = new AgentError(
            `Input validation failed: args do not match expected schema${
              firstFailure
                ? ` (${
                    firstFailure.length > 200
                      ? firstFailure.slice(0, 200) + '…'
                      : firstFailure
                  })`
                : ''
            }`,
            'vm.run'
          )
      } catch (e) {
        if (!(e instanceof AgentError)) throw e
        refused = e
      }
      if (Number.isFinite(left)) validationFuel += left - purse.current
    }
    if (inputSchema && refused) {
      return {
        result: refused,
        error: refused,
        // What the check took, if it began: it said 0 whatever the check had read, so a host's
        // accounting did not see the work.
        fuelUsed:
          checked || admissionFuel >= startFuel
            ? Math.min(startFuel, admissionFuel + validationFuel)
            : 0,
        // No step ran, so the trace is empty rather than absent when tracing is on —
        // the same value `ctx.trace` carried at this point, which is now created below.
        trace: admitted.trace ? [] : undefined,
        warnings: warnings.length > 0 ? warnings : undefined,
      }
    }

    // Create abort controller for timeout enforcement
    const controller = new AbortController()
    // A RUN timeout of 0 means the deadline has already passed — it always did, and a host
    // passing its remaining deadline passes 0 once it is spent. Reading it as "no timer" (as
    // a per-atom override's 0 is documented to mean) made a spent deadline an unlimited run
    // (0.14.0 final re-review 5, M-1). Infinity is no timer; `setTimeout` turned it into 1ms.
    const armed = timeoutMs === 0 ? 0 : timerMs(timeoutMs)
    /** Whether OUR deadline (not the caller's signal) ended the run — for the message. */
    let timedOut = false
    const timeout =
      armed === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            controller.abort()
          }, armed)
    // A spent deadline is spent NOW. A zero-delay timer only fires after the microtasks a
    // run is made of, so a compute-only agent completed anyway (0.14.0 final re-review 6).
    if (armed === 0) {
      timedOut = true
      controller.abort()
    }

    // Link external signal if provided.
    //
    // `{ signal: controller.signal }` is the removal mechanism, not a second abort source:
    // it tells the caller's signal to drop this listener as soon as OUR controller aborts,
    // which the `finally` below now guarantees on every exit path. Without it the listener
    // accumulated on a long-lived caller signal for the life of the process — measured at
    // ~2.1KB per run, 41.6MB retained after 20,000 runs against one shared signal (vs
    // 1.59MB with no signal at all). A host that runs many short agents under one
    // cancellation scope is the normal case, not an exotic one.
    if (admitted.signal) {
      admitted.signal.addEventListener('abort', () => controller.abort(), {
        signal: controller.signal,
      })
      // An 'abort' listener never fires for a signal that is ALREADY aborted, so a cancelled
      // caller's run went ahead, capabilities and all (0.14.0 final re-review 7, M-2) — the
      // sibling of the spent-deadline case above.
      if (admitted.signal.aborted) controller.abort()
    }

    // The run's heap roots: its scope, its memo cache and its arguments. Every scope created
    // during the run joins this set (`newScopeState`) and leaves it when released. And what the
    // run keeps for the host: its default store, its warnings and its trace, each charged as it
    // grows. They were not roots, so the measurement forgot them: the default store held 2.6 GB
    // under an 8 MB ceiling (0.14.4 security review M7).
    const memo = new NameMap<any>()
    const heapRoots = new Set<object>([memo, memoryStore, warnings])
    if (args && typeof args === 'object') heapRoots.add(args)
    const ctx: RuntimeContext = {
      astVersion: astVersionOf(ast) ?? AST_VERSION_LEGACY,
      // The run's memoize cache, created HERE rather than lazily by the first `memoize` to run:
      // a cache created inside a child scope (a v2 \`while\` iteration) was a property of that
      // scope's context and died with it, so a memoized call in a loop re-ran — and re-billed
      // fuel and quota — every pass (rc.2 review B3). Child scopes share it by reference.
      memo,
      fuel: { current: startFuel - admissionFuel - validationFuel },
      args,
      state: newScopeState({ heapRoots }),
      heapRoots,
      consts: new NameSet(),
      // Created WITH the run, never lazily: see `heapAccount` in runtime.ts.
      heapAccount: { bytes: 0, transient: 0 },
      // Created WITH the run: a refusal at the capability boundary ends it (see runtime.ts).
      halt: {},
      // The run's wall clock, read at every step (#3986): the timer above cannot fire while
      // the run computes without yielding, so the step boundary enforces the same deadline.
      clock: {
        deadline:
          armed === undefined
            ? Infinity
            : performance.now() + Math.max(0, armed),
        sliceEnd: performance.now() + CLOCK_SLICE_MS,
        steps: 0,
        // read the clock by fuel spent too, so long steps cannot carry a run past its deadline
        fuelMark: startFuel - admissionFuel - validationFuel,
        expire: () => {
          timedOut = true
          controller.abort()
        },
      },
      heapPerKey: new NameMap(),
      capabilities,
      defaultStore,
      resolver: (op) => this.resolve(op),
      output: undefined,
      signal: controller.signal,
      costOverrides: admitted.costOverrides,
      quotas: admitted.quotas,
      maxSourceBytes: admitted.maxSourceBytes,
      quotaUsed: admitted.quotaUsed ?? {},
      quotaLocal: Object.create(null),
      timeoutOverrides: admitted.timeoutOverrides,
      context: admitted.context,
      membraneMaxBytes: admitted.membraneMaxBytes,
      maxHeapBytes: admitted.maxHeapBytes,
      maxDepth: admitted.maxDepth ?? DEFAULT_MAX_DEPTH,
      warnings, // Shared warnings array
      helpers: (ast as any).helpers, // Local helper bodies, called by name via callLocal
    }

    if (admitted.trace) {
      ctx.trace = []
      heapRoots.add(ctx.trace)
    }

    try {
      // Race execution against timeout
      await Promise.race([
        this.resolve('seq')?.exec(ast, ctx),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(
              new Error(
                `Execution timeout after ${timeoutMs}ms. Pass a higher \`timeoutMs\` to vm.run() or set per-atom \`timeoutOverrides\` for slow IO atoms.`
              )
            )
          })
          // If already aborted, reject immediately
          if (controller.signal.aborted) {
            reject(
              new Error(
                `Execution timeout after ${timeoutMs}ms. Pass a higher \`timeoutMs\` to vm.run() or set per-atom \`timeoutOverrides\` for slow IO atoms.`
              )
            )
          }
        }),
      ])
    } catch (e: any) {
      // Convert timeout error to AgentError
      if (
        e.message?.includes('timeout') ||
        e.message?.includes('aborted') ||
        controller.signal.aborted
      ) {
        // A deadline is a timeout; any other abort is the CALLER's signal, and calling that a
        // timeout sent people looking for a timeoutMs to raise.
        ctx.error = new AgentError(
          timedOut || !admitted.signal?.aborted
            ? `Execution timeout after ${timeoutMs}ms. Pass a higher \`timeoutMs\` to vm.run() or set per-atom \`timeoutOverrides\` for slow IO atoms.`
            : 'Execution aborted by the caller (options.signal)',
          'vm.run'
        )
      } else {
        // Re-throw non-timeout errors
        throw e
      }
    } finally {
      clearTimeout(timeout)
      // A step that saw the abort reports "Execution aborted"; when the cause was the run's
      // own deadline, say so, in the words hosts already detect.
      if (
        !timedOut &&
        admitted.signal?.aborted &&
        ctx.error?.message === 'Execution aborted'
      )
        ctx.error = new AgentError(
          'Execution aborted by the caller (options.signal)',
          'vm.run'
        )
      if (timedOut && ctx.error?.message === 'Execution aborted')
        ctx.error = new AgentError(
          `Execution timeout after ${timeoutMs}ms. Pass a higher \`timeoutMs\` to vm.run() or set per-atom \`timeoutOverrides\` for slow IO atoms.`,
          'vm.run'
        )
      // The run is over — cancel anything it still has in flight.
      //
      // Previously only the TIMEOUT aborted, so a run ending any other way (fuel
      // exhaustion, an atom error, or plain success) cleared the timer and left outbound
      // requests alive with nothing left to cancel them. A time box you can only rely on
      // when it expires is not a time box.
      //
      // Signalling, not awaiting: we do not wait for capabilities to unwind. Waiting is
      // exactly how graceful shutdown becomes the vulnerability — a capability that never
      // settles would hold the run open, turning cancellation into a path that starts
      // unmetered work.
      controller.abort()
    }

    // A halted run reports what halted it, whatever a later step left behind.
    if (ctx.halt.error) {
      ctx.error = ctx.halt.error
      ctx.output = ctx.halt.error
    }

    // The DECLARED RESULT (#3834). A typed agent emits what it declares or the run is an
    // error. Checked only on success: a failed run reports its own error. Validation is
    // (schema nodes) × (result paths) of work, paid from the fuel the run has LEFT, before it
    // runs — the same admission and bound as the input schema above.
    const outputSchema = (ast as any).outputSchema
    if (outputSchema !== undefined && !ctx.error) {
      let failure: AgentError | undefined
      try {
        const left = ctx.fuel.current
        const reading = schemaReader(ctx.fuel, 'vm.run')
        const { nodes, schema } = admitGuestSchemaShape(
          outputSchema,
          'vm.run',
          reading
        )
        ctx.fuel.current = left // covered by the estimate below, like the check's own steps
        const ceiling = Math.min(
          MAX_VALIDATION_PATHS,
          Math.floor(MAX_VALIDATION_STEPS / Math.max(1, nodes))
        )
        const affordable = Math.min(
          ceiling,
          Math.floor(
            Math.max(0, ctx.fuel.current) / (nodes * VALIDATION_FUEL_PER_STEP)
          )
        )
        const paths = countPaths(ctx.output, affordable)
        if (paths > affordable)
          throw new AgentError(
            paths > ceiling
              ? `Result too large to validate against the declared result (over ${ceiling} paths for a ${nodes}-node schema)`
              : 'Out of Fuel',
            'vm.run'
          )
        ctx.fuel.current -= nodes * paths * VALIDATION_FUEL_PER_STEP
        const work = stepsPaidFrom(ctx.fuel, nodes * paths, 'vm.run')
        work(reading.steps)
        if (!checkSchema(ctx.output, schema, undefined, work))
          throw new AgentError(
            'Result does not match the declared result type',
            'vm.run'
          )
      } catch (e) {
        if (!(e instanceof AgentError)) throw e
        failure = e
      }
      if (failure) {
        ctx.error = failure
        ctx.output = failure
      }
    }

    // The result as the host will serialize it (owner, 2026-12-07): a CYCLE is refused, and what
    // shared references ADD when serialized (`d = [d, d]`, k levels: 2^k copies for k fuel; 0.14.4
    // security review) must be paid for by the run's remaining fuel. One memoized linear pass
    // (`JsonMeasure`), exactly as JSON.stringify writes it; it stops past 8 x maxHeapBytes of
    // distinct content (plain data serializes to at most ~6x its heap) or the longest host string.
    const heapCap = ctx.maxHeapBytes ?? 64 * 1024 * 1024 // admission always sets it
    const distinctLimit = Math.min(
      HOST_STRING_CAP,
      Number.isFinite(heapCap) ? 8 * heapCap : HOST_STRING_CAP
    )
    // What the result serializes to, so the trace is bounded together with it (re-review 7, m7:
    // each could reach the longest host string alone, and a host serializes the RunResult whole)
    let resultOut = 0
    if (
      !ctx.error &&
      ctx.output !== null &&
      ctx.output !== undefined &&
      typeof ctx.output !== 'object'
    )
      resultOut = Math.max(
        0,
        new JsonMeasure(Infinity, ctx.maxDepth).measure(ctx.output)
      )
    // a string of control characters writes six times its length (re-review 8)
    if (resultOut > HOST_STRING_CAP) {
      ctx.error = new AgentError(
        `Result refused: it serializes past ${HOST_STRING_CAP} bytes, longer than any string a host can build`,
        'vm.run'
      )
      ctx.output = ctx.error
      resultOut = 0
    }
    if (!ctx.error && ctx.output !== null && typeof ctx.output === 'object') {
      const hazard = resultHazard(ctx.output)
      let verdict: string | undefined
      if (!hazard) {
        const measure = new JsonMeasure(distinctLimit, ctx.maxDepth)
        const expanded = measure.measure(ctx.output)
        const excess = expanded - measure.distinct + measure.idleExcess
        verdict = exitVerdict(
          expanded,
          excess,
          excessAllowance(ctx),
          distinctLimit,
          fuelBounded(ctx)
        )
        if (!verdict) {
          payExcess(ctx, excess)
          resultOut = expanded
        }
      }
      if (hazard || verdict) {
        ctx.error = new AgentError(
          hazard ? `Result contains ${hazard}` : `Result refused: ${verdict}`,
          'vm.run'
        )
        ctx.output = ctx.error
      }
    }

    // On failure the result IS the error, whatever the program returned first: an error that
    // arrives after `return` (the trace's heap charge, in the exec wrapper's finally) left the
    // guest's value as `result`, past the result door, which runs only when there is no error
    // (re-review 7, B2: a cyclic or 2^40 result reached the host)
    if (ctx.error) {
      ctx.output = ctx.error
    }

    // Merge any warnings added via console.warn
    // `ctx.warnings` IS `warnings` (shared with every derived context): merging the two returned
    // each warning twice
    const allWarnings = ctx.warnings ?? warnings

    // The trace is a door to the host too (re-review 3, F2), measured as ONE value (re-review 6, B2):
    // one JsonMeasure across its events, so an object they share counts once in what it holds and
    // once per appearance in what it serializes to. It is cut at the first event that would break
    // the result's rules, with a warning, rather than dropped.
    let trace = ctx.trace ? [...ctx.trace] : undefined
    if (trace) {
      const measure = new JsonMeasure(distinctLimit, ctx.maxDepth)
      const allowance = excessAllowance(ctx)
      let expandedSum = 4 // the brackets
      let excess = 0
      let kept = 0
      let why = ''
      for (; kept < trace.length; kept++) {
        const e = measure.measure(trace[kept])
        const sum =
          e < 0 || e === Infinity ? e : expandedSum + e + (kept > 0 ? 2 : 0)
        const nextExcess =
          sum < 0 || sum === Infinity
            ? 0
            : sum - (measure.distinct + 4 + 2 * kept) + measure.idleExcess
        const verdict = exitVerdict(
          sum,
          nextExcess,
          allowance,
          distinctLimit,
          fuelBounded(ctx),
          resultOut
        )
        if (verdict) {
          why = verdict
          break
        }
        expandedSum = sum
        excess = nextExcess
      }
      payExcess(ctx, excess)
      if (kept < trace.length) {
        allWarnings.push(
          `trace truncated to its first ${kept} of ${trace.length} events: with event ${kept}, ${why}`
        )
        trace = trace.slice(0, kept)
      }
      // An event's `input` is the step's own fields, out of the program, which a host may cache
      // and run again: the host gets copies (#4958).
      const copies = new Map<object, object>()
      trace = trace.map((e) =>
        copyOwn({ input: copyData(e.input, copies) } as TraceEvent, e, [
          'input',
        ])
      )
    }

    // The host's own copies: a host call that timed out may still finish after the run returns,
    // and its late steps must not change what the host already holds (0.14.4 review M6).
    return {
      result: ctx.output,
      error: ctx.error,
      fuelUsed: startFuel - ctx.fuel.current,
      trace,
      warnings: allWarnings.length > 0 ? [...allWarnings] : undefined,
    }
  }
}
