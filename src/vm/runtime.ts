/*{"parent": "ajs.md", "order": 9, "book": ["default"]}*/
import {
  GuestKeySet,
  guestKeyWork,
  guestKeysWork,
  isNumberText,
  memberIndexBytes,
  membersIndexBytes,
  NameMap,
  NameSet,
  SET_INDEX_BYTES,
  V8_HASHED_LENGTH,
} from './guest-key-map'
import { sha256Hex } from '../sha256'
import {
  ENTRY_BYTES,
  LIST_BYTES,
  NameSequences,
  indexKeysBytes,
  indexNamesBytes,
  numberBytes,
  isIndexText,
  indexTableBytes,
  jsonIndexBytes,
  TABLE_FUEL,
  type TablePart,
  noteLonger,
  noteRoom,
  roomInFront,
  objectBytes,
  slotsHeld,
  textBytes,
  whole,
} from './held-bytes'
import { parseJsonText } from './json-text'
import { copyOwn, entriesOf, valuesOf } from './own-keys'
import {
  checkedCost,
  timerMs,
  sourceBytesOver,
  guestSourceCap,
  budgetOrFunction,
  quotaCount,
  checkedQuota,
} from './admission'
import { s, validate, isBuilder } from 'tosijs-schema'
import {
  checkSchema,
  stripToSchema,
  type Stripped,
  type Work as SchemaWork,
} from './schema-check'
import {
  compileRegex,
  compileCharge,
  REGEX_STEPS_PER_CALL,
  isGuestRegex,
  RegexError,
  REGEX_FUEL_PER_STEP,
  regexBytes,
  type Charge,
  type GuestRegex,
} from './regex'
import * as stringMethods from './string-methods'
import {
  checkAstVersion,
  astVersionOf,
  AST_VERSION_LEGACY,
} from './ast-version'
import { FORBIDDEN_KEYS_SET } from '../forbidden-keys'

/**
 * AJS `==`/`!=` equality — **footgun-free `===`**, consistent with TJS `Eq`
 * (`src/lang/runtime.ts`). NOT structural: it unwraps boxed primitives, treats
 * `null`/`undefined` as equal and `NaN` as equal to itself, but does NOT coerce
 * across types, and distinct objects/arrays are distinct (`[1,2] != [1,2]`).
 *
 * (Originally the VM did deep structural comparison here — an early, unconsidered
 * divergence from TJS `==`. It was also a SECURITY hole: a single `==` node costs
 * a flat EXPR_FUEL_COST, but the structural walk charged nothing per element, so
 * `==` on an attacker-controlled large structure was an unbounded-work / fuel-
 * bypass DoS — exactly what AJS exists to prevent. `eqValue` is O(1).
 *
 * Structural equality is an explicit operation: in TJS it's the `Is`/`IsNot`
 * function; AJS can grow an `Is` atom if/when needed — but it MUST be fuel-metered
 * per element compared, or it reintroduces the same DoS.)
 */
/**
 * Fail-soft boxed-primitive unwrap — THE one, imported, not copied.
 *
 * This was a fourth hand-written copy, and the worst-placed of the four: `unwrap-boxed.ts`
 * was created THIS release as "ONE definition", the commit that deduped it deduped
 * `lang/runtime.ts` and `emitters/js.ts`, and the VM — the copy an attacker reaches first —
 * was left behind. It was byte-identical, so nothing looked wrong; it simply was not
 * connected to the module, nor to the differential corpus that keeps the others honest.
 *
 * There was no bundle reason for the copy: this file already imports the sibling leaves
 * `../forbidden-keys`.
 */
// SLOT reads only (#3531): `unwrapBoxed` also sees through tosijs proxies with a property
// GET, which runs a getter or Proxy trap. The VM's equality must run no host code.
import { unwrapBoxedSlots as unwrapBoxedVM } from '../unwrap-boxed'
import {
  isProcedureToken,
  MAX_PROCEDURE_TOKEN,
  type ProcedureStore,
} from './procedure-store'
import { deepFreeze } from './deep-freeze'

function eqValue(a: unknown, b: unknown): boolean {
  // Slot reads, not `.valueOf()` — a boxed subclass must not get to run guest-supplied
  // code inside the VM's own equality, and a throwing one must not escape as a raw
  // exception. Same discipline as the TJS runtime's `Eq`/`toBool`; keeping the two in
  // step is the point, since the VM is the copy an attacker reaches first.
  a = unwrapBoxedVM(a)
  b = unwrapBoxedVM(b)
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number' && isNaN(a) && isNaN(b)) {
    return true
  }
  if ((a === null || a === undefined) && (b === null || b === undefined)) {
    return true
  }
  return false
}

// --- Monadic Error Type ---

/**
 * AgentError wraps errors as values for monadic error flow.
 * When an atom fails, it stores an AgentError instead of throwing.
 * Subsequent atoms check for errors and pass them through without executing.
 */
/** Longest message text, and longest string field of `data`, a VM record keeps. */
const RECORD_TEXT_MAX = 500

function capText(x: unknown): unknown {
  if (typeof x !== 'string') return x
  // Characters of its own, however few: on V8 a slice keeps the whole it was cut from, and a
  // short message (`'HTTP 500: ' + body.slice(0, 200)`) kept the body, in a ring of 64 that lives as
  // long as the process.
  if (x.length <= RECORD_TEXT_MAX) return unshareString(x)
  return `${unshareString(x.slice(0, RECORD_TEXT_MAX))}… (${
    x.length
  } characters)`
}

/**
 * Report to the TJS flight recorder, if one is installed.
 *
 * Deliberately reached through `globalThis` rather than imported: the VM ships
 * as its own bundle (`tjs-lang/vm`) and must not pull the language runtime in
 * behind it. No runtime installed → no-op. A throwing recorder is swallowed —
 * recording must never change the behavior of the program it records.
 *
 * The recorder is process-wide and lives as long as the process, so a record's text is capped:
 * a guest's `Error(message)` is guest text, and a 20 MB message was kept until evicted (0.14.4
 * security review M8). The ring is shared by everything in the process, so one program's
 * failures can evict another's records; a host running other people's agents should not install
 * the global runtime (`__tjs`) in that process. (A per-op rate limit was tried and dropped: in a
 * shared ring it only moves the interference, one tenant's flood suppressing another's records.)
 */
export function recordVmEvent(entry: {
  source: string
  severity: string
  message: string
  data?: unknown
}): boolean {
  const g = globalThis as any
  if (!g.__tjs || typeof g.__tjs.record !== 'function') return false
  const data =
    entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data)
      ? Object.fromEntries(
          Object.entries(entry.data as Record<string, unknown>).map(
            ([k, v]) => [k, capText(v)]
          )
        )
      : capText(entry.data)
  try {
    g.__tjs.record({
      source: entry.source,
      severity: entry.severity,
      message: capText(entry.message),
      ...(data === undefined ? {} : { data }),
    })
    return true
  } catch {
    // The recorder is not allowed to take the VM down with it.
    return false
  }
}

export class AgentError {
  readonly $error = true as const
  readonly message: string
  readonly op: string
  readonly cause?: Error

  constructor(message: string, op: string, cause?: Error) {
    // A string, always: the message is what a guest `catch` binds (see `reduceThrown`).
    this.message = typeof message === 'string' ? message : reduceThrown(message)
    this.op = op
    this.cause = cause

    // Every VM failure — fuel exhaustion, atom timeout, capability denial,
    // atom throw — is constructed here. Recording at the single choke point
    // means the black box cannot miss one, and costs nothing on the happy path
    // (an AgentError is already the slow path).
    recordVmEvent({
      source: 'vm',
      severity: 'error',
      message,
      data: {
        op,
        cause: cause === undefined ? undefined : reduceThrown(cause),
      },
    })
  }

  toString(): string {
    return `AgentError[${this.op}]: ${this.message}`
  }

  toJSON(): { $error: true; message: string; op: string } {
    return { $error: true, message: this.message, op: this.op }
  }
}

/**
 * Check if a value is an AgentError
 */
export function isAgentError(value: any): value is AgentError {
  return value instanceof AgentError || (value && value.$error === true)
}

// --- Types ---

export type OpCode = string

/**
 * What the VM passes as the last argument of every capability call (0.14.5): a signal that
 * aborts when the call times out, when the run ends, or when the call is over. A capability that honours it
 * stops the work, and its timeout is an ordinary error the agent may catch; one still running
 * ABANDON_GRACE_MS after it was told to stop ends the run.
 */
export interface CapabilityCall {
  signal?: AbortSignal
}

export interface Capabilities {
  fetch?: (url: string, init?: any) => Promise<any>
  /** Every store call's last argument is the call's `{ signal }` (0.14.5): honour it. */
  store?: {
    get: (key: string, call?: CapabilityCall) => Promise<any>
    set: (key: string, value: any, call?: CapabilityCall) => Promise<void>
    query?: (query: any, call?: CapabilityCall) => Promise<any[]>
    /**
     * Predicate pushdown: filter at the data instead of dragging rows to the code.
     *
     * Meant to receive a **canonical verified predicate** (produced by
     * `canonicalizePredicate` from `tjs-lang/lang`). The VM never parses it; it is
     * data in flight, which is what keeps the acorn-dependent canonicalizer out of
     * the lean `tjs-lang/vm` bundle.
     *
     * **What arrives is GUEST DATA, not a verified predicate.** The VM checks only
     * that `canonical` is a string and forwards the object the agent built, so
     * `key`, `ast` and `entry` can each be forged independently of `canonical`
     * (0.14.1 review M5: a guest passing another caller's `key` read that caller's
     * cached rows from a store that cached on it, and could overwrite them). A store
     * must:
     *   - evaluate only what it can re-verify: a `canonical` it recognizes (forms the
     *     host canonicalized itself), or an AST it interprets with its own evaluator
     *     that refuses what it does not know. Never compile or run code built from
     *     what it was sent;
     *   - derive its cache key from `canonical` (and everything else that decides the
     *     result: collection, limit, the caller if results depend on who asks), never
     *     from the `key` it was handed: the guest chooses `key`. `canonical` itself, or
     *     `predicateKey(canonical)` (its SHA-256, since 0.14.2; it was a 32-bit hash an
     *     offline search could collide).
     *
     * **Optional by design.** A store that can't evaluate predicates simply doesn't
     * implement this, and the guest filters with the ordinary `filter` atom — the
     * same progressive-enhancement shape as `$predicate` in JSON Schema (structure
     * for naive consumers, computation for aware ones). Pushdown is an optimization
     * you opt into, never a correctness requirement.
     */
    queryPredicate?: (
      query: {
        collection?: string
        /** The shape of a canonical predicate, `{ key, canonical, ast, entry }`, as the guest sent
         * it: unverified, every field chosen by the agent (see above). */
        predicate: {
          key: string
          canonical: string
          ast: unknown
          entry: string
        }
        limit?: number
      },
      call?: CapabilityCall
    ) => Promise<any[]>
    vectorSearch?: (
      collection: string,
      vector: number[],
      k?: number,
      filter?: any,
      call?: CapabilityCall
    ) => Promise<any[]>
  }
  llm?: {
    /** `call.signal` aborts when the call times out, the run ends, or the call is over (0.14.5). */
    predict: (
      prompt: string,
      options?: any,
      call?: CapabilityCall
    ) => Promise<string>
    embed?: (text: string, call?: CapabilityCall) => Promise<number[]>
  }
  agent?: {
    run: (agentId: string, input: any, call?: CapabilityCall) => Promise<any>
  }
  /**
   * Where stored procedures live (#4897): `storeProcedure`, `releaseProcedure`,
   * `clearExpiredProcedures`, and a `proc_…` token given to `agentRun` or `vm.run`. Without it
   * all of these are refused. `createProcedureStore()` makes an in-memory one with the host's
   * ceilings; a token belongs to the store that issued it.
   */
  procedures?: ProcedureStore
  xml?: {
    parse: (xml: string, call?: CapabilityCall) => Promise<any>
  }
  code?: {
    /** Transpile AsyncJS source to AST */
    transpile: (source: string) => { op: string; steps: any[] }
  }
  /**
   * The wall clock (#4091). Guest `Date.now()` and `Date()` with no argument read it, and
   * without it they are refused: time is something a host grants, like `fetch`. A game host
   * injects a fixed-timestep clock; a replay injects the recorded one. `now()` returns ms since
   * the epoch, synchronously. `systemClock` is the real one.
   */
  clock?: { now: () => number }
  /**
   * The random source (#4091). Guest `Math.random()` and the `random` and `uuid` atoms read
   * it, and without it they are refused. `next()` returns a number in [0, 1), synchronously.
   * `systemRandom` is the real one (crypto-backed); a seeded source makes a run replayable.
   */
  random?: { next: () => number }
  [key: string]: any
}

export { systemClock, systemRandom } from './system-sources'

/**
 * Read a host source a guest asked for: `capabilities[key][method]()`, called synchronously,
 * its result checked by `valid`. Absent, not callable, asynchronous or out of range is refused
 * with the remedy, never replaced by the host's own clock or RNG: that substitution is the
 * ambient authority #4091 removed.
 */
function readSource(
  ctx: RuntimeContext,
  key: 'clock' | 'random',
  method: 'now' | 'next',
  valid: (v: number) => boolean,
  what: string,
  op: string
): number {
  const remedy = `${what} needs the '${key}' capability: the host passes capabilities: { ${key} } (${
    key === 'clock' ? 'systemClock' : 'systemRandom'
  } for the real one)`
  const caps = ctx.capabilities
  const source =
    caps && Object.prototype.hasOwnProperty.call(caps, key)
      ? (caps as any)[key]
      : undefined
  if (source === undefined || source === null) throw new AgentError(remedy, op)
  const fn =
    typeof source === 'object' && typeof source[method] === 'function'
      ? source[method]
      : undefined
  if (!fn)
    throw new AgentError(
      `capabilities.${key} must be an object with a ${method}() method`,
      op
    )
  const v = fn.call(source)
  if (typeof v !== 'number' || !valid(v))
    throw new AgentError(
      `capabilities.${key}.${method}() returned ${
        v && typeof (v as any).then === 'function'
          ? 'a Promise (it must answer synchronously)'
          : typeof v === 'number'
          ? String(v)
          : `a ${typeof v}`
      }; expected ${
        key === 'clock'
          ? 'a finite number of ms within the Date range'
          : 'a number in [0, 1)'
      }`,
      op
    )
  return v
}

/** The guest's `Date.now()`: the injected clock (#4091). */
export const guestNow = (ctx: RuntimeContext, op: string): number =>
  readSource(
    ctx,
    'clock',
    'now',
    (v) => Number.isFinite(v) && Math.abs(v) <= 8.64e15,
    op === 'Date()' ? 'Date() with no argument' : 'Date.now()',
    op
  )

/** The guest's `Math.random()`: the injected random source (#4091). */
export const guestRandom = (ctx: RuntimeContext, op: string): number =>
  readSource(
    ctx,
    'random',
    'next',
    (v) => v >= 0 && v < 1,
    op === 'Math.random' ? 'Math.random()' : `the ${op} atom`,
    op
  )

export interface TraceEvent {
  op: string
  input: any
  stateDiff: Record<string, any>
  result?: any
  error?: string
  fuelBefore: number
  fuelAfter: number
  /**
   * Epoch milliseconds. A number rather than an ISO string: traces get sorted and
   * subtracted far more often than they get read, and it matches `Timestamp`, which is
   * epoch-ms based. Render with `Timestamp.iso()` when a human needs to see it.
   */
  timestamp: number
}

/** Cost override: static number or dynamic function */
/**
 * Cost override: a static number, or a function. A function receives the agent's LIVE input,
 * before the outbound copy measures it (0.14.5 re-review 4): read the fields it needs, never
 * serialize or walk the whole input, which may share references (`d = [d, d]`).
 */
export type CostOverride =
  | number
  | ((input: any, ctx: RuntimeContext) => number)

/** Timeout override: static number (ms) or dynamic function. 0 disables. */
export type TimeoutOverride =
  | number
  | ((input: any, ctx: RuntimeContext) => number)

/**
 * One scope's accounting for one bound name.
 *
 * `size` is the bytes charged for it, `ref` the value it was measured from, and `witness`
 * a cheap change-detector (an array's length) that lets a rebind of an unchanged value skip
 * re-measuring. The shape was spelled out longhand in three places — the context type, the
 * `callLocal` seeding, and `reduce`'s accumulator carry — which is three chances for the
 * three to drift apart.
 */
/** What a step has allocated and not bound yet (see `allocate`), and the frame of the step around it. */
interface AllocFrame {
  bytes: number
  outer?: AllocFrame
  over?: boolean
}

export interface HeapEntry {
  size: number
  ref: unknown
  witness: number
}

/**
 * How long a run computes before the step boundary yields to the host (#3986). Long enough
 * that the yield costs nothing measurable, short enough that a busy agent does not stall the
 * host's other work, its timers or the caller's AbortSignal.
 */
export const CLOCK_SLICE_MS = 10

/** The step boundary reads the clock every this many steps (a power of two; see 1c). */
export const CLOCK_EVERY_STEPS = 64

/**
 * ...and whenever this much fuel has been spent since it last read it. A step is not always
 * microseconds: one that scans a long string costs hundreds of fuel and runs for as long as
 * that pays for, and 64 of those went by between two looks at the clock, so a run could
 * outlive its deadline by 64 long steps. 100 fuel is at most ~10 ms of work (the pace the
 * budgets hold a unit of fuel to), and more than 64 ordinary steps spend, so an ordinary loop
 * reads the clock exactly as often as before.
 */
export const CLOCK_EVERY_FUEL = 100

/**
 * One MACROTASK turn of the event loop: what an `await` of a settled promise is not. Node and
 * Bun have setImmediate; a browser gets a MessageChannel tick (setTimeout(0) is clamped to
 * ~4ms after nesting there, which would cost 40% of a 10ms slice).
 */
let channelYield: (() => Promise<void>) | undefined
export function yieldToHost(): Promise<void> {
  if (typeof setImmediate === 'function')
    return new Promise((resolve) => setImmediate(resolve))
  if (typeof MessageChannel === 'function') {
    if (!channelYield) {
      const channel = new MessageChannel()
      const waiting: (() => void)[] = []
      channel.port1.onmessage = () => waiting.shift()?.()
      channelYield = () =>
        new Promise<void>((resolve) => {
          waiting.push(resolve)
          channel.port2.postMessage(0)
        })
    }
    return channelYield()
  }
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export interface RuntimeContext {
  fuel: { current: number }
  args: Record<string, any>
  state: Record<string, any> // Current scope state
  consts: Set<string> // Variables declared with const (immutable)
  capabilities: Capabilities
  /** The run's own in-memory store, used when the host's capabilities have none (`storeOf`). */
  defaultStore?: NonNullable<Capabilities['store']>
  resolver: (op: string) => Atom<any, any> | undefined
  output?: any
  error?: AgentError // Monadic error - when set, subsequent atoms are skipped
  memo?: Map<string, any>
  trace?: TraceEvent[]
  warnings?: string[] // Non-fatal warnings (e.g., console.warn)
  signal?: AbortSignal // External abort signal for timeout enforcement
  costOverrides?: Record<string, CostOverride> // Per-atom cost overrides
  /**
   * Per-atom CALL QUOTAS — a hard cap on how many times an op may run.
   *
   * Fuel meters work done INSIDE the VM. It is blind to what an atom summons outside it:
   * an `llmPredict` costing 50 fuel might cost real money, and a `httpFetch` costing 10
   * might hammer someone else's service. A budget denominated in VM work cannot express
   * "at most 3 model calls", so this does.
   *
   * Absent or unset op ⇒ unlimited, so it is purely additive.
   *
   * **SCOPE — read this before treating a quota as a spend cap.** A quota counts calls
   * within ONE run. A capability that starts a *new* `vm.run` gets a fresh counter, so an
   * agent able to trigger re-entrancy can multiply its allowance. Inline sub-agents share
   * the parent's context and therefore its counter; a capability calling back into the VM
   * does not.
   *
   * To enforce a cap across nested runs, pass the SAME `quotaUsed` object to each — see
   * `quotaUsed` below. Across a process or network boundary no such enforcement is
   * possible: budget does not travel, only tokens and data do.
   */
  quotas?: Record<string, number>
  /**
   * Calls made per op, for `quotas`. Supplied by `vm.run`, but a host may pass its own
   * object to share one budget across nested runs — the only way to make a quota hold
   * through re-entrancy.
   */
  quotaUsed?: Record<string, number>
  /** This run's OWN call counts — a floor under the shared `quotaUsed`, which is a host
   * object and can under-report (a Proxy that always says 0). Shared by derived contexts. */
  quotaLocal?: Record<string, number>
  timeoutOverrides?: Record<string, TimeoutOverride> // Per-atom timeout overrides (ms, 0 disables)
  maxSourceBytes?: number // The run's `maxSourceBytes`. For guest-built source (runCode/transpileCode) it can only LOWER the 8KB cap — see `guestSourceCap`
  context?: Record<string, any> // Immutable request-scoped metadata (auth, permissions, etc.)
  membraneMaxBytes?: number // Cap on the estimated size of a value crossing the capability boundary in either direction (default MEMBRANE_MAX_BYTES; outbound, remaining fuel bounds it too — see `egressValue`)
  maxDepth?: number // Nested containers allowed at every door (default DEFAULT_MAX_DEPTH)
  maxHeapBytes?: number // Ceiling on bytes held live in guest scope (default MAX_HEAP_BYTES). Fuel bounds work; this bounds peak memory.
  /**
   * Running estimate of live guest-state bytes, held in a SHARED OBJECT rather than as a
   * plain number.
   *
   * `createChildScope` spreads the context, which copies a number by value while sharing a
   * Map by reference — so the total and the per-key ledger drifted apart across scopes and
   * the running total could go negative, silently buying back budget.
   *
   * REQUIRED, and created with the run (`AgentVM.run`), never lazily. A lazily created
   * account belongs to whichever context object first wrote — and every derived context is a
   * spread, so one created on a derived context (an atom's `inputsResolvedContext`, a
   * sub-agent's) was invisible to the run, and those writes were simply not counted (rc.2
   * re-review M1). Required means the compiler finds every context built without one.
   */
  heapAccount: {
    bytes: number
    /** Bytes allocated by steps still executing (see `allocate`); released as each ends. */
    transient: number
    /** Bytes allocated since the last measurement, kept or not (see `measureIfDue`). */
    built?: number
    /** Values already measured into `bytes` this run (see `trackHeapWrite`'s value fast path). */
    measured?: WeakSet<object>
    /** The sequences of names its objects have had (`NameSequences`), charged a step at a time. */
    names?: NameSequences
    /** How many times a traced scope's name has been given something else than the text it had (`REPLACED`). */
    replaced?: number
  }
  /**
   * The run's HALT record (Tonio, 2026-10-04): a refusal at the capability boundary ends the run.
   * Every step checks it where every step passes (`exec`, beside the abort check), so a halted run
   * takes no further step: no catch block, no parent step, no sub-agent step. Run STATE rather than
   * a flag on the error, because errors are re-wrapped (a sub-agent's failure is re-thrown as a
   * plain Error) and a flag would be dropped on the way. REQUIRED and created with the run, like
   * `heapAccount`, so every derived context (each a spread) shares the same record.
   *
   * Why: rounds 31–34 of the rc.2 reviews each blocked on billing a REFUSED crossing exactly,
   * because a guest could catch the refusal and loop, turning any imprecision into a repeatable
   * amplifier. A refusal that ends the run can cost at most one bounded walk.
   */
  halt: { error?: AgentError }
  /**
   * The run's WALL CLOCK (#3986), created by `vm.run` and shared, like `halt`, by every derived
   * context. The deadline was only a `setTimeout`, which a compute-only run never lets fire: each
   * step's `await` resumes as a microtask, and microtasks all run before any timer. So the step
   * boundary reads the clock instead. Past `deadline` it calls `expire` (which aborts the run the
   * way the timer would); past `sliceEnd` it yields one macrotask, so timers, the caller's
   * AbortSignal and the host's other work get their turn. Absent on a hand-built context, where
   * the step boundary behaves as it always did.
   */
  clock?: {
    deadline: number
    sliceEnd: number
    expire: () => void
    /** Steps taken, so the clock is read every CLOCK_EVERY_STEPS (a power of two). */
    steps: number
    /** Fuel left when the clock was last read (see CLOCK_EVERY_FUEL). Absent: steps only. */
    fuelMark?: number
  }
  /** The allocation frame of the innermost step executing on this context (see `allocate`). */
  allocFrame?: AllocFrame
  /**
   * What the innermost step executing on this context keeps until it ends, wherever its atom has it: the input
   * a host's atom was given and, traced, the names it started with (`Before`). A root as soon as the step runs
   * steps of its own (see `exec`): the program can let go of its own reference in one of those.
   */
  holding?: unknown[]
  /**
   * Per name, the reference it was last MEASURED at (and its array length), so re-binding an
   * unchanged value costs nothing and a grown array costs only its tail. A CACHE for the cost of
   * measuring, never a source of refunds: nothing is subtracted from the estimate when a name is
   * rebound or its scope ends (see `chargeHeap`). It used to be — per name, then per scope —
   * and each version freed bytes still live through another name, four review rounds running.
   *
   * Per SCOPE, so a child's `x` never reads as the parent's `x`.
   *
   * Required for the same reason as `heapAccount`.
   */
  heapPerKey: Map<string, HeapEntry>
  /**
   * Every LIVE object guest values hang off — scope states, memo caches, run arguments — for
   * the true-live-heap measurement `reconcileHeap` takes before failing a run. Shared by
   * reference across the run (spread). Scope states enter only through `newScopeState`;
   * `releaseScope` removes what a scope registered.
   */
  heapRoots: Set<object>
  /**
   * The format version of the AST this context runs (`$ajs`). v2 reads a bare string as a
   * LITERAL; v1 as a reference when a variable of that name is in scope. Absent means v1.
   */
  astVersion?: number
  /** Set on the context an atom runs under when the VM resolved its inputs (see
   * `inputsResolvedContext`): `resolveValue` is the identity there. */
  inputsResolved?: boolean
  runCodeDepth?: number // Track nested runCode calls to prevent infinite recursion
  agentDepth?: number // Sub-agents (agentRun's in-VM routes) this run is nested in
  /** Scopes and helper calls this context is nested in (see STACK_BREAK_EVERY). */
  depth?: number
  /** Steps that have started here, or where this context was made, and not ended. */
  running?: number
  localCall?: boolean // Inside a callLocal helper body — return may be a non-object scalar
  helpers?: Record<string, { steps: any[]; paramNames: string[] }> // Local helper bodies, called by name
  callDepth?: number // Helper call nesting depth — guards against host-stack overflow on deep recursion
}

export type AtomExec = (step: any, ctx: RuntimeContext) => Promise<void>

/**
 * Effect classification of an atom.
 * - `'pure'`: deterministic, no IO, no capability access, no observable side
 *   effects — safe inside a synchronous predicate (see the predicate verifier).
 * - `'io'`: touches `ctx.capabilities` (fetch/store/llm/agent/code), or is
 *   nondeterministic (random/uuid), or has side effects (console). Not allowed
 *   in a predicate. Its return crosses the capability membrane (a copy it builds: JSON + Date).
 *
 * ## `defineAtom` defaults to `'io'` (BREAKING, shipped as a PATCH in 0.13.6)
 *
 * A breaking change in a patch is deliberate, not an oversight. Gating a security
 * correctness fix behind a version bump leaves every adopter on `^0.13.x` holding the hole
 * until they choose to move — and since the failure mode here is the *silent absence of
 * protection*, the one who never upgrades is the one who stays exposed. The one who does
 * gets, at worst, a loud error naming an atom that was handing live host references to
 * guest code. Only good surprises, so they should arrive automatically.
 *
 * It defaulted to `'pure'` through 0.13.5, and that one default was serving two
 * populations with opposite needs:
 *
 * - **Core atoms** (`len`, `jsonStringify`, `map`) operate on data already inside the VM.
 *   Membraning them would deep-clone values that never left. `'pure'` is right.
 * - **Atoms defined through the public `defineAtom`** exist to bring HOST data *in* —
 *   Firestore snapshots, Elasticsearch hits, SDK responses. That is precisely the data the
 *   membrane exists to sanitise, and precisely the shape that carries accessors. `'io'` is
 *   right.
 *
 * The default served the first and silently disabled the boundary for the second, whose
 * authors are outside our audit surface. And it failed *quietly*: nothing warned, nothing
 * broke, the atom worked and the hardening was absent. A closed-source app upgraded specifically
 * for the prototype-strip and later found all four of its custom atoms untagged — people
 * who read the release note and acted on it still did not get the protection, which is what
 * settles it: documentation was not a control here (#38).
 *
 * So the default now fails SAFE. Core atoms are restored to `'pure'` by an explicit sweep
 * beside `EFFECTFUL_CORE_OPS`, which keeps one audit surface rather than 31 declarations.
 *
 * The invariant "anything touching ctx.capabilities is tagged 'io'" is guarded by
 * `atom-effects-scan.test.ts`, which reads what atom BODIES do — not by the list, which can
 * only prove it agrees with itself (that is how `xmlParse` stayed mis-tagged for two
 * releases).
 */
export type AtomEffects = 'pure' | 'io'

export interface AtomDef {
  op: OpCode
  inputSchema: any
  outputSchema?: any
  exec: AtomExec
  docs?: string
  timeoutMs?: number
  cost?: number | ((input: any, ctx: RuntimeContext) => number)
  effects?: AtomEffects
  /** The VM resolves this atom's inputs before calling it (see {@link AtomOptions}). */
  resolveInputs?: boolean
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export interface Atom<I, O> extends AtomDef {
  create(input: I): I & { op: string }
}

export interface AtomOptions {
  docs?: string
  timeoutMs?: number
  cost?: number | ((input: any, ctx: RuntimeContext) => number)
  /**
   * Effect class — defaults to **`'io'`** (0.13.6; was `'pure'`). Set `'pure'` only for an
   * atom that touches no capability, is deterministic, and has no side effects; doing so
   * opts its return OUT of the capability membrane and makes it callable from a
   * verified predicate. See {@link AtomEffects}.
   */
  effects?: AtomEffects
  /**
   * Resolve this atom's inputs before calling it — **default `true`**. A program's
   * `myAtom({ url: someVar })` hands the AST's VALUE for `url` — a reference — not the value
   * of `someVar`. The core and battery atoms each call `resolveValue` themselves; an atom
   * written like the documented example (`async ({ url }) => fetch(url)`) did not, and so
   * received the variable's NAME (`"someVar"`) silently in every release before 0.14.0.
   * The VM now resolves for it. Set `false` only if your atom calls `resolveValue` on its own
   * inputs — resolving twice can read a resolved string as a variable name (v1 ASTs) or a
   * resolved object shaped like `{ $expr }` as an expression.
   */
  resolveInputs?: boolean
}

export interface RunResult {
  result: any
  error?: AgentError
  fuelUsed: number
  /**
   * The step log, when `trace: true`. Guest data. An event's `input` is a copy, so editing one
   * doesn't edit the program; `stateDiff` and `result` hold the run's own values, which several
   * events and the run's result may share. Measured as ONE value at the result's rules (a cycle refused, what sharing adds paid
   * for by the remaining fuel): cut at the first event that would break them, with a warning. Not
   * checked for merge hazards: never merge it into host objects.
   */
  trace?: TraceEvent[]
  warnings?: string[] // Non-fatal warnings emitted during execution
}

// --- Procedure Store ---

// The store is a capability the host grants (#4897); `./procedure-store` has the in-memory one
// and the interface a host's own implements.
export * from './procedure-store'

/**
 * The host's procedure store, or a refusal naming the capability. A guest with none can neither
 * store nor resolve a procedure: there is no process-wide fallback, which is what let any guest
 * keep memory for any VM in the process until 0.14.4.
 */
function procedureStoreOf(capabilities: unknown, op: string): ProcedureStore {
  const store = (capabilities as any)?.procedures
  if (
    store &&
    typeof store.put === 'function' &&
    typeof store.get === 'function' &&
    typeof store.delete === 'function' &&
    typeof store.sweep === 'function'
  )
    return store
  throw new Error(
    `Capability 'procedures' missing: ${op} needs a procedure store. The host passes ` +
      `capabilities: { procedures: createProcedureStore() } (from 'tjs-lang/vm')`
  )
}

/**
 * Resolve a procedure token to its AST, through the host's store.
 * Throws when there is no store, or the token is unknown to it (never issued, expired, released,
 * or issued by another store).
 */
export async function resolveProcedureToken(
  capabilities: unknown,
  token: string,
  op: string,
  /** the call's signal when a run makes it (agentRun); none from vm.run, before any run */
  call?: CapabilityCall
): Promise<any> {
  // A token is a short id ('proc_' and a UUID from createProcedureStore). A guest's string of
  // any length used to reach the host's store as a key (an 8 MB key, 20 times, for 1634 fuel).
  if (token.length > MAX_PROCEDURE_TOKEN)
    throw new Error(
      `Procedure not found: a token is at most ${MAX_PROCEDURE_TOKEN} characters, got ${token.length}`
    )
  const ast = await procedureStoreOf(capabilities, op).get(token, call)
  if (ast === undefined || ast === null)
    throw new Error(
      `Procedure not found: ${token} (never stored here, released, or expired)`
    )
  // BOUNDARY: a stored AST re-enters the system here, so the version gate applies. This is
  // how `agentRun` receives an AST — it resolves a token and hands the result to `seq`,
  // never passing through `AgentVM.run()`. See checkAstVersion in ./ast-version.
  checkAstVersion(ast, 'resolveProcedureToken')
  // Neither frozen nor walked: nothing the VM gives an agent is a reference into an AST
  // (astData, resolveValue), so no run can change it, whatever the store returns.
  return ast
}

/** A guest's ttl or maxSize: a positive number, or absent. It can only lower the host's ceiling. */
function procedureLimit(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !(value > 0))
    throw new Error(`storeProcedure: ${name} must be a positive number`)
  return value
}

// --- Security ---

/**
 * Properties that are forbidden to access for security reasons.
 * Accessing these could allow prototype pollution or sandbox escape.
 */
const FORBIDDEN_PROPERTIES = FORBIDDEN_KEYS_SET

/**
 * Own-property test for a GUEST-CONTROLLED key.
 *
 * Use this — never `key in obj` and never a bare truthiness check on `obj[key]` — anywhere a
 * name the guest chose indexes a host object. `in` walks the prototype chain, so on a plain
 * object literal it answers `true` for `constructor`, `toString`, `valueOf`,
 * `hasOwnProperty` and the rest of `Object.prototype`, and the subsequent read returns a real
 * host function. That is not a theoretical concern here: it made `builtins.constructor`
 * reachable and CALLABLE from guest code with guest arguments, past an allowlist that only
 * ever enumerated own keys.
 *
 * Called through `Object.prototype.hasOwnProperty` rather than `obj.hasOwnProperty(key)`,
 * because the object under test may legitimately be `Object.create(null)` (which has no such
 * method) or may have `hasOwnProperty` shadowed by data that crossed the membrane.
 */
const own = (obj: unknown, key: string): boolean =>
  obj != null && Object.prototype.hasOwnProperty.call(obj, key)

/**
 * Scope-chain lookup for a GUEST-CONTROLLED key: walks the prototype chain, but stops
 * BEFORE `Object.prototype`.
 *
 * Guest scopes are deliberately prototype-linked — `state: Object.create(ctx.state)`, so a
 * child write shadows rather than clobbers (see the comment on `acquireScope`). So plain
 * `own()` is WRONG here: it severs lexical scoping, and a helper reading an outer variable
 * stops finding it. That is not hypothetical either — replacing `in` with `own()` on
 * `ctx.state` broke three stored-procedure tests immediately, which is the only reason this
 * distinction got written down instead of shipped.
 *
 * But plain `in` is equally wrong, because the chain ENDS at `Object.prototype`, so the
 * guest reaches `constructor`, `toString` and friends. The scope chain is legitimate; the
 * one link past it is not. Walk it, and stop at the boundary.
 */
const scopeHas = (obj: unknown, key: string): boolean => {
  let o: any = obj
  while (o != null && o !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(o, key)) return true
    o = Object.getPrototypeOf(o)
  }
  return false
}

/**
 * Capability-boundary membrane.
 *
 * Every value a capability (`fetch`, `store`, `llm`, `agent`, `code`, …) hands
 * back is host-authored data crossing into guest state. Without a membrane the
 * guest receives the *live host reference*: it can then invoke methods on it
 * (see `methodCall`), read prototype chains, or mutate an object the host still
 * holds — a sandbox escape and a mutation-aliasing hazard. The value model
 * inside the VM is JSON data plus `Date`, so the correct crossing is a deep copy of
 * *that data only*.
 *
 * `membraneValue` is the single choke point (with `egressValue`, `ingressValue` and
 * run-argument admission as its callers). In ONE budgeted, cycle-safe pass it reads every
 * value once from an own data descriptor and BUILDS the copy from exactly that read, so
 * what was checked is what is forwarded (rc.2 round 39: `structuredClone` copied internal
 * slots the walk never saw). It refuses anything JSON cannot express ('shape') and stops at
 * the budget ('limit') before building past it, so a hostile or broken capability cannot
 * OOM the VM with a giant payload. The copy has fresh identity, so the guest can neither
 * reach the host object nor mutate a shared one.
 *
 * Primitives carry no reference and need no copy — fast path, zero allocation.
 * Only `effects: 'io'` atoms are membraned (pure atoms operate on data already
 * inside the VM); the budget is `ctx.membraneMaxBytes ?? MEMBRANE_MAX_BYTES`.
 */
const MEMBRANE_MAX_BYTES = 4 * 1024 * 1024 // 4MB — generous for data, cheap to reject a runaway
/**
 * How many nested containers a value may have at every door: a capability's input and return,
 * the run's arguments, result and trace (the `maxDepth` run option; owner, 2026-12-08). It was
 * 10,000, past what hosts can serialize: on Node 22 `JSON.stringify` overflows at about 6,844
 * levels and `structuredClone` at about 2,889, so a deeper result passed the VM and crashed the
 * host (0.14.5 re-review 8, M-C). Real JSON rarely nests past ~100.
 */
export const DEFAULT_MAX_DEPTH = 2000

export type MembraneResult =
  | {
      ok: true
      value: unknown
      bytes?: number
      /**
       * Characters of the strings this crossing COPIED that are slow to copy (`slowToCopy`):
       * counted only where strings are copied (`unshare`, values coming in), and billed by the
       * inbound door on top of the bytes.
       */
      slowChars?: number
      /** Bytes the engine keeps for number-like names, beside `bytes` (`indexTableBytes`). */
      tables?: number
    }
  | {
      ok: false
      reason: string
      /**
       * Bytes the walk read before it refused: REQUIRED, so a refusal path that does not report its
       * work does not compile. The outbound membrane bills exactly this (cumulative review 7).
       */
      walked: number
      /**
       * WHY it refused, as a type rather than a message (round 31 parsed the message). The
       * criterion is one question: COULD PLAIN JSON HAVE DONE THIS?
       * - `'limit'`: yes. Too large, too deep, or so deep the clone overflowed the stack. Inbound,
       *   that is the WORLD's doing (a server, a model): a catchable failure.
       * - `'shape'`: no. A function, symbol, bigint, accessor, class instance or exotic Map/Set,
       *   which JSON cannot express. Inbound, that is the HOST's contract broken: the run ends.
       * REQUIRED, like `walked` (Tonio, 2026-10-04; cumulative reviews 10 and 11: round 36 sent
       * depth to the host's side, and 20KB of nested JSON from a server halted any agent).
       */
      kind: 'limit' | 'shape'
    }

/**
 * `membraneValue` with the refusal naming WHO handed the value over — the party to go and
 * fix. Every reason is phrased for a capability return, so run arguments said "capability
 * return contains …" and pointed the host at the wrong code. A wrapper rather than a
 * parameter threaded through the walk, so the walk stays one function the membrane
 * invariant test can read whole.
 */
export function membraneValueFrom(
  subject: string,
  value: unknown,
  maxBytes: number,
  admit?: (bytes: number, tables: number) => void,
  maxDepth = DEFAULT_MAX_DEPTH,
  unshare = false,
  hasRoom?: HasRoom
): MembraneResult {
  const r = membraneValue(value, maxBytes, admit, maxDepth, unshare, hasRoom)
  return r.ok
    ? r
    : {
        ok: false,
        reason: r.reason.replace(/capability return/g, subject),
        walked: r.walked,
        kind: r.kind,
      }
}

/** Is it time to look at the run's clock? Asked at every step, and for every element a loop tests. */
function clockDue(ctx: RuntimeContext): boolean {
  const clock = ctx.clock
  return (
    clock !== undefined &&
    ((++clock.steps & (CLOCK_EVERY_STEPS - 1)) === 0 ||
      // (an unmetered run's fuel is Infinity: NaN compares false, and steps decide)
      (clock.fuelMark !== undefined &&
        clock.fuelMark - ctx.fuel.current >= CLOCK_EVERY_FUEL))
  )
}

/** Looks at the clock, and lets the host run when a slice is over. False when the run must stop. */
async function atClock(ctx: RuntimeContext, op: string): Promise<boolean> {
  const clock = ctx.clock!
  if (clock.fuelMark !== undefined) clock.fuelMark = ctx.fuel.current
  const now = performance.now()
  if (now >= clock.deadline) {
    clock.expire()
    ctx.error = new AgentError('Execution aborted', op)
    return false
  }
  if (now >= clock.sliceEnd) {
    await yieldToHost()
    clock.sliceEnd = performance.now() + CLOCK_SLICE_MS
    if (ctx.halt.error) {
      ctx.error = ctx.halt.error
      return false
    }
    if (ctx.signal?.aborted) {
      ctx.error = new AgentError('Execution aborted', op)
      return false
    }
  }
  return true
}

/**
 * Whether the heap has room for this much: the tables the engine keeps for number-like names
 * (`indexTableBytes`), those copied so far and the next object's, asked before it is copied. They are memory,
 * and no part of the value: counted in `maxBytes`, a thousand rows of `{ 200: 12, 404: 3 }`, 43 KB of JSON,
 * were refused by the default 4 MB (the last review of 0.14.16).
 */
type HasRoom = (tables: number) => boolean

/**
 * What a value is once it has crossed: a copy, or why there is none. See `walkAndCopy`.
 *
 * What a refusal says was walked counts the tables of the objects copied before it, whatever refused it: only
 * one kind of refusal said so, and a program could have a host's rows copied over and over for almost nothing.
 */
export function membraneValue(
  value: unknown,
  maxBytes: number,
  admit?: (bytes: number, tables: number) => void,
  maxDepth = DEFAULT_MAX_DEPTH,
  unshare = false,
  hasRoom: HasRoom = () => true
): MembraneResult {
  const made: TablePart = { tables: 0 }
  const r = walkAndCopy(
    value,
    maxBytes,
    admit,
    maxDepth,
    unshare,
    hasRoom,
    made
  )
  if (r.ok) return r
  const { reason, kind } = r
  return {
    ok: false,
    reason,
    kind,
    walked: r.walked + made.tables * TABLE_FUEL,
  }
}

function walkAndCopy(
  value: unknown,
  maxBytes: number,
  /**
   * Called with the size of the copy once it is built, so a caller can charge for it (the outbound
   * membrane passes `allocate`). The copy is built INSIDE `maxBytes`, which the outbound caller
   * derives from the fuel the run can pay, so what it allocates is bounded by what it can pay.
   * It may throw, and the copy is then garbage.
   */
  admit: ((bytes: number, tables: number) => void) | undefined,
  /** At most this many nested containers (the `maxDepth` run option). */
  maxDepth: number,
  /** Copy each string so it shares no storage with a longer host string (`unshareString`): set for
   * values coming IN, which guest state will hold (re-review 10, M1). */
  unshare: boolean,
  hasRoom: HasRoom,
  /** the tables of what is copied so far */
  made: TablePart
): MembraneResult {
  // Fast path: primitives are pure data with no reachable reference.
  if (value === null || value === undefined) return { ok: true, value }
  const t = typeof value
  if (t === 'boolean' || t === 'number') return { ok: true, value }
  if (t === 'string') {
    // the same refusal and bill as the same string nested in a value
    if ((value as string).length * 2 > maxBytes)
      return overBudget(maxBytes, (value as string).length * 2)
    const copy = unshare ? unshareString(value as string) : value
    return {
      ok: true,
      value: copy,
      bytes: (value as string).length * 2,
      slowChars:
        unshare && slowToCopy(copy as string) ? (copy as string).length : 0,
    }
  }
  if (t === 'function' || t === 'symbol' || t === 'bigint') {
    return {
      ok: false,
      kind: 'shape',
      walked: 0,
      reason: `a ${t} cannot cross the capability boundary into guest state`,
    }
  }

  // Objects/arrays: one iterative, cycle-safe pass that CHECKS and COPIES together. Every value is
  // read once, from an own data descriptor, and the copy is built from exactly that read: what is
  // checked is what is forwarded, by construction (Tonio, 2026-10-04; cumulative review 13: the walk
  // checked the SURFACE while `structuredClone` copied the internal SLOTS, so a shadowed `buffer`, a
  // swapped prototype or a small view over a large buffer was checked as one thing and forwarded as
  // another). Shared references and cycles are preserved through `copies`, as `structuredClone`
  // preserved them; a repeat costs one slot.
  let bytes = 0
  let slowChars = 0
  const copies = new WeakMap<object, unknown>()
  const root: { value?: unknown } = Object.create(null)
  // No copy is ever written through `[[Set]]` on an object with a prototype, so no inherited
  // setter runs and no read-only inherited property refuses a write (round 40 assigned onto
  // `{}`/`[]` copies and did both: cumulative review 15). ARRAY copies are built with a null
  // prototype, written by index, and given `Array.prototype` when the walk completes (this list);
  // OBJECT copies are built on their real prototype and written only with `defineProperty`
  // (`putSlot`), which keeps them in V8's fast mode (cumulative review 17).
  const prototypes: Array<[object, object]> = []
  const stack: Slot[] = [{ v: value, depth: 0, parent: root, key: 'value' }]
  // where a value's copy goes: its parent copy, under its key (no closure per value: review 14)
  const put = (slot: Slot, c: unknown) => putSlot(slot.parent, slot.key, c)
  // a primitive as the copy holds it: a string that may be cut from a longer one is copied, and
  // the COPY is tested for what it took (see `unsharePieces`)
  const taken = (x: unknown): unknown => {
    if (!unshare || typeof x !== 'string') return x
    const copy = unshareString(x)
    if (slowToCopy(copy)) slowChars += copy.length
    return copy
  }
  try {
    while (stack.length) {
      const slot = stack.pop()!
      const { v, depth } = slot
      // a primitive: the one cost table (`inlineCost`), shared with the inline writes
      const cost = inlineCost(v)
      if (cost >= 0) {
        bytes += cost
        if (bytes > maxBytes) return overBudget(maxBytes, bytes)
        put(slot, taken(v))
        continue
      }
      const vt = typeof v
      if (vt !== 'object') {
        // function, symbol, bigint: JSON cannot express them
        return {
          ok: false,
          kind: 'shape',
          walked: bytes,
          reason: `capability return contains a ${vt}, which cannot cross into guest state`,
        }
      }
      // at most maxDepth nested containers (the root is depth 0), as JsonMeasure counts them at
      // the exits (re-review 8, M-C: this admitted one more level than the measure)
      if (depth >= maxDepth) {
        return {
          ok: false,
          kind: 'limit', // JSON nests: '['.repeat(10050) is 10KB of valid JSON
          walked: bytes,
          reason: 'the value exceeds the membrane depth limit',
        }
      }
      // A cycle or shared reference: the SLOT costs a pointer, as in the heap model, and the copy
      // shares its target as the original did.
      if (copies.has(v)) {
        bytes += 8
        if (bytes > maxBytes) return overBudget(maxBytes, bytes)
        if (constructorHazard(slot.key, copies.get(v)))
          return {
            ok: false,
            kind: 'limit',
            walked: bytes,
            reason: `capability return contains an object with ${CONSTRUCTOR_HAZARD}`,
          }
        put(slot, copies.get(v))
        continue
      }
      bytes += 16
      if (bytes > maxBytes) return overBudget(maxBytes, bytes)
      // ONE admission step for every object, before any branch builds anything: the prototype is
      // read once, and only an EXACT array, an exact Date or a plain object is admitted. Each
      // branch used to apply its own rule, and the array branch applied none, so an Array subclass
      // (a deny getter on its prototype) was THINNED to a plain array, not refused: the M-2 class
      // (cumulative review 18).
      const admitted = admitKind(v)
      if (admitted.kind === 'refused')
        return {
          ok: false,
          kind: 'shape',
          walked: bytes,
          reason: admitted.reason,
        }
      if (admitted.kind === 'array') {
        const own = readArrayData(
          v,
          bytes,
          maxBytes,
          stack,
          depth,
          copies,
          prototypes,
          taken
        )
        if (!own.ok) return own
        bytes = own.bytes
        if (constructorHazard(slot.key, own.copy))
          return {
            ok: false,
            kind: 'limit',
            walked: bytes,
            reason: `capability return contains an object with ${CONSTRUCTOR_HAZARD}`,
          }
        put(slot, own.copy)
        continue
      }
      if (admitted.kind === 'date') {
        bytes += 32
        if (bytes > maxBytes) return overBudget(maxBytes, bytes)
        const copy = new MembraneDate(admitted.time)
        copies.set(v, copy)
        put(slot, copy)
        continue
      }
      const proto = admitted.proto
      const own = readOwnData(v, bytes, maxBytes)
      if (!own.ok) return own
      // An own `__proto__` key is valid JSON (JSON.parse makes one), and a host that merges the
      // value naively (`Object.assign({}, v)`) has its target's prototype replaced. No guest object
      // may hold one (`setGuestKey`), so none crosses either way (#4099). JSON can express it, so
      // inbound it is the world's doing: 'limit', catchable. Outbound, every refusal ends the run.
      for (const [key] of own.entries) {
        const hazard = mergeHazard(key)
        if (hazard)
          return {
            ok: false,
            kind: 'limit',
            walked: bytes,
            reason: `capability return contains an object with ${hazard}`,
          }
      }
      bytes += own.bytes
      if (bytes > maxBytes) return overBudget(maxBytes, bytes)
      // before the copy is made: a host's list of small objects may take far more than its text
      if (own.tables && !hasRoom((made.tables += own.tables)))
        return {
          ok: false,
          kind: 'limit',
          walked: bytes,
          reason:
            'capability return has objects whose number-like keys take more memory than maxHeapBytes has room for; { id, value } takes far less than { [id]: value }',
        }
      // An object copy is built on its REAL prototype and written with `defineProperty` (an own
      // data property: no inherited setter runs, a read-only inherited property does not
      // refuse it). Building it on a null prototype and switching later left V8 copies in
      // dictionary mode, slow for every host that reads them (cumulative review 17, M2). Arrays
      // keep the null-prototype build: their elements are written by index.
      const copy: Record<string, unknown> =
        proto === null ? Object.create(null) : {}
      copies.set(v, copy)
      // Primitives are charged and written now, in source order; an object-valued key gets a
      // placeholder now (keeping its position) and its copy when it pops. Queued children are
      // pushed in REVERSE, so they pop in source order.
      const queued: Slot[] = []
      for (const [key, child] of own.entries) {
        const cost = inlineCost(child)
        if (cost >= 0) {
          bytes += cost
          if (bytes > maxBytes) return overBudget(maxBytes, bytes)
          putSlot(copy, key, taken(child))
        } else {
          putSlot(copy, key, undefined)
          queued.push({ v: child, depth: depth + 1, parent: copy, key })
        }
      }
      for (let q = queued.length - 1; q >= 0; q--) stack.push(queued[q])
      // the copy now holds every own key (an object child as a placeholder): ask IT
      if (constructorHazard(slot.key, copy))
        return {
          ok: false,
          kind: 'limit',
          walked: bytes,
          reason: `capability return contains an object with ${CONSTRUCTOR_HAZARD}`,
        }
      put(slot, copy)
    }
  } catch (e) {
    // Host code ran during the walk and threw (a Proxy trap): the walk cannot vouch for this
    // value, and JSON cannot make a walk throw, so it is the HOST's ('shape'), billed for what
    // was walked (cumulative review 12).
    return {
      ok: false,
      kind: 'shape',
      walked: bytes,
      reason: `capability return could not be read as data: ${reduceThrown(e)}`,
    }
  }
  admit?.(bytes, made.tables)
  for (const [copy, proto] of prototypes) Object.setPrototypeOf(copy, proto)
  return { ok: true, value: root.value, bytes, slowChars, tables: made.tables }
}

/**
 * The cost of a primitive copied inline (it is its own copy), or -1 for a value the walk must
 * queue: an object, or a kind the pop refuses (function, symbol, bigint), so that refusal keeps
 * one definition.
 */
function inlineCost(x: unknown): number {
  if (x === null || x === undefined) return 8
  const t = typeof x
  if (t === 'number' || t === 'boolean') return 8
  if (t === 'string') return (x as string).length * 2 + 8
  return -1
}

/**
 * The UTF-16 bytes `JSON.stringify` writes for a string: its quotes, and an escape for `"`, `\`,
 * each control character (two characters for \b \t \n \f \r, six for the rest) and each lone
 * surrogate (six). One scan; `JsonMeasure.stringBytes` decides when it may be skipped.
 */
function jsonStringBytes(str: string): number {
  let n = str.length + 2
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c === 0x22 || c === 0x5c) n += 1
    else if (c < 0x20)
      n += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 1 : 5
    else if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && i + 1 < str.length) {
        const d = str.charCodeAt(i + 1)
        if (d >= 0xdc00 && d <= 0xdfff) {
          i++ // a well-formed pair is written as it is
          continue
        }
      }
      n += 5 // a lone surrogate: \uXXXX
    }
  }
  return n * 2
}

/** Omitted from an object by JSON (no key, no comma). */
const jsonOmitted = (x: unknown) =>
  x === undefined || typeof x === 'function' || typeof x === 'symbol'

/**
 * A leaf's UTF-16 bytes as `JSON.stringify` writes it in an array slot, or -1 for a container to
 * walk. A number by its printed length (NaN and the infinities as `null`), a Date as its ISO string
 * (an invalid one as `null`), `undefined` and anything JSON cannot express as `null`.
 */
function jsonLeafBytes(x: unknown): number {
  if (x === null || x === undefined) return 8
  switch (typeof x) {
    case 'string':
      return jsonStringBytes(x)
    case 'number':
      return Number.isFinite(x) ? 2 * String(x).length : 8
    case 'boolean':
      return x ? 8 : 10
    case 'object':
      if (Object.prototype.toString.call(x) === '[object Date]')
        // as toJSON writes it: an ISO string (27 characters with quotes, more for an extended
        // year such as +275760-09-13), or null for an invalid date (re-review 7, n1)
        return Number.isFinite(Date.prototype.getTime.call(x))
          ? 2 * (Date.prototype.toISOString.call(x).length + 2)
          : 8
      return -1
    default:
      return 8
  }
}

/** What `JsonMeasure.measure` returns for a value holding a reference back to an enclosing object. */
export const JSON_CYCLE = -1
/** What `JsonMeasure.measure` returns for a value nesting deeper than its `maxDepth`. */
export const JSON_TOO_DEEP = -2

/**
 * The size of values about to leave the VM, exactly as `JSON.stringify` writes them (UTF-16 bytes,
 * two per character), in ONE memoized linear pass (owner, 2026-12-07, after six re-reviews):
 *   - each distinct object is sized once and its size reused wherever it appears, so a shared
 *     reference (`d = [d, d]`, k levels) costs k sizings and reports its 2^k expansion as a number;
 *   - a reference back to an object on the current path is a CYCLE (`JSON_CYCLE`): JSON cannot
 *     express it, and the doors refuse it, so nothing is ever re-walked; nesting past
 *     `maxDepth` (DEFAULT_MAX_DEPTH) is `JSON_TOO_DEEP` (a host's serializer overflows there);
 *   - `distinct` is the bytes of each distinct object's own content (braces, commas, keys, leaves;
 *     a child object counted where it is sized), so `expanded - distinct` is exactly what sharing
 *     ADDS, which the doors bill and bound;
 *   - EVERY byte of own content goes through `add`, which adds it to `distinct` at once (open
 *     frames included) and checks the limit: work is bounded by the limit across the WHOLE pass.
 *     Twice a rewrite checked one frame's subtotal instead, and the work became depth x limit
 *     (re-reviews 4 and 7, B1); there is now no way to add a byte without the check;
 *   - arrays are walked by index (re-review 5, M-C); a string is refused before it is scanned
 *     when its length alone passes the limit; a long string repeated is recognised by identity in
 *     O(1) (re-review 7, M1), never cached by content past V8's hashing length (re-review 6, V2).
 * One instance may measure several values (the trace's events): objects they share are counted
 * once in `distinct`. After an aborted measure (a cycle, too deep, past the limit) the instance is
 * spent: callers stop there.
 * @internal
 */
export class JsonMeasure {
  distinct = 0
  /** Objects sized (each once). */
  objects = 0
  /** Characters scanned in strings: work, for tests. */
  scanned = 0
  private sizes = new Map<object, number>()
  /** Each sized object's height (1 for one holding no object), so a shared subtree reached again
   * deeper down is checked against the depth bound without being walked (re-review 8, M-C). */
  private heights = new Map<object, number>()
  private strings = new Map<string, number>()
  private lastLong = new Map<number, [string, number]>()
  constructor(
    private distinctLimit = Infinity,
    private maxDepth = DEFAULT_MAX_DEPTH
  ) {}

  /**
   * What sharing adds to the keys JSON leaves out. Nothing is printed for one, so no size here
   * counts it, and whoever prints the object still looks at it, once for every path.
   */
  get idleExcess(): number {
    return this.idleExpanded - this.idleHere
  }
  private idle = new Map<object, number>()
  private idleHere = 0
  private idleExpanded = 0

  /** Count bytes of own content, and say whether the pass is now past its limit. */
  private add(bytes: number): boolean {
    this.distinct += bytes
    return this.distinct > this.distinctLimit
  }

  /** A string's JSON bytes, refused (Infinity) before scanning when its length alone passes. */
  private stringBytes(str: string): number {
    if (this.distinct + 2 * str.length > this.distinctLimit) return Infinity
    // digits need no escape, and are never a key of a native Map (guest-key-map.ts)
    if (isNumberText(str)) return 2 * (str.length + 2)
    if (str.length <= V8_HASHED_LENGTH) {
      const hit = this.strings.get(str)
      if (hit !== undefined) return hit
      this.scanned += str.length
      const bytes = jsonStringBytes(str)
      this.strings.set(str, bytes)
      return bytes
    }
    // a long string: the last one of this length, by identity (=== is O(1) for the same string)
    const last = this.lastLong.get(str.length)
    if (last && last[0] === str) return last[1]
    this.scanned += str.length
    const bytes = jsonStringBytes(str)
    this.lastLong.set(str.length, [str, bytes])
    return bytes
  }

  /** A leaf's bytes in an array slot, or -1 for a container (see jsonLeafBytes). */
  private leafBytes(x: unknown): number {
    return typeof x === 'string' ? this.stringBytes(x) : jsonLeafBytes(x)
  }

  /** The expanded JSON bytes of `value`; JSON_CYCLE, JSON_TOO_DEEP, or Infinity past the limit. */
  measure(value: unknown): number {
    const top = this.leafBytes(value)
    if (top >= 0) return top === Infinity || this.add(top) ? Infinity : top
    const known = this.sizes.get(value as object)
    if (known !== undefined) {
      if (this.heights.get(value as object)! > this.maxDepth)
        return JSON_TOO_DEEP
      this.idleExpanded += this.idle.get(value as object) ?? 0
      return known
    }
    type Frame = {
      v: any
      arr: boolean
      keys: string[] | undefined
      len: number
      i: number
      count: number
      own: number
      kids: number
      /** what looking at its omitted keys comes to, its children's included (`idleExcess`) */
      idle: number
      /** the tallest child object's height */
      h: number
    }
    const onPath = new Set<object>()
    const open = (v: any): Frame => {
      onPath.add(v)
      const arr = IS_ARRAY(v)
      const keys = arr ? undefined : Object.keys(v)
      return {
        v,
        arr,
        keys,
        len: arr ? (v as unknown[]).length : keys!.length,
        i: 0,
        count: 0,
        own: 0,
        kids: 0,
        idle: 0,
        h: 0,
      }
    }
    const stack: Frame[] = [open(value)]
    if (this.add(4)) return Infinity
    stack[0].own = 4
    for (;;) {
      const f = stack[stack.length - 1]
      if (f.i < f.len) {
        const at = f.i++
        let x: unknown
        let bytes = 0
        if (f.arr) x = f.v[at]
        else {
          const k = f.keys![at]
          x = f.v[k]
          if (jsonOmitted(x)) {
            f.idle += OMITTED_KEY_BYTES
            this.idleHere += OMITTED_KEY_BYTES
            continue
          }
          const kb = this.stringBytes(k)
          if (kb === Infinity) return Infinity
          bytes += kb + 2
        }
        if (f.count++ > 0) bytes += 2
        const c = this.leafBytes(x)
        if (c === Infinity) return Infinity
        let child: Frame | undefined
        if (c >= 0) bytes += c
        else {
          const size = this.sizes.get(x as object)
          if (size !== undefined) {
            // reached again at this depth: its own height decides (stack.length frames are open)
            const h = this.heights.get(x as object)!
            if (stack.length + h > this.maxDepth) return JSON_TOO_DEEP
            f.kids += size
            f.idle += this.idle.get(x as object) ?? 0
            if (h > f.h) f.h = h
          } else if (onPath.has(x as object)) return JSON_CYCLE
          else if (stack.length >= this.maxDepth) return JSON_TOO_DEEP
          else child = open(x)
        }
        f.own += bytes
        if (this.add(bytes)) return Infinity
        if (child) {
          stack.push(child)
          child.own = 4
          if (this.add(4)) return Infinity
        }
        continue
      }
      stack.pop()
      onPath.delete(f.v)
      const size = f.own + f.kids
      this.sizes.set(f.v, size)
      this.heights.set(f.v, f.h + 1)
      if (f.idle > 0) this.idle.set(f.v, f.idle)
      this.objects++
      const parent = stack[stack.length - 1]
      if (!parent) {
        this.idleExpanded += f.idle
        return size
      }
      parent.kids += size
      parent.idle += f.idle
      if (f.h + 1 > parent.h) parent.h = f.h + 1
    }
  }
}

/** A look at a key JSON leaves out (`idleExcess`), in bytes: about what printing two characters takes. */
const OMITTED_KEY_BYTES = 4

/** The expanded JSON bytes of one value (JSON_CYCLE for a cycle): a convenience over JsonMeasure. */
export function expandedBytes(value: unknown): number {
  return new JsonMeasure().measure(value)
}

/** Bytes: V8's longest string is ~536M UTF-16 characters, so a host can stringify nothing longer. */
export const HOST_STRING_CAP = 1_000_000_000

/** What sharing may add to a value leaving the VM without being paid for (see the doors). */
export const DOOR_FREE_EXCESS = 64 * 1024

/** A queued value, and where its copy goes: `parent[key]` on a copy the membrane built. */
type Slot = { v: any; depth: number; parent: object; key: string | number }

/**
 * Writes a copy into its slot, as an own DATA property, never through `[[Set]]`. An array copy is
 * built with a null prototype until the walk completes, so assigning an index there is safe; an
 * object copy has its real prototype, so its keys are DEFINED (no inherited setter runs, a
 * read-only inherited property does not refuse it, and `__proto__` is just a key).
 */
function putSlot(parent: object, key: string | number, c: unknown): void {
  if (IS_ARRAY(parent)) (parent as any)[key] = c
  else
    DEFINE_PROPERTY(parent, key, {
      value: c,
      writable: true,
      enumerable: true,
      configurable: true,
    })
}

/**
 * The intrinsic Date, its prototype and its `getTime`, captured at load and used ONLY: a host
 * replacing `globalThis.Date` (or `Date.prototype.getTime`) cannot change what the membrane
 * recognises or builds. Round 41 captured the constructor but read the live prototype, so a
 * swapped global refused real Dates and let a fake through (cumulative review 17, M1).
 */
const MembraneDate = globalThis.Date
const DATE_PROTOTYPE = MembraneDate.prototype
const DATE_GET_TIME = MembraneDate.prototype.getTime

/** Built-ins JSON cannot express, with how to convert them (the refusal says so). */
const BUILTIN_ADVICE = new Map<unknown, [string, string]>([
  [Map.prototype, ['Map', 'use an object, or an array of [key, value] pairs']],
  [Set.prototype, ['Set', 'use an array']],
  [
    ArrayBuffer.prototype,
    ['ArrayBuffer', 'use an array of numbers, or base64 text'],
  ],
  [DataView.prototype, ['DataView', 'use an array of numbers']],
  [RegExp.prototype, ['RegExp', 'pass its source text and flags as strings']],
  [Error.prototype, ['Error', 'pass { name, message }']],
  ...[
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
  ].map(
    (C) =>
      [C.prototype, [C.name, 'use Array.from(it)']] as [
        unknown,
        [string, string]
      ]
  ),
  // OPTIONAL in browsers: undefined unless the page is cross-origin isolated (COOP/COEP). Read at
  // module scope unguarded, it made the VM fail to LOAD in an ordinary page (cumulative review
  // 15). `module-globals.test.ts` loads the source and the bundles with it deleted.
  ...(typeof SharedArrayBuffer === 'undefined'
    ? []
    : [
        [
          SharedArrayBuffer.prototype,
          ['SharedArrayBuffer', 'use an array of numbers'],
        ] as [unknown, [string, string]],
      ]),
])

/** A Date's time by BRAND (the intrinsic getter on the internal slot), else undefined. */
function dateTime(v: object): number | undefined {
  try {
    return DATE_GET_TIME.call(v)
  } catch {
    return undefined
  }
}

/** Captured at load, like the other intrinsics the membrane asks. */
const OBJECT_TO_STRING = Object.prototype.toString

/**
 * What kind of object the membrane admits, decided ONCE per object, before any branch builds:
 * - an array by BRAND (`Array.isArray`) whose prototype is `Array.prototype`, `Object.prototype` or
 *   null, copied with `Array.prototype`; an array is never admitted as plain (review 19, F1);
 * - a `Date` by BRAND (the captured intrinsic `getTime`) whose prototype is exactly the captured
 *   `Date.prototype`, with no own properties (a subclass or extra fields would be thinned);
 * - a plain object: `Object.prototype` or a null prototype.
 * Everything else is refused, naming what it is: a class instance (subclasses of Array and Date
 * included), a built-in JSON cannot express, a lying Proxy, an object from another realm.
 * (A built-in DISGUISED behind a plain prototype is read as the plain object it presents: Tonio,
 * 2026-10-04.)
 */
function admitKind(
  v: object
):
  | { kind: 'array' }
  | { kind: 'date'; time: number }
  | { kind: 'plain'; proto: object | null }
  | { kind: 'refused'; reason: string } {
  const proto = Object.getPrototypeOf(v)
  // An ARRAY (by brand) is decided first, and is never admitted as plain: round 44 checked arrays
  // only against `Array.prototype`, so a real array whose prototype was swapped to null or
  // `Object.prototype` fell through to `plain`, lost its `length`, and a `length > 0` deny check
  // failed open (cumulative review 19, F1). With an intrinsic or plain prototype it is copied as
  // an array (nothing on such a prototype is lost); a subclass or another realm's array is refused.
  // Deciding arrays first also spares them the throwing Date probe below (review 19, E1).
  if (IS_ARRAY(v)) {
    if (
      proto === ARRAY_PROTOTYPE ||
      proto === OBJECT_PROTOTYPE ||
      proto === null
    )
      return { kind: 'array' }
  } else {
    // The Date probe THROWS for anything that is not a Date, and a caught exception costs
    // microseconds on V8 (it captures a stack, and more of one the deeper the walk is): an
    // object nested 1,600 deep, logged, ran at 3,400 µs per fuel on Node, and 300 such calls
    // held the thread 3.5 s on a thousand fuel (found by `hostile-pace.test.ts`, 0.14.7). So a
    // plain object, which is nearly every object that crosses, is first asked a question that
    // cannot throw: `Object.prototype.toString` answers `[object Date]` for a Date by its
    // internal slot, whatever its prototype. Only an own `Symbol.toStringTag` could change
    // that answer (and could be a getter, which is never run), so an object with one takes the
    // throwing probe as before. The verdicts are unchanged (`membrane-halt.test.ts` has the
    // rows: a swapped Date, an own tag, a Proxy whose trap lies or throws).
    // Asked inside a try: on a Proxy the question runs its `getOwnPropertyDescriptor` and `get`
    // traps (the walk that follows runs the first anyway), and a trap that throws must not
    // become a new refusal. Whatever goes wrong here, the throwing probe decides, as before.
    if (proto === OBJECT_PROTOTYPE || proto === null) {
      let plainByTag: boolean
      try {
        plainByTag =
          Object.getOwnPropertyDescriptor(v, Symbol.toStringTag) ===
            undefined && OBJECT_TO_STRING.call(v) !== '[object Date]'
      } catch {
        plainByTag = false
      }
      if (plainByTag) return { kind: 'plain', proto }
    }
    const time = dateTime(v)
    if (time !== undefined)
      return proto === DATE_PROTOTYPE && Reflect.ownKeys(v).length === 0
        ? { kind: 'date', time }
        : {
            kind: 'refused',
            reason:
              'capability return contains a Date subclass or a Date with its own properties; only an exact Date crosses',
          }
    if (proto === OBJECT_PROTOTYPE || proto === null)
      return { kind: 'plain', proto }
  }
  const builtin = BUILTIN_ADVICE.get(proto)
  if (builtin)
    return {
      kind: 'refused',
      reason: `capability return contains a ${builtin[0]}; only plain data (and Date) crosses, and JSON cannot express a ${builtin[0]}: ${builtin[1]}`,
    }
  let name = 'an unnamed class'
  try {
    const ctorDesc =
      proto && Object.getOwnPropertyDescriptor(proto, 'constructor')
    const ctor = ctorDesc && 'value' in ctorDesc ? ctorDesc.value : undefined
    const nameDesc =
      typeof ctor === 'function'
        ? Object.getOwnPropertyDescriptor(ctor, 'name')
        : undefined
    if (nameDesc && typeof nameDesc.value === 'string' && nameDesc.value)
      name = nameDesc.value.slice(0, 100)
  } catch {
    // a Proxy prototype whose traps throw: keep the generic name
  }
  return {
    kind: 'refused',
    reason: `capability return contains an instance of ${name}${
      IS_ARRAY(v) ? ' (an Array subclass, or an array from another realm)' : ''
    }; only plain data (and Date) crosses, and a class instance's prototype getters and private fields would silently read as undefined — convert it to a plain object first`,
  }
}

/**
 * Intrinsics captured at load: the prototypes the membrane admits against, `Array.isArray`, and
 * `Object.defineProperty` (with `Date`'s, above). Replacing those globals cannot change what the
 * membrane admits or how it writes a copy (cumulative review 19, S1).
 *
 * The THREAT MODEL BOUNDARY, stated rather than implied (review 20): the reflective functions the
 * walk reads through (`Object.getPrototypeOf`, `Object.getOwnPropertyDescriptor`, `Object.keys`,
 * `Reflect.ownKeys`, `Object.setPrototypeOf`, `Object.create`) are used live. A host that replaces
 * THOSE already controls its own process, and the membrane does not defend a host against itself.
 * What it defends against is data: capability returns, run arguments and guest values.
 */
const ARRAY_PROTOTYPE = Array.prototype
const OBJECT_PROTOTYPE = Object.prototype
const IS_ARRAY = Array.isArray
const DEFINE_PROPERTY = Object.defineProperty

function overBudget(
  maxBytes: number,
  walked: number
): {
  ok: false
  reason: string
  walked: number
  kind: 'limit'
} {
  return {
    ok: false,
    kind: 'limit',
    // the bytes actually tallied when it stopped: one definition of `walked` on every path
    walked,
    reason: `the value exceeds the ${maxBytes}-byte membrane budget`,
  }
}

/**
 * An array's own data, read against the running budget and abandoned the moment it blows, and
 * COPIED from what was read: elements and holes by index, plus any non-index own property (as
 * `structuredClone` kept them), each queued with the slot its copy goes into.
 *
 * Two scans, because the two failure modes want opposite strategies:
 *
 * 1. **By index, up to `v.length`.** A dense array is refused after roughly `remaining / 8`
 *    elements; nothing is materialised, so a 2,000,000-element payload against a small budget
 *    stops almost immediately.
 * 2. **`Object.keys` for the rest**, reached only when the index scan finished inside the budget.
 *    That is the sparse case, and it is where `Object.keys` is CHEAP: a length-1e9 array holding
 *    three values yields three keys. Without the `probeCap` handoff, scanning such an array by
 *    index would be a billion iterations: the naive fix for the dense DoS is a new sparse one.
 *
 * Read DESCRIPTORS, never `v[i]`: an indexed accessor is host code. A hole costs 8 (a slot) and
 * stays a hole in the copy.
 */
/**
 * Why a key and its value would poison a host's naive merge, or undefined: an own `__proto__`
 * key replaces the target's prototype (#4099), and `constructor` holding an object with its own
 * `prototype` reaches `Object.prototype` through `target.constructor.prototype` (0.14.4 security
 * review L6). The array branch checked neither (L4: an array's own `__proto__` crossed). A
 * `constructor` that is data (`"constructor": "Ferrari"`) crosses as before.
 */
/** @internal */
export function mergeHazard(key: string): string | undefined {
  return key === '__proto__'
    ? `an own '__proto__' key, which would replace the prototype of anything it is merged into`
    : undefined
}

/** @internal */
export const CONSTRUCTOR_HAZARD = `a 'constructor' holding a 'prototype', which a naive merge follows to Object.prototype`

/**
 * Whether a value reached under the key `constructor` holds an own `prototype`. Asked of the
 * walk's own COPY, never the host value: a second read of a host Proxy can answer differently
 * from the read the copy was built from (0.14.5 pre-release review, nit).
 * @internal
 */
export function constructorHazard(
  key: string | number,
  copy: unknown
): boolean {
  return (
    key === 'constructor' &&
    copy !== null &&
    typeof copy === 'object' &&
    Object.prototype.hasOwnProperty.call(copy, 'prototype')
  )
}

/** Arrays with keys that are not indexes, which the heap walk must look for: a match's, or a host's. */
const NAMED_ARRAYS = new WeakSet<object>()

function readArrayData(
  v: unknown[],
  startBytes: number,
  maxBytes: number,
  stack: Slot[],
  depth: number,
  copies: WeakMap<object, unknown>,
  prototypes: Array<[object, object]>,
  /** A primitive as the copy holds it (see `membraneValue`). */
  taken: (x: unknown) => unknown
):
  | { ok: true; bytes: number; copy: unknown[] }
  | { ok: false; reason: string; walked: number; kind: 'limit' | 'shape' } {
  let bytes = startBytes
  /** Values queued for the walk. Each will cost at least 8: the early-bail lower bound. */
  let pushed = 0
  /** Own index properties actually found; `len - this` is the number of HOLES. */
  let indexCount = 0
  // `length` from its own data DESCRIPTOR, validated: an ordinary read runs a Proxy `get` trap,
  // and `new Array(x)` with a non-number x makes `[x]`, so a lying `length` put an unwalked live
  // host object into the copy (cumulative review 17, B1). No host-derived value reaches a
  // constructor.
  const lengthDesc = Object.getOwnPropertyDescriptor(v, 'length')
  const len: unknown =
    lengthDesc && 'value' in lengthDesc ? lengthDesc.value : undefined
  if (
    typeof len !== 'number' ||
    !Number.isInteger(len) ||
    len < 0 ||
    len > 4294967295
  )
    return {
      ok: false,
      kind: 'shape',
      walked: startBytes,
      reason:
        'capability return has an array whose length is not a valid array length',
    }
  // Every slot takes 8 bytes, a gap's too, so a length can be over by itself. Found by reading the
  // slots, `new Array(1e9)` was billed for all of them, and a catchable refusal ended the run.
  // Billed as a full list is, which is read until it is over.
  if (startBytes + len * 8 > maxBytes) return overBudget(maxBytes, maxBytes + 8)
  // built with a null prototype (see `membraneValue`): its index writes cannot reach an inherited
  // setter on Array.prototype
  const copy: unknown[] = Object.setPrototypeOf([], null)
  copy.length = len
  prototypes.push([copy, ARRAY_PROTOTYPE])
  copies.set(v, copy)
  const probeCap = Math.max(1024, Math.floor((maxBytes - startBytes) / 8) * 4)
  const scanned = Math.min(len, probeCap)
  // Collected here and pushed REVERSED at the end, so they pop in source order: non-index own
  // properties keep their order in the copy (review 14).
  const queued: Slot[] = []
  const queue = (value: unknown, key: string | number) =>
    queued.push({ v: value, depth: depth + 1, parent: copy, key })

  let i = 0
  for (; i < scanned; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i)
    if (!d) continue // a hole: it stays a hole, and carries nothing
    if (d.get || d.set) {
      return {
        ok: false,
        kind: 'shape',
        walked: bytes + pushed * 8,
        reason: `capability return has an accessor at index ${i}; the boundary takes plain data only, because reading an accessor would execute host code`,
      }
    }
    indexCount++
    // A primitive is charged and written now: queueing every element made a 400k-number array
    // ~500× slower than structuredClone (review 14). Only objects (and kinds the pop refuses)
    // are queued.
    const cost = inlineCost(d.value)
    if (cost >= 0) {
      bytes += cost
      if (bytes + pushed * 8 > maxBytes)
        return overBudget(maxBytes, bytes + pushed * 8)
      copy[i] = taken(d.value)
      continue
    }
    queue(d.value, i)
    pushed++
    if (bytes + pushed * 8 > maxBytes)
      return overBudget(maxBytes, bytes + pushed * 8)
  }

  for (const k of Object.keys(v)) {
    const asIndex = isArrayIndex(k) ? Number(k) : -1
    if (asIndex >= 0 && asIndex < i) continue // already handled above
    // A genuine array has no index at or past its length; a Proxy can report one, which grew the
    // copy to length 2^32-1 with a negative hole bill (cumulative review 18, C1).
    if (asIndex >= len)
      return {
        ok: false,
        kind: 'shape',
        walked: bytes + pushed * 8,
        reason: `capability return has an array reporting index ${k} past its length ${len}`,
      }
    const d = Object.getOwnPropertyDescriptor(v, k)
    if (d && (d.get || d.set)) {
      return {
        ok: false,
        kind: 'shape',
        walked: bytes + pushed * 8,
        reason: `capability return has an accessor ${
          asIndex >= 0 ? `at index ${k}` : `property '${k}'`
        }; the boundary takes plain data only, because reading an accessor would execute host code`,
      }
    }
    if (asIndex < 0) {
      bytes += k.length * 2 + 8
      NAMED_ARRAYS.add(copy)
    } else indexCount++
    const value = d ? d.value : undefined
    const hazard = asIndex < 0 ? mergeHazard(k) : undefined
    if (hazard)
      return {
        ok: false,
        kind: 'limit',
        walked: bytes + pushed * 8,
        reason: `capability return contains an array with ${hazard}`,
      }
    const cost = inlineCost(value)
    if (cost >= 0) {
      bytes += cost
      if (bytes + pushed * 8 > maxBytes)
        return overBudget(maxBytes, bytes + pushed * 8)
      putSlot(copy, asIndex >= 0 ? asIndex : k, taken(value))
      continue
    }
    // a placeholder now, so the key keeps its source position when the queued copy lands
    if (asIndex < 0) putSlot(copy, k, undefined)
    queue(value, asIndex >= 0 ? asIndex : k)
    pushed++
    if (bytes + pushed * 8 > maxBytes)
      return overBudget(maxBytes, bytes + pushed * 8)
  }

  const holes = len - indexCount
  if (holes > 0) {
    bytes += holes * 8
    if (bytes > maxBytes) return overBudget(maxBytes, bytes)
  }

  for (let q = queued.length - 1; q >= 0; q--) stack.push(queued[q])
  return { ok: true, bytes, copy }
}

/** `"0"`..`"4294967294"` in canonical form: the keys an array treats as indices. */
function isArrayIndex(k: string): boolean {
  const n = Number(k)
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === k
}

/**
 * A plain object's own data, read from DESCRIPTORS (`v[k]` would run a getter: host code the
 * membrane exists to keep out). An accessor is refused rather than evaluated. Keys are billed by
 * name; values when the walk pops them.
 *
 * `Object.keys` is the one step that cannot stop early: its work is billed if the walk refuses
 * (each key at least 8), so a refusal of a 300k-key object reports what enumerating it cost
 * (cumulative review 8). The walk's own reads stop at the budget, per key.
 */
function readOwnData(
  v: object,
  startBytes: number,
  maxBytes: number
):
  | {
      ok: true
      entries: Array<[string, unknown]>
      bytes: number
      tables: number
    }
  | { ok: false; reason: string; walked: number; kind: 'limit' | 'shape' } {
  const entries: Array<[string, unknown]> = []
  let bytes = 0
  const keys = Object.keys(v)
  const enumerated = keys.length * 8
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(v, k)
    if (d && (d.get || d.set)) {
      return {
        ok: false,
        kind: 'shape',
        walked: startBytes + Math.max(bytes, enumerated),
        reason: `capability return has an accessor property '${k}'; the boundary takes plain data only, because reading an accessor would execute host code`,
      }
    }
    bytes += k.length * 2 + 8
    // Stop at the budget per key (each costs at least 8) instead of reading every descriptor of
    // a huge object first. Only the KEY bytes are counted here, so what is accepted is unchanged.
    if (startBytes + bytes > maxBytes)
      return overBudget(maxBytes, startBytes + Math.max(bytes, enumerated))
    entries.push([k, d ? d.value : undefined])
  }
  return { ok: true, entries, bytes, tables: indexKeysBytes(keys) }
}

/**
 * Guest text quoted in a message, bounded (lens 6, text from untrusted input): a message built
 * from it whole copied it, uncharged, and a guest that caught the error could have it built
 * again on every iteration of a loop for almost no fuel. Names, keys, URLs and methods all
 * reach messages; this is the one way they are quoted.
 */
export function quoted(x: unknown): string {
  // A primitive only: String() of an object is the expansion this exists to prevent (an array
  // prints every element, recursively, and a shared one per path; 0.14.5 pre-release review B1).
  if (x !== null && (typeof x === 'object' || typeof x === 'function'))
    return Array.isArray(x)
      ? '<an array>'
      : typeof x === 'function'
      ? '<a function>'
      : '<an object>'
  const t = typeof x === 'string' ? x : String(x)
  return t.length > 80 ? `${t.slice(0, 80)}… (${t.length} characters)` : t
}

/**
 * A name an AST supplies (an op, a variable, a key, a callee, a method): a string, or it is
 * refused. Used as a property key, anything else is converted (an array `['__proto__']` became
 * `'__proto__'` past every guard; a shared-reference array was expanded per path to build its
 * string), and interpolated into a message, the same (0.14.4 security review). The message
 * names the type only, never the value.
 */
function astName(x: unknown, what: string): string {
  if (typeof x !== 'string')
    throw new AgentError(
      `${what} must be a string, got ${
        x === null ? 'null' : Array.isArray(x) ? 'an array' : typeof x
      }`,
      'expr'
    )
  return x
}

/**
 * Throws if the property name is forbidden for security reasons, or is not a string.
 */
function assertSafeProperty(prop: string): void {
  astName(prop, 'A name or key')
  if (FORBIDDEN_PROPERTIES.has(prop)) {
    throw new Error(`Security Error: Access to '${prop}' is forbidden`)
  }
}

/**
 * SSRF Protection: Block requests to private/internal addresses.
 * Only applies to default fetch; custom capabilities handle their own validation.
 */
const BLOCKED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  'metadata.google.internal',
  // cloud metadata by short name (GCE resolves `metadata`; AWS `instance-data`)
  'metadata',
  'instance-data',
])

/**
 * True if a dotted-decimal IPv4 host is loopback, private, link-local, or
 * "this host" — the SSRF-sensitive ranges. WHATWG URL already normalizes IPv4
 * shorthand and decimal/hex forms (`127.1`, `2130706433` → `127.0.0.1`) before
 * we see the host, so matching the canonical dotted form is sufficient.
 */
function isBlockedIPv4(host: string): boolean {
  // an address, not a name that starts like one (`10.example.com`)
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false
  return (
    /^127\./.test(host) || // loopback 127.0.0.0/8 (incl. 127.0.0.2, not just .1)
    /^10\./.test(host) || // private 10.0.0.0/8
    /^192\.168\./.test(host) || // private 192.168.0.0/16
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || // private 172.16.0.0/12
    /^169\.254\./.test(host) || // link-local 169.254.0.0/16 (incl. cloud metadata)
    /^0\./.test(host) || // "this host" 0.0.0.0/8
    // 0.14.5 (0.14.4 security review L7):
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || // CGNAT 100.64.0.0/10 (Alibaba metadata 100.100.100.200)
    /^192\.0\.0\./.test(host) || // IETF protocol assignments 192.0.0.0/24 (OCI 192.0.0.192)
    /^198\.1[89]\./.test(host) || // benchmarking 198.18.0.0/15
    /^(22[4-9]|2[3-5]\d)\./.test(host) // multicast, reserved and broadcast, 224.0.0.0 and up
  )
}

/**
 * An IPv6 address (brackets stripped) as its eight 16-bit groups, or null. One reader for every
 * range below: the prefix regexes it replaced read `2002:7f00::1` as having no IPv4 in it,
 * because `::` had swallowed the zero group (0.14.5 pre-release review), so 6to4 and NAT64
 * addresses of private networks were let through.
 */
function ipv6Groups(host: string): number[] | null {
  let h = host
  // an embedded dotted IPv4 (the URL parser serialises it as hex, but accept it)
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (dotted) {
    const b = dotted.slice(2).map(Number)
    if (b.some((x) => x > 255)) return null
    h = `${dotted[1]}${((b[0] << 8) | b[1]).toString(16)}:${(
      (b[2] << 8) |
      b[3]
    ).toString(16)}`
  }
  const halves = h.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const gap = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : gap < 1) return null
  const groups = [
    ...head,
    ...new Array<string>(halves.length === 2 ? gap : 0).fill('0'),
    ...tail,
  ]
  const out = groups.map((g) =>
    /^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN
  )
  return out.some(Number.isNaN) ? null : out
}

/** The IPv4 address two IPv6 groups carry, dotted. */
const ipv4Of = (hi: number, lo: number) =>
  `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`

/**
 * True if an IPv6 host (brackets already stripped, lowercased) is loopback, unspecified,
 * unique-local, link-local, site-local, multicast, or carries an IPv4 address that is blocked:
 * IPv4-mapped `::ffff:0:0/96`, IPv4-translated `::ffff:0:0:0/96`, IPv4-compatible `::/96`, ISATAP
 * (`0:5efe:` and the address, under any prefix), NAT64 `64:ff9b::/96` (its local-use 64:ff9b:1::/48
 * is the network's own, so blocked), 6to4 `2002::/16` (its IPv4 is groups 1 and 2), and Teredo
 * 2001:0::/32 (an obfuscated IPv4 and a relay: blocked). An address it cannot read is blocked.
 */
function isBlockedIPv6(host: string): boolean {
  const g = ipv6Groups(host)
  if (!g) return true
  const zero = (from: number, to: number) =>
    g.slice(from, to).every((x) => x === 0)
  if (zero(0, 7) && g[7] <= 1) return true // :: and ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true // unique-local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true // site-local fec0::/10 (old, still routed inside)
  if ((g[0] & 0xff00) === 0xff00) return true // multicast ff00::/8
  if (zero(0, 5) && (g[5] === 0xffff || g[5] === 0))
    return isBlockedIPv4(ipv4Of(g[6], g[7])) // mapped and compatible
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0)
    return isBlockedIPv4(ipv4Of(g[6], g[7])) // translated (RFC 2765)
  if ((g[4] & 0xfdff) === 0 && g[5] === 0x5efe)
    return isBlockedIPv4(ipv4Of(g[6], g[7])) // ISATAP (RFC 5214)
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (zero(2, 6)) return isBlockedIPv4(ipv4Of(g[6], g[7])) // NAT64 64:ff9b::/96
    if (g[2] === 1) return true // local-use NAT64 64:ff9b:1::/48
  }
  if (g[0] === 0x2002) return isBlockedIPv4(ipv4Of(g[1], g[2])) // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true // Teredo 2001:0::/32
  return false
}

/**
 * Is this URL's destination this host, its private network, or a cloud metadata service? By
 * NAME and LITERAL ADDRESS only: a public name that RESOLVES to a private address (a DNS record a
 * guest controls, or rebinding) is not seen here, because the default fetch does not resolve
 * names first. A host that must keep agents off its network gives `fetch` an allowlist
 * (`allowedDomains`) or a capability that resolves and checks the address it connects to.
 */
export function isBlockedUrl(urlString: string): boolean {
  // An overlong URL is refused before the parser sees it (see URL_MAX).
  if (typeof urlString !== 'string' || urlString.length > URL_MAX) return true
  let url: URL
  try {
    url = new URL(urlString)
  } catch {
    return true
  }
  return blockedDestination(url)
}

/**
 * The longest URL the VM hands to a URL parser.
 *
 * `new URL` is the host's code, and it is not linear: it runs the hostname through IDNA
 * (mapping, Unicode normalization, Punycode), and a hostname of combining marks out of order,
 * or of distinct CJK characters, takes time in the SQUARE of its length. 0.14.7's first fix
 * removed a slow pattern of the VM's own from this path and left the parser: a hostname of
 * 80,000 marks still took 3 s on 30 fuel, in a VM with no fetch configured at all (re-review
 * R2-B2). What the parser costs is not the VM's to model, so its input is bounded instead:
 * nothing longer than this reaches it, and each parse of a guest's string is charged the worst
 * measured for its length (`urlParseSteps`). At the limit the worst parse found is 5.2 ms on
 * Bun and 4.4 ms on Node, over every code point in the hostname in five arrangements and 30
 * structural shapes (2026-12-13); `string-natives.test.ts` holds the rows.
 */
export const URL_MAX = 2048

/**
 * Units charged per character SQUARED for one parse of a guest's URL: the worst found is 1.25
 * ns per character squared on Bun (Tibetan vowel signs after a run of accents) and 1.06 on
 * Node (distinct CJK), and a unit is paid for at 10 ns.
 */
export const URL_PARSE_UNITS_PER_CHAR_SQUARED = 0.25

/** What one parse of a guest's URL of this length is charged, in the regex meter's steps. */
export function urlParseSteps(length: number): number {
  return (
    Math.ceil(length * length * URL_PARSE_UNITS_PER_CHAR_SQUARED + length * 8) *
    stringMethods.SCAN_STEPS_PER_CHAR
  )
}

/** Charges this run for parsing a guest's URL of a given length. */
export function urlMeter(ctx: RuntimeContext, op: string) {
  const charge = regexFuel(ctx, op)
  return (length: number): void => charge(urlParseSteps(length))
}

/** `isBlockedUrl` for a URL already parsed (one parse per request: see URL_MAX). */
function blockedDestination(url: URL): boolean {
  try {
    // Block non-http(s) protocols
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return true
    }

    // Trailing dots are the same host (a fully qualified name): WHATWG URL keeps them, so
    // `localhost.` and `metadata.google.internal.` matched neither the set nor the suffixes
    // (0.14.0 final review).
    //
    // Stripped with a loop, not `/\.+$/`: that pattern retries from every dot when the run does
    // not end the string, so a hostname of 80,000 dots and a letter took 2.3 s, on 30 fuel, in
    // a VM with no fetch configured at all (found by `string-natives.test.ts`, 0.14.7).
    let host = url.hostname.toLowerCase()
    let end = host.length
    while (end > 0 && host.charCodeAt(end - 1) === 46) end--
    host = host.slice(0, end)

    // No name left (`http://./`): nothing says where it goes
    if (host === '') return true

    // Block known dangerous hosts
    if (BLOCKED_HOSTS.has(host)) return true

    // Block internal suffixes, and every name under `localhost` (RFC 6761: loopback)
    if (
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      host.endsWith('.localhost')
    )
      return true

    // IPv6 literals arrive bracketed (e.g. "[fe80::1]"); strip for range checks.
    if (host.startsWith('[') && host.endsWith(']')) {
      return isBlockedIPv6(host.slice(1, -1))
    }

    // Block loopback / private / link-local IPv4 ranges
    return isBlockedIPv4(host)
  } catch {
    return true // Invalid URL = blocked
  }
}

// --- Helpers ---

/**
 * Creates a child scope for the context.
 * Uses prototype inheritance so reads fall through to parent, but writes stay local.
 */
/**
 * Each scope's STATE object → that scope's heap ledger. `varAssign` writes to the scope that
 * owns a binding, which may be an ancestor; the bytes must be charged to THAT scope's ledger,
 * or a child scope's `releaseScope` would free budget the ancestor still holds (or the
 * ancestor would hold bytes no ledger records). Weak, so a discarded scope costs nothing.
 */
const STATE_LEDGERS = new WeakMap<object, Map<string, HeapEntry>>()
function ledgerFor(
  state: object,
  ledger: Map<string, HeapEntry>
): Map<string, HeapEntry> {
  if (!STATE_LEDGERS.has(state)) STATE_LEDGERS.set(state, ledger)
  return STATE_LEDGERS.get(state)!
}

export function createChildScope(ctx: RuntimeContext): RuntimeContext {
  const child: RuntimeContext = {
    ...ctx,
    state: newScopeState(ctx, ctx.state),
    // A scope runs STEPS, and steps resolve their values. Inherited from an atom's
    // `inputsResolvedContext`, this made every nested expression come back unevaluated.
    inputsResolved: false,
    // Its own allocation frame, released with the scope: an expression evaluated DIRECTLY in
    // it (a `filter`/`find` condition, per item) is garbage when the scope ends — charged to
    // the enclosing step's frame, it accumulated over the whole loop.
    allocFrame: { bytes: 0 },
    depth: (ctx.depth ?? 0) + 1,
  }
  SCOPE_FRAMES.set(child, child.allocFrame!)
  // `heapBytes` is a NUMBER, so the spread copies it by value while `heapPerKey` (a Map)
  // is shared by reference. The two then drift: a child binding a key updates the shared
  // ledger but only its own copy of the total, and when the parent later rebinds that key
  // it subtracts a size it never added — driving the running total negative and silently
  // buying back budget. Sharing the accounting object keeps the two halves together.
  child.heapAccount = ctx.heapAccount

  // The ledger, by contrast, must NOT be shared: a scope accounts what it owns. See the
  // `heapPerKey` doc — sharing it made shadowing a name a way to free its budget.
  child.heapPerKey = new NameMap()
  ledgerFor(child.state, child.heapPerKey)

  // `error` is the one field that must be shared BY REFERENCE, and the spread made it a
  // detached slot on every child. Nothing copied it back, so an error raised inside ANY
  // child scope simply vanished and the run reported success: verified for the heap
  // ceiling, for `Unknown Atom`, and for the `__proto__` security guard, all of which
  // surface correctly at top level and were silently dropped inside `map`/`scope`.
  //
  // Fixed here rather than at the eight call sites on purpose. A per-site `if
  // (scopedCtx.error) ctx.error = scopedCtx.error` is the shape this codebase has already
  // been bitten by four times ("fixed in X, twin kept the bug" — the membrane, the vision
  // probe, `varsLet`, the literal scanners); the ninth scope-creating atom would be
  // written without it. An accessor cannot be forgotten. `tryCatch` deliberately clears
  // `ctx.error`, and runs in the SAME scope, so it is unaffected.
  // Forwarded to the context that OWNS the error, not to the parent: every chain ends there, and
  // forwarding parent to parent made each read walk the nesting, O(depth) per step (80% of self
  // time at 8 KB of nesting, 0.6 ms per fuel; 0.14.4 security review M12).
  const owner = errorOwner(ctx)
  ERROR_OWNER.set(child, owner)
  Object.defineProperty(child, 'error', {
    get: () => owner.error,
    set: (e: AgentError | undefined) => {
      owner.error = e
    },
    enumerable: true,
    configurable: true,
  })
  return child
}

/**
 * The context whose `error` slot a derived context forwards to (a child scope's, or an atom's
 * resolved-inputs context's). Each forwards straight to it, so a read is O(1) at any depth.
 * Keyed by context: an entry dies with it.
 */
const ERROR_OWNER = new WeakMap<RuntimeContext, RuntimeContext>()
function errorOwner(ctx: RuntimeContext): RuntimeContext {
  return ERROR_OWNER.get(ctx) ?? ctx
}

/**
 * Give back the heap budget a discarded scope was holding.
 *
 * The counterpart to the per-scope ledger, and load-bearing in the OPPOSITE direction: a
 * scope whose entries are never released leaks accounting, so a `map` over a few thousand
 * items would trip a ceiling it is nowhere near. That failure is fail-closed (a spurious
 * error, not a bypass), which is precisely why it needs a test rather than trust — a cap
 * that quietly enforces something nobody asked for is still a broken cap.
 *
 * Every `createChildScope` must be paired with this in a `finally`, which
 * `src/vm/state-writes.test.ts` mechanises rather than leaving to memory.
 */
export function releaseScope(child: RuntimeContext): void {
  // Nothing is refunded (see `chargeHeap`): the scope's values may still be reachable from
  // elsewhere, and a refund for bytes still live was a hole straight through the ceiling (rc.2
  // third re-review B1: ~40MB under 1MB). What a release does is stop the scope being a ROOT,
  // so the next true measurement no longer counts it.
  child.heapRoots.delete(child.state)
  for (const root of OWNED_ROOTS.get(child) ?? []) child.heapRoots.delete(root)
  // Its in-flight allocations are over (see `allocFrame` in createChildScope) — the frame it
  // OWNS only. A hand-built context (callLocal, agentRun) inherits its step's frame by spread,
  // and releasing THAT released a still-running step's in-flight bytes.
  const frame = SCOPE_FRAMES.get(child)
  if (frame) {
    child.heapAccount.transient -= frame.bytes
    frame.bytes = 0
  }
  child.heapPerKey.clear()
}

/** The allocation frame each `createChildScope` scope owns (released by `releaseScope`). */
const SCOPE_FRAMES = new WeakMap<RuntimeContext, { bytes: number }>()

/** Roots a hand-built context registered beyond its state (its memo cache, its args). */
const OWNED_ROOTS = new WeakMap<RuntimeContext, object[]>()

/**
 * A new scope state, registered as a heap root. THE way a scope state is made:
 * `heap-roots.test.ts` fails on a `state:` built any other way, because a root the true
 * measurement cannot see is memory the ceiling cannot see.
 */
export function newScopeState(
  ctx: { heapRoots: Set<object> },
  proto?: object
): Record<string, any> {
  const state = proto ? Object.create(proto) : {}
  ctx.heapRoots.add(state)
  SCOPE_STATES.add(state)
  return state
}

/** Every scope state, so the true measurement knows which roots hold names (`scopeNameBytes`). */
const SCOPE_STATES = new WeakSet<object>()

/**
 * What a bound NAME holds beyond the slot and text the walk counts for any property: its place in
 * the scope's object, its entry in the ledger and, for a constant, its entry in the scope's set of
 * them. Whatever the value is, a number included: the walk counts nothing for a number, since "its
 * slot was charged by the container", and a scope charged none. Measured, in scopes of 1,000 to
 * 20,000: 110 to 200 bytes a name in Node and 120 to 340 in Bun, a constant the dearer. One price
 * for both, over the dearest.
 */
const SCOPE_NAME_BYTES = 320
const scopeNameBytes = (name: string): number =>
  SCOPE_NAME_BYTES + memberIndexBytes(name)

/** A property as the heap walk counts it: a slot, and its name's text. */
const propertyBytes = (name: string, slot = SLOT_BYTES): number =>
  slot + name.length * 2

/** A copy of an object's own keys, as the heap walk would count it. O(keys). */
function ownKeysBytes(o: object): number {
  const keys = Object.keys(o)
  const slot = slotBytesOf(keys.length)
  let bytes = objectBytes(keys.length) + indexKeysBytes(keys)
  for (const k of keys) bytes += propertyBytes(k, slot)
  return bytes
}

/**
 * Make a container an atom holds in a JS LOCAL — while guest steps run — a heap root for that
 * long; returns the release. The true measurement (`reconcileHeap`) sees only registered roots,
 * and resets the estimate to what it saw, so an unregistered holder is memory that measurement
 * forgets: `map`'s results array accumulated ~94–196MB under a 1MB cap, the estimate lowered past
 * it on every reconcile (rc.2 fourth re-review B1). Call it in a `try` whose `finally` releases.
 */
function holdRoot(ctx: RuntimeContext, ...holders: unknown[]): VoidFunction {
  // ONE list per hold is the root, not each value: the roots are a set, so with the values in it
  // an inner loop over the same array took it out while the outer loop still held it.
  ctx.heapRoots.add(holders)
  return () => {
    ctx.heapRoots.delete(holders)
  }
}

/**
 * Something the run keeps until it ends (its default store, its warnings, its trace: roots
 * registered by vm.run) grew by `bytes`: charged to the estimate like a bind, refused past the
 * ceiling (0.14.4 security review M7). `pending` is what no root holds yet, or [] where one does, and
 * `bytes` must have it too: naming it only lets a measurement find it.
 */
function holdForRun(
  ctx: RuntimeContext,
  bytes: number,
  op: string,

  pending: unknown[],
  /** Of `bytes`, what is not made yet, so that no measurement can see it (see `chargeHeap`). */
  unmade = 0
): void {
  if (!chargeHeap(ctx, bytes, op, pending, unmade))
    throw ctx.error ?? new AgentError('Heap limit exceeded', op)
}

/** An entry the run's default store keeps: its key, its value and its place. */
function holdStoreEntry(
  ctx: RuntimeContext,
  key: unknown,
  value: unknown,
  op: string
): void {
  holdMessage(
    ctx,
    value,
    op,
    ENTRY_BYTES + (typeof key === 'string' ? textBytes(key) : SLOT_BYTES)
  )
}

/**
 * A value the store, the trace or the warnings keep, and its place in them. Counted with the value, bound
 * to a name or not: a traced `console.log(text)` counted its event alone, and the trace held every text.
 */
function holdMessage(
  ctx: RuntimeContext,
  value: unknown,
  op: string,
  place: number,
  /** Of its bytes, what the running step has in flight. */
  inFlight = 0
): void {
  if (!chargeInsertion(ctx, [value], op, place, inFlight))
    throw ctx.error ?? new AgentError('Heap limit exceeded', op)
}

/**
 * What a step takes while it runs, in flight until it ends: its suspended functions, their promises and its
 * scope. A nested block or call is two steps, and takes 6 to 9 KB on Node and 3.4 to 7 on Bun, measured; a
 * program can nest thousands.
 */
const STEP_BYTES = 3072

/** A trace event's own size, beyond the values it references: ten names, three numbers, its step's. */
const TRACE_EVENT_BYTES = 512

/** Per trace, each step's own fields as its events show them. */
const TRACE_INPUTS = new WeakMap<object, WeakMap<object, object>>()

/**
 * The `input` of a step's trace events: ONE copy per step object, shared by all of them and
 * charged before it is made. A copy per event was charged nothing, and a looped step with many
 * fields held many times the ceiling. (The host is handed its own copies when the run ends.)
 */
function traceInputOf(ctx: RuntimeContext, step: object): object {
  let inputs = TRACE_INPUTS.get(ctx.trace!)
  if (!inputs) TRACE_INPUTS.set(ctx.trace!, (inputs = new WeakMap()))
  const known = inputs.get(step)
  if (known) return known
  const bytes = ownKeysBytes(step)
  holdForRun(ctx, bytes, 'trace', [], bytes)
  const input = copyOwn({}, step, NOT_INPUTS)
  inputs.set(step, input)
  return input
}

/**
 * The names as they are before a traced step, to say after it which changed. In flight while the
 * step runs, so a step that runs others holds its own beside theirs. Its memory is charged, and no
 * fuel: a run costs the same traced or not. Refused, it is the run's error, and there is no copy.
 */
function stateCopyOf(ctx: RuntimeContext): Record<string, any> | null {
  const bytes = ownKeysBytes(ctx.state)
  try {
    reserve(ctx, bytes, 'trace')
  } catch (e) {
    ctx.error = e as AgentError
    return null
  }
  return copyOwn({}, ctx.state)
}

/**
 * Of each scope a traced step runs in: when each name was last given something else than the text it had
 * (`setStateVar`). Two equal texts are one value to JavaScript and two to the engine, so comparing them can't tell
 * whether a scope still has the one it had. (Objects are compared by which they are.)
 */
const REPLACED = new WeakMap<object, NameMap<number>>()

/**
 * A traced step's copy of its scope's names, while it runs. What a measurement counts of it is the values the
 * scope has let go of since: the others are counted where they are, a text at each place it is found, and the
 * copy's own room is in flight (`stateCopyOf`).
 */
class Before {
  private readonly began: number
  private readonly replaced: NameMap<number>
  constructor(
    ctx: RuntimeContext,
    private readonly names: Record<string, unknown>,
    private readonly scope: Record<string, unknown> = ctx.state
  ) {
    this.began = ctx.heapAccount.replaced ?? 0
    let replaced = REPLACED.get(scope)
    if (!replaced) REPLACED.set(scope, (replaced = new NameMap()))
    this.replaced = replaced
  }
  gone(): unknown[] {
    return Object.keys(this.names)
      .filter((name) => {
        const was = this.names[name]
        const is = this.scope[name]
        return typeof was === 'string' && typeof is === 'string'
          ? (this.replaced.get(name) ?? 0) > this.began
          : !Object.is(was, is)
      })
      .map((name) => this.names[name])
  }
  get size(): number {
    return Object.keys(this.names).length
  }
}

/**
 * The copy of its input that a host's atom was handed, as it was: the values the VM put there, however many more
 * the atom adds. It's the atom's own object, and one that wrote a function on it (`input.log = …`) and ran steps
 * failed at the next measurement, as if its program held the function.
 */
class Handed {
  readonly values: unknown[]
  constructor(input: unknown) {
    this.values =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? valuesOf(input)
        : [input]
  }
}

/** Everything a measurement walks, what of it a host's atom may have added to, and how many names it looked at. */
function rootsOf(
  ctx: RuntimeContext
): [roots: unknown[], handed: unknown[], looked: number] {
  const roots: unknown[] = []
  const handed: unknown[] = []
  let looked = 0
  for (const root of ctx.heapRoots) {
    if (!HOLDINGS.has(root)) {
      roots.push(root)
      continue
    }
    for (const held of root as unknown[])
      if (held instanceof Before) {
        looked += held.size
        roots.push(held.gone())
      } else if (held instanceof Handed) handed.push(held.values)
      else roots.push(held)
  }
  return [roots, handed, looked]
}
/** The lists that are some step's `holding`. */
const HOLDINGS = new WeakSet<object>()

/**
 * `next` is what the step now running on `ctx` keeps. The list whose place it takes is a root from here on, unless
 * its step is over. So a list is where the next step to begin finds it, or a root: steps that a host's atom runs at
 * once on one context take each other's place in any order, and one that only waited, and then ran steps, had its
 * input in neither.
 */
function nowHolding(ctx: RuntimeContext, next: unknown[] | undefined): void {
  const was = ctx.holding
  if (was && was !== next && HOLDINGS.has(was)) ctx.heapRoots.add(was)
  ctx.holding = next
}

/** Put `held` with what a step keeps until it ends: `mine`, its own list, made when there is a first thing for it. */
function hold(
  ctx: RuntimeContext,
  mine: unknown[] | undefined,
  ...held: unknown[]
): unknown[] {
  if (!mine) HOLDINGS.add((mine = []))
  mine.push(...held)
  nowHolding(ctx, mine)
  return mine
}

/** The step that has it is over: whoever still has the list, by running at the same time, has nothing with it. */
function letGoOf(ctx: RuntimeContext, mine: unknown[] | undefined): void {
  if (!mine) return
  ctx.heapRoots.delete(mine)
  HOLDINGS.delete(mine)
  mine.length = 0
}

/** The nearest frame around a step that is still in use: that of a step which ran at the same time may be over. */
function frameInUse(frame: AllocFrame | undefined): AllocFrame | undefined {
  while (frame?.over) frame = frame.outer
  return frame
}

/** A loop's results array grew by one slot: an insertion into a root (I2). */
function chargeResultSlot(ctx: RuntimeContext, op: string): void {
  if (!chargeHeap(ctx, SLOT_BYTES, op, [])) throw ctx.error ?? new Error(op)
}

/** A value the VM is about to keep that the program may never have given a name, which is what charges one. */
function chargeUnbound(
  ctx: RuntimeContext,
  value: unknown,
  op: string,
  place = 0
): void {
  const known =
    typeof value === 'object' &&
    value !== null &&
    ctx.heapAccount.measured?.has(value)
  const ok =
    known || value === undefined || value === null
      ? place === 0 || chargeHeap(ctx, place, op, [value])
      : typeof value === 'number'
      ? chargeHeap(ctx, place + numberBytes(value), op, [value])
      : chargeInsertion(ctx, [value], op, place)
  if (!ok) throw ctx.error ?? new AgentError('Heap limit exceeded', op)
  // in the estimate now, so the same one is not walked again (a stored program, run many times)
  if (typeof value === 'object' && value !== null)
    (ctx.heapAccount.measured ??= new WeakSet()).add(value)
}

/** Register further roots owned by `child` (released with it). */
function ownRoots(child: RuntimeContext, ...roots: unknown[]): void {
  const owned = OWNED_ROOTS.get(child) ?? []
  // the list is the root, as in `holdRoot`: two sub-agents may be given the same value
  child.heapRoots.add(roots)
  owned.push(roots)
  OWNED_ROOTS.set(child, owned)
}

/**
 * Computes a shallow diff between two objects, returning the changes.
 */
function diffObjects(
  before: Record<string, any>,
  after: Record<string, any>
): Record<string, any> {
  const diff: Record<string, any> = {}
  // no Set of the names: V8 looks some up slowly in one (guest-key-map.ts), and not in an object
  const added = Object.keys(after).filter(
    (k) => !Object.prototype.hasOwnProperty.call(before, k)
  )

  for (const key of [...Object.keys(before), ...added]) {
    const beforeVal = before[key]
    const afterVal = after[key]

    if (!Object.is(afterVal, beforeVal)) {
      // For simplicity in tracing, we'll just show the new value.
      // A more complex diff could show { before: ..., after: ... }.
      setGuestKey(diff, key, afterVal)
    }
  }
  return diff
}

/**
 * Set `key` on an object the VM is building from GUEST keys — refusing `__proto__`.
 *
 * `obj['__proto__'] = v` does not add a property: it replaces the object's prototype. The heap
 * walk counts own properties only, so whatever hung off that prototype was never charged —
 * ~15MB held under an 8MB `maxHeapBytes` — and the guest could still read it through the
 * prototype (rc.2 review B4). Every site that builds an object from guest-chosen keys goes
 * through here: object literals, resolved values, atom inputs, and the guest `Object.assign`.
 * (`constructor`/`prototype` as KEYS are ordinary own properties — counted, and readable only
 * through the member guards — so data that uses them, e.g. model JSON, still works.)
 */
/** The one refusal for an own `__proto__` key in a guest object, wherever it would be made. */
function refuseProtoKey(): never {
  throw new Error(
    "Security Error: '__proto__' is not allowed as an object key (it would replace the object's prototype)"
  )
}

export function setGuestKey(
  obj: Record<string, any>,
  key: string,
  value: unknown
): void {
  // A string or a number: an object key was converted (`['__proto__']` became `__proto__`).
  if (typeof key !== 'string' && typeof key !== 'number')
    astName(key, 'An object key')
  if (key === '__proto__') refuseProtoKey()
  obj[key] = value
}

/** `obj[key]` if it is an OWN property, else `undefined` — never an inherited host value. */
function ownValue(obj: any, key: string): unknown {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key)
    ? obj[key]
    : undefined
}

/**
 * One field of what a HOST returned, before the reply is copied: a data property of its own. A getter is host
 * code, and is never run.
 *
 * `unread` says what it means when the field is there and isn't that: a getter, or a field of the reply's class.
 * Every reader has to say. Read as "nothing", a sub-agent's failure was taken for its success.
 */
function replyField<T>(
  reply: unknown,
  key: string,
  unread: (key: string) => T
): unknown {
  if (reply === null || typeof reply !== 'object') return undefined
  const d = Object.getOwnPropertyDescriptor(reply, key)
  if (d && 'value' in d) return d.value
  return key in reply ? unread(key) : undefined
}

/**
 * A run argument, read as guest data: an OWN property (an argument object's inherited
 * `constructor`, `toString` or `__proto__` handed the host's `Object`, its methods, and
 * `Object.prototype` itself to guest state and to capabilities — rc.2 sixteenth re-review B1),
 * forbidden keys refused, and the value checked like every other guest value.
 */
function argValue(ctx: RuntimeContext, key: string): unknown {
  assertSafeProperty(key)
  return guestValue(ownValue(ctx.args, key))
}

/**
 * Read a binding BY NAME: `'x'`, `'obj.a.b'`, `'args.k'` — v1's rule for a bare string, and the
 * rule for any atom input that IS a name (`varGet`'s `key`, `varsExport`'s `keys`) in every AST
 * version. Under v2 `resolveValue` reads a bare string as a literal, so those atoms asked for
 * variable `x` and got the string `'x'` back (rc.2 review B1). A name is a name in both formats.
 */
export function resolveName(val: string, ctx: RuntimeContext): any {
  // Special case: args.foo looks up ctx.args['foo'] directly
  // BUT only if 'args' is not a state variable (which takes precedence)
  if (val.startsWith('args.') && !('args' in ctx.state)) {
    return argValue(ctx, val.replace('args.', ''))
  }
  // Dot notation support
  if (val.includes('.')) {
    const parts = val.split('.')
    // Security: check each property name for forbidden access
    for (const part of parts) {
      if (FORBIDDEN_PROPERTIES.has(part)) {
        throw new Error(
          `Security Error: Access to '${quoted(part)}' is forbidden`
        )
      }
    }
    let current = ctx.state[parts[0]]
    // If root variable exists, try to traverse
    if (current !== undefined) {
      for (let i = 1; i < parts.length; i++) {
        current = guestMember(current, parts[i])
      }
      // a dot-path is a value read too: it must not hand out a host function
      return guestValue(current)
    }
  }
  // Simple state lookup (not an expression, just key)
  // Check if the key exists in state (even if value is undefined)
  //
  // `own`, not `in` — the THIRD site of the same defect, and the one that survived fixing
  // the other two. `ctx.state` is a plain object literal, so `'toString' in ctx.state` is
  // true and this handed the guest `Object.prototype.toString` itself. Verified after the
  // `evaluateExpr` fix: a bare `hasOwnProperty` / `valueOf` / `constructor` still came back
  // `typeof === 'function'`, because a bare identifier reaches state through HERE, not
  // through `evaluateExpr`'s `ident` case.
  //
  // Worth noting why the earlier fix looked complete: the exploitable shape
  // (`constructor('abc')`, a CALL) does route through `evaluateExpr`, so the dangerous
  // case went away and the merely-leaking case did not. Fixing what reproduces is not the
  // same as fixing the class.
  if (scopeHas(ctx.state, val)) {
    return ctx.state[val]
  }
  // Key doesn't exist in state — return the literal string.
  //
  // RECORDED, not changed. This fallback is what turned a failed lookup into data in #52:
  // the emitter handed `resolveValue` the string "data.a", the root was not in state (it
  // came from args), and the caller got back the source text they had written, silently.
  //
  // The emitter no longer produces dot-path strings, so compiled code cannot reach this.
  // But the behaviour itself cannot simply become an error, because the ambiguity is real
  // and load-bearing: a hand-built AST legitimately says `value: 'obj.prop'` (the builder
  // API, 35+ call sites), and a program just as legitimately says `value: 'not.a.path'`
  // meaning a string. Once both are `typeof val === 'string'` they are indistinguishable —
  // which is exactly why the emitter must never add to the pile.
  //
  // So: leave the semantics alone and make the near-miss VISIBLE. This is the flight
  // recorder's stated purpose — record liberally, never change behaviour — and a
  // dotted string whose root is absent from scope is the highest-value thing it can
  // report, because the alternative is a plausible wrong value nobody can trace.
  if (val.includes('.')) {
    recordVmEvent({
      source: 'vm',
      severity: 'warning',
      message:
        `'${val}' looks like a path but its root '${
          val.split('.')[0]
        }' is not in scope — ` +
        `returning it as a literal string. If you meant a value, this is silently wrong.`,
      data: { value: val, root: val.split('.')[0] },
    })
  }
  return val
}

export function resolveValue(val: any, ctx: RuntimeContext): any {
  // Inside an atom whose inputs the VM already resolved: everything is a value now.
  if (ctx.inputsResolved) return val
  if (val && typeof val === 'object' && val.$kind === 'arg') {
    // a string, checked before it is used: String() of a shared-reference array expanded it per
    // path (0.14.5 pre-release review B1; varsImport reaches here too)
    return argValue(ctx, astName(val.path, "An argument's path"))
  }
  // Expression nodes - evaluate directly
  if (val && typeof val === 'object' && val.$expr) {
    return evaluateExpr(val, ctx)
  }
  if (typeof val === 'string') {
    // v2: a bare string is ALWAYS a literal; references are explicit nodes (board #1860).
    // v1 (and the builder, which writes v1) guesses: a reference if a variable of that name
    // is in scope — `resolveName`.
    if ((ctx.astVersion ?? AST_VERSION_LEGACY) >= 2) return val
    return resolveName(val, ctx)
  }
  // An array or object in an AST's step data: a COPY, with its nested values resolved, charged
  // as it is built (copyCharge), so no run gets the AST's own (0.14.4 review B1, re-review N1)
  // and no copy is free (re-review 4, S1: a guest's DAG in agentRun's inline AST reached GBs of
  // host memory for 13 fuel through this uncharged copy). Plain by PROTOTYPE, never by reading
  // `val.constructor`, which an own `constructor` key defeated (B1). Anything else an AST holds
  // here (a Date, a class instance) is AST data: astData's rule.
  if (val && typeof val === 'object') {
    if (Array.isArray(val)) {
      copyCharge(ctx, val.length, 'resolve')
      return ownItems(val, (item) => resolveValue(item, ctx))
    }
    const proto = Object.getPrototypeOf(val)
    if (proto === Object.prototype || proto === null) {
      const keys = Object.keys(val)
      copyCharge(ctx, keys.length, 'resolve', keys)
      const result: Record<string, any> = {}
      for (const key of keys)
        setGuestKey(result, key, resolveValue(ownDataValue(val, key), ctx))
      return result
    }
    return astData(val, ctx)
  }
  return val
}

/**
 * Charge, before it is built, one container a copy of AST data makes, in the units the live-heap
 * estimate counts: the container and 8 per slot (0.14.4 re-review 4: the first charge
 * used the printers' units, which undercount nested containers and refused large literals).
 */
function copyCharge(
  ctx: RuntimeContext,
  slots: number,
  op: string,
  /** the keys, for an object */
  keys?: string[]
): void {
  const tables = keys ? indexKeysBytes(keys) : 0
  const bytes = keys
    ? objectBytes(slots) + slots * slotBytesOf(slots) + tables
    : LIST_BYTES + slots * SLOT_BYTES
  if (ctx.heapAccount) return allocate(ctx, bytes, op, tables)
  if (ctx.fuel) {
    ctx.fuel.current -= paidBytes(bytes, tables) * FUEL_PER_ALLOCATED_BYTE
    if (ctx.fuel.current <= 0) throw new AgentError('Out of Fuel', op)
  }
}

/** An own DATA property's value: an accessor is not data, and its getter is never run. */
const ownDataValue = (v: object, key: string): unknown =>
  dataOf(Object.getOwnPropertyDescriptor(v, key), key)

function dataOf(d: PropertyDescriptor | undefined, key: string | number) {
  if (d && !('value' in d))
    throw new AgentError(
      `An AST holds an accessor ('${quoted(
        String(key)
      )}'): only data can be copied`,
      'expr'
    )
  return d?.value
}

/** Lists found to hold data only, no accessor: an AST is evaluated many times, and looked at once. */
const PLAIN_LISTS = new WeakSet<object>()

/** Refuse an AST's array that holds an accessor. */
function refuseAccessors(list: unknown[]): void {
  if (PLAIN_LISTS.has(list)) return
  // (looked at each time, one long list in a loop took five times as long)
  for (let i = 0; i < list.length; i++)
    dataOf(Object.getOwnPropertyDescriptor(list, i), i)
  PLAIN_LISTS.add(list)
}

/**
 * Put what `take` makes of `list[i]` at the end of `out`. A hole stays a hole.
 *
 * Pushed, not written into a list of a set length: Node copies a list that ever had a gap with a deeper
 * recursion, and a result at the default `maxDepth` could not be cloned.
 */
function pushItem(
  out: unknown[],
  list: unknown[],
  i: number,
  take: (x: unknown) => unknown
): void {
  const x = list[i]
  if (x === undefined && !Object.hasOwn(list, i)) out.length++
  else out.push(take(x))
}

/** An AST array's elements, none of them an accessor. A hole stays a hole. */
function ownItems(list: unknown[], take: (x: unknown) => unknown): unknown[] {
  refuseAccessors(list)
  const out: unknown[] = []
  for (let i = 0; i < list.length; i++) pushItem(out, list, i, take)
  return out
}

// --- Expression Node Types ---

export type ExprNode =
  | { $expr: 'literal'; value: any }
  | { $expr: 'ident'; name: string }
  | {
      $expr: 'member'
      object: ExprNode
      // string for static `obj.foo` and literal-indexed `arr[0]`;
      // ExprNode for variable-indexed `arr[i]` (evaluated at runtime).
      property: string | ExprNode
      computed?: boolean
      optional?: boolean
    }
  | { $expr: 'binary'; op: string; left: ExprNode; right: ExprNode }
  | { $expr: 'unary'; op: string; argument: ExprNode }
  | {
      $expr: 'logical'
      op: '&&' | '||' | '??'
      left: ExprNode
      right: ExprNode
    }
  | {
      $expr: 'conditional'
      test: ExprNode
      consequent: ExprNode
      alternate: ExprNode
    }
  | { $expr: 'array'; elements: ExprNode[] }
  | { $expr: 'object'; properties: { key: string; value: ExprNode }[] }
  | { $expr: 'call'; callee: string; arguments: ExprNode[] }
  | {
      $expr: 'methodCall'
      object: ExprNode
      method: string
      arguments: ExprNode[]
      optional?: boolean
    }
  // a regex literal: the VM builds the RegExp, after its ReDoS screen
  | { $expr: 'regex'; pattern: string; flags: string }

// --- Built-in Objects (Proxy-based) ---

/**
 * Create a proxy that provides helpful error messages for unsupported methods
 */
function createBuiltinProxy(
  name: string,
  supported: Record<string, any>,
  alternatives?: Record<string, string>
): any {
  return new Proxy(supported, {
    get(target, prop: string) {
      if (prop in target) {
        return target[prop]
      }
      const alt = alternatives?.[prop]
      if (alt) {
        throw new Error(`${name}.${quoted(prop)} is not available. ${alt}`)
      }
      throw new Error(
        `${name}.${quoted(
          prop
        )} is not supported in AsyncJS. Check docs for available ${name} methods.`
      )
    },
  })
}

/**
 * How many more nodes an example may have. An object's keys are taken off it all at once, BEFORE
 * any value is read: listed level by level and counted one by one, an example that contains itself
 * held a listing of all its keys for every level it went down (0.14.10 re-review 3: a gigabyte for
 * 99 KB of arguments).
 */
interface ExampleBudget {
  left: number
}
const takeNodes = (budget: ExampleBudget, n: number): void => {
  if ((budget.left -= n) < 0)
    throw new AgentError(
      `This example is too large for a schema: more than ${GUEST_SCHEMA_MAX_NODES} nodes`,
      'expr'
    )
}

/** Is this a schema's list of types? Each entry read is paid for, every time the list is met. */
const isTypeList = (list: unknown[], pay: SchemaReader): boolean => {
  for (const t of list) {
    pay.read(1)
    if (!SCHEMA_TYPES.has(t as string)) return false
  }
  return list.length > 0
}

/**
 * Convert an example-value schema (AsyncJS style) to JSON Schema.
 * Examples:
 *   'string' or 'hello' -> { type: 'string' }
 *   0 or 42 -> { type: 'number' }
 *   true/false -> { type: 'boolean' }
 *   ['string'] -> { type: 'array', items: { type: 'string' } }
 *   { name: 'string', age: 0 } -> { type: 'object', properties: {...}, required: [...] }
 */
function convertExampleToSchema(
  example: any,
  pay: SchemaReader,
  // Nodes this conversion may still build. It recursed once per PATH, so a shared-reference
  // example (`d = { a: d, b: d }`, k levels) built 2^k nodes before any charge (0.14.4 security
  // review: +2 GB for 12 fuel); the guest schema it feeds is capped at GUEST_SCHEMA_MAX_NODES
  // anyway, so the conversion stops there. The caller has counted this one.
  budget: ExampleBudget = { left: GUEST_SCHEMA_MAX_NODES - 1 },
  depth = 0
): any {
  pay.read(1)
  // each level of an example is one of the schema it makes, which is refused past this depth
  if (depth > GUEST_SCHEMA_MAX_DEPTH)
    throw new AgentError(
      `This example is not available as a schema: nested more than ${GUEST_SCHEMA_MAX_DEPTH} deep`,
      'expr'
    )
  if (example === null) {
    return { type: 'null' }
  }

  if (example === undefined) {
    return {}
  }

  // Already a JSON Schema object: its 'type' is a type name, or an array of them (a nullable
  // field, `['string', 'null']`, was read as an EXAMPLE with a field named `type`)
  if (
    typeof example === 'object' &&
    example !== null &&
    'type' in example &&
    (typeof example.type === 'string' ||
      (Array.isArray(example.type) && isTypeList(example.type, pay)))
  ) {
    return example
  }

  // A tosijs-schema BUILDER — branded, not duck-typed (tjs-lang#58). An AJS example that has
  // a field named `schema` is an example, and reading it as a builder made that field the type.
  if (isBuilder(example)) {
    return example.schema
  }

  const type = typeof example

  if (type === 'string') {
    return { type: 'string' }
  }

  if (type === 'number') {
    return Number.isInteger(example) ? { type: 'integer' } : { type: 'number' }
  }

  if (type === 'boolean') {
    return { type: 'boolean' }
  }

  if (Array.isArray(example)) {
    if (example.length === 0) {
      return { type: 'array' }
    }
    // Use first element as item schema
    takeNodes(budget, 1)
    return {
      type: 'array',
      items: convertExampleToSchema(example[0], pay, budget, depth + 1),
    }
  }

  if (type === 'object') {
    const properties: Record<string, any> = {}
    const required: string[] = []

    const keys = Object.keys(example)
    pay.read(keys.length)
    takeNodes(budget, keys.length)
    for (const key of keys) {
      setGuestKey(
        properties,
        key,
        convertExampleToSchema(example[key], pay, budget, depth + 1)
      )
      required.push(key)
    }

    return {
      type: 'object',
      properties,
      required,
    }
  }

  // Fallback - accept anything
  return {}
}

/**
 * Built-in objects available in expressions.
 * These are Proxy objects that provide JS-like APIs mapped to safe implementations.
 */
/**
 * Guest Sets and Dates are DATA (rc.2 seventeenth re-review; Tonio, 2026-10-02). They used to be
 * live wrapper objects whose methods were host closures, and two review rounds orbited them:
 * sealed methods, exemptions in the heap walk, conversion at egress, contents silently dropped by a
 * `structuredClone`. Now:
 *
 * - a guest Set is an ARRAY of its items, recognised by the VM through `SET_INDEX` (a key held by
 *   the VM, never written on the data, so it cannot be forged and never collides with user data),
 *   which also holds its membership index;
 * - a guest Date is a FROZEN plain object of its fields, recognised through `DATE_VALUES`.
 *
 * Their methods are implemented here, by receiver kind (`SET_METHODS`, `DATE_METHODS`), like
 * Schema's. Guest state is JSON-like data by construction: JSON, the capability membrane and the
 * run result see exactly what the guest sees.
 */
// The index is a GuestKeySet: a long string is never a native key (guest-key-map.ts; 0.14.5
// re-review 7, M4)
const SET_INDEX = new WeakMap<unknown[], GuestKeySet<unknown>>()

/**
 * A member of a guest value as guest code reads it — the ONE reader for the `member` node, the v1
 * dot-path and `pick`, so a derived member (a Set's `size`, its length: a Set is an array of its
 * items) means the same on every route (rc.2 eighteenth re-review).
 */
function guestMember(obj: any, prop: string | number): unknown {
  if (prop === 'size' && isGuestSet(obj)) return obj.length
  if (prop === 'input' && MATCHES_OF_LONG_TEXT.has(obj))
    throw new AgentError(
      `a match of text longer than ${MATCH_INPUT_MAX} characters does not keep it as 'input': use the text you matched`,
      'expr.member'
    )
  return obj?.[prop]
}

/**
 * A match keeps the text it was found in, as `input`, so that text counts for every match a program holds.
 * Twenty patterns read over one page would count it twenty times, though they share it; so a match of
 * longer text than this does without. Until 0.14.16 it was kept, and not counted.
 */
export const MATCH_INPUT_MAX = 4096
const MATCHES_OF_LONG_TEXT = new WeakSet<object>()

/** A match array as the program gets it: its `index`, `input` and `groups` count. */
function countedMatch(found: unknown): unknown {
  if (!Array.isArray(found)) return found
  const { input } = found as { input?: unknown }
  if (typeof input !== 'string') return found
  NAMED_ARRAYS.add(found)
  if (input.length > MATCH_INPUT_MAX) {
    delete (found as { input?: unknown }).input
    MATCHES_OF_LONG_TEXT.add(found)
  }
  return found
}

const DATE_VALUES = new WeakSet<object>()

export const isGuestSet = (v: unknown): v is unknown[] =>
  Array.isArray(v) && SET_INDEX.has(v)
export const isGuestDate = (v: unknown): v is GuestDate =>
  !!v && typeof v === 'object' && DATE_VALUES.has(v)

/** A guest Set of `items`, first occurrences in order. Hashes each long string twice
 * (`guestKeysWork`, charged by the callers' signatures). */
function makeGuestSet(items: Iterable<unknown>): unknown[] {
  const index = new GuestKeySet<unknown>()
  const data: unknown[] = []
  for (const x of items)
    if (!index.has(x)) {
      index.add(x)
      data.push(x)
    }
  SET_INDEX.set(data, index)
  return data
}

interface GuestDate {
  readonly value: string
  readonly timestamp: number
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hours: number
  readonly minutes: number
  readonly seconds: number
  readonly dayOfWeek: number
}

function makeGuestDate(d: globalThis.Date): GuestDate {
  const v: GuestDate = Object.freeze({
    value: d.toISOString(),
    timestamp: d.getTime(),
    // UTC, always: a field read in the host's local time made the same program produce different
    // bytes on a UTC server and a laptop (rc.2 eighteenth re-review B1)
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1, // 1-indexed
    day: d.getUTCDate(),
    hours: d.getUTCHours(),
    minutes: d.getUTCMinutes(),
    seconds: d.getUTCSeconds(),
    dayOfWeek: d.getUTCDay(),
  })
  DATE_VALUES.add(v)
  return v
}

/** Another set's items: a guest Set or any array (`union`, `intersection`, `diff`). */
const itemsOf = (other: unknown): unknown[] =>
  Array.isArray(other) ? other : []

/** A Set's methods, called with `this` = the set (its items array). Mutations keep the index in
 * step; nothing else may mutate a set's array (it is not an array receiver: see `kindOf`).
 * Each changes the ARRAY first, then the index: if the array write fails (a frozen array), the
 * index is untouched. Index-first let a failed `add` grow the native index, which the heap walk
 * does not measure, past `maxHeapBytes` (0.14.4 re-review, R2), with `has` and `size` out of
 * step. */
export const SET_METHODS: Record<
  string,
  (this: unknown[], ...a: any[]) => unknown
> = Object.assign(Object.create(null), {
  add(this: unknown[], item: unknown) {
    const index = SET_INDEX.get(this)!
    if (!index.has(item)) {
      this.push(item)
      index.add(item)
    }
    return this
  },
  remove(this: unknown[], item: unknown) {
    // SameValueZero, as the index uses (`indexOf(NaN)` is -1, and splice(-1) removed the LAST
    // element — rc.2 seventh re-review B5)
    const index = SET_INDEX.get(this)!
    if (index.has(item)) {
      this.splice(
        this.findIndex((x) => x === item || (x !== x && item !== item)),
        1
      )
      index.delete(item)
    }
    return this
  },
  clear(this: unknown[]) {
    this.length = 0
    SET_INDEX.get(this)!.clear()
    return this
  },
  has(this: unknown[], item: unknown) {
    return SET_INDEX.get(this)!.has(item)
  },
  toArray(this: unknown[]) {
    return [...this]
  },
  toJSON(this: unknown[]) {
    return [...this]
  },
  union(this: unknown[], other: unknown) {
    return makeGuestSet([...this, ...itemsOf(other)])
  },
  intersection(this: unknown[], other: unknown) {
    const o = new GuestKeySet(itemsOf(other))
    return makeGuestSet(this.filter((x) => o.has(x)))
  },
  diff(this: unknown[], other: unknown) {
    const o = new GuestKeySet(itemsOf(other))
    return makeGuestSet(this.filter((x) => !o.has(x)))
  },
})

/**
 * The longest text handed to the engine's date parser. An ISO or RFC 2822 date is under 40
 * characters; the parser takes time in the length of what it is given (4 ns a character on
 * Node, measured 2026-12-13), so it is given no more than a date needs. Longer text is not a date.
 */
export const DATE_TEXT_MAX = 256

/**
 * THE meaning of "a date value", for every door that takes one: the `dateLike` admission, the
 * `Date()` factory, `Date.parse`, and `diff`/`isBefore`/`isAfter`. A number (ms), a string that
 * parses, a guest Date, or a plain object with a finite numeric `timestamp` — a Date after JSON, a
 * store or a capability (it is data, so that is what it becomes). NaN when it is none of these.
 * Three doors used to decide separately, and a guest Date passed admission then failed in the
 * factory (rc.2 nineteenth re-review).
 */
function timestampOf(v: unknown): number {
  let t = NaN
  if (typeof v === 'number') t = v
  // The engine's date parser is the host's code: it sees no more than a date is long
  // (DATE_TEXT_MAX). Longer text is not a date, as any other text that does not parse.
  else if (typeof v === 'string')
    t = v.length > DATE_TEXT_MAX ? NaN : new globalThis.Date(v).getTime()
  else if (isGuestDate(v)) t = v.timestamp
  else if (isPlainObject(v)) {
    const d = Object.getOwnPropertyDescriptor(v, 'timestamp')
    if (d && typeof d.value === 'number') t = d.value
  } else if (v !== null && typeof v === 'object')
    // a Date the host handed over crosses as one, told by its brand
    t = dateTime(v) ?? NaN
  // a JavaScript Date's range: ±8.64e15 ms. Outside it (or Infinity) is not a date.
  return Number.isFinite(t) && Math.abs(t) <= 8.64e15 ? t : NaN
}
const timeOf = timestampOf

/** A Date's methods, called with `this` = the date (a frozen object of fields). */
export const DATE_METHODS: Record<
  string,
  (this: GuestDate, ...a: any[]) => unknown
> = Object.assign(Object.create(null), {
  add(
    this: GuestDate,
    {
      years = 0,
      months = 0,
      days = 0,
      hours = 0,
      minutes = 0,
      seconds = 0,
      ms = 0,
    }: Record<string, number> = {}
  ) {
    const d = new globalThis.Date(this.timestamp)
    if (years) d.setUTCFullYear(d.getUTCFullYear() + years)
    if (months) d.setUTCMonth(d.getUTCMonth() + months)
    if (days) d.setUTCDate(d.getUTCDate() + days)
    if (hours) d.setUTCHours(d.getUTCHours() + hours)
    if (minutes) d.setUTCMinutes(d.getUTCMinutes() + minutes)
    if (seconds) d.setUTCSeconds(d.getUTCSeconds() + seconds)
    if (ms) d.setUTCMilliseconds(d.getUTCMilliseconds() + ms)
    return makeGuestDate(d)
  },
  diff(this: GuestDate, other: unknown, unit = 'ms') {
    const diffMs = this.timestamp - timeOf(other)
    switch (unit) {
      case 'seconds':
        return diffMs / 1000
      case 'minutes':
        return diffMs / (1000 * 60)
      case 'hours':
        return diffMs / (1000 * 60 * 60)
      case 'days':
        return diffMs / (1000 * 60 * 60 * 24)
      default:
        return diffMs
    }
  },
  format(this: GuestDate, fmt = 'ISO') {
    const d = new globalThis.Date(this.timestamp)
    // the keywords are case-insensitive: the LLM prompt taught `format('iso')` while this
    // matched only 'ISO', and returned the string 'iso'
    // (the longest is four characters: longer text is a pattern, and is not converted)
    const keyword = fmt.length > 4 ? '' : fmt.toLowerCase()
    if (keyword === 'iso') return d.toISOString()
    if (keyword === 'date') return d.toISOString().split('T')[0]
    if (keyword === 'time') return d.toISOString().split('T')[1].split('.')[0]
    return fmt
      .replace('YYYY', String(d.getUTCFullYear()))
      .replace('MM', String(d.getUTCMonth() + 1).padStart(2, '0'))
      .replace('DD', String(d.getUTCDate()).padStart(2, '0'))
      .replace('HH', String(d.getUTCHours()).padStart(2, '0'))
      .replace('mm', String(d.getUTCMinutes()).padStart(2, '0'))
      .replace('ss', String(d.getUTCSeconds()).padStart(2, '0'))
  },
  isBefore(this: GuestDate, other: unknown) {
    return this.timestamp < timeOf(other)
  },
  isAfter(this: GuestDate, other: unknown) {
    return this.timestamp > timeOf(other)
  },
  toString(this: GuestDate) {
    return this.value
  },
  toJSON(this: GuestDate) {
    return this.value
  },
})

/** A guest regex's methods: it carries no function of its own. */
const REGEX_METHODS: Record<string, (this: GuestRegex) => unknown> =
  Object.assign(Object.create(null), {
    toString(this: GuestRegex) {
      return `/${this.source}/${this.flags}`
    },
  })

/**
 * The function a method call runs: the INTRINSIC for the receiver's kind, never a property the
 * guest owns (`{ hasOwnProperty: f }.hasOwnProperty(x)` dispatched to the guest's property —
 * rc.2 fifteenth re-review B1). Sets, Dates and regexes are data; their methods are the VM's.
 */
export function intrinsicMethod(obj: any, method: string): unknown {
  // `Date` is the one namespace that is itself a function (`Date.now()`)
  if (typeof obj === 'function')
    return obj === (builtins as any).Date ? obj[method] : undefined
  if (typeof obj === 'string') return (String.prototype as any)[method]
  if (typeof obj === 'number') return (Number.prototype as any)[method]
  if (typeof obj === 'boolean') return (Boolean.prototype as any)[method]
  if (isGuestSet(obj)) return SET_METHODS[method]
  if (Array.isArray(obj)) return (Array.prototype as any)[method]
  if (isGuestDate(obj)) return DATE_METHODS[method]
  if (isGuestRegex(obj)) return REGEX_METHODS[method]
  if (NAMESPACE_OBJECTS.has(obj)) return obj[method]
  if (obj instanceof Date) return (Date.prototype as any)[method]
  return (Object.prototype as any)[method]
}

/**
 * The guest `Schema` namespace: frozen plain JSON schemas, copied out of tosijs-schema's
 * builders once, at load. Its methods are not here — they are VM-implemented (`vmSchemaMethod`),
 * so reading `Schema.object` as a value finds nothing to steal.
 */
export const GUEST_SCHEMA: Readonly<Record<string, unknown>> = deepFreeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(
      (
        [
          'string',
          'number',
          'integer',
          'boolean',
          'null',
          'any',
          'undefined',
          'email',
          'uuid',
          'ipv4',
          'url',
          'datetime',
          'date',
          'emoji',
        ] as const
      ).map((n) => [n, structuredClone((s as any)[n].schema)])
    )
  )
)

export const builtins: Record<string, any> = Object.assign(
  Object.create(null),
  {
    // Math - most methods are safe pure functions
    Math: createBuiltinProxy('Math', {
      // Constants
      PI: Math.PI,
      E: Math.E,
      LN2: Math.LN2,
      LN10: Math.LN10,
      LOG2E: Math.LOG2E,
      LOG10E: Math.LOG10E,
      SQRT2: Math.SQRT2,
      SQRT1_2: Math.SQRT1_2,

      // Safe pure functions
      abs: Math.abs,
      ceil: Math.ceil,
      floor: Math.floor,
      round: Math.round,
      trunc: Math.trunc,
      sign: Math.sign,
      sqrt: Math.sqrt,
      cbrt: Math.cbrt,
      pow: Math.pow,
      exp: Math.exp,
      expm1: Math.expm1,
      log: Math.log,
      log2: Math.log2,
      log10: Math.log10,
      log1p: Math.log1p,
      sin: Math.sin,
      cos: Math.cos,
      tan: Math.tan,
      asin: Math.asin,
      acos: Math.acos,
      atan: Math.atan,
      atan2: Math.atan2,
      sinh: Math.sinh,
      cosh: Math.cosh,
      tanh: Math.tanh,
      asinh: Math.asinh,
      acosh: Math.acosh,
      atanh: Math.atanh,
      hypot: Math.hypot,
      min: Math.min,
      max: Math.max,
      clz32: Math.clz32,
      imul: Math.imul,
      fround: Math.fround,

      // Never called: a guest `Math.random()` reads `capabilities.random` (`guestRandom`, in
      // `methodCall`), because randomness is granted, not ambient (#4091). Kept as an entry so
      // the method table admits the call, and refusing so no other route reaches the host RNG.
      random: () => {
        throw new Error("Math.random() needs the 'random' capability")
      },
    }),

    // JSON - parse and stringify
    JSON: createBuiltinProxy('JSON', {
      // No guest object holds an own `__proto__` key (`setGuestKey`); JSON.parse would make one
      // from text the guest chose, so it is refused here, as `{ ...a }` refuses it (#4099).
      // Parsed plain, then checked. The check used to be a reviver, a callback the engine runs
      // for EVERY value parsed, which on V8 costs many times the parse (370 ns a value: a flat
      // array of 128,000 numbers ran at 200 µs per fuel on Node; found by
      // `hostile-pace.test.ts`, 0.14.7). And it is needed only when the text can spell that
      // key: a JSON string holds those letters as themselves or as `\u` escapes, and nothing
      // else, so text with neither is not walked at all.
      parse: (text: string) => {
        const value = parseJsonText(text)
        if (text.includes('__proto__') || text.includes('\\u'))
          refuseProtoKeysIn(value)
        return value
      },
      // No special cases: a guest value (a Date included) has ONE form, the same here as in every
      // host serializer and in the run result (rc.2 eighteenth re-review B1). `replacer` is
      // nullish by the method table's signature.
      stringify: (value: any, replacer?: any, space?: number) =>
        JSON.stringify(value, replacer, space),
    }),

    // console - maps to trace/logging
    console: createBuiltinProxy(
      'console',
      {
        log: (..._args: any[]) => {
          // In expression context, we can't access trace easily
          // This is a no-op in expressions, but works in atom context
          // The transpiler should lift console.log to a trace atom call
          return undefined
        },
        warn: (..._args: any[]) => undefined,
        error: (..._args: any[]) => undefined,
        info: (..._args: any[]) => undefined,
      },
      {
        table: 'Use console.log with JSON.stringify for structured data.',
        dir: 'Use console.log instead.',
        trace: 'Stack traces are not available in AsyncJS.',
      }
    ),

    // Array static methods
    Array: createBuiltinProxy(
      'Array',
      {
        isArray: (value: any) => Array.isArray(value),
        from: (iterable: any, mapFn?: any, thisArg?: any) =>
          Array.from(iterable, mapFn, thisArg),
        of: (...items: any[]) => Array.of(...items),
      },
      {
        prototype: 'Prototype access is not allowed.',
      }
    ),

    // Object static methods
    Object: createBuiltinProxy(
      'Object',
      {
        keys: (obj: any) => Object.keys(obj),
        values: (obj: any) => valuesOf(obj),
        entries: (obj: any) => entriesOf(obj),
        fromEntries: (entries: any) => {
          const o = Object.fromEntries(entries)
          if (Object.prototype.hasOwnProperty.call(o, '__proto__'))
            refuseProtoKey() // as setGuestKey and `{ ...a }` do (#4099)
          return o
        },
        // Not the native `Object.assign`: it would invoke the `__proto__` SETTER for a source
        // that has an own `__proto__` key (e.g. from `JSON.parse`) — see `setGuestKey`.
        assign: (target: any, ...sources: any[]) => {
          const out: Record<string, any> = {}
          for (const src of [target, ...sources])
            if (src != null)
              for (const k of Object.keys(src)) setGuestKey(out, k, src[k])
          return out
        },
        hasOwn: (obj: any, prop: string) => Object.hasOwn(obj, prop),
      },
      {
        prototype: 'Prototype access is not allowed.',
        create: 'Use object literals instead.',
        defineProperty: 'Property descriptors are not supported.',
        getPrototypeOf: 'Prototype access is not allowed.',
        setPrototypeOf: 'Prototype modification is not allowed.',
      }
    ),

    // String static methods
    String: createBuiltinProxy('String', {
      fromCharCode: (...codes: number[]) => String.fromCharCode(...codes),
      fromCodePoint: (...codePoints: number[]) =>
        String.fromCodePoint(...codePoints),
    }),

    // Number static methods and constants
    Number: createBuiltinProxy('Number', {
      isNaN: Number.isNaN,
      isFinite: Number.isFinite,
      isInteger: Number.isInteger,
      isSafeInteger: Number.isSafeInteger,
      parseFloat: parseFloat,
      parseInt: parseInt,
      MAX_VALUE: Number.MAX_VALUE,
      MIN_VALUE: Number.MIN_VALUE,
      MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
      MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
      POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
      NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
      NaN: Number.NaN,
      EPSILON: Number.EPSILON,
    }),

    // Global functions
    parseInt: parseInt,
    parseFloat: parseFloat,
    isNaN: isNaN,
    isFinite: isFinite,
    encodeURI: encodeURI,
    decodeURI: decodeURI,
    encodeURIComponent: encodeURIComponent,
    decodeURIComponent: decodeURIComponent,

    // Constants
    undefined: undefined,
    null: null,
    NaN: NaN,
    Infinity: Infinity,

    // Schema-based filtering - strips extra properties, validates structure
    // Returns filtered data or throws on validation failure
    // A guest's call goes to `guestFilter`, which charges the run; this is a host's own call.
    filter: (data: any, schema: any): any => {
      const stripped = stripToSchema(
        data,
        admittedSchema(schema, 'filter', schemaReader(undefined, 'filter')),
        setGuestKey,
        stepsPaidFrom(undefined, 0, 'filter')
      )
      if (!stripped.ok) throw new Error(stripped.error)
      return stripped.value
    },

    // Schema, as DATA (rc.2 fourteenth re-review, Tonio 2026-10-02): guest code never holds a
    // tosijs-schema builder, whose methods are host closures. These are frozen plain JSON
    // schemas; `Schema.object(…)`, `isValid(…)` and the rest are VM-implemented (`vmSchemaMethod`).
    Schema: GUEST_SCHEMA,

    // Set factory - creates a set-like object backed by an array
    // a guest Set is DATA: an array of its items the VM recognises (see `makeGuestSet`)
    Set: (items: any[] = []) =>
      makeGuestSet(typeof items === 'string' ? [...(items as string)] : items),

    // a guest Date is DATA: a frozen object of fields the VM recognises (see `makeGuestDate`).
    // Also supports Date.now() / Date.parse() for compatibility.
    Date: (() => {
      // `Date()` with no argument reads `capabilities.clock` (`guestNow`, at the call site),
      // because the time is granted, not ambient (#4091). Reaching here without an argument
      // (`Date(undefined)`) is refused rather than read from the host's clock.
      const DateFactory = (init?: unknown) => {
        if (init === undefined)
          throw new Error(
            "Date() with no argument needs the 'clock' capability; pass a date to Date(x)"
          )
        const date = new globalThis.Date(timestampOf(init))
        if (isNaN(date.getTime()))
          throw new Error(
            typeof init === 'string'
              ? // the guest's text, bounded: a message built from it whole was an uncharged
                // copy of whatever it was (megabytes) (lens 6, text from untrusted input)
                `Invalid date: '${
                  init.length > 40 ? `${init.slice(0, 40)}…` : init
                }' does not parse`
              : 'Invalid date: pass a Date, a number of ms, an ISO string, or a stored date'
          )
        return makeGuestDate(date)
      }
      DateFactory.now = () => {
        throw new Error("Date.now() needs the 'clock' capability")
      }
      DateFactory.parse = (str: unknown) => DateFactory(str)
      return DateFactory
    })(),
  }
)

/**
 * Allowlist of method names `methodCall` may invoke — defense in depth behind
 * the capability membrane. Two facts make this safe *and* non-breaking:
 *   - The membrane guarantees guest values are plain data (a copy it builds:
 *     JSON + Date), so `obj[method]` can only ever resolve to a standard
 *     built-in prototype method — never a custom/host method.
 *   - Builtin objects (Math/JSON/Object/Array/…) are curated proxies that
 *     already reject unknown statics at their `get` trap.
 * So allowing exactly {standard prototype methods} ∪ {builtin statics} permits
 * everything a guest legitimately calls and nothing else. The teeth: `call`,
 * `apply`, and `bind` live only on `Function.prototype` — absent here — so even
 * if a function reference ever leaked past the membrane, `methodCall` could not
 * use it to re-enter arbitrary host code with a chosen `this`/args.
 */

/**
 * THE METHOD TABLE (docs/vm-budgets.md): every method guest code may call, BY RECEIVER KIND, with
 * the exact type of every argument position and an upper bound on what a call allocates.
 *
 * The bound is computed from the SAME operands the native method then reads — that is the whole
 * point of the types. The rc.2 reviews found bounds computed from a different view of the input
 * than the native used, seven ways: a count read by the bound as 0 and by the native as `'1e8'`;
 * a method exempt from argument checks while JavaScript coerced its SECOND argument; one `$'` per
 * match where the template had fifty (docs/reviews/0.14.0-rc.2-rereview-7.md). With exact types
 * there is no second view: a count is a number, so `'x'.repeat('1e8')` is refused, not modelled.
 *
 * - A method a kind does not list is not callable on that kind (`includes` on a number).
 * - Arguments past the signature are refused (a native may read a position the bound ignored).
 * - `bound: 'vm'` methods are implemented by the VM (`string-methods.ts`), which charges exactly
 *   what it builds, as it builds it.
 *
 * Bounds are checked against real results by `vm-budgets.test.ts`. In-place growth (`push`, a
 * Set's `add`) is not an allocation here — it is charged where it lands (`accountMutation`, I2).
 */
type AllocBound = (
  receiver: any,
  args: any[],
  ctx: RuntimeContext,
  /** told how many of the bytes are the tables of number-like names */
  part?: TablePart
) => number

/** The type of an argument position. `?` makes it optional (undefined allowed). */
type ArgType =
  | 'any' // a value, used as a value (stored, compared by identity) — never converted
  | 'str'
  | 'num' // a number (NaN and ±Infinity included: natives read them without allocating)
  | 'prim' // a string, number, boolean or null
  | 'nullish' // null or undefined
  | 'pattern' // a string or a VM regex
  | 'objOrArr' // a plain object or an array
  | 'array'
  | 'setLike' // a guest Set or an array
  | 'setSource' // what Set(…) copies: an array, a string, or a guest Set
  | 'dateLike' // a guest Date, a number or a string
  | 'amounts' // a plain object whose own values are numbers (Date add)
  | 'entries' // an array of [string | number, value] pairs
  | 'arrayLike' // what Array.from reads: an array, a string, a guest Set, or { length: number }

interface Sig {
  args: string[]
  rest?: ArgType
  bound: AllocBound | 'vm'
  /**
   * The WORK a call does that its allocation does not show. REQUIRED (0.14.5 pre-release review
   * M-C): it was optional, so a scan nobody priced cost nothing, and `isWellFormed` scanned a
   * 30M-character string at ~63 ms per fuel on Node. A function prices it in characters or
   * elements scanned, charged at STRING_FUEL_PER_CHAR before the call (`chargeWork`): measured
   * at 0.1 to 3.4 ns per unit (Node, Bun), so at most ~34 µs per fuel, the interpreter's pace
   * (`parseInt` ran 654 ms per fuel, `Date.parse` 88, `localeCompare` 22 to 29, and a sort's
   * comparisons were not charged at all: 0.14.4 security review M10). Otherwise it says why
   * nothing needs charging: `output:` work in step with the bytes the bound charges (allocation
   * pays the same rate per character), `constant:` work that does not grow with the inputs,
   * `'vm'` a VM implementation that charges its own steps.
   */
  work: Work
}

/** Units of work: returned, or paid as they are found where finding them all is itself much work. */
type WorkFn = (r: any, a: any[], pay: (units: number) => void) => number
type Work = WorkFn | `output: ${string}` | `constant: ${string}` | 'vm'
/** A signature before its work is declared: what the shape helpers build. */
type SigBase = Omit<Sig, 'work'>

/** Charge a call's `work` (Sig.work) before it runs. */
function chargeWork(
  ctx: RuntimeContext,
  sig: Sig,
  receiver: unknown,
  args: unknown[],
  op: string
): void {
  if (typeof sig.work !== 'function' || !ctx.fuel) return
  const pay = (units: number) => {
    if ((ctx.fuel.current -= units * STRING_FUEL_PER_CHAR) <= 0)
      throw new AgentError('Out of Fuel', op)
  }
  pay(sig.work(receiver, args, pay))
}

/**
 * A key or name a guest uses (a store key, a collection name, a memoize or cache key, a template
 * placeholder, an `omit` key) is at most V8_HASHED_LENGTH characters, and a longer one ENDS THE
 * RUN, as an outbound refusal does (0.14.5 re-review 8). V8 hashes a longer string by its length
 * alone, so equal-length long keys share one chain in every native Map that holds them, ours and
 * a host store's alike, and each lookup compares them all (guest-key-map.ts). A name never needs
 * to be that long; a long string that is DATA belongs in a value, or a guest Set.
 * @internal
 */
export function admitName(
  ctx: RuntimeContext,
  name: unknown,
  what: string,
  op: string
): void {
  if (typeof name === 'string' && name.length > V8_HASHED_LENGTH)
    throw haltRun(
      ctx,
      new AgentError(
        `'${op}': ${what} is ${name.length} characters; a key is a name, at most ${V8_HASHED_LENGTH} (key long content by hash({ value }) instead)`,
        op
      )
    )
}

const lengthOf = (x: unknown): number =>
  typeof x === 'string' || Array.isArray(x) ? x.length : 0
/** Scans its first argument. */
const SCAN_A = (_r: unknown, a: unknown[]): number => lengthOf(a[0])
/**
 * Walks every key of its first argument: 30 units a key. Enumerating keys measured 34 to 120 ns
 * each (Node, Bun), and a call walks them twice (this count, then the allocation bound), so
 * measuring and enumerating a million-key object costs what it does (0.14.4 security review
 * M11).
 */
const KEYS_A = (_r: unknown, a: unknown[]): number => {
  return KEY_WORK * keyCount(a[0])
}
const KEY_WORK = 30
/**
 * The same for all of its arguments. Each is paid for before the next is looked at, and one named again
 * is not looked at again, though its keys are copied again: a program can name one object ten thousand
 * times, and it was listed ten thousand times before any fuel was taken.
 */
const KEYS_ALL: WorkFn = (_r, a, pay) => {
  const counts = new Map<unknown, number>()
  for (const x of a) {
    let count = counts.get(x)
    if (count === undefined) counts.set(x, (count = keyCount(x)))
    pay(KEY_WORK * count)
  }
  return 0
}
/** Scans (or moves) its receiver's elements. */
const SCAN_R = (r: unknown): number => lengthOf(r)

/**
 * The characters a string comparison can read: an equality reads them only when the lengths match
 * (a length mismatch is answered at once), a relational compare up to the shorter length
 * (0.14.5 re-review 9, M2: comparisons were priced as constants, and two long strings that differ
 * only at the end are compared character by character).
 */
function compareWork(a: unknown, b: unknown, relational: boolean): number {
  if (typeof a !== 'string' || typeof b !== 'string') return 0
  if (relational) return Math.min(a.length, b.length)
  return a.length === b.length ? a.length : 0
}

/** Scans its receiver comparing each element with its first argument for equality: each string
 * element of the argument's length costs that length on top of the scan. */
const EQ_SCAN = (r: unknown, a: unknown[]): number => {
  const n = lengthOf(r)
  const x = a[0]
  if (typeof x !== 'string' || !Array.isArray(r)) return n
  let work = n
  for (let i = 0; i < r.length; i++) work += compareWork(r[i], x, false)
  return work
}

/** An operator's comparison of two strings that reads at most this many characters costs nothing
 * extra (the step covers it); one that reads more is charged for every character it reads. */
const COMPARE_FREE_CHARS = 256
const RELATIONAL_OPS: ReadonlySet<string> = new Set(['<', '<=', '>', '>='])
/** With a scan added to a signature. */
const scans = (sig: SigBase, work: WorkFn): Sig => ({ ...sig, work })
/** Work that does not grow with the inputs, and why. */
const fixed = (sig: SigBase, why: string): Sig => ({
  ...sig,
  work: `constant: ${why}`,
})
/** Work in step with what the call builds, which its bound charges, and why. */
const built = (sig: SigBase, why: string): Sig => ({
  ...sig,
  work: `output: ${why}`,
})
/** A VM implementation: it charges its own steps. */
const vmSig = (args: string[]): Sig => ({ args, bound: 'vm', work: 'vm' })
const ONE = 'reads or writes one value'
const COPY = 'copies or prints what the bound counts'

/**
 * A default-comparator sort's work: n·⌈log₂ n⌉ comparisons (each converts its operands to
 * strings: ~28 ns on Node, priced at 10 units), plus the characters compared, which a shared
 * prefix makes long (200 to 400 ns per comparison at 5000 characters): each element takes part
 * in about log₂ n comparisons, scanning at most its own length (0.1 unit per character).
 */
function sortWork(r: unknown[]): number {
  const n = r.length
  if (n < 2) return n
  const log = Math.ceil(Math.log2(n))
  let chars = 0
  for (const x of r) if (typeof x === 'string') chars += x.length
  return n * log * 10 + 2 * log * chars * 0.1
}

/** Bytes for a value's top level: a string's characters, a container's slots. */
function shallowBytes(x: unknown): number {
  if (typeof x === 'string') return x.length * 2
  if (x === null || typeof x !== 'object') return SLOT_BYTES
  if (Array.isArray(x)) return 16 + x.length * SLOT_BYTES
  let n = 16
  for (const k of Object.keys(x)) n += propertyBytes(k)
  return n
}

const sumOf = (xs: any[], f: (x: any) => number) =>
  xs.reduce((n: number, x: any) => n + f(x), 0)

const keyCount = (x: unknown): number =>
  x === null || typeof x !== 'object'
    ? 0
    : Array.isArray(x)
    ? x.length
    : Object.keys(x).length

/**
 * What `JSON.parse` may build from a text. Its length alone may refuse it; if not, the names in it
 * are looked at, which is paid for first, since the answer may be a refusal the program catches.
 */
function parseBound(
  ctx: RuntimeContext,
  text: string,
  part?: TablePart
): number {
  const values = 16 * text.length + 64
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  if (values > cap) return values
  if (ctx.fuel && (ctx.fuel.current -= text.length * STRING_FUEL_PER_CHAR) <= 0)
    throw new AgentError('Out of Fuel', 'expr.JSON.parse')
  const tables = jsonIndexBytes(text, cap)
  if (part) part.tables += tables
  return values + tables
}

/**
 * What ONE object built from all these sources' keys holds, at most (a key two of them have counts
 * twice). It is wide by the keys of all of them together. An array's elements are keys here.
 */
function mergedBytes(sources: unknown[], part?: TablePart): number {
  // A source named twice is looked at once: this list is of number-like names, as numbers, and two
  // hundred references to one object listed fifty thousand names two hundred times.
  const seen = new Map<unknown, { count: number; own: number }>()
  const indexes: number[] = []
  let total = 0
  for (const x of sources) {
    let known = seen.get(x)
    if (known === undefined) {
      seen.set(x, (known = { count: keyCount(x), own: shallowBytes(x) }))
      if (x !== null && typeof x === 'object' && !Array.isArray(x))
        for (const k of Object.keys(x))
          if (isIndexText(k)) indexes.push(Number(k))
    }
    total += known.count
  }
  const slot = slotBytesOf(total)
  // the number-like names of all of them, in the one object (a list's are its own indexes)
  let bytes = indexTableBytes(indexes)
  if (part) part.tables += bytes
  for (const x of sources) {
    const { count, own } = seen.get(x) as { count: number; own: number }
    const wide = count * (Array.isArray(x) ? slot : slot - SLOT_BYTES)
    bytes += Math.max(2 * own, own + wide)
  }
  return bytes
}

/** What an object with these keys holds, at most (a key listed twice counts twice). */
function namedBytes(
  names: any[],
  nameOf: (x: any) => unknown = (x) => x,
  part?: TablePart
): number {
  const slot = slotBytesOf(names.length)
  const tables = indexNamesBytes(names.map(nameOf))
  if (part) part.tables += tables
  return (
    tables +
    sumOf(names, (x) => {
      const text = shallowBytes(nameOf(x))
      return Math.max(2 * (text + SLOT_BYTES), text + slot)
    })
  )
}

/** What `flatSlots` counts for a list it is in the middle of: its own memory. */
const PLACE_SLOTS = 8

/**
 * How many slots `flat(depth)` visits, at least as many as it builds, or Infinity past what the
 * ceiling has room for. The native method follows every array it meets, down to its depth, and
 * looks for no cycle, so neither does this: `treeBytes`, made for the printers, steps over a cycle.
 * Charged as it goes, and it can't outlast the headroom, since each visit counts as a slot, and each
 * list it is in the middle of as `PLACE_SLOTS`: what the walk itself holds. Without that, a list that
 * holds itself, flattened to any depth, took 420 MB of the host's memory to refuse under 64 MB.
 */
function flatSlots(
  ctx: RuntimeContext,
  list: unknown[],
  depth: number
): number {
  const account = ctx.heapAccount
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  const room = (cap - account.bytes - account.transient) / SLOT_BYTES
  // a list's place in the walk, not its elements: queueing those would hold what is being bounded
  const stack: Array<{ list: unknown[]; at: number }> = [{ list, at: 0 }]
  let slots = 0
  let charged = 0
  const charge = () => {
    if (!chargeHeapWalk(ctx, slots - charged, 'expr.flat'))
      throw new AgentError('Out of Fuel', 'expr.flat')
    charged = slots
  }
  while (stack.length) {
    const top = stack[stack.length - 1]
    if (top.at >= top.list.length) {
      stack.pop()
      continue
    }
    const x = top.list[top.at++]
    slots++
    if (slots - charged >= 1024) charge()
    if (slots + stack.length * PLACE_SLOTS > room) {
      charge()
      return Infinity
    }
    // the first list's elements are at depth 1: `flat(1)` opens those that are lists
    if (Array.isArray(x) && stack.length <= depth)
      stack.push({ list: x, at: 0 })
  }
  charge()
  return slots
}

const NONE: AllocBound = () => 0
const CONST =
  (bytes: number): AllocBound =>
  () =>
    bytes
/** A printed or copied TREE of the arguments, `c` times over (see `treeBytes`). */

/** A fresh guest Set or Date, or a Schema value: an object of a dozen or so members. */
const WRAPPER_BYTES = 4096

const strLen = (x: unknown) => (typeof x === 'string' ? x.length : 0)
/** ToIntegerOrInfinity of a number (the arguments are numbers — see the types). */
const toInt = (x: unknown, dflt: number): number => {
  if (x === undefined) return dflt
  const n = x as number
  return Number.isNaN(n)
    ? 0
    : n === Infinity || n === -Infinity
    ? n
    : Math.trunc(n)
}
const clampIndex = (i: number, len: number) =>
  i < 0 ? Math.max(0, len + i) : Math.min(i, len)
/** `slice(start, end)` — relative indices, as the specification defines them. */
const sliceRange = (len: number, a: unknown, b: unknown) =>
  Math.max(0, clampIndex(toInt(b, len), len) - clampIndex(toInt(a, 0), len))
/** `substring(start, end)` — clamped, and swapped if reversed. */
const substringRange = (len: number, a: unknown, b: unknown) => {
  const s = Math.min(Math.max(toInt(a, 0), 0), len)
  const e = Math.min(Math.max(toInt(b, len), 0), len)
  return Math.abs(e - s)
}
/** `substr(start, length)`. */
const substrRange = (len: number, a: unknown, b: unknown) =>
  Math.max(
    0,
    Math.min(Math.max(toInt(b, len), 0), len - clampIndex(toInt(a, 0), len))
  )
/** A count read as the native reads it: ToIntegerOrInfinity, so `Infinity` stays Infinity (and
 * is refused by the gate) and a negative count is the native's RangeError. */
const count = (x: unknown) => Math.max(0, toInt(x, 0))

/** A comparator-less sort compares STRING FORMS: elements must be primitives. */
function sortBound(r: unknown[]): number {
  for (const x of r) primitiveOperand(x, 'a sorted element', 'expr.sort')
  return r.length * SCALAR_STRING_BYTES
}

/** A string method's result is at most `c` × its receiver (case mapping can lengthen). */
const STRING = (c: number): Sig =>
  built(
    { args: [], bound: (r) => c * r.length * 2 + 64 },
    'reads each character of the receiver once, and the bound charges c times it'
  )
const CONST_SIG = (bytes: number, ...args: string[]): SigBase => ({
  args,
  bound: CONST(bytes),
})
const NONE_SIG = (...args: string[]): SigBase => ({ args, bound: NONE })
const NUMS: Sig = fixed(
  { args: [], rest: 'num', bound: NONE },
  'arithmetic on each argument, each already evaluated and charged by the call'
)

/** The array a printer/flatten counts, PER PATH, refusing once the walk passed the headroom. */
const TREE_PRINT: AllocBound = (r, _a, ctx) => treeBytes(ctx, r).bytes + 64

/**
 * An array's `toLocaleString`: the tree, plus a number's locale form, which groups every digit
 * (`Number.MAX_VALUE` prints 412 characters, 824 bytes, where the tree counts 64): priced at 1 KB
 * a number. It was bounded like `join`, ~12 times low (0.14.4 security review L5).
 */
const LOCALE_PRINT: AllocBound = (r, _a, ctx) => {
  const t = treeBytes(ctx, r)
  return t.bytes + 64 + t.numbers * 1024
}

/**
 * Merge signature groups, refusing a name defined twice. An object spread silently lets the
 * later entry win — that is how Set's `union` bound became dead code under Schema's (rc.2 sixth
 * re-review M1) — so a duplicate stops the module from loading instead.
 */
function sigTable(...parts: Array<Record<string, Sig>>): Record<string, Sig> {
  const out: Record<string, Sig> = Object.create(null)
  for (const part of parts)
    for (const [name, sig] of Object.entries(part)) {
      if (Object.prototype.hasOwnProperty.call(out, name))
        throw new Error(`Method table: '${name}' is defined twice`)
      out[name] = sig
    }
  return out
}

/** A Set's method that takes another: the three of them do the same work, so they have one price. */
const SET_PAIR: Sig = {
  args: ['setLike'],
  // both copied, and the result's index (and intersection/diff's temporary one) as members
  bound: (r, a) =>
    2 * (shallowBytes(r) + shallowBytes(a[0])) +
    2 * (membersIndexBytes(r as unknown[]) + membersIndexBytes(itemsOf(a[0]))) +
    WRAPPER_BYTES,
  // one index operation per member of both (counted by the bound), and each long string
  // hashed at most three times (guestKeysWork; re-review 7, M4)
  work: (r: unknown[], a: unknown[]) =>
    3 * (guestKeysWork(r) + guestKeysWork(itemsOf(a[0]))),
}

const SIGS: Record<string, Record<string, Sig>> = {
  string: {
    at: fixed(CONST_SIG(64, 'num?'), ONE),
    charAt: fixed(CONST_SIG(64, 'num?'), ONE),
    charCodeAt: fixed(NONE_SIG('num?'), ONE),
    codePointAt: fixed(NONE_SIG('num?'), ONE),
    concat: {
      args: [],
      rest: 'prim',
      bound: (r, a, ctx) =>
        r.length * 2 + sumOf(a, (x) => stringFormBound(ctx, x)) + 64,
      work: `output: ${COPY}`,
    },
    endsWith: scans(NONE_SIG('str', 'num?'), SCAN_A),
    startsWith: scans(NONE_SIG('str', 'num?'), SCAN_A),
    // VM-implemented and charged per step: the engines' own searches, forward and backward,
    // can take |s|·|p| (`searcher` in string-methods.ts)
    includes: vmSig(['str', 'num?']),
    indexOf: vmSig(['str', 'num?']),
    lastIndexOf: vmSig(['str', 'num?']),
    // VM-charged and bounded by LENGTH: the host's Unicode library is not linear and the VM
    // does not model it (UNICODE_TEXT_MAX, string-methods.ts)
    localeCompare: vmSig(['str']),
    normalize: vmSig(['str?']),
    padStart: {
      args: ['num', 'str?'],
      bound: (r, a) => Math.max(r.length, count(a[0])) * 2 + 64,
      work: `output: ${COPY}`,
    },
    padEnd: {
      args: ['num', 'str?'],
      bound: (r, a) => Math.max(r.length, count(a[0])) * 2 + 64,
      work: `output: ${COPY}`,
    },
    repeat: {
      args: ['num'],
      bound: (r, a) => r.length * count(a[0]) * 2 + 64,
      work: `output: ${COPY}`,
    },
    // the SELECTED range (charging the receiver refused `s.slice(0, 10)` of a long string)
    slice: {
      args: ['num?', 'num?'],
      bound: (r, a) => sliceRange(r.length, a[0], a[1]) * 2 + 64,
      work: `output: ${COPY}`,
    },
    substring: {
      args: ['num?', 'num?'],
      bound: (r, a) => substringRange(r.length, a[0], a[1]) * 2 + 64,
      work: `output: ${COPY}`,
    },
    substr: {
      args: ['num?', 'num?'],
      bound: (r, a) => substrRange(r.length, a[0], a[1]) * 2 + 64,
      work: `output: ${COPY}`,
    },
    // the VM's own implementations, over its own regex engine, charged exactly
    split: vmSig(['pattern?', 'num?']),
    replace: vmSig(['pattern', 'str']),
    replaceAll: vmSig(['pattern', 'str']),
    match: vmSig(['pattern']),
    search: vmSig(['pattern']),
    // case mapping can lengthen a string (ß → SS, ΐ → three characters)
    toLowerCase: STRING(3),
    toUpperCase: STRING(3),
    toLocaleLowerCase: STRING(3),
    toLocaleUpperCase: STRING(3),
    trim: STRING(1),
    trimStart: STRING(1),
    trimEnd: STRING(1),
    trimLeft: STRING(1),
    trimRight: STRING(1),
    toWellFormed: STRING(1),
    // scans every character and allocates nothing: unpriced until 0.14.5 (pre-release review M-C)
    isWellFormed: scans(NONE_SIG(), SCAN_R),
    toString: fixed(NONE_SIG(), 'returns its receiver'),
    valueOf: fixed(NONE_SIG(), 'returns its receiver'),
  },
  number: {
    // a number prints in at most ~1100 digits (base 2), ~400 characters grouped by locale
    toFixed: fixed(CONST_SIG(4096, 'num?'), 'prints one number'),
    toExponential: fixed(CONST_SIG(4096, 'num?'), 'prints one number'),
    toPrecision: fixed(CONST_SIG(4096, 'num?'), 'prints one number'),
    toString: fixed(CONST_SIG(4096, 'num?'), 'prints one number'),
    toLocaleString: fixed(CONST_SIG(4096), 'prints one number'),
    valueOf: fixed(NONE_SIG(), 'returns its receiver'),
  },
  boolean: {
    toString: fixed(CONST_SIG(64), 'prints one boolean'),
    valueOf: fixed(NONE_SIG(), 'returns its receiver'),
  },
  array: {
    at: fixed(NONE_SIG('num?'), ONE),
    concat: {
      args: [],
      rest: 'any',
      bound: (r, a) =>
        16 +
        r.length * SLOT_BYTES +
        sumOf(a, (x) =>
          Array.isArray(x) ? x.length * SLOT_BYTES : SLOT_BYTES
        ) +
        64,
      work: `output: ${COPY}`,
    },
    // an element moved is about 18 ns on Node, where an element scanned is charged 10
    copyWithin: scans(NONE_SIG('num', 'num?', 'num?'), (r) => 3 * SCAN_R(r)),
    fill: scans(NONE_SIG('any', 'num?', 'num?'), SCAN_R),
    includes: scans(NONE_SIG('any', 'num?'), EQ_SCAN),
    indexOf: scans(NONE_SIG('any', 'num?'), EQ_SCAN),
    lastIndexOf: scans(NONE_SIG('any', 'num?'), EQ_SCAN),
    // every element's string form, plus the separator between each pair
    join: {
      args: ['str?'],
      bound: (r, a, ctx) =>
        treeBytes(ctx, r).bytes +
        Math.max(0, r.length - 1) * (a[0] === undefined ? 2 : a[0].length * 2) +
        64,
      work: `output: ${COPY}`,
    },
    pop: fixed(NONE_SIG(), ONE),
    shift: scans(NONE_SIG(), SCAN_R),
    reverse: scans(NONE_SIG(), SCAN_R),
    push: fixed(
      { args: [], rest: 'any', bound: NONE },
      'one slot per argument, each already evaluated and charged by the call'
    ),
    unshift: { args: [], rest: 'any', bound: NONE, work: SCAN_R },
    slice: {
      args: ['num?', 'num?'],
      bound: (r, a) => 16 + sliceRange(r.length, a[0], a[1]) * SLOT_BYTES + 64,
      work: `output: ${COPY}`,
    },
    sort: { args: [], bound: (r: unknown[]) => sortBound(r), work: sortWork },
    toSorted: {
      args: [],
      bound: (r) => shallowBytes(r) + sortBound(r),
      work: sortWork,
    },
    toReversed: built({ args: [], bound: (r) => shallowBytes(r) + 64 }, COPY),
    splice: built(
      {
        args: ['num?', 'num?'],
        rest: 'any',
        bound: (r) => shallowBytes(r) + 64,
      },
      'moves at most every slot, and the bound charges a copy of them all'
    ),
    toSpliced: built(
      {
        args: ['num?', 'num?'],
        rest: 'any',
        bound: (r, a) => shallowBytes(r) + a.length * SLOT_BYTES + 64,
      },
      COPY
    ),
    with: built(
      { args: ['num', 'any'], bound: (r) => shallowBytes(r) + 64 },
      COPY
    ),
    // every element reachable within the depth becomes a slot, counted per PATH (`flatSlots`);
    // a walk stopped past the headroom refuses (a stopped walk's slot count is not a bound)
    flat: {
      args: ['num?'],
      bound: (r, a, ctx) => {
        // Below depth 1 nothing is flattened: a shallow copy, as JavaScript does (depth is
        // ToIntegerOrInfinity, so NaN and negatives count as 0). An array spread reads its
        // source through `flat(0)`, and the tree walk refused a shared-subarray source it would
        // only copy one level of (0.14.4 re-review).
        if (typeof a[0] === 'number' && !(a[0] >= 1))
          return shallowBytes(r) + 64
        return 16 + flatSlots(ctx, r, a[0] ?? 1) * SLOT_BYTES + 64
      },
      work: `output: ${COPY}`,
    },
    toString: built({ args: [], bound: TREE_PRINT }, COPY),
    toLocaleString: built({ args: [], bound: LOCALE_PRINT }, COPY),
    valueOf: fixed(NONE_SIG(), 'returns its receiver'),
  },
  object: {
    hasOwnProperty: fixed(NONE_SIG('prim'), 'one property lookup'),
    propertyIsEnumerable: fixed(NONE_SIG('prim'), 'one property lookup'),
    toString: fixed(CONST_SIG(64), 'prints a fixed tag'),
    toLocaleString: fixed(CONST_SIG(64), 'prints a fixed tag'),
    valueOf: fixed(NONE_SIG(), 'returns its receiver'),
  },
  set: {
    // one index operation: constant, or a long string hashed (guestKeyWork; re-review 7, M4)
    add: scans(NONE_SIG('any'), (_r, a) => 2 * guestKeyWork(a[0])),
    // the index, then the scan for the member's position (an equality per element)
    remove: scans(
      NONE_SIG('any'),
      (r, a) => EQ_SCAN(r, a) + 2 * guestKeyWork(a[0])
    ),
    has: scans(NONE_SIG('any'), (_r, a) => guestKeyWork(a[0])),
    clear: scans(NONE_SIG(), SCAN_R),
    toArray: built({ args: [], bound: (r) => shallowBytes(r) + 64 }, COPY),
    toJSON: built({ args: [], bound: (r) => shallowBytes(r) + 64 }, COPY),
    union: SET_PAIR,
    intersection: SET_PAIR,
    diff: SET_PAIR,
  },
  date: {
    // it reads a fixed set of fields, once every one has been looked at
    add: scans(CONST_SIG(WRAPPER_BYTES, 'amounts'), KEYS_A),
    diff: scans(NONE_SIG('dateLike', 'str?'), SCAN_A),
    isBefore: scans(NONE_SIG('dateLike'), SCAN_A),
    isAfter: scans(NONE_SIG('dateLike'), SCAN_A),
    // six single `.replace`s over the format string: bounded by its length
    format: {
      args: ['str?'],
      bound: (_r, a) => strLen(a[0]) * 2 + 256,
      work: 'output: six single replacements over the format string, which the bound charges',
    },
    toString: fixed(CONST_SIG(256), 'prints one date'),
    toJSON: fixed(CONST_SIG(256), 'prints one date'),
  },
  'native-date': sigTable(
    Object.fromEntries(
      [
        'getDate',
        'getDay',
        'getFullYear',
        'getHours',
        'getMilliseconds',
        'getMinutes',
        'getMonth',
        'getSeconds',
        'getTime',
        'getTimezoneOffset',
        'getUTCDate',
        'getUTCDay',
        'getUTCFullYear',
        'getUTCHours',
        'getUTCMilliseconds',
        'getUTCMinutes',
        'getUTCMonth',
        'getUTCSeconds',
        'getYear',
        'valueOf',
      ].map((n) => [n, fixed(NONE_SIG(), 'reads one field')])
    ),
    Object.fromEntries(
      [
        'setDate',
        'setFullYear',
        'setHours',
        'setMilliseconds',
        'setMinutes',
        'setMonth',
        'setSeconds',
        'setTime',
        'setUTCDate',
        'setUTCFullYear',
        'setUTCHours',
        'setUTCMilliseconds',
        'setUTCMinutes',
        'setUTCMonth',
        'setUTCSeconds',
        'setYear',
      ].map((n) => [
        n,
        fixed(
          NONE_SIG('num', 'num?', 'num?', 'num?'),
          'writes up to four fields'
        ),
      ])
    ),
    Object.fromEntries(
      [
        'toISOString',
        'toDateString',
        'toUTCString',
        'toGMTString',
        'toTimeString',
        'toJSON',
        'toString',
        'toLocaleString',
        'toLocaleDateString',
        'toLocaleTimeString',
      ].map((n) => [n, fixed(CONST_SIG(256), 'prints one date')])
    )
  ),
  regex: {
    toString: built(
      { args: [], bound: (r: GuestRegex) => r.source.length * 2 + 64 },
      COPY
    ),
  },
  'ns:Math': Object.fromEntries(
    [
      'abs',
      'acos',
      'acosh',
      'asin',
      'asinh',
      'atan',
      'atan2',
      'atanh',
      'cbrt',
      'ceil',
      'clz32',
      'cos',
      'cosh',
      'exp',
      'expm1',
      'floor',
      'fround',
      'hypot',
      'imul',
      'log',
      'log10',
      'log1p',
      'log2',
      'max',
      'min',
      'pow',
      'random',
      'round',
      'sign',
      'sin',
      'sinh',
      'sqrt',
      'tan',
      'tanh',
      'trunc',
    ].map((n) => [n, NUMS])
  ),
  'ns:JSON': {
    // a parsed value is at most ~16 bytes per source character (`[0,0,…]`: a slot per 2 chars)
    parse: {
      args: ['str'],
      bound: (_r, a, ctx, part) => parseBound(ctx, a[0], part),
      work: 'output: reads each source character once; the bound reads each once more, and is charged for that',
    },
    // no replacer: guest code holds no functions — enforced by the closed value domain
    // (`evaluateExpr`/`guestValue`), not assumed; an indent of a number or a string
    stringify: {
      args: ['any', 'nullish?', 'prim?'],
      bound: (_r, a, ctx) => stringifyBound(ctx, a[0], a[2]),
      work: `output: ${COPY}`,
    },
  },
  'ns:Array': {
    from: built(
      { args: ['arrayLike'], bound: (_r, a) => arrayFromBound(a[0]) },
      'one slot per element, each counted by the bound'
    ),
    of: built(
      {
        args: [],
        rest: 'any',
        bound: (_r, a) => 16 + a.length * SLOT_BYTES + 64,
      },
      COPY
    ),
    isArray: fixed(NONE_SIG('any'), 'checks one value'),
  },
  'ns:Object': {
    // a string is not an object here (it would enumerate its characters)
    keys: {
      args: ['objOrArr'],
      bound: (_r, a) => 4 * shallowBytes(a[0]) + 64,
      work: KEYS_A,
    },
    values: {
      args: ['objOrArr'],
      bound: (_r, a) => 2 * shallowBytes(a[0]) + 64,
      work: KEYS_A,
    },
    entries: {
      args: ['objOrArr'],
      bound: (_r, a) => 8 * shallowBytes(a[0]) + 64,
      work: KEYS_A,
    },
    assign: {
      args: ['objOrArr'],
      rest: 'objOrArr',
      bound: (_r, a, _ctx, part) => mergedBytes(a, part) + 64,
      work: KEYS_ALL,
    },
    fromEntries: {
      args: ['entries'],
      bound: (_r, a, _ctx, part) => namedBytes(a[0], (e) => e[0], part) + 64,
      work: 'output: one property write per entry, each counted by the bound',
    },
    hasOwn: fixed(NONE_SIG('objOrArr', 'prim'), 'one property lookup'),
  },
  'ns:String': {
    fromCharCode: built(
      { args: [], rest: 'num', bound: (_r, a) => a.length * 2 + 64 },
      COPY
    ),
    fromCodePoint: built(
      { args: [], rest: 'num', bound: (_r, a) => a.length * 4 + 64 },
      COPY
    ),
  },
  'ns:Number': {
    // Number.isNaN & co. do not convert their argument (the global isNaN does)
    isNaN: fixed(NONE_SIG('any'), 'checks one value'),
    isFinite: fixed(NONE_SIG('any'), 'checks one value'),
    isInteger: fixed(NONE_SIG('any'), 'checks one value'),
    isSafeInteger: fixed(NONE_SIG('any'), 'checks one value'),
    parseFloat: scans(NONE_SIG('str'), SCAN_A),
    parseInt: scans(NONE_SIG('str', 'num?'), SCAN_A),
  },
  // Schema, as data: every method is VM-implemented (`vmSchemaMethod`), which admits each
  // argument, charges what it builds and what validation visits, and returns plain JSON. There is
  // no `builder` kind: no builder object ever enters guest state.
  'ns:Schema': Object.fromEntries(
    [
      ['object', ['any']],
      ['array', ['any']],
      ['record', ['any']],
      ['union', ['array']],
      ['tuple', ['array']],
      ['enum', ['array']],
      ['const', ['prim']],
      ['fromExample', ['any']],
      ['infer', ['any']],
      ['response', ['str', 'any']],
      ['isValid', ['any', 'any']],
    ].map(([n, args]) => [n, vmSig(args as string[])])
  ),
  'ns:console': Object.fromEntries(
    ['log', 'info', 'warn', 'error'].map((n) => [
      n,
      fixed(
        { args: [], rest: 'any', bound: NONE },
        'a no-op in an expression (the transpiler lifts console calls to trace steps)'
      ),
    ])
  ),
  'ns:Date': {
    now: fixed(NONE_SIG(), 'reads the clock'),
    parse: scans(CONST_SIG(WRAPPER_BYTES, 'str'), SCAN_A),
  },
}

/** The global functions (`parseInt(…)`, `Set(…)`, …), typed the same way. */
const GLOBAL_SIGS: Record<string, Sig> = {
  parseInt: scans(NONE_SIG('str', 'num?'), SCAN_A),
  parseFloat: scans(NONE_SIG('str'), SCAN_A),
  isNaN: fixed(NONE_SIG('num'), 'checks one number'),
  isFinite: fixed(NONE_SIG('num'), 'checks one number'),
  // a UTF-16 unit is up to 3 UTF-8 bytes, each written as `%XX`
  encodeURI: {
    args: ['str'],
    bound: (_r, a) => 9 * a[0].length * 2 + 64,
    work: 'output: reads each character once; the bound charges 9 times the input',
  },
  encodeURIComponent: {
    args: ['str'],
    bound: (_r, a) => 9 * a[0].length * 2 + 64,
    work: 'output: reads each character once; the bound charges 9 times the input',
  },
  decodeURI: {
    args: ['str'],
    bound: (_r, a) => a[0].length * 2 + 64,
    work: 'output: reads each character once; the bound charges the input',
  },
  decodeURIComponent: {
    args: ['str'],
    bound: (_r, a) => a[0].length * 2 + 64,
    work: 'output: reads each character once; the bound charges the input',
  },
  Set: {
    args: ['setSource?'],
    bound: (_r, a) =>
      (typeof a[0] === 'string'
        ? // a character may be a digit
          a[0].length * (64 + memberIndexBytes('0'))
        : 2 * (a[0] === undefined ? 0 : shallowBytes(a[0])) +
          membersIndexBytes(itemsOf(a[0]))) + WRAPPER_BYTES,
    // one index insertion per element (counted by the bound), each long string hashed twice
    // (re-review 7, M4)
    work: (_r: unknown, a: unknown[]) =>
      Array.isArray(a[0]) ? 2 * guestKeysWork(a[0]) : 0,
  },
  Date: scans(CONST_SIG(WRAPPER_BYTES, 'dateLike?'), SCAN_A),
  // a filtered COPY of its data, as a tree
  filter: {
    args: ['any', 'any'],
    // the filtered copy (a tree); `guestFilter` admits the schema and charges the work
    bound: (_r, a, ctx) => {
      const t = treeBytes(ctx, a[0])
      return 2 * t.bytes + t.wideKeys * WIDE_SLOT_BYTES + 64
    },
    work: 'output: guestFilter charges the work as it is done, and the bound the copy',
  },
}

/**
 * Every method signature's declared work, as data: a COPY, never the live table (0.14.5
 * pre-release review M-C; `method-work.test.ts`). The type requires `work`, but the groups built
 * with `Object.fromEntries` are `any` to the checker, so the ratchet reads the table itself.
 * @internal
 */
export function methodWorkDeclarations(): Array<{
  where: string
  work: string
  vmBound: boolean
}> {
  const out: Array<{ where: string; work: string; vmBound: boolean }> = []
  const add = (where: string, sig: Sig) =>
    out.push({
      where,
      work:
        typeof sig.work === 'function'
          ? 'priced'
          : typeof sig.work === 'string'
          ? sig.work
          : `<${typeof sig.work}>`,
      vmBound: sig.bound === 'vm',
    })
  for (const [kind, table] of Object.entries(SIGS))
    for (const [name, sig] of Object.entries(table)) add(`${kind}.${name}`, sig)
  for (const [name, sig] of Object.entries(GLOBAL_SIGS))
    add(`global.${name}`, sig)
  return out
}

/** `Array.from(source)`: a slot per element — `{ length: n }` is n slots from two keys. */
function arrayFromBound(src: unknown): number {
  if (typeof src === 'string') return src.length * (SLOT_BYTES + 32) + 64
  if (Array.isArray(src)) return shallowBytes(src) + 64
  return 16 + count((src as any).length) * SLOT_BYTES + 64
}

/** JSON.stringify: the value's printed TREE — JSON-escaped, so a control character is six — plus
 * indentation, which repeats per LINE and so grows with nesting depth. */
function stringifyBound(
  ctx: RuntimeContext,
  x: unknown,
  indent: unknown
): number {
  const tree = treeBytes(ctx, x, true)
  if (tree.truncated) return Infinity
  const width =
    typeof indent === 'number'
      ? Math.min(10, count(indent))
      : typeof indent === 'string'
      ? Math.min(10, indent.length)
      : 0
  // every node on a line of its own, indented `width` per level
  return (
    tree.bytes + 64 + (width ? tree.nodes * (2 + width * tree.depth) * 2 : 0)
  )
}

/** What kind of value a method is called on — methods dispatch on it, and so must bounds. */
function kindOf(r: unknown): string {
  if (typeof r === 'string') return 'string'
  if (typeof r === 'number') return 'number'
  if (typeof r === 'boolean') return 'boolean'
  // a guest Set is an array the VM recognises: a 'set', never an array receiver (array mutators
  // would desynchronise its membership index)
  if (Array.isArray(r)) return isGuestSet(r) ? 'set' : 'array'
  if (typeof r === 'function')
    return r === (builtins as any).Date ? 'ns:Date' : 'function'
  if (r && typeof r === 'object') {
    // namespaces FIRST: they are proxies that throw on a property they lack, and the probes
    // below read properties (`isBuilder` reads a symbol)
    for (const ns of NAMESPACES)
      if (r === (builtins as any)[ns]) return 'ns:' + ns
    if (isGuestDate(r)) return 'date'
    if (isGuestRegex(r)) return 'regex'
    if (r instanceof Date) return 'native-date'
    return 'object'
  }
  return typeof r
}
/** The builtin namespace objects (proxies over host APIs): never guest values. Built lazily,
 * after `builtins` exists; a Set, because `evaluateExpr` asks on every object result. */
let namespaceSet: Set<unknown> | undefined
const NAMESPACE_OBJECTS: { has(v: object): boolean } = {
  has(v: object) {
    namespaceSet ??= new Set(NAMESPACES.map((ns) => (builtins as any)[ns]))
    return namespaceSet.has(v)
  },
}

function notGuestData(): AgentError {
  return new AgentError(
    'A function or builtin namespace is not a value in AsyncJS: call it (e.g. Math.max(a, b), s.trim())',
    'bind'
  )
}
const NAMESPACES = [
  'Math',
  'JSON',
  'Array',
  'Object',
  'String',
  'Number',
  'Schema',
  'console',
]

/** A plain object or array that holds DATA: no accessors to run, no prototype of its own. */
const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  !!x &&
  typeof x === 'object' &&
  !Array.isArray(x) &&
  (Object.getPrototypeOf(x) === Object.prototype ||
    Object.getPrototypeOf(x) === null) &&
  !isGuestDate(x) &&
  !isGuestRegex(x)

const isPrimitive = (x: unknown) =>
  x === null || (typeof x !== 'object' && typeof x !== 'function')

/** Does `v` have the type an argument position declares? */
function argOk(type: string, v: unknown): boolean {
  if (type.endsWith('?')) return v === undefined || argOk(type.slice(0, -1), v)
  switch (type) {
    case 'any':
      return true
    case 'str':
      return typeof v === 'string'
    case 'num':
      return typeof v === 'number'
    case 'prim':
      return isPrimitive(v) && v !== undefined
    case 'nullish':
      return v === null || v === undefined
    case 'pattern':
      return typeof v === 'string' || isGuestRegex(v)
    case 'objOrArr':
      return Array.isArray(v) || isPlainObject(v)
    case 'array':
      return Array.isArray(v)
    case 'setLike':
      return Array.isArray(v) // a guest Set is an array
    case 'setSource':
      return typeof v === 'string' || argOk('setLike', v)
    case 'dateLike':
      // the same rule the factory applies (a string is admitted here and parsed there, so a bad
      // one gets the factory's message)
      return typeof v === 'string' || !Number.isNaN(timestampOf(v))
    case 'amounts':
      // per key, stopping at the first that is not a number (L9: not every descriptor at once)
      return (
        isPlainObject(v) &&
        Object.keys(v).every(
          (k) =>
            typeof Object.getOwnPropertyDescriptor(v, k)?.value === 'number'
        )
      )
    case 'entries':
      return (
        Array.isArray(v) &&
        v.every(
          (e) =>
            Array.isArray(e) &&
            (typeof e[0] === 'string' || typeof e[0] === 'number')
        )
      )
    case 'arrayLike':
      return (
        typeof v === 'string' ||
        argOk('setLike', v) ||
        (isPlainObject(v) &&
          typeof Object.getOwnPropertyDescriptor(v, 'length')?.value ===
            'number')
      )
  }
  return false
}

const KIND_NAMES: Record<string, string> = {
  string: 'a string',
  number: 'a number',
  boolean: 'a boolean',
  array: 'an array',
  object: 'an object',
  set: 'a Set',
  date: 'a Date',
  'native-date': 'a Date',
  regex: 'a regex',
  function: 'a function',
}

/**
 * THE gate for a guest method call: the method exists for this kind of receiver, every argument
 * has its declared type, and the call's allocation — bounded from those same operands — is
 * returned for the caller to charge before it runs (I1), or `'vm'` for a VM-implemented method.
 */
function signatureOf(
  ctx: RuntimeContext,
  receiver: unknown,
  method: string,
  args: unknown[]
): Sig {
  const kind = kindOf(receiver)
  // OWN entries only: `SIGS.number.hasOwnProperty` is Object.prototype's function, not a Sig
  const table = Object.prototype.hasOwnProperty.call(SIGS, kind)
    ? SIGS[kind]
    : undefined
  const sig =
    table && Object.prototype.hasOwnProperty.call(table, method)
      ? table[method]
      : undefined
  if (!sig)
    throw new AgentError(
      `'${quoted(method)}' is not available on ${
        KIND_NAMES[kind] ?? kind.replace('ns:', '')
      }`,
      `expr.${method}`
    )
  checkArgs(ctx, sig, args, `${method}()`, `expr.${method}`)
  return sig
}

/** The bytes a call may take, its work charged; or 'vm', for a method the VM does and charges itself. */
function priceOf(
  ctx: RuntimeContext,
  sig: Sig,
  receiver: unknown,
  args: unknown[],
  op: string,
  part?: TablePart
): number | 'vm' {
  chargeWork(ctx, sig, receiver, args, op)
  return sig.bound === 'vm' ? 'vm' : sig.bound(receiver, args, ctx, part)
}

/** Units for looking at one element or key of what a call was given: up to 31 ns, measured. */
const LOOK_UNITS = 9

/** Pay for what a refusal looked at: each thing once, and none that there is no fuel left to look at. */
function payLook(ctx: RuntimeContext, inputs: unknown[]): void {
  if (!ctx.fuel) return
  // objects only: text has no keys, and a native Set finds some texts slowly
  const looked = inputs.filter((x) => x !== null && typeof x === 'object')
  for (const x of new Set(looked)) {
    if (ctx.fuel.current <= 0) return
    ctx.fuel.current -= keyCount(x) * LOOK_UNITS * STRING_FUEL_PER_CHAR
  }
}

/**
 * THE one way an operation priced by its inputs is allowed: priced, and its price paid. False where the
 * VM does it itself, and pays as it goes.
 *
 * One that is refused pays too, for each element and key that was looked at to find the price. It paid
 * nothing, and a program may catch the refusal and ask again: a `Set` of a long list, too large for the
 * ceiling, ran at 2,500 µs a unit of fuel.
 */
function allowPriced(
  ctx: RuntimeContext,
  inputs: unknown[],
  /** the bytes, saying in `part` how many of them are the tables of number-like names */
  price: (part: TablePart) => number | 'vm',
  op: string
): boolean {
  try {
    const part = { tables: 0 }
    const bytes = price(part)
    if (bytes === 'vm') return false
    allocate(ctx, bytes, op, part.tables)
    return true
  } catch (e) {
    payLook(ctx, inputs)
    throw e
  }
}

/** A call of the method table. */
const allowCall = (
  ctx: RuntimeContext,
  sig: Sig,
  receiver: unknown,
  args: unknown[],
  op: string
): boolean =>
  allowPriced(
    ctx,
    [receiver, ...args],
    (part) => priceOf(ctx, sig, receiver, args, op, part),
    op
  )

function checkArgs(
  ctx: RuntimeContext,
  sig: Sig,
  args: unknown[],
  what: string,
  op: string
): void {
  if (args.length > sig.args.length && !sig.rest)
    throw new AgentError(
      `${what} takes at most ${sig.args.length} argument(s)`,
      op
    )
  args.forEach((v, i) => {
    const type = i < sig.args.length ? sig.args[i] : sig.rest!
    if (!argOk(type, v)) {
      // the types that read all they are given
      if (type === 'amounts' || type === 'entries') payLook(ctx, [v])
      throw new AgentError(
        `${what}'s argument ${i + 1} must be ${
          ARG_NAMES[type.replace('?', '')] ?? type
        }` +
          (isPrimitive(v)
            ? ''
            : " — convert it explicitly (e.g. arr.join(','), JSON.stringify(obj))"),
        op
      )
    }
  })
}

const ARG_NAMES: Record<string, string> = {
  str: 'a string',
  num: 'a number',
  prim: 'a string, number, boolean or null',
  nullish: 'null',
  pattern: 'a string or a regex',
  objOrArr: 'an object or an array',
  array: 'an array',
  setLike: 'a Set or an array',
  setSource: 'an array, a string or a Set',
  dateLike: 'a Date, a number or a string (a stored date works too)',
  amounts: 'an object of numbers',
  entries: 'an array of [key, value] pairs',
  arrayLike: 'an array, a string, a Set or { length: number }',
}

/**
 * A schema's `pattern` runs on the HOST's regex engine when it validates — so a guest-supplied
 * pattern is refused (use `regexMatch`, which runs on the VM's). The library's own patterns
 * (emoji) are linear and allowed. `Schema.isValid(s, Schema.pattern('^(a+)+$'))` ran 386ms past
 * a 50ms timeout (rc.2 seventh re-review B7).
 */
const LIBRARY_PATTERNS = new Set<string>(
  [(s as any).emoji?.schema?.pattern].filter((p) => typeof p === 'string')
)
/**
 * THE admission check for a schema that came from guest code or the guest AST: a CLOSED schema
 * dialect. tosijs-schema compiles a schema's `pattern` on the HOST's regex engine and coerces
 * whatever value it finds (`new RegExp(['^(a+)+$'])` compiles the string), runs `$predicate`
 * through whatever evaluator the host registered, and looks `format` up by name. A denylist of
 * value shapes in front of that failed (rc.2 thirteenth re-review B1: an ARRAY `pattern` passed
 * the string-only check), so this is an allowlist: a guest schema is a plain JSON tree whose
 * every keyword is in `GUEST_SCHEMA_KEYWORDS` with exactly its value type. Anything else is
 * refused, naming its path. The walk is capped because it can run before any fuel exists.
 * Every door through which a guest schema reaches validation calls this; the doors are listed
 * in `regex-doors.test.ts` and exercised in `regex-doors-behaviour.test.ts`.
 */
export function admitGuestSchema(
  schema: unknown,
  op = 'Schema',
  pay: SchemaReader = schemaReader(undefined, op)
): number {
  return admitGuestSchemaShape(schema, op, pay).nodes
}

/**
 * {@link admitGuestSchema}, answering the schema's depth too (for {@link chargeValidation}).
 *
 * `pay` is who pays for reading it. A host's own call has nobody, and is held to a limit; every
 * call in the VM passes the run's (`schema-work.test.ts` parses for one that does not).
 */
export function admitGuestSchemaShape(
  given: unknown,
  op = 'Schema',
  pay: SchemaReader = schemaReader(undefined, op)
): SchemaShape {
  const walk: SchemaWalk = { nodes: 0, depth: 0, trail: [], op, pay }
  const schema = isBuilder(given) ? (given as any).schema : given
  admitSchemaNode(walk, schema, 0)
  return { nodes: walk.nodes, depth: walk.depth, schema }
}

/** Reads schemas for whoever pays: every node and every key listed is reported as it is read. */
export interface SchemaReader {
  /** Pays for reading this many; throws when the fuel is gone. */
  read: (n: number) => void
  /** Steps paid for so far (`SCHEMA_READ_STEPS` each). */
  steps: number
}

/**
 * One reader for everything ONE call reads, however many schemas that is: with `fuel: Infinity`, or
 * nobody to pay, it stops where a check does (`MAX_UNPAID_STEPS`), which a reader for each schema
 * would never reach.
 *
 * Reading used to be counted, and charged by each caller that remembered to; two did not, and one
 * object of thousands of keys was read free at every place that shared it (0.14.10 re-reviews).
 */
export function schemaReader(
  purse: Purse | undefined,
  op: string
): SchemaReader {
  const work = stepsPaidFrom(purse, 0, op)
  const reader: SchemaReader = {
    steps: 0,
    read: (n) => {
      reader.steps += n * SCHEMA_READ_STEPS
      work(n * SCHEMA_READ_STEPS)
    },
  }
  return reader
}

/** The JSON-Schema type names a guest schema may use. */
const SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
])
/** A guest schema's walk runs before fuel exists (an AST's inputSchema), so it is capped. */
const GUEST_SCHEMA_MAX_NODES = 10_000
const GUEST_SCHEMA_MAX_DEPTH = 64

/** One admission walk: its node count, and the path to where it is (built into a string only
 * when something is refused — rc.2 fourteenth re-review M4). */
interface SchemaWalk {
  nodes: number
  /** who pays for what is read */
  pay: SchemaReader
  /** the deepest node: validation descends at most one data level per schema level */
  depth: number
  trail: string[]
  op: string
}

/** A guest schema's size and depth, what its validation's work is bounded by. */
export interface SchemaShape {
  nodes: number
  depth: number
  /** the schema that was admitted: a tosijs-schema builder's own, which is what must be checked */
  schema: unknown
}

function refuseSchema(w: SchemaWalk, why: string): never {
  // the message copies every name on the way here, and a guest's names may be of any length
  for (const t of w.trail) w.pay.read(t.length >> 6)
  throw new AgentError(
    `This schema is not available in AsyncJS (${
      w.trail.join('') || 'the schema'
    }: ${why}). Guest schemas may use only the validation keywords the VM admits; for a pattern, use regexMatch (it runs on the VM's regex engine).`,
    w.op
  )
}

function countSchemaNode(w: SchemaWalk, depth: number): void {
  w.pay.read(1)
  if (depth > w.depth) w.depth = depth
  if (++w.nodes > GUEST_SCHEMA_MAX_NODES)
    refuseSchema(w, `more than ${GUEST_SCHEMA_MAX_NODES} nodes`)
  if (depth > GUEST_SCHEMA_MAX_DEPTH)
    refuseSchema(w, `nested more than ${GUEST_SCHEMA_MAX_DEPTH} deep`)
}

/** The own data properties of a plain object; anything else is refused. */
function schemaEntries(w: SchemaWalk, v: unknown): Array<[string, unknown]> {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    refuseSchema(w, 'not a schema object')
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null)
    refuseSchema(w, 'not a plain object')
  const out: Array<[string, unknown]> = []
  const keys = Object.keys(v)
  w.pay.read(keys.length)
  // per key, refused past the node cap before reading more (L9: a schema object of a million
  // keys materialised every descriptor before the cap applied)
  for (const k of keys) {
    if (out.length >= GUEST_SCHEMA_MAX_NODES)
      refuseSchema(w, `more than ${GUEST_SCHEMA_MAX_NODES} nodes`)
    const d = Object.getOwnPropertyDescriptor(v, k)!
    if (!('value' in d)) {
      w.trail.push(`.${k}`)
      refuseSchema(w, 'an accessor')
    }
    out.push([k, d.value])
  }
  return out
}

function schemaArray(
  w: SchemaWalk,
  v: unknown,
  depth: number,
  each: (w: SchemaWalk, x: unknown, depth: number) => void
): void {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype)
    refuseSchema(w, 'not an array')
  for (let i = 0; i < v.length; i++) {
    countSchemaNode(w, depth)
    w.trail.push(`[${i}]`)
    each(w, v[i], depth)
    w.trail.pop()
  }
}

function admitPrimitive(w: SchemaWalk, x: unknown): void {
  if (
    !(
      x === null ||
      typeof x === 'string' ||
      typeof x === 'boolean' ||
      (typeof x === 'number' && Number.isFinite(x))
    )
  )
    refuseSchema(w, 'not a JSON primitive')
}

function admitJson(w: SchemaWalk, x: unknown, depth: number): void {
  countSchemaNode(w, depth)
  if (Array.isArray(x)) schemaArray(w, x, depth + 1, admitJson)
  else if (x && typeof x === 'object')
    for (const [k, y] of schemaEntries(w, x)) {
      w.trail.push(`.${k}`)
      admitJson(w, y, depth + 1)
      w.trail.pop()
    }
  else admitPrimitive(w, x)
}

function admitSchemaNode(w: SchemaWalk, v: unknown, depth: number): void {
  countSchemaNode(w, depth)
  if (typeof v === 'boolean') return // `true` / `false` schemas
  for (const [k, value] of schemaEntries(w, v)) {
    // an absent keyword (JSON drops it, and so does the validator): paid for where it was listed,
    // and no node, so it adds nothing to what each value checked is charged
    if (value === undefined) continue
    w.trail.push(`.${k}`)
    const check = GUEST_SCHEMA_KEYWORDS[k]
    if (!check) refuseSchema(w, `'${k}' is not an admitted keyword`)
    check(w, value, depth)
    w.trail.pop()
  }
}

const sub = (w: SchemaWalk, x: unknown, d: number) =>
  admitSchemaNode(w, x, d + 1)
const finiteNumber = (w: SchemaWalk, x: unknown) =>
  typeof x === 'number' && Number.isFinite(x)
    ? undefined
    : refuseSchema(w, 'not a finite number')
const aString = (w: SchemaWalk, x: unknown) =>
  typeof x === 'string' ? undefined : refuseSchema(w, 'not a string')

/**
 * The closed guest-schema dialect: every admitted keyword and exactly its value type. The
 * keywords are those tosijs-schema ENFORCES (`ENFORCED_KEYWORDS`; `guest-schema.test.ts` checks
 * this table is a subset of it), minus the ones that run host code (`$predicate`) or the host's
 * regex engine (`pattern`, except the library's own), plus annotations that do nothing.
 */
const GUEST_SCHEMA_KEYWORDS: Record<
  string,
  (w: SchemaWalk, v: unknown, depth: number) => void
> = Object.assign(Object.create(null), {
  type: (w: SchemaWalk, v: unknown, d: number) =>
    Array.isArray(v)
      ? schemaArray(w, v, d, (w2, x) =>
          SCHEMA_TYPES.has(x as string)
            ? undefined
            : refuseSchema(w2, 'not a type name')
        )
      : SCHEMA_TYPES.has(v as string) || refuseSchema(w, 'not a type name'),
  properties: (w: SchemaWalk, v: unknown, d: number) => {
    for (const [k, x] of schemaEntries(w, v)) {
      w.trail.push(`.${k}`)
      sub(w, x, d)
      w.trail.pop()
    }
  },
  items: (w: SchemaWalk, v: unknown, d: number) =>
    Array.isArray(v)
      ? schemaArray(w, v, d, (w2, x) => sub(w2, x, d))
      : sub(w, v, d),
  additionalProperties: sub,
  anyOf: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, (w2, x) => sub(w2, x, d)),
  oneOf: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, (w2, x) => sub(w2, x, d)),
  required: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, aString),
  enum: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, admitPrimitive),
  const: admitPrimitive,
  minimum: finiteNumber,
  maximum: finiteNumber,
  exclusiveMinimum: finiteNumber,
  exclusiveMaximum: finiteNumber,
  multipleOf: finiteNumber,
  minLength: finiteNumber,
  maxLength: finiteNumber,
  minItems: finiteNumber,
  maxItems: finiteNumber,
  minProperties: finiteNumber,
  maxProperties: finiteNumber,
  // only the formats this release reviewed: anchored fixed-width regexes and linear scans
  format: (w: SchemaWalk, v: unknown) =>
    v === 'uri'
      ? refuseSchema(w, URI_REFUSAL)
      : typeof v === 'string' && GUEST_FORMATS.has(v)
      ? undefined
      : refuseSchema(w, 'not an admitted format'),
  // only the library's own patterns, by the identity of their text
  pattern: (w: SchemaWalk, v: unknown) =>
    typeof v === 'string' && LIBRARY_PATTERNS.has(v)
      ? undefined
      : refuseSchema(w, "a 'pattern' is compiled by the host's regex engine"),
  title: aString,
  description: aString,
  default: (w: SchemaWalk, v: unknown, d: number) => admitJson(w, v, d + 1),
  examples: (w: SchemaWalk, v: unknown, d: number) => admitJson(w, v, d + 1),
  'x-tjs-undefined': (w: SchemaWalk, v: unknown) =>
    typeof v === 'boolean' ? undefined : refuseSchema(w, 'not a boolean'),
})

/** The formats reviewed for 0.14.0 (all linear). Pinned, not read live from the library, so a
 * new upstream format is not admitted until someone has looked at it; `guest-schema.test.ts`
 * fails if one of these stops being enforced upstream. */
/**
 * `uri` is checked by the host's URL parser, whose cost on Node grows with the string's length
 * times its distinct code points: 0.3 ms for 512 characters, 70 ms for 8 KB, against a validation
 * charge of a constant per value, so an array of references to one string bought tens of seconds
 * for a few hundred fuel (0.14.4 security review). A length cap cannot bring a parse down to what
 * one value is charged, so the format is refused (and `Schema.url`, which carries it, with it:
 * removing `Schema.url` instead would make it `undefined`, which validates anything).
 */
const URI_REFUSAL =
  "format 'uri' is not admitted: the host's URL parser costs more than validation can charge. Check the string yourself (startsWith('https://'))"

export const GUEST_FORMATS: ReadonlySet<string> = new Set([
  'email',
  'uuid',
  'ipv4',
  'date',
  'date-time',
  'emoji',
])

/** The admitted keywords, for the drift test. */
export const GUEST_SCHEMA_KEYWORD_NAMES: readonly string[] = Object.keys(
  GUEST_SCHEMA_KEYWORDS
)

/**
 * An atom input as a string: itself if it is one, else its JSON — charged, as a JSON-escaped
 * TREE, before it is built. `hash`, `storeProcedure` and the console atoms called
 * `JSON.stringify` on guest values first and charged after (or never): a shared-reference DAG
 * became ~500MB for a few fuel (rc.2 seventh re-review B4).
 */
function stringifyInput(ctx: RuntimeContext, v: unknown, op: string): string {
  return typeof v === 'string' ? v : jsonOf(ctx, v, op)
}

/** `JSON.stringify(v)`, charged before it is built. */
function jsonOf(ctx: RuntimeContext, v: unknown, op: string): string {
  allocate(ctx, stringifyBound(ctx, v, undefined), op)
  return JSON.stringify(v) ?? String(v)
}

/** The read-only view of the table for the behavioural probe (`vm-budgets.test.ts`). */
export const methodBudgets = {
  /** Every method name callable on SOME kind (what the transpiler routes to methodCall). */
  names: (): string[] => [
    ...new Set(Object.values(SIGS).flatMap((t) => Object.keys(t))),
  ],
  globals: (): string[] => Object.keys(GLOBAL_SIGS),
  /** The methods that change what they are called on. */
  mutating: (): string[] => [...MUTATING_METHODS],
  kinds: (): string[] => Object.keys(SIGS),
  methodsOf: (kind: string): string[] => Object.keys(SIGS[kind] ?? {}),
  /** `Math`, `JSON`, … as a program reaches them. */
  namespace: (name: string): unknown => builtins[name],
  kindOf: (r: unknown) => kindOf(r),
  /** The gate itself: types, then the bound. Throws where the VM would refuse. */
  bound: (
    name: string,
    receiver: unknown,
    args: unknown[],
    ctx: RuntimeContext
  ) =>
    priceOf(
      ctx,
      signatureOf(ctx, receiver, name, args),
      receiver,
      args,
      `expr.${name}`
    ),
  /** The whole gate, as a program's call meets it: refused, it pays for the look. */
  allow: (
    name: string,
    receiver: unknown,
    args: unknown[],
    ctx: RuntimeContext
  ): boolean =>
    allowCall(
      ctx,
      signatureOf(ctx, receiver, name, args),
      receiver,
      args,
      `expr.${name}`
    ),
  allowGlobal: (
    name: string,
    args: unknown[],
    ctx: RuntimeContext
  ): boolean => {
    checkArgs(ctx, GLOBAL_SIGS[name], args, `${name}()`, `expr.${name}`)
    return allowCall(ctx, GLOBAL_SIGS[name], undefined, args, `expr.${name}`)
  },
  globalBound: (name: string, args: unknown[], ctx: RuntimeContext): number => {
    const sig = GLOBAL_SIGS[name]
    checkArgs(ctx, sig, args, `${name}()`, `expr.${name}`)
    return priceOf(ctx, sig, undefined, args, `expr.${name}`) as number
  },
}

/**
 * Call a guest-callable method through the gate: the one way a data ATOM performs the operation
 * its method twin performs, so the two cannot drift (docs/vm-budgets.md).
 */
/**
 * `Math.random()` and `Date.now()` read what the host granted (#4091), on every route a method
 * call takes (`methodCall` and `guestCall`). Undefined for any other call.
 */
function grantedSource(
  ctx: RuntimeContext,
  receiver: unknown,
  method: string
): number | undefined {
  if (method === 'random' && receiver === builtins.Math)
    return guestRandom(ctx, 'Math.random')
  if (method === 'now' && receiver === builtins.Date)
    return guestNow(ctx, 'Date.now')
  return undefined
}

function guestCall(
  ctx: RuntimeContext,
  receiver: any,
  method: string,
  args: unknown[],
  op: string
): any {
  const sig = signatureOf(ctx, receiver, method, args)
  if (!allowCall(ctx, sig, receiver, args, op))
    return vmMethod(ctx, receiver, method, args)
  const granted = grantedSource(ctx, receiver, method)
  if (granted !== undefined) return granted
  const fn = intrinsicMethod(receiver, method)
  if (typeof fn !== 'function')
    throw new AgentError(
      `'${quoted(method)}' is not a method of this value`,
      op
    )
  return unshareDerived(ctx, receiver, method, fn.apply(receiver, args))
}

/**
 * A response format is a GUEST schema handed to a model server, whose grammar compiler (llama.cpp,
 * outlines) turns a `pattern` into an automaton outside every budget; a host may also validate the
 * reply against it. So its SHAPE is allowlisted — the forms the OpenAI-compatible APIs define — and
 * the schema it carries is admitted like any guest schema. Anything else is refused: a shape this
 * did not anticipate (`{ type: 'json_object', schema }`) passed through unadmitted (rc.2
 * fourteenth re-review M2). Every LLM door calls this, the core `llmPredict` included (M1).
 */
export function admitResponseFormat(
  format: any,
  op: string,
  fuel?: Purse
): any {
  if (format === undefined || format === null) return format
  const keys = format && typeof format === 'object' ? Object.keys(format) : []
  const refuse = (why: string): never => {
    throw new AgentError(
      `responseFormat is not available in AsyncJS: ${why}`,
      op
    )
  }
  if (format.type === 'text' || format.type === 'json_object') {
    if (keys.some((k) => k !== 'type'))
      refuse(`a '${quoted(format.type)}' format takes no other keys`)
    return format
  }
  if (
    format.type !== 'json_schema' ||
    keys.some((k) => k !== 'type' && k !== 'json_schema')
  )
    refuse(
      "use { type: 'json_schema', json_schema: { name, schema } } (Schema.response builds it)"
    )
  const js = format.json_schema
  if (
    !js ||
    typeof js !== 'object' ||
    Object.keys(js).some(
      (k) => !['name', 'strict', 'description', 'schema'].includes(k)
    )
  )
    refuse('json_schema takes name, strict, description and schema')
  // typed, not only named: an untyped field carried any guest value to the server, and the
  // request body serialized it (0.14.5 re-review 2, X1)
  if (js.name != null && typeof js.name !== 'string')
    refuse('json_schema.name must be a string')
  if (js.description != null && typeof js.description !== 'string')
    refuse('json_schema.description must be a string')
  if (js.strict != null && typeof js.strict !== 'boolean')
    refuse('json_schema.strict must be a boolean')
  admitGuestSchema(js.schema, op, schemaReader(fuel, op))
  return format
}

/**
 * Tool definitions carry guest schemas too. The SHAPE is allowlisted —
 * `{ type: 'function', function: { name, description?, parameters?, strict? } }` — and the
 * parameters schema admitted; any other spelling (`input_schema`, a flattened tool) is refused,
 * since an unanticipated shape is exactly what passed unexamined (fifteenth re-review M2).
 */
export function admitTools(tools: any, op: string, fuel?: Purse): any {
  if (tools === undefined || tools === null) return tools
  const refuse = (why: string): never => {
    throw new AgentError(`tools are not available in AsyncJS: ${why}`, op)
  }
  if (!Array.isArray(tools)) refuse('tools must be an array')
  // one for all of them: thousands of tools may share one schema, and it is read for each
  const pay = schemaReader(fuel, op)
  for (const t of tools) {
    if (
      !t ||
      typeof t !== 'object' ||
      t.type !== 'function' ||
      Object.keys(t).some((k) => k !== 'type' && k !== 'function')
    )
      refuse(
        "each tool is { type: 'function', function: { name, parameters } }"
      )
    const fn = t.function
    if (
      !fn ||
      typeof fn !== 'object' ||
      typeof fn.name !== 'string' ||
      Object.keys(fn).some(
        (k) => !['name', 'description', 'parameters', 'strict'].includes(k)
      )
    )
      refuse('a tool function takes name, description, parameters and strict')
    // typed, not only named (0.14.5 re-review 2, X1)
    if (fn.description != null && typeof fn.description !== 'string')
      refuse("a tool's description must be a string")
    if (fn.strict != null && typeof fn.strict !== 'boolean')
      refuse("a tool's strict must be a boolean")
    if (fn.parameters !== undefined) admitGuestSchema(fn.parameters, op, pay)
  }
  return tools
}

/** The options `llmPredict` passes to a model: an allowlist, so no other key (`response_format`,
 * `functions`) carries an unadmitted schema to the provider (fifteenth re-review M2). */
const LLM_OPTION_KEYS = new Set([
  'model',
  'temperature',
  'maxTokens',
  'max_tokens',
  'topP',
  'top_p',
  'stop',
  'seed',
  'responseFormat',
  'tools',
])

/** What each scalar option must be: a provider puts `model` in a URL and the rest in a body
 * (0.14.5 re-review 2, X1: `model` was any guest value). */
const LLM_OPTION_TYPES: Record<string, (v: unknown) => boolean> = {
  model: (v) => typeof v === 'string',
  temperature: (v) => typeof v === 'number' && Number.isFinite(v),
  topP: (v) => typeof v === 'number' && Number.isFinite(v),
  top_p: (v) => typeof v === 'number' && Number.isFinite(v),
  maxTokens: (v) => Number.isInteger(v),
  max_tokens: (v) => Number.isInteger(v),
  seed: (v) => Number.isInteger(v),
  stop: (v) =>
    typeof v === 'string' ||
    (Array.isArray(v) &&
      v.length <= 16 &&
      v.every((x) => typeof x === 'string')),
}

/** A VM-implemented method: the string methods over the VM's regex engine, or Schema's. */
function vmMethod(
  ctx: RuntimeContext,
  receiver: any,
  method: string,
  args: any[]
): unknown {
  return receiver === GUEST_SCHEMA
    ? vmSchemaMethod(ctx, method, args)
    : unshareDerived(
        ctx,
        receiver,
        method,
        vmStringMethod(ctx, receiver, method, args)
      )
}

/**
 * A copy of a string that shares no storage with a longer string it was cut from (0.14.5
 * re-review 10, M1). Engines back a substring with its parent's characters (V8 from 13 characters,
 * JavaScriptCore from 2), and the parent then lives as long as the piece: 100 pieces of 20
 * characters, cut from 8M-character strings, held 800 MB under a 32 MB `maxHeapBytes`, because the
 * heap model prices a string by its own length. A JSON round trip is the one copy measured to
 * release the parent on both engines at every length (`(' ' + s).slice(1)` and padEnd do not on
 * JavaScriptCore), and it is lossless (a lone surrogate is escaped and restored). ~2 ns a
 * character on Node, 0.16 on Bun: within what the producing method already paid to allocate it.
 *
 * Digits are copied by hand: V8's JSON parser finds a short string that writes a number slowly
 * (json-text.ts). `fromCharCode` builds new text, whatever the digits are.
 */
export function unshareString(s: string): string {
  if (isNumberText(s)) {
    const codes: number[] = []
    for (let i = 0; i < s.length; i++) codes.push(s.charCodeAt(i))
    return String.fromCharCode(...codes)
  }
  return s.length < 2 ? s : JSON.parse(JSON.stringify(s))
}

/**
 * String methods whose result can be a PIECE of the receiver. Every string method in the method
 * table is classified, here or with a reason in `derived-strings.test.ts`, which fails on one
 * that is neither.
 */
export const SLICING_STRING_METHODS: ReadonlySet<string> = new Set([
  'at',
  'charAt',
  'match',
  // a long filler argument is cut to fit: the result can hold a slice of the FILLER
  'padEnd',
  'padStart',
  'replace',
  'replaceAll',
  'slice',
  'split',
  'substr',
  'substring',
  'trim',
  'trimEnd',
  'trimLeft',
  'trimRight',
  'trimStart',
])

/**
 * Refuses a parsed JSON value that holds an own `__proto__` key, at any depth. One pass with
 * its own stack (the value came from `JSON.parse`: plain objects and arrays of data).
 */
function refuseProtoKeysIn(root: unknown): void {
  if (root === null || typeof root !== 'object') return
  const stack: object[] = [root]
  while (stack.length) {
    const o = stack.pop() as any
    if (Array.isArray(o)) {
      for (let i = 0; i < o.length; i++)
        if (o[i] !== null && typeof o[i] === 'object') stack.push(o[i])
      continue
    }
    if (Object.prototype.hasOwnProperty.call(o, '__proto__')) refuseProtoKey()
    for (const k of Object.keys(o))
      if (o[k] !== null && typeof o[k] === 'object') stack.push(o[k])
  }
}

/**
 * Steps charged per KEY when an arguments object is copied for a nested program (`runCode`,
 * `agentRun`). The copy is made on every call, and a key copied into a fresh object is 100 to
 * 200 ns on Node (more as the object grows); nothing charged it, so 64,000 keys cost 3.4 fuel a
 * call and 13 to 18 ms (found by `hostile-pace.test.ts`, 0.14.7). 400 steps pay for 800 ns.
 */
export const KEY_COPY_STEPS = 400
function chargeKeysCopied(ctx: RuntimeContext, value: unknown, op: string) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return
  const keys = Object.keys(value)
  regexFuel(ctx, op)(keys.length * KEY_COPY_STEPS)
  // and the copy itself, held for as long as the nested program runs: a measurement sees it (it is
  // that program's root), but until one is due the estimate knew nothing of it, and a program that
  // starts itself holds one a level
  const bytes = ownKeysBytes(value)
  holdForRun(ctx, bytes, op, [], bytes)
}

/**
 * Is this string slow to copy? A derived string is copied by a JSON round trip
 * (`unshareString`), and JSON writes two kinds of character as a six-character escape, which
 * V8 takes 15 to 40 ns to write and read back against 2 for a letter: a LONE surrogate, and a
 * control character other than the five with a short escape (`\b \t \n \f \r`). A slice of
 * 64,000 lone surrogates ran at 350 µs per fuel on Node (found by `hostile-pace.test.ts`,
 * 0.14.7). A string holding either is charged for its length at that rate, once it is copied
 * (the copy is what is tested: see `unsharePieces`).
 *
 * The class is no wider than that on purpose. Its first version took every control character
 * and every surrogate, so a newline, a tab or an emoji tripled what a slice cost, and a
 * program cutting a 900,000-character document into chunks ran out of the default fuel
 * (0.14.7 second re-review, R3-M1): text with those is copied at the ordinary speed.
 */
// eslint-disable-next-line no-control-regex -- the control characters ARE the class
const SIX_CHARACTER_ESCAPE = /[\u0000-\u0007\u000b\u000e-\u001f]/
/** For an engine without `String.prototype.isWellFormed`. */
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const wellFormed: (s: string) => boolean =
  typeof (String.prototype as any).isWellFormed === 'function'
    ? (s) => (s as any).isWellFormed()
    : (s) => !LONE_SURROGATE.test(s)
/**
 * The slow-copy charge for one character, as bytes of the membrane's bill (`chargeWalkFuel`).
 * A function, because the constants it reads are declared further down the module.
 */
function slowCopyBytesPerChar(): number {
  return (
    (UNSHARE_ESCAPED_UNITS_PER_CHAR *
      stringMethods.SCAN_STEPS_PER_CHAR *
      REGEX_FUEL_PER_STEP) /
    FUEL_PER_ALLOCATED_BYTE
  )
}
export function slowToCopy(s: string): boolean {
  return SIX_CHARACTER_ESCAPE.test(s) || !wellFormed(s)
}
export const UNSHARE_ESCAPED_UNITS_PER_CHAR = 7

/** The ONE exit for a string method's result: pieces of the receiver come back as copies. */
function unshareDerived(
  ctx: RuntimeContext,
  receiver: unknown,
  method: string,
  result: unknown
): unknown {
  if (typeof receiver !== 'string' || !SLICING_STRING_METHODS.has(method))
    // `concat`, `repeat` or a list's `join` may give text in pieces
    return typeof result === 'string' ? whole(result) : result
  return unsharePieces(ctx, result, receiver, 0)
}

/** A string, or the strings in a fresh array or match result (its elements, `groups`), copied. */
function unsharePieces(
  ctx: RuntimeContext,
  v: unknown,
  receiver: string,
  depth: number
): unknown {
  if (typeof v === 'string') {
    if (v === receiver || v.length < 2) return v
    // The COPY is what is tested, never the piece: an engine keeps the last string a regex
    // was run on (`RegExp.input`), and a piece shares its parent's characters, so testing the
    // piece kept the whole parent alive until the next regex ran anywhere
    // (`derived-strings.test.ts` saw it, some runs). The charge follows the copy for that
    // reason; what goes unpaid if the fuel ends here is one copy the method already paid for
    // at the plain rate.
    const copy = unshareString(v)
    if (slowToCopy(copy))
      regexFuel(
        ctx,
        'expr.copy'
      )(
        copy.length *
          UNSHARE_ESCAPED_UNITS_PER_CHAR *
          stringMethods.SCAN_STEPS_PER_CHAR
      )
    return copy
  }
  if (depth >= 3 || v === null || typeof v !== 'object') return v
  for (const k of Object.keys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, k)
    if (d && 'value' in d && d.writable)
      setGuestKey(v, k, unsharePieces(ctx, d.value, receiver, depth + 1))
  }
  return v
}

/** Fuel per schema-node × data-node step of validation (a step is a keyword check). */
/** Calibrated against the VM's own rate: at 0.00005 validation bought ~38× more host time per
 * fuel than a loop (rc.2 fifteenth re-review), and it is one synchronous, uninterruptible call. */
export const VALIDATION_FUEL_PER_STEP = 0.002

/**
 * The option every schema check in the VM passes: check the WHOLE value. Without it the schema
 * library looks at a spread of elements in a long array or dictionary, which is a fair default
 * for a form and no check at all for a contract. `schema-whole.test.ts` holds every call to it.
 */
export const WHOLE: { readonly strict: true } = Object.freeze({ strict: true })

/**
 * Charge a validation BEFORE it runs, and answer the steps paid for: its work is (schema nodes) × (data nodes), not their sum —
 * an `anyOf` of 3,300 branches against a 97×97 array ran 630ms for 63 fuel when charged as a
 * sum (rc.2 fourteenth re-review M3). The data's own walk is metered by `treeBytes`.
 */
/**
 * Nodes in data as VALIDATION visits them: per occurrence, so a shared object is counted at
 * every path that reaches it (a WeakSet-deduped count let DAG-shaped arguments validate for
 * 1.7s on 0.25 fuel — fifteenth re-review M3). Stops at `limit`: past it the answer is only
 * "more than the run can afford", and counting further would be the unbounded work itself.
 */
export function countPaths(
  value: unknown,
  limit: number,
  // Data levels below the root to count. A validator descends one data level per schema level,
  // so a validation's paths stop at the schema's depth (plus one: the deepest level's keys are
  // enumerated); past it, even a cycle is not walked.
  maxDepth = Infinity
): number {
  if (limit < 1) return 1
  let n = 1
  // One element at a time: listing a whole array's, to count them, held several times the array
  // before the limit was looked at.
  type Place = { v: any; keys: string[] | undefined; len: number; at: number }
  const open = (v: any): Place => {
    const keys = Array.isArray(v) ? undefined : Object.keys(v)
    return { v, keys, len: keys ? keys.length : v.length, at: 0 }
  }
  const isOpen = (v: unknown, d: number) =>
    d < maxDepth && v !== null && typeof v === 'object'
  const stack: Place[] = isOpen(value, 0) ? [open(value)] : []
  while (stack.length) {
    const top = stack[stack.length - 1]
    if (top.at >= top.len) {
      stack.pop()
      continue
    }
    const x = top.v[top.keys ? top.keys[top.at] : top.at]
    top.at++
    if (++n > limit) return n
    if (isOpen(x, stack.length)) stack.push(open(x))
  }
  return n
}

function chargeValidation(
  ctx: RuntimeContext,
  shape: SchemaShape,
  data: unknown,
  op: string
): number {
  if (!ctx.fuel) return 0
  const schemaNodes = shape.nodes
  // Data nodes as the validator visits them: PER PATH (`countPaths`). This counted
  // `treeBytes(...).nodes`, a walk that stops at the heap headroom, so a shared-reference value
  // validated 2^k paths for the few nodes walked before it stopped: 10.8 s for 83 fuel (0.14.4
  // security review). The count stops at what the remaining fuel affords, so it never walks
  // more than it charges; and at the heap's worth of slots, the most a plain tree held in this
  // run can have, so `fuel: Infinity` does not make a shared value's expansion free.
  const perPath = Math.max(1, schemaNodes) * VALIDATION_FUEL_PER_STEP
  const ceiling = Math.floor((ctx.maxHeapBytes ?? MAX_HEAP_BYTES) / 8)
  const affordable = Math.min(
    ceiling,
    Math.floor(Math.max(0, ctx.fuel.current) / perPath)
  )
  const paths = countPaths(data, affordable, shape.depth + 1)
  if (paths > affordable) {
    if (affordable < ceiling) {
      // it needs more than all the fuel left; a caught refusal must not walk again for free
      ctx.fuel.current = 0
      throw new AgentError('Out of Fuel', op)
    }
    ctx.fuel.current -= ceiling * VALIDATION_FUEL_PER_STEP // the count's own walk
    throw new AgentError(
      `Too large to validate: over ${ceiling} values once shared values are expanded`,
      op
    )
  }
  if ((ctx.fuel.current -= paths * perPath) <= 0)
    throw new AgentError('Out of Fuel', op)
  return paths * Math.max(1, schemaNodes)
}

/**
 * Fuel per step of the VM's own schema check (`Work` in `schema-check.ts`): a step takes at most
 * 25 nanoseconds of either engine, and a unit of fuel buys 100 microseconds.
 */
export const SCHEMA_STEP_FUEL = 0.00025

/** The most steps one check may take where fuel cannot stop it (`fuel: Infinity`): 1 s, or 2. */
export const MAX_UNPAID_STEPS = 40_000_000

/** What the steps of a check are paid from: the run's fuel, or what will be left of it. */
export interface Purse {
  current: number
}

/**
 * Pays for a schema check's steps as they are taken. A check is charged an estimate before it
 * begins (schema nodes × data paths, `VALIDATION_FUEL_PER_STEP` each), which covers an ordinary
 * one; `estimate` is that many. Every step past what it paid for is charged here, so a check
 * costs what it takes, whatever the schema and the text in the value are made of.
 */
export function stepsPaidFrom(
  purse: Purse | undefined,
  estimate: number,
  op: string
): SchemaWork {
  const paid = (estimate * VALIDATION_FUEL_PER_STEP) / SCHEMA_STEP_FUEL
  const metered = purse !== undefined && Number.isFinite(purse.current)
  let steps = 0
  return (n) => {
    const before = Math.max(steps, paid)
    steps += n
    if (!metered) {
      if (steps <= MAX_UNPAID_STEPS) return
      throw new AgentError(
        `Too much work to check against a schema: over ${MAX_UNPAID_STEPS} steps`,
        op
      )
    }
    if (steps > before) {
      purse.current -= (steps - before) * SCHEMA_STEP_FUEL
      if (purse.current <= 0) {
        purse.current = 0
        throw new AgentError('Out of Fuel', op)
      }
    }
  }
}

/** Steps it takes to read one node or key of a schema, in order to admit it. */
export const SCHEMA_READ_STEPS = 2

/**
 * A guest's schema (or, with `example`, an example) admitted, and the check of `data` against it paid
 * for: the estimate, charged, and the meter for the rest (`stepsPaidFrom`). The estimate covers what
 * reading the schema took, as it covers the steps of an ordinary check.
 *
 * No copy is made of the schema, because nothing runs between the admission and the check that
 * could change it, and a copy cost its text, which nothing charged (0.14.10 re-review).
 */
function toCheck(
  ctx: RuntimeContext,
  data: unknown,
  x: unknown,
  op: string,
  example = true
): { schema: unknown; work: SchemaWork } {
  const pay = schemaReader(ctx.fuel, op)
  const before = ctx.fuel?.current
  const shape = admitGuestSchemaShape(
    example ? convertExampleToSchema(x, pay) : x,
    op,
    pay
  )
  // paid as it was read; now given back, and counted against the estimate instead
  if (before !== undefined) ctx.fuel.current = before
  const work = stepsPaidFrom(
    ctx.fuel,
    chargeValidation(ctx, shape, data, op),
    op
  )
  work(pay.steps)
  return { schema: shape.schema, work }
}

/** The one way the VM strips a value to a schema: `filter`, and a v1 `return` schema. */
function stripCharged(
  ctx: RuntimeContext,
  data: unknown,
  x: unknown,
  op: string,
  example = true
): Stripped {
  const { schema, work } = toCheck(ctx, data, x, op, example)
  return stripToSchema(data, schema, setGuestKey, work)
}

/** The guest's `filter(data, schema)`: `data` with what the schema does not declare removed. */
function guestFilter(ctx: RuntimeContext, data: unknown, x: unknown): unknown {
  const stripped = stripCharged(ctx, data, x, 'filter')
  if (!stripped.ok) throw new Error(stripped.error)
  return stripped.value
}

/** A schema or example, as an ADMITTED plain-JSON copy: what guest code may hold and validate
 * against. The copy is made only after admission proved the tree plain data, and paid for. */
function admittedSchema(x: unknown, op: string, pay: SchemaReader): any {
  return structuredClone(
    admitGuestSchemaShape(convertExampleToSchema(x, pay), op, pay).schema
  )
}

/** The guest Schema namespace's methods: arguments admitted, results plain JSON built only from
 * admitted parts, output bounded before it is built, validation charged before it runs. */
function vmSchemaMethod(
  ctx: RuntimeContext,
  method: string,
  args: any[]
): unknown {
  const op = `Schema.${method}`
  // Per method (fourteenth/fifteenth re-review M1): a constructor's result mirrors its
  // arguments' tree (a copy, plus the wrapping keywords); `isValid` allocates only the admitted
  // copy of its SCHEMA — charging 32× its data refused ordinary 2MB payloads.
  allocate(
    ctx,
    method === 'isValid'
      ? 2 * treeBytes(ctx, args[1]).bytes + 512
      : 4 * treeBytes(ctx, args).bytes + 512,
    op
  )
  const pay = schemaReader(ctx.fuel, op) // one for the call, however many schemas it is given
  const each = (list: unknown[]) => list.map((x) => admittedSchema(x, op, pay))
  const primitives = (list: unknown[]) => {
    for (const v of list)
      if (
        !(
          v === null ||
          typeof v === 'string' ||
          typeof v === 'boolean' ||
          (typeof v === 'number' && Number.isFinite(v))
        )
      )
        throw new AgentError(`${op} takes JSON primitives`, op)
    return list
  }
  switch (method) {
    case 'object': {
      const props = args[0]
      if (!props || typeof props !== 'object' || Array.isArray(props))
        throw new AgentError(`${op} takes an object of schemas`, op)
      const properties: Record<string, unknown> = Object.create(null)
      const required: string[] = []
      for (const k of Object.keys(props)) {
        const d = Object.getOwnPropertyDescriptor(props, k)!
        if (!('value' in d))
          throw new AgentError(`${op}: '${quoted(k)}' is an accessor`, op)
        assertSafeProperty(k)
        const schema = admittedSchema(d.value, op, pay)
        setGuestKey(properties, k, schema)
        const type = schema?.type
        if (!(Array.isArray(type) && type.includes('null'))) required.push(k)
      }
      return {
        type: 'object',
        properties: copyOwn({}, properties),
        required,
        additionalProperties: false,
      }
    }
    case 'array':
      return { type: 'array', items: admittedSchema(args[0], op, pay) }
    case 'record':
      return {
        type: 'object',
        additionalProperties: admittedSchema(args[0], op, pay),
      }
    case 'union':
      return { anyOf: each(args[0]) }
    case 'tuple':
      return {
        type: 'array',
        items: each(args[0]),
        minItems: args[0].length,
        maxItems: args[0].length,
      }
    case 'enum': {
      const values = primitives(args[0])
      const type = values.every((v) => typeof v === 'string')
        ? 'string'
        : values.every((v) => typeof v === 'number')
        ? 'number'
        : undefined
      return type ? { type, enum: [...values] } : { enum: [...values] }
    }
    case 'const':
      return { const: primitives([args[0]])[0] }
    case 'fromExample':
    case 'infer':
      return admittedSchema(args[0], op, pay)
    case 'response':
      return {
        type: 'json_schema',
        json_schema: {
          name: args[0],
          strict: true,
          schema: admittedSchema(args[1], op, pay),
        },
      }
    case 'isValid': {
      const { schema, work } = toCheck(ctx, args[0], args[1], op)
      return checkSchema(args[0], schema, undefined, work)
    }
  }
  throw new AgentError(`'${quoted(method)}' is not a Schema method`, op)
}

/** The regex engine's meter for this run: its work, as fuel, refused when the fuel runs out. */
function regexFuel(ctx: RuntimeContext, op: string): Charge {
  return (n: number) => {
    if (!ctx.fuel) return
    if ((ctx.fuel.current -= n * REGEX_FUEL_PER_STEP) <= 0)
      throw new AgentError('Out of Fuel', op)
  }
}

/** The VM-implemented string methods (`string-methods.ts`), metered against this run. */
function vmStringMethod(
  ctx: RuntimeContext,
  s: string,
  method: string,
  args: any[]
): unknown {
  const op = `expr.${method}`
  const steps = regexFuel(ctx, op)
  const meters = {
    alloc: (bytes: number) => allocate(ctx, bytes, op),
    steps,
    // each call into the regex engine, beyond the work it counts
    call: () => steps(REGEX_STEPS_PER_CALL),
  }
  try {
    switch (method) {
      case 'replace':
        return stringMethods.replace(s, args[0], args[1], meters)
      case 'replaceAll':
        return stringMethods.replaceAll(s, args[0], args[1], meters)
      case 'match':
        return countedMatch(stringMethods.match(s, args[0], meters))
      case 'search':
        return stringMethods.search(s, args[0], meters)
      case 'split':
        return stringMethods.split(s, args[0], args[1], meters)
      case 'normalize':
        return stringMethods.normalize(s, args[0], meters)
      case 'localeCompare':
        return stringMethods.localeCompare(s, args[0], meters)
      case 'indexOf':
        return stringMethods.indexOf(s, args[0], args[1], meters)
      case 'includes':
        return stringMethods.indexOf(s, args[0], args[1], meters) !== -1
      case 'lastIndexOf':
        return stringMethods.lastIndexOf(s, args[0], args[1], meters)
    }
  } catch (e: any) {
    if (e instanceof RegexError || e instanceof TypeError)
      throw new AgentError(reduceThrown(e), op)
    throw e
  }
  throw new AgentError(`'${quoted(method)}' is not a VM string method`, op)
}

/** The method allowlist: every name callable on some kind. */
const SAFE_METHOD_NAMES: ReadonlySet<string> = new Set(methodBudgets.names())

// Built-ins that are NOT available with helpful messages
const unsupportedBuiltins: Record<string, string> = Object.assign(
  Object.create(null),
  {
    RegExp:
      'RegExp is not available. Use string methods or the regexMatch atom.',
    Promise: 'Promise is not needed. All operations are implicitly async.',
    Map: 'Map is not available. Use plain objects instead.',
    WeakSet: 'WeakSet is not available.',
    WeakMap: 'WeakMap is not available.',
    Symbol: 'Symbol is not available.',
    Proxy: 'Proxy is not available.',
    Reflect: 'Reflect is not available.',
    Function:
      'Function constructor is not available. Define functions normally.',
    eval: 'eval is not available. Code is compiled, not evaluated.',
    setTimeout: 'setTimeout is not available. Use the delay atom.',
    setInterval: 'setInterval is not available. Use while loops with delay.',
    fetch: 'fetch is not available. Use the httpFetch atom.',
    require: 'require is not available. Atoms must be registered with the VM.',
    import: 'import is not available. Atoms must be registered with the VM.',
    process:
      'process is not available. AsyncJS runs in a sandboxed environment.',
    window: 'window is not available. AsyncJS runs in a sandboxed environment.',
    document:
      'document is not available. AsyncJS runs in a sandboxed environment.',
    global: 'global is not available. AsyncJS runs in a sandboxed environment.',
    globalThis: 'globalThis is not available. Use builtins directly.',
  }
)

/** Fuel cost per expression node evaluation */
const EXPR_FUEL_COST = 0.01

/** Fuel cost per character for string operations (1 fuel per ~10KB) */
const STRING_FUEL_PER_CHAR = 0.0001
/**
 * Fuel per byte an operation allocates (`allocate`): a UTF-16 character is 2 bytes, so this is
 * `STRING_FUEL_PER_CHAR` per character, the rate concatenation has always paid.
 */
export const FUEL_PER_ALLOCATED_BYTE = STRING_FUEL_PER_CHAR / 2

/** Fuel cost per element for array allocation operations */
const ARRAY_FUEL_PER_ELEMENT = 0.001

/**
 * O(1) size hint for a value — the operand "width" an atom's work scales with.
 *
 * Deliberately shallow: reading `.length` / `Object.keys().length` is cheap, and a
 * metering function whose own cost scales with the input is the bug it exists to
 * prevent. Deep structure is charged when the atom's *result* is measured
 * (`chargeForSize` below), so a deep operand still pays on the way out.
 */
function sizeHint(v: any): number {
  if (typeof v === 'string') return v.length
  if (Array.isArray(v)) return v.length
  if (v && typeof v === 'object') return Object.keys(v).length
  return 0
}

/**
 * Charge fuel proportional to the size of an atom's operand or result, and fail
 * closed when the budget is gone.
 *
 * **This is the `==` bug class generalized.** A flat `cost:` charges the same fuel
 * for one element as for two million, so any atom whose work scales with operand
 * SIZE is a fuel-bypass: measured before this existed, `jsonStringify` of a
 * 2,000,000-element array cost 1.2 fuel and completed under a 10-fuel budget.
 * Fuel that doesn't track work isn't a budget, it's decoration.
 *
 * Cost model: strings by character, arrays/objects by element/key — the same
 * constants `methodCall` already uses for allocating expression methods, so the
 * expression and atom paths meter identically (they diverged, which is how this
 * survived: `JSON.stringify` in an *expression* charged, the `jsonStringify`
 * *atom* did not).
 *
 * @returns false if fuel is exhausted (caller must stop; ctx.error is set).
 */
/**
 * Hard ceiling on the bytes a single run may hold live in guest scope.
 *
 * Fuel meters *cumulative* work, which bounds how much a program can allocate over
 * its lifetime but says nothing about how much it holds at once. Measured: string
 * doubling (`x = x + x`) charges correctly, yet at the ~10KB-per-fuel rate a
 * legitimate 100,000-fuel budget still buys roughly a gigabyte of live string. Fuel
 * is a *time* budget; this is the *space* budget, and you need both — a run that
 * exhausts host memory has taken the process down regardless of how honestly it paid
 * for the privilege.
 */
/** @internal */
export const MAX_HEAP_BYTES = 64 * 1024 * 1024 // 64MB

/**
 * Fuel charged per node visited while measuring a value's retained size.
 *
 * Matched to ARRAY_FUEL_PER_ELEMENT: walking a structure to measure it is the same order
 * of work as walking it to copy it, and the two must be priced alike or the cheaper one
 * becomes the bypass.
 */
const HEAP_WALK_FUEL_PER_NODE = 0.001

/**
 * Bounded, cycle-safe byte estimate for a guest value.
 *
 * Stops as soon as it exceeds `cap`: **the estimator must never become the cost it is
 * trying to measure** (the same discipline as `sizeHint`). That sentence was already
 * written here, and the code did not honour it — see `trackHeapWrite`, which called this
 * on every bind with `cap` set to the ABSOLUTE 64MB ceiling, so the early exit could only
 * fire for values that were about to abort the run anyway.
 *
 * Reports `nodes` as well as `bytes` so the caller can charge fuel for the walk. A
 * traversal that costs the guest nothing is a fuel bypass however carefully it is bounded
 * in space: it is synchronous, so neither the per-atom nor the run-level timeout can
 * preempt it.
 *
 * Shared references are counted once (`seen`), which is a deliberate UNDER-estimate of
 * retained bytes and an accurate estimate of walk cost. The previous comment claimed
 * overestimating shared refs was deliberate and fail-closed; the WeakSet directly
 * contradicted it, so the claim is now gone rather than merely wrong.
 */
/** A pointer: the cost of a slot in an array, Map, Set or object, whatever it holds. */
const SLOT_BYTES = 8

/**
 * A slot of an object with more than WIDE_KEYS keys. The engines keep such an object as a table of
 * its own, not as a shape its likes share. Measured with its name's text: 43 to 68 bytes a key on
 * Node from 20 keys, where 16 cost 11, and 45 on Bun from 200.
 */
const WIDE_SLOT_BYTES = 88
const WIDE_KEYS = 16
const slotBytesOf = (keys: number): number =>
  keys > WIDE_KEYS ? WIDE_SLOT_BYTES : SLOT_BYTES

/** What a boundary's copy is made of (`membraneValue`): anything else in one was put there since. */
const isCrossedData = (v: unknown): boolean =>
  typeof v !== 'function' &&
  (typeof v !== 'object' ||
    v === null ||
    Array.isArray(v) ||
    isPlainObject(v) ||
    v instanceof Date)

function estimateBytes(
  value: any,
  cap: number,
  /** Filled with every object the walk counted (reconcile re-seeds `measured` from it). */
  counted?: WeakSet<object>,
  /** The run's sequences of names: a step that is new to them is charged, and joins them. */
  sequences?: NameSequences,
  /** Of what a host's atom may have added to: what isn't plain data is the atom's, and counts for nothing. */
  handed = false
): { bytes: number; nodes: number } {
  let bytes = 0
  let nodes = 0
  const seen = counted ?? new WeakSet<object>()
  const stack = [value]
  while (stack.length && bytes <= cap) {
    const v = stack.pop()
    nodes++
    if (v === null || v === undefined) continue
    const t = typeof v
    if (t === 'string') {
      bytes += textBytes(v as string)
      continue
    }
    // The guest value domain, checked HERE — in the walk every bound value, every insertion and
    // every reconcile already makes to charge memory — so a value that would put a host function
    // or a builtin namespace into guest state is refused whatever produced it (an argument read,
    // an atom result such as `pick` of a wrapper; rc.2 sixteenth re-review B1, B2). One walk
    // charges and checks; there is no producer list to keep complete.
    if (handed && !isCrossedData(v)) continue
    if (t === 'function') throw notGuestData()
    if (t !== 'object') continue // its slot was charged by the container
    if (seen.has(v)) continue
    seen.add(v)
    if (NAMESPACE_OBJECTS.has(v)) throw notGuestData()
    bytes += Array.isArray(v) ? LIST_BYTES : objectBytes(4)
    // a guest Set's membership index (VM-held): one more slot per item
    // a guest Set's membership index, which the walk cannot reach (SET_INDEX is a WeakMap): its
    // own cost, and each member's entry in the slot loop below (re-review 10, M2)
    const setIndex = isGuestSet(v)
    if (setIndex) bytes += SET_INDEX_BYTES
    // a compiled regex retains its program behind a hidden symbol the key walk cannot see
    if (isGuestRegex(v)) bytes += regexBytes(v)
    if (ArrayBuffer.isView(v)) {
      bytes += (v as ArrayBufferView).byteLength
    } else if (v instanceof ArrayBuffer) {
      bytes += v.byteLength
    } else if (Array.isArray(v)) {
      // EVERY slot holds a pointer, whatever is in it. A `null`/`undefined` slot, or a second
      // reference to an already-counted object, used to cost nothing — so
      // `Array.from({ length: 4e6 })` held ~256MB under a 1MB cap (rc.2 fourth re-review B2).
      // The slot is charged here, by the container; the element adds only its own body.
      bytes += (slotsHeld(v) - v.length) * SLOT_BYTES
      for (let i = 0; i < v.length && bytes <= cap; i++) {
        bytes += SLOT_BYTES
        // (an engine may hold a list of numbers alone without the pointers, and may not)
        if (typeof v[i] === 'number') bytes += numberBytes(v[i])
        // a guest Set member's index entry, and a long member's digest (guest-key-map.ts)
        if (setIndex) bytes += memberIndexBytes(v[i])
        stack.push(v[i])
      }
      // a host's array may hold more under names, and the program can read it there
      if (NAMED_ARRAYS.has(v))
        for (const k of Object.keys(v)) {
          if (isArrayIndex(k)) continue
          bytes += propertyBytes(k)
          stack.push((v as any)[k])
          if (bytes > cap) break
        }
    } else if (v instanceof Map) {
      for (const [k, mv] of v) {
        bytes += ENTRY_BYTES
        stack.push(k)
        stack.push(mv)
        if (bytes > cap) break
      }
    } else if (v instanceof Set) {
      for (const sv of v) {
        bytes += SLOT_BYTES
        stack.push(sv)
        if (bytes > cap) break
      }
    } else if (!(v instanceof Date)) {
      // Own DATA properties only — never `v[k]`, which runs a getter. A getter's result is not
      // stored memory, and running one is executing host code mid-measurement: a host object can
      // carry getters, and a tosijs-schema builder's `.optional` returns
      // a NEW builder on every read, so walking `Schema` by `v[k]` never terminated.
      // One descriptor at a time: reading them all at once built a descriptor per key and a
      // dictionary of them, ~10 times the bytes the walk counts, in one synchronous call no
      // ceiling saw (a million-key object: +258 MB peak under a 64 MB ceiling; 0.14.4 security
      // review L9). And it can stop at the cap.
      const keys = Object.keys(v)
      // a scope's names have a price of their own (`scopeNameBytes`), which covers the table
      const scope = SCOPE_STATES.has(v)
      const slot = scope ? SLOT_BYTES : slotBytesOf(keys.length)
      bytes += objectBytes(keys.length) - objectBytes(4) + indexKeysBytes(keys)
      if (sequences && !scope && keys.length <= WIDE_KEYS)
        bytes += sequences.add(keys)
      for (const k of keys) {
        bytes += propertyBytes(k, slot)
        const d = Object.getOwnPropertyDescriptor(v, k)
        if (d && 'value' in d) {
          if (typeof d.value === 'number') bytes += numberBytes(d.value)
          stack.push(d.value)
        }
        if (bytes > cap) break
      }
    }
  }
  return { bytes, nodes }
}

/**
 * An O(1) stand-in for "have these contents changed?", used to qualify the identity fast
 * path in `trackHeapWrite`.
 *
 * Only arrays get a real witness. In-place mutation does NOT rely on it: every mutation
 * charges what it adds as it happens (`accountMutation`), and re-stamps the witness so a later
 * re-bind of the same reference is not charged twice. `-1` means "no witness available",
 * which is stable — a non-array that keeps its identity keeps its fast path.
 *
 * It must stay O(1). Anything that walks the value defeats the purpose of the fast path
 * and reintroduces the quadratic it was added to remove.
 */
function heapWitness(value: unknown): number {
  return Array.isArray(value) ? value.length : -1
}

/**
 * Charge for a heap walk and STOP if that charge exhausted the budget.
 *
 * This is the invariant `cost-invariant.test.ts` exists to protect — every evaluation step
 * charges fuel >= c*(work it performs). Measured before the charge existed at all: 500
 * rebinds of a 300k-element array burned 28.8 SECONDS of pegged CPU for 50.2 fuel, versus
 * 1ms for a benign program charged the identical 50.2.
 *
 * Shared because it was written once with the check and once without, in two branches of
 * the same function.
 */
function chargeHeapWalk(
  ctx: RuntimeContext,
  nodes: number,
  op: string
): boolean {
  if (!ctx.fuel) return true
  ctx.fuel.current -= nodes * HEAP_WALK_FUEL_PER_NODE
  if (ctx.fuel.current > 0) return true
  // Claim the failure only if OUR charge is what crossed zero. If the budget was already
  // gone when we got here, the op that spent it owns the diagnosis — stealing the
  // attribution would point the user at the innocent `varSet` after an expression burned
  // the whole budget one step earlier.
  if (!ctx.error) {
    // The canonical message, not a bespoke one. Fuel exhaustion is a single condition and
    // consumers match on it; a second wording for the same thing is a trap for anyone who
    // wrote `err.message === 'Out of Fuel'`. The op carries the detail.
    //
    // No `before > 0` guard. Attribution was the reason for it — don't blame this op if the
    // budget was already gone when we arrived — but it left a hole in the CONTRACT its
    // callers document: "returns false ⇒ caller stops, and `ctx.error` is set". Entering
    // with `fuel <= 0` and no error yet returned false with nothing set, so the caller
    // aborted silently and the run reported success. `!ctx.error` already preserves the
    // attribution in the case that motivated the guard (an earlier op's error is left
    // alone); the guard only added the failure mode.
    ctx.error = new AgentError('Out of Fuel', op)
  }
  return false
}

/**
 * The heap-ceiling failure, in ONE wording.
 *
 * Both exits from `trackHeapWrite` built this error independently, and the two texts had
 * already drifted apart in whitespace and line breaks — the exact duplication this release
 * spent several commits removing elsewhere. A consumer matching on the message would have
 * seen two different strings for one condition depending on which path tripped.
 */
/**
 * Methods that change their receiver IN PLACE — the Array mutators, and the guest Set's. The
 * list is checked against BEHAVIOUR, not maintained by hand: `heap-mutation.test.ts` calls
 * every method `methodCall` permits on every receiver kind and fails on any that mutates and
 * is missing here.
 */
const MUTATING_METHODS: ReadonlySet<string> = new Set([
  'copyWithin',
  'fill',
  'pop',
  'push',
  'reverse',
  'shift',
  'sort',
  'splice',
  'unshift',
  // the guest Set (`builtins.Set`)
  'add',
  'remove',
  'clear',
])

/** May guest code call `method` at all? (For the behavioural guards.) */
export function isGuestCallableMethod(method: string): boolean {
  return SAFE_METHOD_NAMES.has(method)
}

/** Does `methodCall` treat `method` as mutating its receiver? (For the behavioural guard.) */
export function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method)
}

/** The binding a receiver expression is reached through: `a` for `a`, `a.b[i]`, … */
function receiverRoot(node: any, ctx: RuntimeContext): string | undefined {
  for (let n = node; n && typeof n === 'object'; n = n.object) {
    if (n.$expr === 'ident') return n.name
    if (n.$expr !== 'member') return undefined
  }
  // v1: a bare string names a binding (`'list'`, `'obj.items'`)
  if (typeof node === 'string' && (ctx.astVersion ?? 1) < 2)
    return node.split('.')[0]
  return undefined
}

/**
 * Charge what an IN-PLACE mutation adds to the heap budget, BEFORE it is inserted.
 *
 * The heap ledger is kept at BIND time, and a mutation binds nothing: a transpiled
 * `arr.push(x)` statement (or `a.fill(s)`, `set.add(x)`, `a.splice(0, 0, …)`) grew a held
 * value with no write for `trackHeapWrite` to see — 20MB under a 1MB cap (rc.2 second
 * re-review B2). So the doors that mutate in place (`methodCall`, the `push` atom, `memoize`)
 * call this with what they insert, charged to the run's estimate (`chargeHeap`), which a true
 * measurement corrects before any run fails. The same walk refuses a value that is not guest
 * data; doing it BEFORE the insertion means a refused value is never left inside a structure a
 * guest `catch` could reach (seventeenth re-review). `restampReceiver` runs after.
 *
 * `inFlight` is the part of all this that the running step has in flight already: see `chargeHeap`.
 */
function chargeInsertion(
  ctx: RuntimeContext,
  inserted: unknown[],
  op: string,
  /**
   * What the insertion makes beside them: slots, names, copies. ONE charge for all of it: a second one,
   * made while nothing holds the values yet, may measure, and would forget them.
   */
  more = 0,

  inFlight = 0
): boolean {
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  const { bytes, nodes } = estimateBytes(
    inserted,
    Math.max(0, cap - ctx.heapAccount.bytes) + LIST_BYTES,
    undefined,
    (ctx.heapAccount.names ??= new NameSequences())
  )
  if (!chargeHeapWalk(ctx, nodes, op)) return false
  // The list they were handed over in is not inserted: its bytes are taken off, so they were added to the
  // room the walk had, or near the ceiling it stopped before the first value and counted nothing. And a
  // measurement is told of them, since no root holds them yet.
  return chargeHeap(
    ctx,
    bytes - LIST_BYTES + more,
    op,
    inserted,
    more,
    inFlight
  )
}

/**
 * The bytes of text and numbers `fill`/`copyWithin` add past what `chargeInsertion` charged: `fill(v, start,
 * end)` writes v into every slot of its range (one occurrence already charged), `copyWithin(t,
 * start, end)` duplicates the strings in the range it copies. Ranges are read as the methods read
 * them (relative indices, clamped). O(range), and the range is the guest's own array.
 */
function repeatedBytes(
  arr: unknown[],
  method: string,
  args: unknown[]
): number {
  const len = arr.length
  const own = (x: unknown) =>
    typeof x === 'string'
      ? textBytes(x)
      : typeof x === 'number'
      ? numberBytes(x)
      : 0
  // what the range held before: those occurrences go (the model counts a string per slot)
  const held = (from: number, n: number) => {
    let bytes = 0
    for (let i = 0; i < n; i++) bytes += own(arr[from + i])
    return bytes
  }
  if (method === 'fill') {
    const v = args[0]
    const start = clampIndex(toInt(args[1], 0), len)
    const end = clampIndex(toInt(args[2], len), len)
    const n = Math.max(0, end - start)
    // NET growth: n copies of v, less the one chargeInsertion charged and what the range held
    // (re-review 8: fill(s) then fill(t) was refused for strings already gone)
    return Math.max(0, (n - 1) * own(v) - held(start, n))
  }
  // copyWithin(target, start, end): the copied range's strings, less what the target range held
  const target = clampIndex(toInt(args[0], 0), len)
  const start = clampIndex(toInt(args[1], 0), len)
  const end = clampIndex(toInt(args[2], len), len)
  const count = Math.max(0, Math.min(end - start, len - target))
  return Math.max(0, held(start, count) - held(target, count))
}

/** Re-stamp the receiver's binding AFTER an insertion, so a later re-bind of the same reference
 * is not charged for the growth a second time. */
function restampReceiver(ctx: RuntimeContext, receiver: unknown): void {
  const name = receiverRoot(receiver, ctx)
  if (name !== undefined) {
    const owner = ownerOf(ctx, name)
    const ledger =
      owner === ctx.state ? ctx.heapPerKey : STATE_LEDGERS.get(owner)
    const entry = ledger?.get(name)
    if (entry && entry.ref === owner[name])
      entry.witness = heapWitness(entry.ref)
  }
}

/**
 * THE heap ceiling: charge `bytes` to the run, and fail only if the TRUE live heap is over.
 *
 * The estimate only grows — every bind and every in-place insertion adds to it, and nothing is
 * ever refunded — so it is never below what is actually live. Refunds were the defect: the
 * ledger accounted bytes per binding NAME, but memory belongs to VALUES, which are aliased,
 * mutated and outlive their names. Refunding a name's bytes when its scope ended freed memory
 * still reachable through another binding (~40MB under a 1MB cap); never refunding an alias's
 * growth rejected programs whose live heap was 4KB (rc.2 third re-review B1, M1). Four review
 * rounds of patching which name to charge were moving the error around, not removing it.
 *
 * When the estimate crosses the cap, `reconcileHeap` measures what is actually live and the
 * estimate becomes that. So: no escape (the estimate is an upper bound, and the run fails only
 * on a measurement), and no false rejection (it fails only when the measurement is over).
 *
 * `pending` are values about to become live that no root holds yet (the value being bound).
 */
function chargeHeap(
  ctx: RuntimeContext,
  bytes: number,
  op: string,
  pending: unknown[],
  /** Bytes about to exist that no walk can see yet (a mutation not yet made): counted on top of
   * the measurement, which would otherwise forgive them (re-review 7, M2). */
  unmeasured = 0,
  /** Of `unmeasured`, what the running step has in flight as well: kept in the estimate, since the step
   * lets go of its own count when it ends, but not held against the ceiling twice. */
  inFlight = 0
): boolean {
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  const account = ctx.heapAccount
  account.bytes += bytes
  if (account.bytes + account.transient <= cap) return true
  const live = reconcileHeap(ctx, pending, op)
  if (live === undefined) return false // the measurement itself ran out of fuel
  account.bytes = live + unmeasured
  const holds = account.bytes + Math.max(0, account.transient - inFlight)
  if (holds > cap) {
    ctx.error = heapLimitError(holds, cap, op)
    return false
  }
  return true
}

/** Equality never converts its operands in AJS (`==` is footgun-free `===`), so it may compare
 * objects: by identity. */
const EQUALITY_OPS = new Set(['==', '!=', '===', '!=='])

/**
 * Refuse an object/array where AJS needs a primitive. JavaScript would convert it with
 * ToPrimitive/ToString — for an array, its whole string form, recursively — which is an
 * allocation no budget sees. Refused rather than charged (Tonio, 2026-10-02): no agent program
 * means `arr < 5`, and an explicit conversion (`arr.join(',')`, `JSON.stringify(obj)`) says
 * what it costs.
 */
function primitiveOperand(x: unknown, what: string, op: string): void {
  if (x !== null && (typeof x === 'object' || typeof x === 'function'))
    throw new AgentError(
      `${what} needs a string, number, boolean or null, not ${
        Array.isArray(x)
          ? 'an array'
          : typeof x === 'function'
          ? 'a function'
          : 'an object'
      } — convert it explicitly (e.g. arr.join(','), JSON.stringify(obj))`,
      op
    )
}

/** Reading a string as a number reads all of it: charged by its length, past the free length. */
function chargeToNumber(ctx: RuntimeContext, x: unknown, op: string): void {
  if (
    typeof x === 'string' &&
    x.length > COMPARE_FREE_CHARS &&
    ctx.fuel &&
    (ctx.fuel.current -= x.length * STRING_FUEL_PER_CHAR) <= 0
  )
    throw new AgentError('Out of Fuel', op)
}

/**
 * `a + b + c + …` as ONE n-ary sum: the operands left to right (as JavaScript evaluates them),
 * then a fold — numeric while both sides are, string from the first string on. The string part
 * is bounded once, from every remaining operand, before anything is built (I1).
 *
 * One charge, not one per `+`: a template literal is a left-nested chain, and charging each
 * partial result kept every prefix in flight, so `${big}a${1}b` was refused where `a${1}b${big}`
 * fitted (rc.2 sixth re-review M4). And once the result is charged, the operands' own in-flight
 * bytes are released: the result's bound already covers their content.
 */
function evaluateSum(node: any, ctx: RuntimeContext): unknown {
  const operands: any[] = []
  let n = node
  while (n && n.$expr === 'binary' && n.op === '+') {
    operands.unshift(n.right)
    n = n.left
  }
  operands.unshift(n)
  const frame = ctx.allocFrame
  const before = frame ? frame.bytes : 0
  const values = operands.map((o) => {
    const v = evaluateExpr(o, ctx)
    primitiveOperand(v, "'+'", 'expr.concat')
    return v
  })
  let acc: any = values[0]
  let i = 1
  while (
    i < values.length &&
    typeof acc !== 'string' &&
    typeof values[i] !== 'string'
  )
    acc = acc + values[i++]
  if (i < values.length || typeof acc === 'string') {
    let bound = stringFormBound(ctx, acc)
    for (let j = i; j < values.length; j++)
      bound += stringFormBound(ctx, values[j])
    allocate(ctx, bound, 'expr.concat')
    while (i < values.length) acc = acc + values[i++]
    acc = whole(acc)
    // the operands are consumed into the result, whose bound covers them
    if (frame) {
      const operandBytes = Math.max(0, frame.bytes - bound - before)
      frame.bytes -= operandBytes
      ctx.heapAccount.transient -= operandBytes
    }
  }
  return acc
}

/**
 * An upper bound, in bytes, on `String(x)` — what concatenation or stringification allocates.
 * A string is its own length; a scalar's string form is short; an object's is bounded by its
 * deep size (an array's `toString` joins its elements, recursively), with headroom for numbers,
 * which print longer than the 8-byte slot they occupy. The walk is charged like any heap walk.
 */
function stringFormBound(ctx: RuntimeContext, x: unknown): number {
  if (typeof x === 'string') return x.length * 2
  if (x === null || typeof x !== 'object') return SCALAR_STRING_BYTES
  return treeBytes(ctx, x).bytes
}

/** A native Date's longest print (`toString`, with the name of its time zone), in UTF-16 bytes. */
const DATE_PRINT_BYTES = 256

/**
 * The size of a value as a TREE — every PATH to a node counted, as printing or flattening it
 * visits them — for the printers (`join`, `JSON.stringify`, `flat`, `toString`, Schema-from-
 * example). `estimateBytes` counts each object once, which is right for MEMORY but not for
 * output: an eight-level, ten-wide DAG of shared arrays is a few hundred bytes of memory and
 * 400M characters of `join` (rc.2 sixth re-review B1). A cycle is not followed (an ancestor set,
 * not a global one), and the walk stops once past the heap cap — anything larger is refused
 * anyway. Every visit is charged as a heap walk.
 */
function treeBytes(
  ctx: RuntimeContext,
  x: unknown,
  json = false
): {
  bytes: number
  slots: number
  nodes: number
  depth: number
  truncated: boolean
  /** numbers among the scalars (an array's toLocaleString prints each long) */
  numbers: number
  /** keys in objects that have more than WIDE_KEYS, which a copy holds at the wide price */
  wideKeys: number
} {
  // Stop at the HEADROOM left, not the whole cap: past it the caller refuses anyway, and a walk
  // to the full cap was up to `maxHeapBytes` of synchronous host work before any fuel was
  // charged (rc.2 seventh re-review M2). Fuel is charged AS the walk goes, every 1024 nodes.
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  const account = ctx.heapAccount
  const limit = account
    ? Math.max(0, cap - account.bytes - account.transient)
    : cap
  let bytes = 0
  let slots = 0
  let nodes = 0
  let numbers = 0
  let wideKeys = 0
  // The walk's WORK, charged as it goes (every 1024 units): a node, plus three for each key an
  // object node reads, plus a tenth per character `jsonLength` scans. Charged by nodes alone, an object of a
  // million keys or a 20M-character string was one node, and a catch loop repeated the walk for
  // its own fuel (0.14.4 security review M11: up to 1.1 ms per fuel).
  let work = 0
  let charged = 0
  const chargeWalk = () => {
    if (work - charged >= 1024) {
      if (!chargeHeapWalk(ctx, work - charged, 'expr.measure'))
        throw new AgentError('Out of Fuel', 'expr.measure')
      charged = work
    }
  }
  let depth = 0
  const ancestors = new Set<object>()
  // entries: [value, isExit, depth]
  const stack: Array<[unknown, boolean, number]> = [[x, false, 1]]
  // Where the walk is in each open list. A list is read one element at a time: queueing them all
  // held several times the list, and did its work, before the limit was looked at.
  const places: Array<{ list: unknown[]; at: number }> = []
  while (stack.length && bytes <= limit) {
    const [v, exit, d] = stack.pop()!
    if (exit) {
      const place = places[places.length - 1]
      if (place?.list === v) {
        if (place.at < place.list.length) {
          bytes += 2
          stack.push([v, true, d], [place.list[place.at++], false, d + 1])
          continue
        }
        places.pop()
      }
      ancestors.delete(v as object)
      continue
    }
    nodes++
    work++
    chargeWalk()
    if (d > depth) depth = d
    if (typeof v === 'string') {
      // JSON escapes a control character, a quote, a backslash or a lone surrogate — up to six
      // characters for one (rc.2 seventh re-review M3)
      if (json) {
        work += Math.ceil(v.length / 10)
        chargeWalk()
      }
      bytes += (json ? jsonLength(v) : v.length) * 2 + 4
      continue
    }
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'number') numbers++
      bytes += SCALAR_STRING_BYTES
      continue
    }
    if (ancestors.has(v)) continue // a cycle: printed as '' (join) or refused (JSON)
    ancestors.add(v)
    stack.push([v, true, d])
    bytes += 8
    const contents = v
    if (Array.isArray(contents)) {
      slots += contents.length
      places.push({ list: contents, at: 0 })
    } else if (contents instanceof Date) {
      // a host's Date, printed: its zone's name may be long
      bytes += DATE_PRINT_BYTES
    } else {
      // one descriptor at a time, charged per key, stopping at the ceiling (reading them all
      // at once materialised every descriptor before any of it was charged)
      const keys = Object.keys(contents)
      if (keys.length > WIDE_KEYS) wideKeys += keys.length
      for (const k of keys) {
        work += 3 // a key and its descriptor: ~60 to 120 ns, three walk units
        chargeWalk()
        bytes += (json ? jsonLength(k) : k.length) * 2 + 8
        slots++
        const desc = Object.getOwnPropertyDescriptor(contents, k)
        if (desc && 'value' in desc) stack.push([desc.value, false, d + 1])
        if (bytes > limit) break
      }
    }
  }
  if (work > charged && !chargeHeapWalk(ctx, work - charged, 'expr.measure'))
    throw new AgentError('Out of Fuel', 'expr.measure')
  const truncated = bytes > limit
  // A stopped walk's counts are not bounds: report it as over the cap, and say it stopped.
  return {
    bytes: truncated ? cap + 1 : bytes,
    slots,
    nodes,
    depth,
    truncated,
    numbers,
    wideKeys,
  }
}

/** A string's length once JSON-escaped. */
function jsonLength(s: string): number {
  let n = s.length
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20) n += 5 // \u00XX (or \n, shorter)
    else if (c === 0x22 || c === 0x5c) n += 1
    else if (c >= 0xd800 && c <= 0xdfff) {
      const pair =
        c <= 0xdbff &&
        i + 1 < s.length &&
        s.charCodeAt(i + 1) >= 0xdc00 &&
        s.charCodeAt(i + 1) <= 0xdfff
      if (pair) i++
      else n += 5 // a lone surrogate: \uXXXX
    }
  }
  return n
}

/** The longest string form of a scalar (a double is at most ~24 characters), in bytes. */
const SCALAR_STRING_BYTES = 64

/**
 * THE gate in front of every allocation that depends on runtime data (docs/vm-budgets.md, I1).
 *
 * `bytes` is an upper bound on what the operation is about to allocate, computed from its INPUTS
 * — never measured from its output, because a budget checked after the allocation has already
 * lost: `'x'.repeat(5e8)` built 1GB and then charged fuel; `Array.from({ length: 3e8 })` charged
 * nothing (rc.2 fifth re-review B2). Charges fuel in proportion, then admits the bytes against
 * the heap ceiling as TRANSIENT — in-flight memory of the step now executing, which no root can
 * see and which is released when the step ends (`exec`). Throws on refusal; the step wrapper turns
 * that into the run's error, attributed to the step.
 */
export function allocate(
  ctx: RuntimeContext,
  bytes: number,
  op: string,
  /** how many of them are the tables of number-like names, which cost less fuel (`TABLE_FUEL`) */
  tables = 0
): void {
  if (!(bytes > 0)) return
  // Larger than the whole ceiling (or unbounded — a measuring walk that had to stop): refused as
  // what it is, before any fuel is charged. It reported 'Out of Fuel' with fuelUsed Infinity.
  const ceiling = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  if (bytes > ceiling) throw heapLimitError(bytes, ceiling, op)
  if (ctx.fuel) {
    ctx.fuel.current -= paidBytes(bytes, tables) * FUEL_PER_ALLOCATED_BYTE
    if (ctx.fuel.current <= 0) throw new AgentError('Out of Fuel', op)
  }
  reserve(ctx, bytes, op)
}

/** The bytes that fuel is paid for, of `bytes` with `tables` among them. */
const paidBytes = (bytes: number, tables: number): number =>
  bytes - tables * (1 - TABLE_FUEL)

/**
 * Whether the heap has room for so many bytes beside what the run holds and has in flight. Reserves nothing.
 * `crossing` is a value of the program's on its way out, which nothing else may hold: `l.pop()`.
 */
function roomBeside(
  ctx: RuntimeContext,
  op: string,
  ...crossing: unknown[]
): HasRoom {
  return (bytes) => {
    const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
    const account = ctx.heapAccount
    if (!account) return bytes <= cap
    if (account.bytes + account.transient + bytes <= cap) return true
    const live = reconcileHeap(ctx, crossing, op)
    if (live === undefined) return false // out of fuel, which is what will be said
    account.bytes = live
    return live + account.transient + bytes <= cap
  }
}

/** The memory half of `allocate`: admits the bytes against the ceiling, in flight until the step ends. */
function reserve(ctx: RuntimeContext, bytes: number, op: string): void {
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  const account = ctx.heapAccount
  if (account.bytes + account.transient + bytes > cap) {
    const live = reconcileHeap(ctx, [], op)
    if (live === undefined) throw new AgentError('Out of Fuel', op)
    account.bytes = live
    if (live + account.transient + bytes > cap)
      throw heapLimitError(live + account.transient + bytes, cap, op)
  }
  account.transient += bytes
  account.built = (account.built ?? 0) + bytes
  if (ctx.allocFrame) ctx.allocFrame.bytes += bytes
}

/**
 * Measure, once a run has built a quarter of its ceiling since the last time (a walk is paid for, as fuel).
 * The estimate reaches the ceiling by itself where every charge is right, and each review found one that was not: a program
 * could keep a hundred ceilings there. Now a charge that is forgotten hides about a quarter.
 *
 * It only ever RAISES the estimate. A step around this one may hold what no root does yet, and lowering
 * the estimate to what was found would forgive it.
 */
function measureIfDue(ctx: RuntimeContext, op: string): void {
  const account = ctx.heapAccount
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  if ((account.built ?? 0) < cap / 4) return
  const live = reconcileHeap(ctx, [], op)
  if (live === undefined) return // out of fuel, and says so
  // with what is in flight, which the walk may have found too: a list a loop is reading is a root
  account.bytes = Math.max(account.bytes, live - account.transient)
  if (live > cap) ctx.error ??= heapLimitError(live, cap, op)
}

/**
 * The true live heap: one walk, one shared `seen` set (so a value reachable twice counts
 * once), over every registered root plus `pending`. Charged as a heap walk — it is O(live),
 * and runs only when the estimate has crossed the cap; after it, the next one is at least
 * (cap − live) charged bytes away. A program that holds close to the cap and keeps
 * reallocating pays for repeated walks in fuel, and so fails by fuel rather than hanging.
 */
function reconcileHeap(
  ctx: RuntimeContext,
  pending: unknown[],
  op: string
): number | undefined {
  // The estimate is about to be REPLACED by what is live now, so "already measured into the
  // estimate" stops being true of a value no longer reachable from a root. Cleared for the walk
  // (the value fast path in `trackHeapWrite` relies on it), then re-seeded below with exactly the
  // values the walk counted.
  ctx.heapAccount.measured = undefined
  ctx.heapAccount.built = 0
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  // Re-seeded with what this walk counted: those values ARE in the live total now, so rebinding
  // one costs a pointer. Clearing without re-seeding re-walked a large value on every rebind near
  // the cap, quadratic (cumulative review 4).
  const counted = new WeakSet<object>()
  // the engines drop a sequence with the last object that has it, and so does this
  const names = new NameSequences()
  const [roots, handed, looked] = rootsOf(ctx)
  const own = estimateBytes([...roots, ...pending], cap, counted, names)
  const given = handed.length
    ? estimateBytes(handed, cap, counted, names, true)
    : { bytes: 0, nodes: 0 }
  const bytes = own.bytes + given.bytes
  const nodes = own.nodes + given.nodes
  ctx.heapAccount.measured = counted
  ctx.heapAccount.names = names
  // What each live scope's names hold beyond what the walk counts for a property: charged when
  // the name was bound (`setStateVar`), so a measurement without it would forgive the charge.
  // Listing them is a second look at each name, paid for like the walk's.
  let bound = 0
  let listed = looked
  for (const root of ctx.heapRoots) {
    if (bytes + bound > cap) break
    if (!SCOPE_STATES.has(root)) continue
    const own = Object.keys(root)
    listed += own.length
    const replaced = REPLACED.get(root)
    for (const name of own)
      bound += scopeNameBytes(name) * (replaced?.has(name) ? 2 : 1)
  }
  if (!chargeHeapWalk(ctx, nodes + listed, op)) return undefined
  return bytes + bound
}

/**
 * What the run's estimate stands at, and what a measurement would find now, changing nothing: for the test
 * that holds the first to the second (`heap-estimate.test.ts`).
 *
 * @internal
 */
export function heapReading(ctx: RuntimeContext): {
  estimate: number
  live: number
} {
  const [roots, handed] = rootsOf(ctx)
  const counted = new WeakSet<object>()
  const names = new NameSequences()
  let live =
    estimateBytes(roots, Infinity, counted, names).bytes +
    estimateBytes(handed, Infinity, counted, names, true).bytes
  for (const root of ctx.heapRoots)
    if (SCOPE_STATES.has(root))
      for (const name of Object.keys(root))
        live += scopeNameBytes(name) * (REPLACED.get(root)?.has(name) ? 2 : 1)
  return { estimate: ctx.heapAccount.bytes, live }
}

function heapLimitError(total: number, cap: number, op: string): AgentError {
  return new AgentError(
    `Heap limit exceeded: guest state holds ~${Math.round(
      total / 1048576
    )}MB, ` +
      `limit ${Math.round(
        cap / 1048576
      )}MB. Fuel bounds total work; this bounds peak ` +
      `memory. Raise it with the maxHeapBytes run option if the workload genuinely ` +
      `needs it.`,
    op
  )
}

/**
 * Account a value being bound into guest scope against the run's live-heap ceiling.
 *
 * Charges what the bind adds to the run's estimate (`chargeHeap`), never refunding the value
 * it replaces — see `chargeHeap` for why. The per-scope ledger survives only to make re-binds
 * CHEAP: it remembers which reference each name was last measured at, so re-binding an
 * unchanged value costs nothing and a grown array costs only its new tail.
 *
 * @returns false if the ceiling is exceeded (caller must stop; ctx.error is set).
 */
function trackHeapWrite(
  ctx: RuntimeContext,
  key: string,
  value: any,
  op: string,
  ownerLedger?: Map<string, HeapEntry>
): boolean {
  const cap = ctx.maxHeapBytes ?? MAX_HEAP_BYTES
  ledgerFor(ctx.state, ctx.heapPerKey)
  const ledger = ownerLedger ?? ctx.heapPerKey
  const prevEntry = ledger.get(key)
  const witness = heapWitness(value)

  // IDENTITY FAST PATH: the same reference, unchanged since it was measured, is already in
  // the estimate. (Without this, an accumulator loop re-walked an unchanged value on every
  // bind — quadratic on the most ordinary AJS program there is.) In-place growth re-stamps
  // the witness when it is charged (`accountMutation`), so it never hides here.
  if (
    prevEntry &&
    prevEntry.ref === value &&
    prevEntry.witness === witness &&
    typeof value === 'object'
  )
    return true

  // VALUE FAST PATH: memory belongs to VALUES, not names. A value this run has already measured
  // is in the estimate, and every in-place growth since was charged at the insertion, before it
  // happened (`chargeInsertion`; AsyncJS has no member assignment). So binding it under ANOTHER
  // name adds one pointer, not a re-walk: `let p = o` inside a loop body (a new binding each
  // iteration) re-walked all of `o` every time, quadratic in fuel and time where rc.1 was linear
  // (rc.2 cumulative review M1). The per-name path above is the special case of this.
  if (
    value !== null &&
    typeof value === 'object' &&
    ctx.heapAccount.measured?.has(value)
  ) {
    ledger.set(key, { size: 0, ref: value, witness })
    return chargeHeap(ctx, SLOT_BYTES, op, [])
  }

  // APPEND FAST PATH: the same array, longer — measure only the new tail, so accumulating
  // stays linear.
  const appended =
    prevEntry &&
    prevEntry.ref === value &&
    Array.isArray(value) &&
    witness > prevEntry.witness
  const headroom = Math.max(0, cap - ctx.heapAccount.bytes)
  const { bytes, nodes } = estimateBytes(
    appended ? value.slice(prevEntry!.witness) : value,
    headroom,
    undefined,
    (ctx.heapAccount.names ??= new NameSequences())
  )
  // Charge for the walk: every evaluation step charges fuel >= c*(work it performs)
  // (`cost-invariant.test.ts`). Measured before this existed: 500 re-binds of a 300k-element
  // array burned 28.8 SECONDS of CPU for 50.2 fuel.
  if (!chargeHeapWalk(ctx, nodes, op)) return false
  ledger.set(key, {
    size: (appended ? prevEntry!.size : 0) + bytes,
    ref: value,
    witness,
  })
  if (value !== null && typeof value === 'object')
    (ctx.heapAccount.measured ??= new WeakSet()).add(value)
  return chargeHeap(ctx, bytes, op, []) // already written: the root holds it
}

/**
 * THE ONLY WAY to bind a name into guest scope.
 *
 * Two guards belong together and were applied separately, so each was present at some
 * sites and absent at others:
 *
 *   - `assertSafeProperty` — a guest variable named `__proto__`/`constructor` would
 *     otherwise mutate the scope object's prototype
 *   - `trackHeapWrite` — the live-heap ceiling (`maxHeapBytes`)
 *
 * `varSet`/`constSet` had both. `varsLet` and `varsImport` had only the first, so the heap
 * ceiling was bypassed COMPLETELY by the two atoms whose whole job is binding variables:
 * verified, the identical doubling program routed through `varsLet` held a 1GB string
 * under the 64MB default cap, and `varsImport` bound a 40MB argument under a 1KB cap. The
 * loop binds (`map`/`filter`/`reduce`/`forEach`) and the catch binding had neither.
 *
 * A ceiling with an unguarded door is not a ceiling, and the way this happened is
 * instructive: nobody decided `varsLet` should be exempt — the accounting was added to the
 * two atoms someone was looking at. `src/vm/state-writes.test.ts` now fails on any bare
 * `ctx.state[…] =` outside this function, so the next binding atom cannot be written
 * without it.
 *
 * ## `alias`
 *
 * Binds without heap accounting, for a value that is ALREADY retained by something else
 * and so adds no new live bytes. Exactly one caller qualifies: the loop variable of
 * `map`/`filter`/`find`/`reduce`, which is a reference INTO the array being iterated.
 *
 * Accounting it was wrong twice over. It double-counted — the array is already on the
 * ledger (or is a program literal, bounded by the program) and the item is part of it — and
 * because a fresh item cannot hit the identity fast path, every iteration ran a full
 * `estimateBytes` walk. That made loop cost SIZE-SENSITIVE, which `cost-invariant.test.ts`
 * explicitly promises it is not: measured against 0.13.0-beta.1, `filter` over 5000 records
 * went from 101.2 fuel flat to 116.2 shallow / 166.2 deep. Deployed agents with budgets
 * tuned on an earlier release start failing on unchanged code.
 *
 * `alias` is NOT a general escape hatch, and the accumulator of `reduce` is the case that
 * shows why: `acc` is rebuilt each iteration and can grow without bound, so it stays fully
 * accounted. The rule is "this value is already retained elsewhere", not "this binding is
 * in a loop".
 *
 * @returns false if a limit was hit (caller must stop; ctx.error is set).
 */
function setStateVar(
  ctx: RuntimeContext,
  key: string,
  value: unknown,
  op: string,
  opts?: { alias?: boolean; owner?: Record<string, any> }
): boolean {
  assertSafeProperty(key)
  // `owner`: the scope object that holds the binding (`varAssign`), charged to ITS ledger.
  const target = opts?.owner ?? ctx.state
  // THE const rule, at the one place every scope write passes: a write may not land on a
  // const binding of the scope it writes. One rule serves both kinds of write, because it asks
  // about the scope actually written — a declaration writes the current scope (so a block
  // `let x` may shadow an outer `const x`), an assignment writes the owner (so it may not
  // reassign one). Per-site checks drifted: three atoms walked to the nearest owner for a
  // write to the current scope and refused legal JavaScript, while `varsImport`, `varsLet` and
  // `catch` checked nothing (rc.2 second re-review B1).
  if (constAt(target, key))
    throw new Error(`Cannot reassign const variable '${quoted(key)}'`)
  const ledger =
    target === ctx.state ? undefined : STATE_LEDGERS.get(target) ?? undefined
  if (target !== ctx.state && !ledger)
    throw new Error(
      `Internal: no heap ledger for the scope that owns '${quoted(
        key
      )}' — refusing an unaccounted write`
    )
  // WRITE FIRST, then account: the value this bind replaces is no longer live, and a
  // measurement taken before the write counted both — so `s = s + 'a'` was rejected at half the
  // cap (rc.2 fourth re-review M1). A failed charge rolls the write back. (Since the allocation
  // gate, this is defence in depth: the gate already counts old + new when the new value is
  // BUILT, which is the true peak — so a mutation test cannot tell the two orders apart.)
  const had = Object.prototype.hasOwnProperty.call(target, key)
  const previous = target[key]
  target[key] = value
  // A bind ENDS the in-flight life of what this step allocated: the value is now held by a
  // scope (and charged below), and every other intermediate it was computed from is garbage.
  // Left in the frame until the step ended, the value counted twice — `let a = Array.from({
  // length: 1e5 })` was refused at half the cap. (Alias binds move nothing, so they keep it.)
  if (!opts?.alias && ctx.allocFrame && ctx.allocFrame.bytes) {
    ctx.heapAccount.transient -= ctx.allocFrame.bytes
    ctx.allocFrame.bytes = 0
  }
  // a traced step may have the text this takes the place of (`REPLACED`)
  const replaced =
    typeof previous === 'string' && had ? REPLACED.get(target) : undefined
  const last = replaced?.get(key)
  replaced?.set(
    key,
    (ctx.heapAccount.replaced = (ctx.heapAccount.replaced ?? 0) + 1)
  )
  const rollback = () => {
    if (last === undefined) replaced?.delete(key)
    else replaced?.set(key, last)
    if (had) target[key] = previous
    else
      delete target[key]
      // The ledger and the measured set have it too, and the ledger kept a value that was refused where no root
      // reaches it. (An entry only spares a walk: without one, the name's old value is measured again.)
    ;(ledger ?? ctx.heapPerKey).delete(key)
    if (typeof value === 'object' && value !== null)
      ctx.heapAccount.measured?.delete(value)
  }
  let charged: boolean
  try {
    // A new NAME is charged whatever it holds, an alias included: only its value is held elsewhere.
    charged =
      (had ||
        chargeHeap(ctx, propertyBytes(key) + scopeNameBytes(key), op, [])) &&
      (!replaced ||
        last !== undefined ||
        chargeHeap(ctx, scopeNameBytes(key), op, [])) &&
      (opts?.alias === true || trackHeapWrite(ctx, key, value, op, ledger))
  } catch (e) {
    // a REFUSED value (not guest data) must not stay bound: a guest `catch` could reach it
    rollback()
    throw e
  }
  if (!charged) {
    rollback()
    return false
  }
  return true
}

function chargeForSize(ctx: RuntimeContext, value: any, op: string): boolean {
  if (!ctx.fuel) return true
  const n = sizeHint(value)
  if (n > 0) {
    ctx.fuel.current -=
      typeof value === 'string'
        ? n * STRING_FUEL_PER_CHAR
        : n * ARRAY_FUEL_PER_ELEMENT
  }
  if (ctx.fuel.current <= 0) {
    ctx.error = new AgentError('Out of Fuel', op)
    return false
  }
  return true
}

/**
 * Evaluates an expression node against the runtime context.
 * This replaces JSEP for new code - expressions are already parsed by Acorn.
 * Each node evaluation consumes a small amount of fuel to prevent runaway expressions.
 */
/**
 * Evaluate an expression to a GUEST VALUE. The guest value domain is closed: data (JSON-like
 * values, with Set, Date and regex as data) — never a host function or a builtin
 * namespace. Enforced HERE, where every expression's value is produced, not at the read sites
 * where an instance was once observed: the `member` guard alone left idents (`parseInt`),
 * namespace copies (`Object.values(Math)`), `toJSON` and dot-paths open (rc.2 fifteenth
 * re-review B1). The only positions that may name a function or namespace are the ones that CALL
 * or READ FROM it — a method call's receiver and a member read's object — which use
 * `evaluateCallable` and check their own results.
 */
export function evaluateExpr(node: ExprNode, ctx: RuntimeContext): any {
  return guestValue(evaluateCallable(node, ctx))
}

/** Refuse a host function or builtin namespace as a guest value. */
export function guestValue<T>(v: T): T {
  if (
    typeof v === 'function' ||
    (v && typeof v === 'object' && NAMESPACE_OBJECTS.has(v as any))
  )
    throw new AgentError(
      'A function or builtin namespace is not a value in AsyncJS: call it (e.g. Math.max(a, b), s.trim())',
      'expr'
    )
  return v
}

/**
 * A value an AST holds as DATA, on its way to an agent: a literal's value, or a bare value in an
 * expression position. A primitive goes as it is. An array or object never goes as itself: the
 * AST may be a stored procedure every run shares, a host's cached object, or a guest's own value
 * built for agentRun's inline route, so handing it out let one run's write reach the next run,
 * the next caller and the store's memory (0.14.4 review B1, and re-reviews R2, M1, D1 and N1:
 * freezing or normalising at the store each missed a route). The two exits are here, for data in
 * an expression, and `resolveValue`, for data in a step field; they share the rule and the
 * charge (copyCharge). In a v2 AST, which the transpiler writes, an array or object in an
 * expression is an 'array' or 'object' node, so one held as data is refused, as is a non-data
 * object anywhere. A v1 AST (hand-built, a persisted format) gets a copy, charged as it is built.
 * A Date is copied in either.
 */
function astData(value: unknown, ctx: RuntimeContext): unknown {
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) {
    copyCharge(ctx, 1, 'expr.literal')
    return new Date(value.getTime())
  }
  if ((ctx.astVersion ?? AST_VERSION_LEGACY) >= 2)
    throw new AgentError(
      `An AST holds ${
        Array.isArray(value)
          ? 'an array'
          : Object.getPrototypeOf(value) === Object.prototype ||
            Object.getPrototypeOf(value) === null
          ? 'an object'
          : 'a non-data object'
      } as data where a value is evaluated: write it as an 'array' or 'object' node (the transpiler writes nothing else)`,
      'expr'
    )
  return copyAstData(value, ctx)
}

/**
 * The copy `astData` makes, a tree, each container charged before it is built (copyCharge), so a
 * DAG or a huge array is refused at the heap ceiling, not built. Own data properties only (an
 * accessor is refused, never run); a class instance becomes a plain object of its own data, as
 * the VM can read nothing else of it; a cycle is refused.
 *
 * A list of what is open, and no recursion: a program a guest builds nests as deep as its fuel lets it, and
 * the host's stack ended at about 1,300 blocks.
 */
function copyAstData(
  v: unknown,
  ctx: RuntimeContext,
  /**
   * For a program a guest built (`subAgentProgram`): what was copied, so that a part it shares stays shared, as
   * it ran before it was copied at all. Its texts are charged too: nothing else that is sure to last has them.
   */
  made?: Map<object, unknown>
): unknown {
  type Open =
    | { list: unknown[]; out: unknown[]; at: number }
    | { from: object; keys: string[]; out: object; at: number }
  const open: Open[] = []
  const around = new Set<object>()
  /** What `x` becomes: itself, or a copy that is filled in its turn. */
  const take = (x: unknown): unknown => {
    if (made && typeof x === 'string')
      allocate(ctx, textBytes(x), 'expr.literal')
    if (x === null || typeof x !== 'object') return x
    if (around.has(x))
      throw new AgentError(
        'An AST holds cyclic data: it cannot be copied',
        'expr'
      )
    if (made?.has(x)) return made.get(x)
    if (x instanceof Date) {
      copyCharge(ctx, 1, 'expr.literal')
      return new Date(x.getTime())
    }
    let out: object
    if (Array.isArray(x)) {
      copyCharge(ctx, x.length, 'expr.literal')
      refuseAccessors(x)
      const list: unknown[] = []
      // (a list we made has no accessor, so nobody needs to look through it)
      if (made) PLAIN_LISTS.add(list)
      open.push({ list: x, out: list, at: 0 })
      out = list
    } else {
      const keys = Object.keys(x)
      copyCharge(ctx, keys.length, 'expr.literal', keys)
      open.push({ from: x, keys, out: (out = {}), at: 0 })
    }
    around.add(x)
    made?.set(x, out)
    return out
  }
  const copy = take(v)
  for (let top = open.at(-1); top; top = open.at(-1)) {
    const at = top.at++
    if ('list' in top) {
      if (at < top.list.length) pushItem(top.out, top.list, at, take)
      else {
        open.pop()
        around.delete(top.list)
      }
    } else if (at < top.keys.length) {
      const key = top.keys[at]
      setGuestKey(top.out, key, take(ownDataValue(top.from, key)))
    } else {
      open.pop()
      around.delete(top.from)
    }
  }
  return copy
}

/** An expression in a position that may name a function or namespace (a call's receiver, a
 * member read's object). Everything else goes through `evaluateExpr`. */
function evaluateCallable(node: ExprNode, ctx: RuntimeContext): any {
  // Handle non-expression values (literals passed directly)
  if (node === null || node === undefined) {
    return node
  }
  if (typeof node !== 'object' || !('$expr' in node)) {
    // A bare value where an expression goes: AST data (astData).
    return astData(node, ctx)
  }

  // Consume fuel for each expression node evaluation
  if (ctx.fuel) {
    ctx.fuel.current -= EXPR_FUEL_COST
    if (ctx.fuel.current <= 0) {
      throw new Error('Out of Fuel')
    }
  }

  switch (node.$expr) {
    case 'literal':
      // AST data (astData): never frozen in place (0.14.4 re-review R1/R2: the value may be the
      // guest's or the host's), never handed out as itself (B1, N1).
      return astData(node.value, ctx)

    case 'ident': {
      astName(node.name, 'An identifier')
      // Look up in state first, then args, then builtins.
      //
      // `own`, never `in`: `in` walks the PROTOTYPE CHAIN, and the key is guest-controlled.
      // `ctx.state` and `ctx.args` are ordinary object literals, so a guest naming
      // `constructor`, `toString`, `valueOf`, `hasOwnProperty` and seven other inherited
      // members resolved to real host functions here — past the allowlist, which only ever
      // described `builtins`' OWN keys. Reproduced before the fix (fuel 400, no capabilities):
      //   `return { v: constructor('abc') }`  ->  {"v":"abc"}   (host Object, guest args)
      //   `return { v: toString() }`          ->  "[object Undefined]"
      // The maps are `Object.create(null)` now too, so this is belt and braces — but `state`
      // and `args` are built elsewhere and cannot be fixed at their declaration.
      if (scopeHas(ctx.state, node.name)) {
        return ctx.state[node.name]
      }
      if (scopeHas(ctx.args, node.name)) {
        return argValue(ctx, node.name)
      }
      // Check builtins (Math, JSON, Array, etc.)
      if (own(builtins, node.name)) {
        return builtins[node.name]
      }
      // Check for unsupported builtins and give helpful error
      if (own(unsupportedBuiltins, node.name)) {
        throw new Error(unsupportedBuiltins[node.name])
      }
      return undefined
    }

    case 'member': {
      // may be a namespace (`Math.PI`); the member's own result is checked by `evaluateExpr`
      const obj = evaluateCallable(node.object, ctx)

      // Short-circuit for optional chaining
      if (node.optional && (obj === null || obj === undefined)) {
        return undefined
      }

      // Property is either a static string or a computed expression node (e.g. arr[i])
      const prop =
        typeof node.property === 'object' && node.property !== null
          ? evaluateExpr(node.property, ctx)
          : node.property
      // A key is a string or a number. An object key was converted with ToString — an array's
      // full string form, built for free (rc.2 sixth re-review B2).
      primitiveOperand(prop, 'a computed key', 'expr.member')
      assertSafeProperty(String(prop))

      const value = guestMember(obj, prop)
      // A member read never hands guest code a host FUNCTION: a method is something to call, not
      // a value to hold. Held, it could be called on another receiver or spliced onto a harmless
      // object — a stolen builder `validate` ran a smuggled pattern on the host's regex engine
      // (rc.2 fourteenth re-review B1), and `'a'.toUpperCase` was the same hole, carded earlier.
      // A Set, Date or regex is DATA with VM-supplied methods (round 13): reading one of those
      // methods gets the same instructive refusal, not a silent `undefined`.
      if (
        typeof value === 'function' ||
        (value === undefined &&
          typeof prop === 'string' &&
          (isGuestSet(obj) || isGuestDate(obj) || isGuestRegex(obj)) &&
          typeof intrinsicMethod(obj, prop) === 'function')
      )
        throw new AgentError(
          `'${quoted(
            prop
          )}' is a method: call it — a method is not a value in AsyncJS`,
          'expr.member'
        )
      return value
    }

    case 'binary': {
      // a string, checked before anything quotes it (the label below was built from whatever
      // the AST held; 0.14.5 pre-release review B1)
      astName(node.op, 'An operator')
      if (node.op === '+') return evaluateSum(node, ctx)
      const left = evaluateExpr(node.left, ctx)
      const right = evaluateExpr(node.right, ctx)
      // Operators take primitives (Tonio, 2026-10-02: "refuse it"). JavaScript converts an
      // object operand with ToPrimitive — an array becomes its full string form — so `arr < 5`
      // or `arr * 2` built that string for free; and nothing in agent code means it.
      if (!EQUALITY_OPS.has(node.op)) {
        primitiveOperand(left, `'${node.op}'`, 'expr.binary')
        primitiveOperand(right, `'${node.op}'`, 'expr.binary')
      }
      // comparing two strings reads their characters (re-review 9, M2)
      if (
        typeof left === 'string' &&
        typeof right === 'string' &&
        (EQUALITY_OPS.has(node.op) || RELATIONAL_OPS.has(node.op))
      ) {
        const chars = compareWork(left, right, RELATIONAL_OPS.has(node.op))
        if (
          chars > COMPARE_FREE_CHARS &&
          ctx.fuel &&
          (ctx.fuel.current -= chars * STRING_FUEL_PER_CHAR) <= 0
        )
          throw new AgentError('Out of Fuel', 'expr.binary')
      } else if (!EQUALITY_OPS.has(node.op)) {
        chargeToNumber(ctx, left, 'expr.binary')
        chargeToNumber(ctx, right, 'expr.binary')
      }

      switch (node.op) {
        case '-':
          return left - right
        case '*':
          return left * right
        case '/':
          return left / right
        case '%':
          return left % right
        case '**':
          return left ** right
        case '>':
          return left > right
        case '<':
          return left < right
        case '>=':
          return left >= right
        case '<=':
          return left <= right
        case '==':
          return eqValue(left, right)
        case '!=':
          return !eqValue(left, right)
        case '===':
          return left === right
        case '!==':
          return left !== right
        default:
          throw new Error(`Unknown binary operator: ${node.op}`)
      }
    }

    case 'unary': {
      astName(node.op, 'An operator')
      const arg = evaluateExpr(node.argument, ctx)
      if (node.op === '-' || node.op === '+') {
        primitiveOperand(arg, `unary '${node.op}'`, 'expr.unary')
        chargeToNumber(ctx, arg, 'expr.unary')
      }
      switch (node.op) {
        case '!':
          return !arg
        case '-':
          return -arg
        case '+':
          return +arg
        case 'typeof':
          return typeof arg
        default:
          throw new Error(`Unknown unary operator: ${node.op}`)
      }
    }

    case 'logical': {
      astName(node.op, 'An operator')
      // Short-circuit evaluation
      const left = evaluateExpr(node.left, ctx)
      if (node.op === '&&') {
        return left ? evaluateExpr(node.right, ctx) : left
      } else if (node.op === '??') {
        // Nullish coalescing: only use right if left is null/undefined
        return left ?? evaluateExpr(node.right, ctx)
      } else {
        // || operator
        return left ? left : evaluateExpr(node.right, ctx)
      }
    }

    case 'regex': {
      // A regex literal: compiled by the VM's OWN engine (regex.ts), from data — the host's
      // backtracking engine never sees a guest pattern
      if (typeof node.pattern !== 'string' || typeof node.flags !== 'string')
        throw new Error('A regex node needs a string pattern and flags')
      let re: GuestRegex
      try {
        // A compiled regex HOLDS its program for as long as it lives: each piece is charged as
        // it is built (I1; rc.2 tenth re-review), and the heap walk counts the whole program
        // (`regexBytes`) wherever the regex is held (ninth re-review B1).
        let asked = 0
        re = compileRegex(
          node.pattern,
          node.flags,
          compileCharge(regexFuel(ctx, 'expr.regex')),
          (bytes) => {
            asked += bytes
            allocate(ctx, bytes, 'expr.regex')
          }
        )
        // nothing holds it yet, so until something does it counts here for what it keeps
        allocate(ctx, Math.max(0, regexBytes(re) - asked), 'expr.regex')
      } catch (e: any) {
        if (e instanceof AgentError) throw e
        throw new AgentError(reduceThrown(e), 'expr.regex')
      }
      return re
    }

    case 'conditional': {
      const test = evaluateExpr(node.test, ctx)
      return test
        ? evaluateExpr(node.consequent, ctx)
        : evaluateExpr(node.alternate, ctx)
    }

    case 'array':
      // Before it is built: nothing else counts a value no name holds yet
      allocate(
        ctx,
        LIST_BYTES + node.elements.length * SLOT_BYTES,
        'expr.array'
      )
      return node.elements.map((el) => evaluateExpr(el, ctx))

    case 'object': {
      const tables = indexNamesBytes(node.properties.map((p) => p.key))
      allocate(
        ctx,
        objectBytes(node.properties.length) +
          node.properties.length * slotBytesOf(node.properties.length) +
          tables,
        'expr.object',
        tables
      )
      const result: Record<string, any> = {}
      for (const prop of node.properties) {
        setGuestKey(result, prop.key, evaluateExpr(prop.value, ctx))
      }
      return result
    }

    case 'call': {
      astName(node.callee, 'A callee')
      // Special case: Error() triggers monadic error flow
      if (node.callee === 'Error') {
        const args = node.arguments.map((arg) => evaluateExpr(arg, ctx))
        const message = typeof args[0] === 'string' ? args[0] : 'Error'
        ctx.error = new AgentError(message, 'Error')
        return undefined // Error triggered, subsequent operations will be skipped
      }

      // Check if this is a builtin global function (parseInt, parseFloat, etc.)
      // Own-property only — see the `ident` case above. This is the site where the leak
      // was actually exploitable: an inherited value that happened to be callable got
      // INVOKED with guest arguments.
      if (own(builtins, node.callee)) {
        const fn = builtins[node.callee]
        if (typeof fn === 'function') {
          const args = node.arguments.map((arg) => evaluateExpr(arg, ctx))
          const sig = Object.prototype.hasOwnProperty.call(
            GLOBAL_SIGS,
            node.callee
          )
            ? GLOBAL_SIGS[node.callee]
            : undefined
          if (!sig)
            throw new Error(`${node.callee}() is not available in AsyncJS`)
          // typed like methods: every argument the type the native reads (see signatureOf)
          checkArgs(ctx, sig, args, `${node.callee}()`, `expr.${node.callee}`)
          allowCall(ctx, sig, undefined, args, `expr.${node.callee}`) // I1
          if (node.callee === 'Date' && args.length === 0)
            return builtins.Date(guestNow(ctx, 'Date()'))
          if (node.callee === 'filter')
            return guestFilter(ctx, args[0], args[1])
          return fn(...args)
        }
      }
      // For atom calls within expressions
      const atom = ctx.resolver(node.callee)
      if (!atom) {
        // Check unsupported builtins
        if (own(unsupportedBuiltins, node.callee)) {
          throw new Error(unsupportedBuiltins[node.callee])
        }
        throw new Error(`Unknown function: ${quoted(node.callee)}`)
      }
      // This is synchronous evaluation - atom calls need special handling
      // For now, throw - atom calls should be lifted to statements
      throw new Error(
        `Atom calls in expressions not yet supported: ${quoted(node.callee)}`
      )
    }

    case 'methodCall': {
      // Method call on an object (e.g., Math.floor(x), arr.length, str.toUpperCase())
      // — the receiver may be a namespace; the call's RESULT is checked by `evaluateExpr`
      const obj = evaluateCallable(node.object, ctx)

      // Short-circuit for optional chaining
      if (node.optional && (obj === null || obj === undefined)) {
        return undefined
      }

      const method = node.method
      assertSafeProperty(method)

      // Defense in depth: only standard built-in methods may be invoked. See
      // SAFE_METHOD_NAMES — this rejects call/apply/bind and any non-standard
      // method, so a leaked host reference can't be used to re-enter host code.
      if (!SAFE_METHOD_NAMES.has(method)) {
        throw new Error(
          `Security Error: method '${quoted(
            method
          )}' is not callable in AsyncJS`
        )
      }

      if (obj === null || obj === undefined) {
        throw new Error(`Cannot call method '${method}' on ${obj}`)
      }

      // a VM-implemented namespace (the data-only Schema) has no host functions to look up
      const fn = obj === GUEST_SCHEMA ? undefined : intrinsicMethod(obj, method)
      if (obj !== GUEST_SCHEMA && typeof fn !== 'function') {
        throw new Error(`'${method}' is not a function`)
      }

      const args = node.arguments.map((arg) => evaluateExpr(arg, ctx))
      // I1: bound what the call will allocate from its inputs, and charge it, BEFORE calling.
      // (It used to be charged from the RESULT — after `'x'.repeat(5e8)` had built 1GB.)
      const sig = signatureOf(ctx, obj, method, args)
      if (!allowCall(ctx, sig, obj, args, `expr.${method}`))
        return vmMethod(ctx, obj, method, args)
      if (typeof fn !== 'function')
        throw new Error(`'${method}' is not a function`)
      const granted = grantedSource(ctx, obj, method)
      if (granted !== undefined) return granted
      // An in-place insertion is checked and charged BEFORE it happens — one walk over what is
      // INSERTED (never an Object.assign target, which is already guest state): a refusal after
      // the mutation left the value inside a structure a guest `catch` could reach, and a second,
      // uncharged walk of the target cost O(|target|) per call (rc.2 seventeenth re-review B3).
      const mutates = MUTATING_METHODS.has(method) && typeof obj === 'object'
      const assigns = method === 'assign' && obj === (builtins as any).Object
      if (assigns && (isGuestSet(args[0]) || isGuestDate(args[0])))
        throw new AgentError(
          'Object.assign cannot write into a Set or a Date (use its methods)',
          'expr.assign'
        )
      const list: unknown[] | undefined =
        mutates && Array.isArray(obj) ? obj : undefined
      const before = list ? list.length : 0
      let more = 0
      // `fill` and `copyWithin` put a string into MANY slots. The heap counts a string per slot
      // (as reconcile does, and as JSON writes it), but the walk of what is inserted counts it once,
      // so a million references to one long string cost nothing, and a later reconcile failed the
      // run (re-review 7, M2).
      if (
        list &&
        (method === 'fill' || method === 'copyWithin') &&
        !isGuestSet(obj)
      )
        more = repeatedBytes(list, method, args)
      // a guest Set's `add` grows its index too (re-review 10, M2)
      if (mutates && method === 'add' && isGuestSet(obj))
        more = memberIndexBytes(args[0])
      // put in front of its end, the list may be moved, with room to spare: charged once, when a
      // longer one is needed than it has had
      const added = method === 'unshift' ? args.length : args.length - 2
      const room =
        list && added > 0 && (method === 'unshift' || method === 'splice')
          ? roomInFront(before + added)
          : 0
      if (list && room > slotsHeld(list))
        more = (room - slotsHeld(list)) * SLOT_BYTES
      if (mutates && !chargeInsertion(ctx, args, `expr.${method}`, more))
        return undefined
      if (assigns && !chargeInsertion(ctx, args.slice(1), 'expr.assign'))
        return undefined
      const result = unshareDerived(ctx, obj, method, fn.apply(obj, args))
      if (list) {
        noteLonger(list, before)
        noteRoom(list, room)
      }
      if (mutates) restampReceiver(ctx, node.object)
      if (assigns) restampReceiver(ctx, node.arguments[0])
      return result
    }

    default:
      throw new Error(
        `Unknown expression type: ${quoted(
          astName((node as any).$expr, 'An expression type')
        )}`
      )
  }
}

// --- Atom Factory ---

/** The input a user callback sees: the step minus the VM's own fields. */
function withoutControlKeys(step: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const key of Object.keys(step))
    if (!STEP_CONTROL_KEYS.has(key)) setGuestKey(out, key, step[key])
  return out
}

/**
 * The context an atom whose inputs the VM resolved runs under: the same run (state, fuel,
 * heap, capabilities — all shared by reference) marked `inputsResolved`, with `error` and
 * `output` forwarded to the real context so an atom that sets them still affects the run.
 */
function inputsResolvedContext(ctx: RuntimeContext): RuntimeContext {
  const derived: RuntimeContext = { ...ctx, inputsResolved: true }
  RESOLVED_ORIGIN.set(derived, ctx)
  // `error` to its owner (O(1) at any depth, see errorOwner); `output` to ctx, which owns it (a
  // child scope does not forward `output`)
  const owner = errorOwner(ctx)
  ERROR_OWNER.set(derived, owner)
  for (const [field, target] of [
    ['error', owner],
    ['output', ctx],
  ] as const)
    Object.defineProperty(derived, field, {
      get: () => (target as any)[field],
      set: (v: unknown) => {
        ;(target as any)[field] = v
      },
      enumerable: true,
      configurable: true,
    })
  return derived
}

/**
 * The context each `inputsResolvedContext` was derived from. A STEP is never executed under a
 * derived context: an atom that runs nested steps hands its context back to `exec`, which
 * swaps the original in — so nested steps resolve their values, write the run's real state
 * and accounting, and see the run's real `error` (rc.2 re-review M1). One place, at the one
 * door every step goes through, rather than a rule each control atom has to remember.
 */
const RESOLVED_ORIGIN = new WeakMap<RuntimeContext, RuntimeContext>()

/** Fields of a step that are the VM's, not the atom's input. */
const STEP_CONTROL_KEYS = new Set([
  'op',
  'result',
  'resultConst',
  'resultAssign',
])

/**
 * The OUTBOUND membrane (Tonio, 2026-10-03): what a capability receives from guest code is a DEEP
 * COPY, so a capability never holds a live guest object (an atom's own cost and timeout functions
 * are host code of the atom author's and see the resolved input before it is copied) (four review rounds found the outbound direction
 * site by site: a `system` that was really an array of `video_url` parts, `tools` forwarded live
 * and mutated by a guest that caught a timeout, raw URLs).
 *
 * The copy is work proportional to guest data, so it is a DOOR in the `docs/vm-budgets.md` sense
 * and is paid for like one. The walk is budgeted by `membraneMaxBytes` and by what the run's
 * remaining fuel can pay (`crossingBudget`; not the heap ceiling, which applies at `allocate` when
 * the copy is charged: I1's documented exception). The copy, which the walk builds as it reads, is
 * charged through `allocate()` as fuel and transient heap when complete. A walk that stops at its
 * budget is charged for what it read, and when the fuel was the binding limit that is
 * `Out of Fuel`, as for run arguments. Round 30 copied first and charged nothing, so a refused
 * call cost no fuel at all (cumulative review 5, B-1).
 *
 * Every IO atom reaches a capability through this function: the VM-resolved ones via
 * `egressInput`, the rest by calling it themselves. `egress-doors.test.ts` parses the atom
 * definitions and fails on an IO atom that does neither and is not listed with a reason.
 */
export function egressValue(
  ctx: RuntimeContext,
  op: string,
  value: unknown,
  subject = `the input to '${op}'`
): any {
  const cap = ctx.membraneMaxBytes ?? MEMBRANE_MAX_BYTES
  const payable = ctx.fuel
    ? Math.max(0, ctx.fuel.current) / FUEL_PER_ALLOCATED_BYTE
    : Infinity
  const { budget, boundBy } = crossingBudget(cap, payable)
  // A refused crossing is billed the WORK IT DID, reported on every exit of the walk (`walked` is
  // a required field of a refusal, so a path that does not report cannot compile), less what
  // the crossing has already spent (`allocate` charges the copy, and a reconcile it triggers, even
  // when it then refuses). Never more than the fuel present at entry, and
  // `Out of Fuel` only when fuel actually reaches zero, so a refusal keeps its own reason.
  //
  // Round 31 billed only a refusal whose reason said "byte budget" (a depth refusal after a
  // megabyte was free); round 32 billed the whole budget on top of `allocate`'s own charge, so
  // fuel used could exceed fuel granted and any refusal under low fuel read "Out of Fuel"
  // (cumulative reviews 6 and 7). A bill must never depend on the refusal's reason or outcome.
  const fuelAtEntry = ctx.fuel?.current ?? 0
  let walked = 0
  // Every refusal here ENDS THE RUN (`haltRun`): see `RuntimeContext.halt`.
  const bill = (error: unknown): never => {
    // Unlimited fuel (`fuel: Infinity`) has nothing to bill: Infinity − Infinity is NaN, and a
    // NaN meter read as exhausted (cumulative review 8).
    // Owed: the walk, less what the crossing already spent (allocate charges the copy).
    const spent = ctx.fuel ? fuelAtEntry - ctx.fuel.current : 0
    const owedBytes = Math.max(0, walked - spent / FUEL_PER_ALLOCATED_BYTE)
    if (chargeWalkFuel(ctx, owedBytes))
      throw haltRun(ctx, new AgentError('Out of Fuel', op))
    throw haltRun(
      ctx,
      error instanceof AgentError
        ? error
        : new AgentError(reduceThrown(error), op)
    )
  }
  let crossed: MembraneResult
  try {
    crossed = membraneValueFrom(
      subject,
      value,
      budget,
      (bytes, tables) => {
        walked = paidBytes(bytes + tables, tables)
        allocate(ctx, bytes + tables, op, tables)
      },
      ctx.maxDepth,
      false,
      roomBeside(ctx, op, value)
    )
  } catch (e) {
    // `allocate` refused the copy (the heap ceiling, or fuel): the walk happened either way
    return bill(e)
  }
  if (!crossed.ok) {
    walked = crossed.walked
    return bill(new AgentError(`'${op}': ${boundReason(crossed, boundBy)}`, op))
  }
  // Measured as the capability will see it (owner, 2026-12-07): a CYCLE is refused (JSON cannot
  // express it); otherwise the copy keeps shared references, and a host that serializes it builds
  // one copy per PATH (re-review 2, X1), so what sharing ADDS (expanded - distinct, in JSON's own
  // bytes) must fit the budget with the copy, and is billed. A value that shares nothing adds
  // nothing: plain data the copy admitted is never refused here (re-review 6, V1).
  // never more than the longest string a host can build, even with every budget Infinity
  // (re-review 7, m1)
  const doorBudget = Math.min(budget, HOST_STRING_CAP)
  const measure = new JsonMeasure(
    Number.isFinite(budget)
      ? Math.min(8 * budget, HOST_STRING_CAP)
      : HOST_STRING_CAP,
    ctx.maxDepth
  )
  const expanded = measure.measure(crossed.value)
  const excess = expanded - measure.distinct
  if (
    expanded < 0 ||
    expanded === Infinity ||
    (crossed.bytes ?? 0) + excess > doorBudget ||
    measure.idleExcess > HOST_STRING_CAP
  ) {
    walked = crossed.bytes ?? walked
    const why =
      expanded === JSON_CYCLE
        ? 'contains a cycle (a reference back to an enclosing object), which JSON cannot express'
        : expanded === JSON_TOO_DEEP
        ? `nests deeper than ${
            ctx.maxDepth ?? DEFAULT_MAX_DEPTH
          } levels (maxDepth)`
        : `shares values whose copies, serialized, come to more than the ${doorBudget}-byte ` +
          `budget set by ${
            doorBudget < budget
              ? 'the longest string a host can build'
              : boundBy
          } (a host builds one copy per path): pass ids rather than repeated objects`
    return bill(new AgentError(`'${op}': ${subject} ${why}`, op))
  }
  // Billed as it will be serialized: what sharing adds past the copy (re-review 3, F1)
  if (chargeWalkFuel(ctx, Math.max(0, excess) + measure.idleExcess))
    throw haltRun(ctx, new AgentError('Out of Fuel', op))
  return crossed.value
}

/**
 * The INBOUND crossing: what a capability returns, into guest state. The counterpart of
 * `egressValue`; with it and `vm.run`'s argument admission, the closed set of crossings that
 * `membrane-doors.test.ts` holds by parsing.
 *
 * Refusals split by WHO got it wrong (Tonio, 2026-10-04), decided by one question: COULD PLAIN
 * JSON HAVE DONE THIS? (the refusal's typed `kind`)
 * - `'shape'` (a function, a getter, a class instance, an exotic Map/Set: things JSON cannot
 *   express): the HOST's contract is broken, and the run ENDS (`haltRun`), whatever the fuel.
 * - `'limit'` (too large, too deep: things JSON can do) and an output that does not match the
 *   atom's declared schema: the WORLD's doing (a server, a model), and an ordinary, catchable
 *   failure. Round 35 halted on size, so a response between about half and all of the budget
 *   killed any agent (cumulative review 10); round 36 still counted DEPTH as the host's, so 20KB
 *   of nested JSON did (cumulative review 11).
 *
 * Because a world failure is catchable, a guest can retry it in a loop, so EVERY inbound walk is
 * billed, accepted or refused: the bytes walked, as fuel at the allocation rate. (Fuel only: the
 * copy IS the value that will be bound, and the bind does the heap accounting.)
 */
function ingressValue(
  ctx: RuntimeContext,
  op: string,
  result: unknown,
  outputSchema: unknown
): unknown {
  const { budget, boundBy } = crossingBudget(
    ctx.membraneMaxBytes ?? MEMBRANE_MAX_BYTES
  )
  const crossed = membraneValue(
    result,
    budget,
    undefined,
    ctx.maxDepth,
    true,
    roomBeside(ctx, op)
  )
  // The bytes copied, and for the strings among them that are slow to copy (a lone surrogate, a
  // control character JSON writes as six: `slowToCopy`), what that copy takes. The second was
  // not billed, so a `storeGet` loop over a million lone surrogates ran at 3.7 times the pace
  // on Node (0.14.7 second re-review, R3-M3). Billed after the copy, like the bytes: the copy
  // is bounded by `membraneMaxBytes` whether or not the fuel can pay.
  const exhausted = chargeWalkFuel(
    ctx,
    crossed.ok
      ? (crossed.bytes ?? 0) +
          (crossed.tables ?? 0) * TABLE_FUEL +
          (crossed.slowChars ?? 0) * slowCopyBytesPerChar()
      : crossed.walked
  )
  if (!crossed.ok) {
    const error = new AgentError(
      `Capability boundary rejected the return of '${op}': ${boundReason(
        crossed,
        boundBy
      )}`,
      op
    )
    // The host's contract broken ends the run with ITS reason, however much fuel was left: a
    // halt that depended on the fuel would lose the diagnosis (cumulative review 11).
    if (crossed.kind === 'shape') throw haltRun(ctx, error)
    throw exhausted ? new AgentError('Out of Fuel', op) : error
  }
  if (exhausted) throw new AgentError('Out of Fuel', op)
  if (
    crossed.value !== undefined &&
    outputSchema &&
    !validate(crossed.value, outputSchema as any, WHOLE)
  )
    throw new AgentError(`Output validation failed for '${op}'`, op)
  return crossed.value
}

/**
 * Charges a membrane walk of `bytes` as fuel, at the allocation rate. The ONE charge for both
 * crossings (it was written out twice, and the copies disagreed about the Infinity guard and the
 * floor: cumulative review 11). Unlimited fuel has nothing to charge (Infinity − x is fine, but a
 * spent-since-entry of Infinity − Infinity is NaN). Floored at zero, so fuel used never exceeds
 * fuel granted. Returns whether fuel is exhausted; the caller decides what that means.
 */
function chargeWalkFuel(ctx: RuntimeContext, bytes: number): boolean {
  if (!ctx.fuel || !Number.isFinite(ctx.fuel.current)) return false
  ctx.fuel.current = Math.max(
    0,
    ctx.fuel.current - bytes * FUEL_PER_ALLOCATED_BYTE
  )
  return ctx.fuel.current <= 0
}

/** How much of a thrown value's message a guest may see. */
const MAX_THROWN_MESSAGE = 8192

/**
 * An error, reduced to what a guest (or the host's RunResult, the recorder, a parent agent) may
 * see: a capped STRING, never a live object.
 * - `message` is read ONCE, by ordinary access, so a native accessor works (a DOMException's
 *   message is a prototype getter; round 37 read own data only and erased it: cumulative review
 *   12). Reading it runs code the HOST wrote (every thrown value comes from an atom body: a guest
 *   cannot throw an object), and it is read once and kept as a string, so there is no checked
 *   value for a getter to diverge from. What must never happen is a live object, or an unbounded
 *   value, reaching the guest (cumulative reviews 10 and 11).
 * - a thrown PRIMITIVE is `String(value)` (`throw 42` gives `'42'`);
 * - anything else is a fixed text: an object is never `String()`ed.
 * Never throws. `membrane-doors.test.ts` parses for raw reads of an error's `message`/`op`.
 * @internal
 */
export function reduceThrown(e: unknown): string {
  const message = readOnce(e, 'message')
  if (typeof message === 'string') return capThrown(message)
  if (
    e !== null &&
    e !== undefined &&
    typeof e !== 'object' &&
    typeof e !== 'function'
  )
    return capThrown(String(e))
  return 'an atom failed with a value that is not a message'
}

/** An error's `op`, reduced the same way: a string (capped short), else undefined. @internal */
function reduceOp(e: unknown): string | undefined {
  const op = readOnce(e, 'op')
  return typeof op === 'string' ? op.slice(0, 256) : undefined
}

/** One ordinary read of `key`, which may run a getter the host wrote; a throw reads as nothing. */
function readOnce(e: unknown, key: string): unknown {
  if (e === null || (typeof e !== 'object' && typeof e !== 'function'))
    return undefined
  try {
    return (e as any)[key]
  } catch {
    return undefined
  }
}

/**
 * An error to keep while other steps run: its message and its op, and nothing of what was thrown. That may be
 * the host's own object, of any size, quoting as much of the program's text as it likes, and V8 keeps the
 * frames it was thrown in. (Made without the constructor, which tells the flight recorder of a new failure.)
 */
function errorSetAside(error: AgentError): AgentError {
  const message = readOnce(error, 'message')
  const aside: { -readonly [K in keyof AgentError]: AgentError[K] } =
    Object.create(AgentError.prototype)
  aside.$error = true
  aside.message = typeof message === 'string' ? message : reduceThrown(error)
  aside.op = reduceOp(error) ?? 'try'
  aside.cause = undefined
  return aside
}

function capThrown(m: string): string {
  // (a copy: a piece of a long text keeps all of it)
  return m.length > MAX_THROWN_MESSAGE
    ? unshareString(m.slice(0, MAX_THROWN_MESSAGE)) + '…'
    : m
}

/**
 * The budget a crossing's copy is BUILT within: the cap (`membraneMaxBytes`) and, outbound, what
 * the remaining fuel can pay. NOT the heap ceiling (Tonio, 2026-10-04): rounds 40–41 added a heap
 * term, measured in the membrane's byte scale while the heap is measured by `estimateBytes`, so it
 * refused values that fit the heap, and it reconciled the whole heap on every crossing
 * (cumulative review 16). The heap ceiling applies where the value LANDS (outbound at `allocate`
 * in `admit`, inbound at the bind), and I1 in docs/vm-budgets.md states this bounded exception.
 */
function crossingBudget(
  cap: number,
  payable = Infinity
): { budget: number; boundBy: string } {
  return payable < cap
    ? { budget: payable, boundBy: 'the remaining fuel' }
    : { budget: cap, boundBy: 'membraneMaxBytes' }
}

/** A size refusal names the limit that bound it (round 40 always said "membrane budget"). */
function boundReason(
  crossed: { kind: 'limit' | 'shape'; reason: string },
  boundBy: string
): string {
  return crossed.kind === 'limit' && boundBy !== 'membraneMaxBytes'
    ? `${crossed.reason}, set by ${boundBy}`
    : crossed.reason
}

/** What a step holds that is not an input of its atom. */
const NOT_INPUTS: readonly string[] = ['op', 'result']

/**
 * Whether `p` has settled within one microtask: true for the promise of an async function whose
 * body ran to completion synchronously. Handles a rejection, so a rejected `p` is no unhandled
 * rejection here; the caller awaits `p` itself for its value or its error.
 */
const PENDING = Symbol('pending')
const NOT_YET: Promise<typeof PENDING> = Promise.resolve(PENDING)
function settledNow(p: Promise<unknown>): Promise<boolean> {
  // `p` is subscribed FIRST: if it has already settled it wins the race; if it is pending, the
  // pre-resolved sentinel does. (Racing a derived `p.then(...)` adds a tick and always loses.)
  return Promise.race([p, NOT_YET]).then(
    (v) => v !== PENDING,
    () => true
  )
}

/** Ends the run with `error` (the first halt wins) and returns it to be thrown. */

function haltRun(ctx: RuntimeContext, error: AgentError): AgentError {
  if (ctx.halt && !ctx.halt.error) ctx.halt.error = error
  return ctx.halt?.error ?? error
}

/**
 * `egressValue` for an atom the VM resolved: the copy is then validated against the atom's
 * DECLARED input schema (whose size is the host's, and whose input has been paid for). Pure atoms
 * are not copied: their inputs never leave the VM. Terse on purpose: the transpiler is the
 * friendly layer.
 */
/**
 * A core atom: the VM's own code, operating on data already inside it. Every other atom is host
 * code, whatever its `effects` tag, and crosses the membrane both ways (0.14.4 security review
 * M1): a custom `pure` atom's return was CHECKED, not copied, so a guest aliased host state
 * through it (pushed into a host constant other runs saw, mutated a host Date), and a reactive
 * Proxy passed the check and ran host getters on later guest reads; its inputs reached host code
 * by reference. `pure` means deterministic and predicate-eligible, not "inside the VM".
 */
const NO_KEYS: readonly string[] = Object.freeze([])

/**
 * The input a cost or timeout function sees: the body's, without control keys. Built only for a
 * step that has such a function: a copy of every step's fields was work no fuel paid for.
 */
function fnInputOf(atom: AtomDef, resolvedInput: any, step: any): any {
  return atom.resolveInputs
    ? withoutControlKeys(resolvedInput)
    : copyOwn({}, step, NOT_INPUTS)
}

/** The context a cost or timeout function sees: the body's (see exec). */
function fnContextOf(atom: AtomDef, ctx: RuntimeContext): RuntimeContext {
  return atom.resolveInputs ? inputsResolvedContext(ctx) : ctx
}

function isCoreAtom(op: string, atom: AtomDef): boolean {
  return (
    Object.prototype.hasOwnProperty.call(coreAtoms, op) &&
    (coreAtoms as Record<string, unknown>)[op] === atom
  )
}

/** A custom pure atom's admitted input schema, if it declares one (it may omit it). */
function pureInputSchemaOf(atom: AtomDef, op: string): unknown {
  if (IO_SCHEMAS.has(atom)) return IO_SCHEMAS.get(atom)
  return atom.inputSchema == null ? undefined : ioSchemaOf(atom, op)
}

function egressInput(
  atom: AtomDef,
  resolved: any,
  ctx: RuntimeContext,
  op: string,
  core: boolean
): any {
  if (atom.effects !== 'io' && core) return resolved
  const schema =
    atom.effects === 'io' ? ioSchemaOf(atom, op) : pureInputSchemaOf(atom, op)
  const copy = egressValue(ctx, op, withoutControlKeys(resolved))
  if (schema !== undefined && !validate(copy, schema as any, WHOLE))
    throw haltRun(
      ctx,
      new AgentError(
        `'${op}': its input does not have the shape the atom declares`,
        op
      )
    )
  const out: Record<string, any> = copyOwn(Object.create(null), copy)
  for (const key of STEP_CONTROL_KEYS)
    if (key in resolved) out[key] = resolved[key]
  return out
}

/** A step with every INPUT field resolved to its value (control fields left as they are). */
function resolveAtomInputs(step: any, ctx: RuntimeContext): any {
  const out: Record<string, any> = {}
  for (const key of Object.keys(step)) {
    setGuestKey(
      out,
      key,
      STEP_CONTROL_KEYS.has(key) ? step[key] : resolveValue(step[key], ctx)
    )
  }
  return out
}

/** Keywords whose value is a MAP of names to schemas: the names are not keywords. */
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies', // draft-07: name → schema or name list
])
/** Keywords whose value is data, not a schema. */
const SCHEMA_DATA_KEYWORDS = new Set([
  'enum',
  'const',
  'default',
  'examples',
  'dependentRequired', // name → list of names: a property called 'pattern' is not the keyword
  'required',
])

/**
 * An IO atom's input schema is ADMITTED when the atom is defined (Tonio, 2026-10-04), and the
 * admitted copy is the only schema its calls are ever validated against:
 * - it must exist: the outbound membrane validates every call against it (`s.object({})` declares
 *   "takes nothing");
 * - it becomes plain JSON, copied: a builder is unwrapped at any depth, and any other non-JSON
 *   value (a RegExp, a function, a class instance, a getter, a cycle) is REFUSED, not converted;
 * - a `pattern` or `patternProperties` keyword is refused if PRESENT, whatever its value: tosijs-
 *   schema compiles it on the HOST's regex engine and runs it on strings the guest chose, outside
 *   fuel. Guest schemas already refuse it; an atom checks a pattern in its body (the JSON Schema
 *   direction is Pattern: `docs/pattern.md`).
 *
 * Round 32 inspected the host's schema in place, recognised `pattern` only as a STRING, and then
 * validated against the same live object: a `pattern: /re/` passed, and a later mutation would
 * have been validated as well (cumulative review 7). Own a copy; screen the copy; use the copy.
 *
 * The `pattern` ban is a WORKAROUND, filed upstream as tosijs-schema#12 (an injectable pattern
 * engine); see UPSTREAM.md. When the slot ships, fill it with `src/vm/regex.ts` and lift the ban.
 *
 * `format` stays allowed except `uri`: the other format validators are linear (fixed anchored
 * regexes; `email` is a hand-written scan) and run over input already paid for. `uri` is the
 * host's URL parser, superlinear in the string on Node (0.14.4 security review), so its work is
 * not what the walk charged; it is refused like `pattern`, and the atom checks a URL in its body.
 *
 * The OUTPUT schema is admitted the same way, for EVERY atom (0.14.4 security review M2): a
 * capability's return can carry strings the guest chose (a store hands back what was stored), a
 * pure atom's return is computed from guest input, and the output check ran `pattern` on the
 * host's engine over them. It is optional.
 */
function admitIoInputSchema(
  op: string,
  inputSchema: unknown,
  which: 'input' | 'output' = 'input'
): unknown {
  const refuse = (why: string): never => {
    throw new Error(
      which === 'input'
        ? // every custom atom's input is checked against it, whatever its tag (0.14.5), so
          // "is an IO atom" was wrong for a pure one (0.14.5 pre-release review)
          `Atom '${op}' declares an input schema that ${why}.`
        : `Atom '${op}' declares an output schema that ${why}.`
    )
  }
  if (which === 'output' && inputSchema == null) return undefined
  if (inputSchema == null)
    throw new Error(
      `Atom '${op}' is an IO atom and declares no input schema. Every call is checked against ` +
        `it at the capability boundary: declare what it takes, or s.object({}) for nothing.`
    )
  const onPath = new Set<object>()
  // `asSchema`: is this value in a SCHEMA position (keywords apply) or a DATA position (enum,
  // const, default, examples: copied as JSON, never read as keywords)?
  const copy = (v: unknown, asSchema: boolean, depth: number): unknown => {
    if (depth > 200) refuse('is nested too deeply')
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
    if (typeof v === 'number')
      return Number.isFinite(v) ? v : refuse('contains a non-finite number')
    if (typeof v !== 'object')
      return refuse(`contains a ${typeof v}, which is not JSON`)
    if (isBuilder(v)) return copy((v as any).schema, asSchema, depth + 1)
    if (onPath.has(v)) return refuse('is cyclic')
    onPath.add(v)
    try {
      if (Array.isArray(v)) return v.map((x) => copy(x, asSchema, depth + 1))
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null)
        refuse(
          `contains an instance of ${
            proto?.constructor?.name || 'a class'
          }, which is not JSON`
        )
      if (
        asSchema &&
        (Object.prototype.hasOwnProperty.call(v, 'pattern') ||
          Object.prototype.hasOwnProperty.call(v, 'patternProperties'))
      )
        refuse(
          "uses a regex ('pattern'/'patternProperties'): it would run on the host's regex " +
            "engine over guest-chosen strings; check the pattern in the atom's body instead"
        )
      if (
        asSchema &&
        Object.prototype.hasOwnProperty.call(v, 'format') &&
        (v as any).format === 'uri'
      )
        refuse(
          "uses format 'uri' (s.url): the host's URL parser costs more than the boundary can " +
            "charge on a guest-chosen string; declare s.string and check the URL in the atom's body"
        )
      const out: Record<string, unknown> = Object.create(null)
      for (const key of Object.keys(v)) {
        const d = Object.getOwnPropertyDescriptor(v, key)!
        if (d.get || d.set)
          refuse(`has an accessor '${key}', which is not JSON`)
        if (d.value === undefined) continue
        if (!asSchema || SCHEMA_DATA_KEYWORDS.has(key))
          setGuestKey(out, key, copy(d.value, false, depth + 1))
        else if (
          SCHEMA_MAP_KEYWORDS.has(key) &&
          d.value &&
          typeof d.value === 'object'
        ) {
          // a map of NAMES to schemas: the names are not keywords, the values are schemas
          const map: Record<string, unknown> = Object.create(null)
          for (const name of Object.keys(d.value)) {
            const nd = Object.getOwnPropertyDescriptor(d.value, name)!
            if (nd.get || nd.set)
              refuse(`has an accessor '${name}', which is not JSON`)
            setGuestKey(map, name, copy(nd.value, true, depth + 2))
          }
          setGuestKey(out, key, map)
        } else setGuestKey(out, key, copy(d.value, true, depth + 1))
      }
      return out
    } finally {
      onPath.delete(v)
    }
  }
  return deepFreeze(copy(inputSchema, true, 0))
}

/** The admitted input schema of each IO atom: the only one its calls are validated against. */
const IO_SCHEMAS = new WeakMap<object, unknown>()
/** Every atom's admitted OUTPUT schema (`null`: it declares none). */
const IO_OUTPUT_SCHEMAS = new WeakMap<object, unknown>()

/** The output schema an IO atom's returns are validated against: admitted, like the input's. */
function ioOutputSchemaOf(atom: AtomDef, op: string): unknown {
  let schema = IO_OUTPUT_SCHEMAS.get(atom)
  if (schema === undefined) {
    // an atom tagged `io` after it was defined: admitted at its first return; a refusal halts
    // the run (the host's contract is broken), and is not remembered, so it says so every time
    schema = admitIoInputSchema(op, atom.outputSchema, 'output') ?? null
    IO_OUTPUT_SCHEMAS.set(atom, schema)
  }
  return schema ?? undefined
}
/** IO atoms whose late admission (`ioSchemaOf`) was refused, with why. */
const IO_SCHEMA_REFUSALS = new WeakMap<object, Error>()

/**
 * The schema an IO atom's calls are validated against. Admitted at `defineAtom`; an atom tagged
 * `io` AFTER it was defined (a documented mechanism) is admitted at its first call, and a refusal
 * refuses the call. Never read from `atom.inputSchema`, which the host can still change.
 */
function ioSchemaOf(atom: AtomDef, op: string): unknown {
  const refused = IO_SCHEMA_REFUSALS.get(atom)
  if (refused) throw refused
  let schema = IO_SCHEMAS.get(atom)
  if (schema === undefined) {
    try {
      schema = admitIoInputSchema(op, atom.inputSchema)
    } catch (e) {
      // remembered, so a refused atom is not re-walked on every call
      IO_SCHEMA_REFUSALS.set(atom, e as Error)
      throw e
    }
    IO_SCHEMAS.set(atom, schema)
  }
  return schema
}

export function defineAtom<I extends Record<string, any>, O = any>(
  op: string,
  inputSchema: any, // s.Schema<I>
  outputSchema: any | undefined, // s.Schema<O>
  fn: (input: I, ctx: RuntimeContext) => Promise<O>,
  options: AtomOptions | string = {}
): Atom<I, O> {
  const {
    docs = '',
    timeoutMs = 1000,
    cost = 1,
    // Defaults to 'io' — see AtomEffects. An atom defined through this function is, by
    // overwhelming default, an embedder bringing HOST data in, which is exactly the data
    // the membrane exists to sanitise. Core atoms are swept back to 'pure' after
    // construction (PURE by absence from EFFECTFUL_CORE_OPS), because for them the
    // opposite is true.
    effects = 'io',
    resolveInputs = true,
  } = typeof options === 'string' ? { docs: options } : options
  // A static timeout is checked when the atom is DEFINED, so a bad one fails where it was
  // written instead of on its first call.
  // A function timeout is supported, as it is in `timeoutOverrides`; its result goes
  // through `timerMs` per call (re-review 14: 350a30d briefly refused it).
  const atomTimeout = budgetOrFunction(
    `timeoutMs of atom '${op}'`,
    timeoutMs,
    1000
  ) as number
  // A pure atom may omit its input schema; one it declares is admitted like an IO atom's, since
  // its calls are validated against it too (M1, see isCoreAtom).
  const admittedSchema =
    effects === 'io' || inputSchema != null
      ? admitIoInputSchema(op, inputSchema)
      : undefined
  const admittedOutput = admitIoInputSchema(op, outputSchema, 'output') ?? null

  const exec: AtomExec = async (step: any, ctx: RuntimeContext) => {
    if (ctx.inputsResolved) {
      const origin = RESOLVED_ORIGIN.get(ctx)
      // A replaced `state` would be silently dropped by the swap below — the steps would write
      // the caller's scope instead of the one the atom built — so it is refused like a copy.
      if (!origin || origin.state !== ctx.state)
        throw new Error(
          `'${op}' was run on a copy of an atom's context. An atom that runs steps must hand ` +
            `them the context it received, or a scope from createChildScope(ctx) — or be ` +
            `defined with { resolveInputs: false }`
        )
      ctx = origin
    }
    // This step's allocation frame: what it allocates while it runs counts as transient until
    // it ends (`allocate`). Restored on the way out, so frames nest with the steps.
    const outerFrame = ctx.allocFrame
    const frame: AllocFrame = { bytes: 0, outer: outerFrame, over: false }
    // What the trace holds beside the step until it ends: a frame of its own, since a bind inside
    // the step (a catch's parameter) clears the step's.
    const traceFrame: AllocFrame = {
      bytes: STEP_BYTES,
      outer: outerFrame,
      over: false,
    }
    ctx.heapAccount.transient += STEP_BYTES
    ctx.allocFrame = traceFrame
    // the step around this one runs steps: what it keeps is a root from here on
    const outerHolding = ctx.holding
    nowHolding(ctx, undefined)
    let holding: unknown[] | undefined
    try {
      // The host stack, at any nesting: a step's descent into nested scopes and calls is
      // synchronous until something awaits, so 600 nested blocks overflowed Node's stack once
      // steps were fast (0.14.4 review M12 made them O(1); they had yielded only because they
      // were slow). An await every STACK_BREAK_EVERY levels unwinds the chain, so the native
      // stack holds at most that many levels however deep the program nests.
      // And at every STACK_BREAK_EVERY steps inside each other: a `seq`, or a version 1 block,
      // makes no scope.
      const running = ctx.running ?? 0
      if (
        (ctx.depth !== undefined && ctx.depth % STACK_BREAK_EVERY === 0) ||
        running % STACK_BREAK_EVERY === STACK_BREAK_EVERY - 1
      )
        await undefined
      // Skip if already in error state (monadic flow)
      if (ctx.error) return
      // every nested body is a `seq`: the one place where nesting alone can reach the ceiling
      if (op === 'seq' && !chargeHeap(ctx, 0, op, [])) return

      // --- Tracing Start ---
      const stateBefore = ctx.trace ? stateCopyOf(ctx) : null
      if (stateBefore)
        holding = hold(ctx, holding, new Before(ctx, stateBefore))
      ctx.allocFrame = frame
      if (ctx.error) return // no room for it
      const fuelBefore = ctx.fuel.current
      let result: any
      let error: string | undefined

      // whether this is the VM's own atom (see isCoreAtom): asked once per step
      const core = isCoreAtom(op, atom as AtomDef)
      ctx.running = running + 1
      try {
        // 2a. Quota — checked BEFORE fuel and before execution, so an exhausted quota
        // costs nothing and cannot have already made the call it was meant to prevent.
        // `ctx.quotas` is the ADMITTED table (frozen, null-prototype, built from the entries the
        // check saw), so `[op]` reads exactly what was validated — and is checked again here.
        // The op's own quota, and its GROUP's (QUOTA_GROUPS: `llm` covers every op that reaches
        // a model), each checked before either is counted.
        // Only when the run has quotas: the arrays below cost every step 5 to 9% otherwise
        // (0.14.5 pre-release review, efficiency).
        const quotaKeys = !ctx.quotas
          ? NO_KEYS
          : Object.prototype.hasOwnProperty.call(QUOTA_GROUPS, op)
          ? [op, QUOTA_GROUPS[op]]
          : [op]
        const counted: string[] = []
        for (const key of quotaKeys) {
          const admittedQuota = ctx.quotas?.[key]
          if (admittedQuota === undefined) continue
          const quota = checkedQuota(admittedQuota, key)
          if (!ctx.quotaUsed) ctx.quotaUsed = {}
          // Checked at the READ: the counter is shared, so it can change after admission. And
          // never below what THIS run has counted itself: a host object can only raise the
          // count (to hold a quota across nested runs), never lower it.
          if (!ctx.quotaLocal) ctx.quotaLocal = Object.create(null)
          const local = ctx.quotaLocal!
          const used = Math.max(quotaCount(ctx.quotaUsed, key), local[key] ?? 0)
          if (used >= quota) {
            ctx.error = new AgentError(
              `Quota exceeded for '${key}': ${quota} call${
                quota === 1 ? '' : 's'
              } allowed`,
              op
            )
            return
          }
          counted.push(key)
        }
        for (const key of counted) {
          const local = ctx.quotaLocal!
          const used = Math.max(
            quotaCount(ctx.quotaUsed!, key),
            local[key] ?? 0
          )
          local[key] = used + 1
          ctx.quotaUsed![key] = used + 1
        }

        // 1a. A HALTED run takes no further steps: a refusal at the capability boundary ended it
        // (`RuntimeContext.halt`), and no catch block, parent step or sub-agent step runs after.
        if (ctx.halt.error) {
          ctx.error = ctx.halt.error
          return
        }

        // 1b. An aborted run takes no further steps. `vm.run` stops WAITING when its deadline
        // passes, but only loops checked the signal, so straight-line steps carried on
        // unobserved (0.14.0 final re-review 6). Checked at the one point every step passes.
        if (ctx.signal?.aborted) {
          ctx.error = new AgentError('Execution aborted', op)
          return
        }

        // 1c. The run's wall clock (#3986). A step that does no IO never yields to the event
        // loop, so the deadline timer and the caller's signal could not fire during compute:
        // read the clock here, where every step and every loop iteration passes.
        // Read every CLOCK_EVERY_STEPS steps, not every step: a clock read on every step cost
        // 24% of a tight loop; at 64 the overshoot is 64 steps (microseconds).
        if (clockDue(ctx) && !(await atClock(ctx, op))) return
        // (a step that runs at the same time may have put its own there in that wait, or in the call's below)
        ctx.allocFrame = frame

        // 2. Deduct Fuel (check for cost overrides first)
        // Resolve ONCE, before anything reads the input: the cost and timeout functions and the
        // atom body all see the same values. (Cost functions saw raw AST nodes while the body saw
        // values, so `i => i.items.length` billed 1 for a 10-element array — rc.2 review.)
        const resolvedInput = atom.resolveInputs
          ? resolveAtomInputs(step, ctx)
          : step
        // A cost or timeout FUNCTION sees what the body sees (`fnInputOf`, `fnContextOf`), built
        // only in the branch that calls one: most atoms have neither, and two closures per step
        // were a measurable share of a step (0.14.5 pre-release review, efficiency).
        // The context a cost or timeout FUNCTION sees: the one the body sees, marked as holding
        // resolved inputs, so `resolveValue` on them is the identity. Given the original, a cost
        // function written like the body (`resolveValue(input.k, ctx)`) resolved guest DATA a
        // second time, and `{ $expr: 'ident', name: 'secret' }` was evaluated (rc.2 B5's class,
        // reopened here; 0.14.4 security review M9).
        const overrideCost = ctx.costOverrides?.[op]
        const baseCost = overrideCost !== undefined ? overrideCost : cost
        const cross = () =>
          atom.resolveInputs
            ? egressInput(atom, resolvedInput, ctx, op, core)
            : step
        // A host's cost FUNCTION reads the copy the boundary made, as the body does: given the
        // guest's own value, one that walked it (the pattern atoms count their pattern's nodes)
        // followed a cycle for ever, before any limit applied. The VM's own (`searchCount`) reads
        // one number, and is charged first, so that a refused call has paid for itself.
        const crossedFirst =
          typeof baseCost === 'function' &&
          !(core && overrideCost === undefined)
        let callInput = crossedFirst ? cross() : undefined
        // Through `checkedCost`, at the one place every charge happens: a negative cost MINTED
        // fuel (a -400 override gave fuelUsed -398 at fuel 1), and a NaN one poisoned the
        // meter. Checked here because a function cost only exists at call time.
        const currentCost = checkedCost(
          typeof baseCost === 'function'
            ? baseCost(
                fnInputOf(atom, crossedFirst ? callInput : resolvedInput, step),
                fnContextOf(atom, ctx)
              )
            : baseCost,
          op
        )
        if ((ctx.fuel.current -= currentCost) <= 0) {
          ctx.error = new AgentError('Out of Fuel', op)
          return
        }
        // 2b. The outbound membrane, AFTER a fixed base cost: a refused call has paid for itself,
        // and the copy is charged by the bytes it moves (`egressValue`).
        if (!crossedFirst) callInput = cross()
        if (atom.resolveInputs)
          holding = hold(
            ctx,
            holding,
            resolvedInput,
            // the VM's own atoms get the input itself, and a host's a copy (`egressInput`)
            callInput === resolvedInput ? undefined : new Handed(callInput)
          )

        // 3. Execution with Timeout (per-atom override > atom default)
        const overrideTimeout = ctx.timeoutOverrides?.[op]
        const baseTimeout =
          overrideTimeout !== undefined ? overrideTimeout : atomTimeout
        // `timerMs`: 0 and Infinity mean none, and a NaN (from a function override) is refused
        // rather than read as `NaN > 0` — false, which silently disabled the timeout.
        const armedTimeout = timerMs(
          typeof baseTimeout === 'function'
            ? baseTimeout(
                fnInputOf(atom, callInput, step),
                fnContextOf(atom, ctx)
              )
            : baseTimeout
        )
        let timer: any
        // An atom whose inputs the VM resolved runs under a context that SAYS so, and
        // `resolveValue` is the identity under it. Otherwise an atom written the old way — calling
        // `resolveValue` on its own inputs — resolved a second time, and guest DATA shaped like
        // `{ $expr: 'ident', name: 'secret' }` (or, in a v1 AST, a string naming a variable) was
        // evaluated as code (rc.2 review B5). Harmless by construction, not by a CHANGELOG note.
        // A HOST call (an io atom, or any custom atom) that can time out gets its own signal,
        // aborted when it times out or the run ends. ABANDONING IT ENDS THE RUN (owner,
        // 2026-12-07): the VM cannot stop host work, and a guest that caught each timeout started
        // another call while the last kept running, host work multiplying with nothing cancelled
        // (0.14.4 security review M6). A call told to stop gets ABANDON_GRACE_MS to do it; one
        // that stops is an ordinary timeout, catchable; one that does not means the run started
        // work it can no longer account for, and it ends, with that reason.
        // EVERY host call, timed or not: an untimed one handed the RUN's signal let a capability
        // that honours it leave a listener on the run per call (0.14.5 re-review). The timeout
        // and the abandonment rule below apply only when the call has a timeout.
        const hostCall = atom.effects === 'io' || !core
        let callController: AbortController | undefined
        let callSignal: AbortSignal | undefined
        let outerSignal: AbortSignal | undefined
        // The call's own controller, aborted by its timeout, and by the RUN's signal through one
        // forwarding listener that is removed when the call ends. `AbortSignal.any` (0.14.5's first
        // pass) registered every call on the run's signal for the rest of the run: 50,000 calls
        // held 84 MB on Bun and 266 MB on Node, outside maxHeapBytes (pre-release review B2).
        let unforward: (() => void) | undefined
        if (hostCall) {
          const controller = new AbortController()
          callController = controller
          callSignal = controller.signal
          const runSignal = ctx.signal
          if (runSignal) {
            if (runSignal.aborted) controller.abort()
            else {
              const forward = () => controller.abort()
              runSignal.addEventListener('abort', forward, { once: true })
              unforward = () => runSignal.removeEventListener('abort', forward)
            }
          }
        }
        const atomCtx = atom.resolveInputs ? inputsResolvedContext(ctx) : ctx
        if (callSignal) {
          // an atom that resolves its own inputs runs on THIS context (it may run steps on it),
          // so its signal is swapped for the call and restored after
          if (atomCtx === ctx) {
            outerSignal = ctx.signal
            ctx.signal = callSignal
          } else atomCtx.signal = callSignal
        }
        // ONE call site, for timed and untimed atoms alike (review 20: there were two). The atom's
        // OWN promise: wrapping it (`async () => fn()`) adds microtasks of adoption, and the call
        // would never look settled. A synchronous throw becomes a rejection.
        // MONOTONIC: a wall-clock step (NTP) between the call and arming must not time it out
        const startedAt = performance.now()
        let running: Promise<unknown>
        try {
          running = Promise.resolve(fn(callInput as I, atomCtx))
        } catch (e) {
          running = Promise.reject(e)
        }

        try {
          if (armedTimeout === undefined) result = await running
          else {
            // A timer is armed only for a call that is still PENDING after one microtask. A call
            // whose body completed synchronously (most pure atoms) has already settled, so a timer
            // armed for it could never fire first: it was ~20–35% of a hot loop's wall time, one
            // setTimeout and one Promise.race per step (cumulative reviews 9 and 13; #2849). A call
            // that awaits real work is still pending here and is timed as before, FROM THE CALL: the
            // deadline counts the time already spent before the check (review 20, nit 4).
            if (await settledNow(running)) result = await running
            else {
              // Once the call has timed out, ITS settling no longer decides the step: the timeout
              // does (an aborted fetch's rejection, or a late value, would otherwise win the race).
              let timedOut = false
              let raceSettled = false
              const PENDING_FOREVER = new Promise<never>(() => {})
              const call = running.then(
                (v) => (timedOut ? PENDING_FOREVER : v),
                (e) => (timedOut ? PENDING_FOREVER : Promise.reject(e))
              )
              result = await Promise.race([
                call,
                new Promise<never>((_, reject) => {
                  const timedOutError = () =>
                    new AgentError(`Atom '${op}' timed out`, op)
                  timer = setTimeout(() => {
                    timedOut = true
                    if (!callController) return reject(timedOutError())
                    // told to stop, and given ABANDON_GRACE_MS to do it
                    callController.abort()
                    let grace: ReturnType<typeof setTimeout> | undefined
                    new Promise<boolean>((stopped) => {
                      running.then(
                        () => stopped(true),
                        () => stopped(true)
                      )
                      grace = setTimeout(() => stopped(false), ABANDON_GRACE_MS)
                    }).then((stopped) => {
                      clearTimeout(grace)
                      reject(
                        stopped
                          ? timedOutError()
                          : haltRun(
                              ctx,
                              new AgentError(
                                `'${op}' timed out and did not stop when told to: the run ends, because it can no longer account for work it started (a capability must honour the { signal } it is given)`,
                                op
                              )
                            )
                      )
                    })
                  }, Math.max(0, armedTimeout - (performance.now() - startedAt)))
                  // the run ended: the timer is not left armed behind it (an abort this call's
                  // own timeout made is handled above)
                  callSignal?.addEventListener(
                    'abort',
                    () => {
                      // settled already: this is the call-is-over abort below, and an Error
                      // built here (a stack captured per call) would go nowhere
                      if (timedOut || raceSettled) return
                      clearTimeout(timer)
                      reject(new Error('Execution aborted'))
                    },
                    { once: true }
                  )
                }),
              ]).finally(() => {
                raceSettled = true
                clearTimeout(timer)
              })
            }
          }
        } finally {
          ctx.allocFrame = frame
          if (outerSignal !== undefined || (callSignal && atomCtx === ctx))
            ctx.signal = outerSignal
          // The call is over: its signal aborts now, so anything it left running stops with it
          // (the guarantee `AbortSignal.any` kept until the run ended, at a listener per call).
          unforward?.()
          // one shared reason, not a DOMException (and its stack) per call
          callController?.abort(CALL_OVER)
        }

        // Host data nobody asked for does not cross: a bare call's return was put in the trace as
        // the host's own object, unchecked, and reading the trace ran its getters.
        if (!step.result && (atom.effects === 'io' || !core)) result = undefined

        // 4. Result - always set if step.result is specified (even for undefined values), unless
        // the step failed: what a failed step returns is not a result.
        if (step.result && !ctx.error) {
          assertSafeProperty(step.result) // an atom result bound to __proto__/constructor would corrupt the scope
          if (step.resultConst && own(ctx.state, step.result)) {
            throw new Error(
              `Cannot redeclare variable '${quoted(step.result)}' as const`
            )
          }
          // Capability-boundary membrane: the return of host code (an io atom, or any atom that is
          // not a core atom, whatever its tag; see isCoreAtom) is host data crossing into guest
          // state. Copied as pure data (refusing functions, accessors, live host objects and
          // oversized payloads), so the guest can neither reach a host reference nor share a
          // mutable object with the host. Core pure atoms operate on data already inside the VM.
          // Read atom.effects (not the captured `effects` default): io tagging is applied
          // post-construction via EFFECTFUL_CORE_OPS, mutating atom.effects.
          if ((atom.effects === 'io' || !core) && result !== undefined)
            result = ingressValue(ctx, op, result, outputSchemaOrHalt(ctx, op))
          // A CORE pure atom's output check: a failure here is the VM's own defect, and stays an
          // ordinary error. By the VM's own checker: the schema is ours and holds no predicate, so
          // there is nothing in it for a library.
          else if (result !== undefined) {
            const admittedOut = outputSchemaOrHalt(ctx, op)
            if (admittedOut && !checkSchema(result, admittedOut)) {
              ctx.error = new AgentError(
                `Output validation failed for '${op}'`,
                op
              )
              return
            }
          }
          // Space budget: an atom result is the other way large values enter guest
          // scope (a capability return, a big parse). Fuel already charged for the
          // work; this bounds what the run HOLDS.
          //
          // `setStateVar` does the tracking (it calls `trackHeapWrite` for every non-alias
          // write), so the explicit call that used to sit on the line above was redundant.
          // Not a double CHARGE — per-key accounting replaces rather than accumulates, so
          // the byte total was identical, which is why nothing caught it — but it did pay
          // the heap-walk fuel twice for a primitive, where the identity fast path does not
          // apply. Removed rather than kept "for clarity": two calls that must agree is the
          // shape every divergence in this codebase started as.
          // `resultAssign`: the emitter's `x = atom(…)` — an ASSIGNMENT, so the result goes to
          // the scope that owns `x` (tjs-lang#59), charged to that scope's ledger.
          const owner = step.resultAssign
            ? ownerOf(ctx, step.result)
            : undefined
          if (
            !setStateVar(
              ctx,
              step.result,
              result,
              op,
              owner ? { owner } : undefined
            )
          )
            return
          // Mark as const if resultConst is set
          if (step.resultConst) markConst(ctx, step.result)
        }
      } catch (e: any) {
        // A thrown value is a CROSSING too (cumulative review 10, B2): it reaches the guest's
        // `catch` parameter. It used to be bound as `e.message` whatever that was, so a capability
        // throwing `{ message: obj }` handed the guest a live host object (mutable, its getters
        // runnable), past every budget. Reduced to a capped STRING here, before anything is built.
        error = reduceThrown(e)
        // Convert exception to monadic error. An AgentError thrown from inside the step (the
        // allocation gate) already names the operation that failed — keep it.
        ctx.error = e instanceof AgentError ? e : new AgentError(error, op, e)
      } finally {
        ctx.running = running
        // --- Tracing End ---
        if (ctx.trace && stateBefore) {
          const stateDiff = diffObjects(stateBefore, ctx.state)
          // the event, and each changed name; the values are counted where the walk finds them
          // (the trace is a root, so it keeps an overwritten value alive)
          const bytes =
            TRACE_EVENT_BYTES +
            ownKeysBytes(stateDiff) +
            (error === undefined ? 0 : textBytes(error))
          let input: object = {}
          try {
            holdForRun(ctx, bytes, 'trace', [stateDiff])
            input = traceInputOf(ctx, step)
            // bound to a name, it was counted then; otherwise the trace is all that holds it. No
            // fuel for the walk, so that a trace costs little more
            if (
              !step.result &&
              result !== undefined &&
              !(
                typeof result === 'object' &&
                result !== null &&
                ctx.heapAccount.measured?.has(result)
              )
            )
              holdForRun(
                ctx,
                estimateBytes(result, ctx.maxHeapBytes ?? MAX_HEAP_BYTES).bytes,
                'trace',
                [result]
              )
          } catch (e) {
            // refused: the event says what ran, without what there was no room for
            ctx.error ??= e as AgentError
            result = undefined
            error = undefined
          }
          ctx.trace.push({
            op,
            input,
            stateDiff,
            result,
            error,
            fuelBefore,
            fuelAfter: ctx.fuel.current,
            timestamp: Date.now(),
          })
        }
      }
    } finally {
      // The step is over: what it allocated is now either bound (charged to the estimate when
      // it was) or garbage, so its transient bytes are released.
      ctx.heapAccount.transient -= frame.bytes + traceFrame.bytes
      // its OWN frame and list, not whatever is there now: that may be another's, still running
      frame.over = traceFrame.over = true
      if (ctx.allocFrame?.over) ctx.allocFrame = frameInUse(outerFrame)
      letGoOf(ctx, holding)
      nowHolding(ctx, outerHolding)
      measureIfDue(ctx, op)
    }
  }

  // A late admission's refusal is the host's contract broken: it ends the run, with the reason.
  const outputSchemaOrHalt = (ctx: RuntimeContext, op: string): unknown => {
    try {
      return ioOutputSchemaOf(atom as AtomDef, op)
    } catch (e) {
      throw haltRun(ctx, new AgentError(reduceThrown(e), op))
    }
  }

  const atom = {
    op,
    inputSchema,
    outputSchema,
    exec,
    docs,
    timeoutMs: atomTimeout,
    cost,
    effects,
    resolveInputs,
    create: (input: I) => ({ op, ...input }),
  }
  if (admittedSchema !== undefined) IO_SCHEMAS.set(atom, admittedSchema)
  IO_OUTPUT_SCHEMAS.set(atom, admittedOutput)
  return atom
}

// --- Core Atoms ---

// 1. Flow (Low cost: 0.1)

/*#
## seq (Sequence)

The root atom for all agent programs. Executes steps in order.

- Stops on `return`
- Stops on error (monadic error flow)
- Cost: 0.1

```javascript
// AsyncJS compiles to seq at the top level
const x = 1
const y = 2
return { sum: x + y }
```
*/
export const seq = defineAtom(
  'seq',
  s.object({ steps: s.array(s.any) }),
  undefined,
  async ({ steps }, ctx) => {
    for (const step of steps) {
      if (ctx.output !== undefined) return // Return check
      if (ctx.error) return // Monadic error - skip remaining steps
      const atom = ctx.resolver(astName(step.op, "A step's op"))
      if (!atom) throw new Error(`Unknown Atom: ${quoted(step.op)}`)
      await atom.exec(step, ctx)
    }
  },
  { docs: 'Sequence', timeoutMs: 0, cost: 0.1 }
)

/*#
## if (Conditional)

Conditional branching based on expression evaluation.

```javascript
if (count > 0) {
  console.log("Has items")
} else {
  console.log("Empty")
}
```
*/
/**
 * Run a `{ … }` block's steps. In a v2 AST a block is a SCOPE, as in JavaScript: its
 * declarations shadow and end with it, and a `return` inside it returns from the program.
 *
 * v2 gave only `while` bodies a scope, so `if`/`else` and `try`/`catch` blocks declared into
 * the ENCLOSING scope: sibling blocks each declaring `const t`, a block `let x` beside an
 * outer `const x`, and `catch (e)` beside an outer `const e` were all refused — legal
 * JavaScript rejected (rc.2 third re-review M2). A v1 AST keeps the unscoped block it was
 * written for (it assigns with `varSet`, which writes the current scope).
 *
 * `bind` declares names in the block's scope before its steps run (the catch parameter).
 */
async function runBlock(
  ctx: RuntimeContext,
  steps: any[],
  scoped = (ctx.astVersion ?? AST_VERSION_LEGACY) >= 2,
  bind?: Record<string, unknown>
): Promise<void> {
  if (!scoped) {
    if (!bindAll(ctx, bind)) return
    await seq.exec({ op: 'seq', steps } as any, ctx)
    return
  }
  const block = createChildScope(ctx)
  try {
    if (!bindAll(block, bind)) return
    await seq.exec({ op: 'seq', steps } as any, block)
    // `output` is a per-context slot (the spread copies it), so a `return` in the block is
    // carried out explicitly; `error` is forwarded by `createChildScope` itself.
    if (block.output !== undefined) ctx.output = block.output
  } finally {
    releaseScope(block)
  }
}

/**
 * Names for a block's scope, which has them from then on: kept in `bind` too, or in a variable of the function
 * that waits for the block (V8 keeps those), one the program let go of (`e = null`) stayed for all of it.
 */
function bindAll(ctx: RuntimeContext, bind?: Record<string, unknown>): boolean {
  for (const k of Object.keys(bind ?? {})) {
    const v = bind![k]
    delete bind![k]
    if (!setStateVar(ctx, k, v, 'catch')) return false
  }
  return true
}

export const iff = defineAtom(
  'if',
  s.object({
    condition: s.any, // ExprNode
    then: s.array(s.any),
    else: s.array(s.any).optional,
  }),
  undefined,
  async (step, ctx) => {
    if (evaluateExpr(step.condition, ctx)) {
      await runBlock(ctx, step.then)
    } else if (step.else) {
      await runBlock(ctx, step.else)
    }
  },
  { docs: 'If/Else', timeoutMs: 0, cost: 0.1 }
)

/*#
## while (Loop)

Repeats body while condition is truthy. Consumes fuel each iteration.

```javascript
let i = 0
while (i < 10) {
  console.log(i)
  i = i + 1
}
```

**Note:** No `break`/`continue`. Use condition variables instead.
*/
export const whileLoop = defineAtom(
  'while',
  s.object({
    condition: s.any, // ExprNode
    body: s.array(s.any),
  }),
  undefined,
  async (step, ctx) => {
    // v2: each iteration's body is a BLOCK, with its own scope, as in JavaScript. v1 ran the
    // body in the enclosing scope, so a `const` declared in it was a redeclaration on the
    // second pass ("Cannot reassign const variable", board #2343). Safe in v2 only because
    // assignment is `varAssign`, which writes the owning scope; a v1 AST assigns with
    // `varSet`, so it keeps the unscoped body it was written for.
    const blockScoped = (ctx.astVersion ?? AST_VERSION_LEGACY) >= 2
    while (evaluateExpr(step.condition, ctx)) {
      // Check abort signal for clean cancellation
      if (ctx.signal?.aborted) throw new Error('Execution aborted')
      if ((ctx.fuel.current -= 0.1) <= 0) throw new Error('Out of Fuel')
      await runBlock(ctx, step.body, blockScoped)
      if (ctx.output !== undefined) return
      if (ctx.error) return // Propagate monadic errors out of the loop
    }
  },
  { docs: 'While Loop', timeoutMs: 0, cost: 0.1 }
)

/*#
## return

Ends execution and returns values from state. The schema defines which
state variables to include in the output.

```javascript
const result = compute()
return { result }  // Returns { result: <computed value> }
```
*/
export const ret = defineAtom(
  'return',
  s.any,
  s.any,
  async (step: any, ctx) => {
    // If in error state, propagate the error as the output
    if (ctx.error) {
      ctx.output = ctx.error
      return ctx.error
    }

    // New style: return has explicit value
    if ('value' in step) {
      const res = resolveValue(step.value, ctx)

      // Enforce object returns — agents must return objects for composability.
      // Helper bodies (callLocal) are exempt: they're internal calls and may
      // return scalars, arrays, etc. like ordinary functions.
      if (
        !ctx.localCall &&
        res !== undefined &&
        res !== null &&
        !isAgentError(res) &&
        (typeof res !== 'object' || Array.isArray(res))
      ) {
        const err = new AgentError(
          `Agent must return an object, got ${
            Array.isArray(res) ? 'array' : typeof res
          }`,
          'return'
        )
        ctx.error = err
        ctx.output = err
        return err
      }

      ctx.output = res
      return res
    }

    // Legacy style: extract from state based on schema keys
    let res: any = {}
    if (step.schema?.properties) {
      for (const key of Object.keys(step.schema.properties)) {
        // A BINDING's value, never an inherited one: `ctx.state['toString']` read
        // Object.prototype's method into the result.
        setGuestKey(res, key, ownValue(ownerOf(ctx, key), key))
      }

      // If schema has nested structure, filter to strip extra properties
      // This makes return types act as projections
      if (step.filter !== false) {
        const stripped = stripCharged(ctx, res, step.schema, 'return', false)
        if (stripped.ok) res = stripped.value
        // If filter fails, keep original result (validation already passed above)
      }
    }
    ctx.output = res
    return res
  },
  { docs: 'Return', cost: 0.1 }
)

/*#
## try/catch

Error handling with monadic error flow. When an error occurs, subsequent
steps are skipped until caught.

```javascript
try {
  const data = fetch(url)
  processData(data)
} catch (err) {
  console.warn("Failed: " + err)
  return { error: err }
}
```

The catch block receives:
- `err` (or custom name): error message
- `errorOp`: the atom that failed
*/
export const tryCatch = defineAtom(
  'try',
  s.object({
    try: s.array(s.any),
    catch: s.array(s.any).optional,
    catchParam: s.string.optional,
    finally: s.array(s.any).optional,
  }),
  undefined,
  async (step, ctx) => {
    await tryAndCatch(step, ctx)
    // `finally` (#3983): runs after the try and catch whatever happened in them. A pending
    // return or error is set aside while it runs and restored if it completes normally; its own
    // return or error wins, as in JavaScript. A HALTED run takes no further steps, finally
    // included: a halt ends the run (see `halt`). An exhausted budget is not extended: the
    // block's first step finds no fuel.
    if (step.finally && !ctx.halt.error) {
      const pendingError = ctx.error && errorSetAside(ctx.error)
      const pendingOutput = ctx.output
      ctx.error = undefined
      ctx.output = undefined
      // Held here and nowhere else while the block runs, so roots (see `holdRoot`), and charged, since
      // nothing may have bound them: calls nested in `finally` blocks can each have one waiting.
      const pending = [pendingOutput, pendingError?.message]
      const release = holdRoot(ctx, pending)
      try {
        for (const value of pending) chargeUnbound(ctx, value, 'try')
        await runBlock(ctx, step.finally)
      } finally {
        release()
      }
      if (ctx.error === undefined && ctx.output === undefined) {
        ctx.error = pendingError
        ctx.output = pendingOutput
      }
    }
  },
  { docs: 'Try/Catch/Finally', timeoutMs: 0, cost: 0.1 }
)

/** The try block, then the catch block if the try failed and there is one. */
async function tryAndCatch(step: any, ctx: RuntimeContext): Promise<void> {
  // Execute try block
  await runBlock(ctx, step.try)

  // If an error occurred and we have a catch block, handle it
  if (ctx.error && step.catch) {
    // Store error message in state for catch block to access
    // Use the catch parameter name if provided, otherwise 'error'
    const paramName = astName(step.catchParam || 'error', "try's catchParam")
    // reduced HERE, where the error enters guest scope (see `reduceThrown`)
    const bind = {
      [paramName]: reduceThrown(ctx.error),
      errorOp: reduceOp(ctx.error),
    }
    // Clear the error - catch block handles it
    ctx.error = undefined
    // Execute the catch block, its parameter (and `errorOp`) bound IN it: a v2 catch block
    // is a scope, so `catch (e)` shadows an outer `e` instead of overwriting it.
    await runBlock(ctx, step.catch, undefined, bind)
    // If catch block didn't set a new error, we're recovered
    // If it did, that error propagates
  }
}

export const errorAtom = defineAtom(
  'Error',
  s.object({ args: s.array(s.any).optional }),
  undefined,
  async (step, ctx) => {
    // RESOLVED (#3982): a computed message arrives as an expression node, and String(node) was
    // '[object Object]'. A primitive is the message; anything else is refused by name, because
    // ToString on a guest object is an unbudgeted allocation the VM refuses everywhere else.
    const raw = step.args?.length ? resolveValue(step.args[0], ctx) : 'Error'
    const message =
      typeof raw === 'string'
        ? raw
        : typeof raw === 'number' || typeof raw === 'boolean'
        ? String(raw)
        : raw === undefined || raw === null
        ? 'Error'
        : `Error() takes a string message, not ${
            Array.isArray(raw) ? 'an array' : 'an object'
          }`
    ctx.error = new AgentError(message, 'Error')
  },
  { docs: 'Trigger error flow', cost: 0.1, resolveInputs: false }
)

/**
 * `const` is a property of a BINDING, and a binding belongs to a SCOPE — so const-ness is
 * recorded per scope object, not as one set of names for the whole run. With one set, an
 * inner `{ const x = 5 }` made an unrelated OUTER `x` unassignable for the rest of the run.
 */
const CONST_BINDINGS = new WeakMap<object, Set<string>>()

function markConst(ctx: RuntimeContext, key: string): void {
  let set = CONST_BINDINGS.get(ctx.state)
  if (!set) CONST_BINDINGS.set(ctx.state, (set = new NameSet()))
  set.add(key)
  ctx.consts.add(key) // kept for readers of the context shape; never consulted for rules
}

/** Is `key` a `const` binding OF `owner` — the scope object that holds it? */
function constAt(owner: Record<string, any>, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(owner, key) &&
    (CONST_BINDINGS.get(owner)?.has(key) ?? false)
  )
}

/**
 * An EXPRESSION STATEMENT: evaluate for its effects, bind nothing. `arr.push(x);` compiled to
 * `varSet _ <expr>`, which clobbered a guest's own `_` — and with `const _` in scope, refused a
 * legal program ("Cannot reassign const variable '_'") — and kept the last statement's result
 * alive as live heap.
 */
export const evaluate = defineAtom(
  'evaluate',
  s.object({ value: s.any }),
  undefined,
  async ({ value }, ctx) => {
    resolveValue(value, ctx)
  },
  {
    docs: 'Evaluate an expression for its effects (an expression statement)',
    cost: 0.1,
  }
)

// 2. State (Low cost: 0.1)
export const varSet = defineAtom(
  'varSet',
  s.object({ key: s.string, value: s.any }),
  undefined,
  async ({ key, value }, ctx) => {
    assertSafeProperty(key) // a variable named __proto__/constructor would mutate the scope object's prototype
    const v = resolveValue(value, ctx)
    if (!setStateVar(ctx, key, v, 'varSet')) return undefined
  },
  { docs: 'Set Variable', cost: 0.1 }
)

/**
 * ASSIGNMENT (`x = v`, and every compound form, lowered to it): writes to the scope that OWNS
 * `x` — the nearest one that declared it — as JavaScript does. `varSet` is DECLARATION and
 * always writes the current scope; compiling both to `varSet` lost every assignment to an
 * outer variable made inside a `for…of` body (tjs-lang#59). An undeclared name is bound in
 * the current scope, which is what `varSet` did, so no program that worked stops working.
 */
/**
 * The scope object that owns `key` — the nearest that declared it — else the current one.
 * (`runCode` needs no boundary here: it runs in a fresh scope of its own, not a child of the
 * caller's, so the caller's bindings are not on this chain at all.)
 */
function ownerOf(ctx: RuntimeContext, key: string): Record<string, any> {
  for (
    let o: any = ctx.state;
    o != null && o !== Object.prototype;
    o = Object.getPrototypeOf(o)
  ) {
    if (Object.prototype.hasOwnProperty.call(o, key)) return o
  }
  return ctx.state
}

export const varAssign = defineAtom(
  'varAssign',
  s.object({ key: s.string, value: s.any }),
  undefined,
  async ({ key, value }, ctx) => {
    assertSafeProperty(key)
    const owner = ownerOf(ctx, key) // the const check is setStateVar's, on this same owner
    const v = resolveValue(value, ctx)
    if (!setStateVar(ctx, key, v, 'varAssign', { owner })) return undefined
  },
  { docs: 'Assign Variable (writes the scope that owns it)', cost: 0.1 }
)

export const constSet = defineAtom(
  'constSet',
  s.object({ key: s.string, value: s.any }),
  undefined,
  async ({ key, value }, ctx) => {
    assertSafeProperty(key)
    // Redeclaration is an error in the SAME scope only. `key in ctx.state` walked the scope
    // chain, so any OUTER binding — an imported argument included — made a block-level
    // `const` impossible: `Eval` code declaring `const total` failed whenever the caller
    // passed a `total` (0.14.0 final re-review, M-1). A block `const` shadows, as in JS.
    if (own(ctx.state, key)) {
      throw new Error(
        constAt(ctx.state, key)
          ? `Cannot reassign const variable '${quoted(key)}'`
          : `Cannot redeclare variable '${quoted(key)}' as const`
      )
    }
    const cv = resolveValue(value, ctx)
    if (!setStateVar(ctx, key, cv, 'constSet')) return undefined
    markConst(ctx, key)
  },
  { docs: 'Set Const Variable (immutable)', cost: 0.1 }
)

export const varGet = defineAtom(
  'varGet',
  s.object({ key: s.string }),
  s.any,
  async ({ key }, ctx) => {
    // a hand-built AST can put anything here: refuse a non-string by name, not with the host
    // engine's TypeError from `resolveName` (0.14.5 pre-release review)
    return resolveName(astName(key, "varGet's key"), ctx)
  },
  { docs: 'Get Variable', cost: 0.1 }
)

export const varsImport = defineAtom(
  'varsImport',
  s.object({
    keys: s.union([s.array(s.string), s.record(s.string)]),
  }),
  undefined,
  async ({ keys }, ctx) => {
    if (Array.isArray(keys)) {
      for (const key of keys) {
        const v = resolveValue({ $kind: 'arg', path: key }, ctx)
        if (!setStateVar(ctx, key, v, 'varsImport')) return undefined
      }
    } else {
      for (const [alias, path] of entriesOf<string>(keys)) {
        const v = resolveValue({ $kind: 'arg', path: path }, ctx)
        if (!setStateVar(ctx, alias, v, 'varsImport')) return undefined
      }
    }
  },
  {
    docs: 'Import variables from args into the current scope, with optional renaming.',
    cost: 0.2,
  }
)

export const varsLet = defineAtom(
  'varsLet',
  s.record(s.any),
  undefined,
  async (step, ctx) => {
    for (const key of Object.keys(step)) {
      if (key === 'op' || key === 'result') continue
      const v = resolveValue(step[key], ctx)
      if (!setStateVar(ctx, key, v, 'varsLet')) return undefined
    }
  },
  {
    docs: 'Initialize a set of variables in the current scope from the step object properties.',
    cost: 0.1,
  }
)

export const varsExport = defineAtom(
  'varsExport',
  s.object({
    keys: s.union([s.array(s.string), s.record(s.string)]),
  }),
  s.record(s.any),
  async ({ keys }, ctx) => {
    const result: Record<string, any> = {}
    if (Array.isArray(keys)) {
      for (const key of keys) {
        astName(key, "varsExport's key")
        setGuestKey(result, key, resolveName(key, ctx))
      }
    } else {
      for (const [alias, path] of entriesOf<string>(keys)) {
        setGuestKey(
          result,
          alias,
          resolveName(astName(path, "varsExport's path"), ctx)
        )
      }
    }
    return result
  },
  {
    docs: 'Export variables from the current scope, with optional renaming.',
    cost: 0.2,
  }
)

export const scope = defineAtom(
  'scope',
  s.object({ steps: s.array(s.any) }),
  undefined,
  async ({ steps }, ctx) => {
    const scopedCtx = createChildScope(ctx)
    try {
      await seq.exec({ op: 'seq', steps } as any, scopedCtx)
      // Propagate output/return up
      if (scopedCtx.output !== undefined) ctx.output = scopedCtx.output
    } finally {
      releaseScope(scopedCtx)
    }
  },
  { docs: 'Create new scope', timeoutMs: 0, cost: 0.1 }
)

/**
 * Maximum helper-call nesting depth. Fuel + timeout bound the total *work* a
 * recursive helper can do, but deeply-nested `await seq.exec` would overflow
 * the host JS stack (an uncatchable RangeError) before fuel runs out. This cap
 * converts runaway recursion into a clean monadic error instead.
 */
export const MAX_CALL_DEPTH = 256

/**
 * A helper's parameters, bound in its scope, which has them from then on. A function of its own: kept in a
 * variable of the one that waits for the helper (V8 keeps those), an argument the helper let go of
 * (`buf = null`) stayed for the whole call, where no measurement could see it.
 */
function bindArguments(
  ctx: RuntimeContext,
  scopedCtx: RuntimeContext,
  names: string[],
  args: unknown[]
): boolean {
  // Resolve each argument expression in the caller's scope — all of them, in order, as
  // JavaScript evaluates them — then keep only those a parameter binds. An extra argument is
  // garbage in JavaScript; held here for the whole call it was unbound AND uncharged (binding
  // the first parameter ends the step's in-flight bytes), so a hand-built AST could hold
  // ~256 × maxHeapBytes across recursive calls (rc.2 sixth re-review B3).
  const resolvedArgs = args
    .map((arg) => resolveValue(arg, ctx))
    .slice(0, names.length)
  for (let i = 0; i < names.length; i++) {
    // Seed the helper's ledger from the CALLER's entry when the argument is a value
    // the caller already accounts.
    //
    // Passing a name into a helper allocates nothing — it is the same object, already
    // counted — but a fresh ledger meant every argument was re-walked in full
    // on every call. Measured with an unchanged 20,000-element argument over 400
    // calls: **4ms / 272 fuel on 0.12.0 → 41ms / 8,294 fuel here**, ~30× the fuel for
    // identical work. Fuel is the unit hosts size their budgets in, so a host that
    // tuned `fuel` against 0.12.0 exhausts it long before the work it used to afford.
    //
    // Matched by REFERENCE against the caller's entries, not by name: an argument that
    // is a freshly built value has no caller entry and is measured normally, which is
    // right — it really is new memory. Seeding only spares the re-walk: the bytes are
    // already in the run's estimate, which nothing refunds.
    const arg = resolvedArgs[i]
    if (arg && typeof arg === 'object' && ctx.heapPerKey) {
      for (const entry of ctx.heapPerKey.values()) {
        if (entry.ref !== arg) continue
        scopedCtx.heapPerKey.set(names[i], entry)
        break
      }
    }
    if (!setStateVar(scopedCtx, names[i], arg, 'callLocal')) return false
  }
  return true
}

export const callLocal = defineAtom(
  'callLocal',
  s.object({
    name: s.string,
    args: s.array(s.any),
  }),
  undefined,
  async ({ name, args }, ctx) => {
    astName(name, "callLocal's name")
    // the program's own: `helpers['constructor']` is Object's, and no helper
    const helper = Object.prototype.hasOwnProperty.call(
      ctx.helpers ?? {},
      name as string
    )
      ? ctx.helpers![name as string]
      : undefined
    if (!helper) {
      ctx.error = new AgentError(`Unknown helper: ${quoted(name)}`, 'callLocal')
      return ctx.error
    }

    const depth = (ctx.callDepth ?? 0) + 1
    if (depth > MAX_CALL_DEPTH) {
      ctx.error = new AgentError(
        `Maximum helper call depth (${MAX_CALL_DEPTH}) exceeded — likely infinite recursion in '${quoted(
          name
        )}'`,
        'callLocal'
      )
      return ctx.error
    }

    // Isolated scope: helpers are top-level sibling functions, not nested
    // closures, so they see ONLY their params — never the caller's locals.
    // Capabilities/fuel/resolver/etc. are shared via the spread; state and
    // consts start fresh. localCall exempts the helper's `return` from the
    // agent object-return contract (helpers may return scalars/arrays like
    // ordinary functions). callDepth guards against host-stack overflow.
    const scopedCtx: RuntimeContext = {
      ...ctx,
      state: newScopeState(ctx),
      // NOT the caller's: a name the helper does not declare falls back to `args`, so the
      // spread let a helper read the run's arguments by name (`x + n` saw the agent's `n`,
      // #3988). A helper sees its parameters only.
      args: Object.create(null),
      consts: new NameSet(),
      output: undefined,
      error: undefined,
      localCall: true,
      callDepth: depth,
      depth: (ctx.depth ?? 0) + 1,
      // A FRESH ledger, like `createChildScope`. The spread shared the caller's by
      // reference, so binding a parameter whose name matched a caller variable was
      // accounted as replacing it — the caller's value stayed live and its budget came
      // back. The guest names both sides (helper params and its own variables), so this
      // was a second, independent route to the same bypass and it is not reached by the
      // `createChildScope` fix: this atom builds its scope by hand.
      heapPerKey: new NameMap(),
      // `heapAccount` must stay SHARED (the spread already does this): a helper's live
      // bytes count against the same run-wide total.
    }
    try {
      if (!bindArguments(ctx, scopedCtx, helper.paramNames, args as any[]))
        return undefined

      await seq.exec({ op: 'seq', steps: helper.steps } as any, scopedCtx)

      // Propagate errors but NOT output — the helper's return becomes this
      // atom's result, captured into the caller's named result variable by
      // the standard exec wrapper. Unlike `scope`, it does not bubble up
      // to ctx.output (so a helper return doesn't exit the caller agent).
      //
      return scopedCtx.output
    } finally {
      // This scope deliberately starts with `error: undefined` and is NOT built by
      // `createChildScope`, so the error accessor does not apply — this propagation is the
      // real mechanism. It is in `finally` because EVERY exit must carry it: a parameter bind
      // over the heap cap returned early, skipping it, and the run carried on and reported
      // success with the result silently undefined (rc.2 fifth re-review M2).
      if (scopedCtx.error) ctx.error = scopedCtx.error
      releaseScope(scopedCtx)
    }
  },
  { docs: 'Invoke a local helper function by name', timeoutMs: 0, cost: 0.1 }
)

// 3. List (Cost 1)

/**
 * The scope a `map`/`reduce` CALLBACK body runs in. A callback is a function: its `return`
 * returns from the callback, and may return a scalar. It ran as a plain child scope, so a
 * block-bodied callback's `return` hit the AGENT's "must return an object" rule and failed
 * the run — `[1, 2].map(v => { return v * 3 })` — and a returned object was ignored because
 * only `state.result` was read (`[null, null]`). Only expression-bodied arrows worked.
 */
function callbackScope(
  ctx: RuntimeContext,
  opts: { loop?: boolean } = {}
): RuntimeContext {
  const child = createChildScope(ctx)
  // A LOOP body (for...of) is the enclosing code's own: plain child scope, agent rules.
  if (opts.loop) return child
  child.localCall = true
  child.output = undefined
  return child
}

/** What a callback produced: its `return`, else the `result` an expression body binds. */
function callbackResult(ctx: RuntimeContext): unknown {
  return ctx.output !== undefined ? ctx.output : ctx.state['result']
}

/*#
## for...of / map

Transforms each item in an array. The `result` variable in each iteration
becomes the new item value.

```javascript
const doubled = items.map(x => x * 2)

// Or with for...of:
const results = []
for (const item of items) {
  results.push(process(item))
}
```
*/
export const map = defineAtom(
  'map',
  s.object({
    items: s.array(s.any),
    as: s.string,
    steps: s.array(s.any),
    // A for...of BODY (set by the transpiler), not a callback: see below.
    loop: s.boolean.optional,
  }),
  s.array(s.any),
  async ({ items, as, steps, loop }, ctx) => {
    const results: unknown[] = []
    const resolvedItems = resolveValue(items, ctx)
    if (!Array.isArray(resolvedItems))
      throw new Error('map: items is not an array')
    // The SOURCE is held too: a callback can rebind the name it came from, leaving this loop as
    // its only holder — invisible to the measurement (rc.2 fifth re-review B1).
    // And the item: the program can take it off the list and let go of its name while the body runs.
    const now: { item?: unknown } = {}
    const release = holdRoot(ctx, results, resolvedItems, now)
    try {
      // A `for...of` reads the list as it grows, and `map` visits as many as it had when it began. An AST of the
      // old format doesn't say which of the two it was (`loop` came later), so there it goes on as it did.
      const loops = loop || (ctx.astVersion ?? AST_VERSION_LEGACY) < 2
      const count = resolvedItems.length
      for (let i = 0; i < resolvedItems.length && (loops || i < count); i++) {
        const item = resolvedItems[i]
        now.item = item
        // Check abort signal for clean cancellation
        if (ctx.signal?.aborted) throw new Error('Execution aborted')
        // A LOOP body is the enclosing function's own code: its `return` is the agent's
        // return, under the agent's rules, and it ends the loop. A CALLBACK body is a function
        // of its own (see callbackScope). One op served both, and when callbacks gained
        // function semantics, a `return` inside for...of was silently swallowed.
        const scopedCtx = callbackScope(ctx, { loop })
        try {
          if (!setStateVar(scopedCtx, as, item, 'map', { alias: true }))
            return undefined
          await seq.exec({ op: 'seq', steps } as any, scopedCtx)
          // a failed step ends the loop: the rest did nothing, and charged nothing for it
          if (ctx.error) return undefined
          if (loop) {
            if (scopedCtx.output !== undefined) {
              ctx.output = scopedCtx.output
              return results
            }
            continue
          }
          const made = callbackResult(scopedCtx) ?? null
          chargeUnbound(ctx, made, 'map', SLOT_BYTES)
          results.push(made)
        } finally {
          releaseScope(scopedCtx)
        }
      }
      // as long as the list was, whatever a callback took off it
      while (!loops && results.length < count) {
        chargeResultSlot(ctx, 'map')
        results.push(null)
      }
    } finally {
      release()
    }
    return results
  },
  { docs: 'Map Array', timeoutMs: 0, cost: 1 }
)

/*#
## filter

Keeps items that match a condition.

```javascript
const adults = users.filter(u => u.age >= 18)
```
*/
/**
 * Steps charged for each element `filter` and `find` test (0.08 fuel). Each test runs its
 * condition in a scope of its own, and making and releasing that scope is about 4 µs on Node
 * and 0.7 on Bun. The condition was charged as an expression (0.01 fuel a node) and the scope
 * was not charged at all, so `xs.filter((x) => true)` ran at 320 to 400 µs per fuel on Node,
 * where `map` and `for...of`, whose bodies are steps, ran at 25 (found by
 * `hostile-pace.test.ts`, 0.14.7).
 */
export const ELEMENT_TEST_STEPS = 4000

export const filter = defineAtom(
  'filter',
  s.object({
    items: s.array(s.any),
    as: s.string,
    condition: s.any, // ExprNode that evaluates to boolean
  }),
  s.array(s.any),
  async ({ items, as, condition }, ctx) => {
    const results: unknown[] = []
    const resolvedItems = resolveValue(items, ctx)
    if (!Array.isArray(resolvedItems))
      throw new Error('filter: items is not an array')
    // The SOURCE is held too: a callback can rebind the name it came from, leaving this loop as
    // its only holder — invisible to the measurement (rc.2 fifth re-review B1).
    const release = holdRoot(ctx, results, resolvedItems)
    try {
      // as many as it had when it began, and none that a callback took off it
      const count = resolvedItems.length
      for (let i = 0; i < Math.min(count, resolvedItems.length); i++) {
        const item = resolvedItems[i]
        // Check abort signal for clean cancellation
        if (ctx.signal?.aborted) throw new Error('Execution aborted')
        if (clockDue(ctx) && !(await atClock(ctx, 'filter'))) return undefined
        regexFuel(ctx, 'filter')(ELEMENT_TEST_STEPS)
        const scopedCtx = createChildScope(ctx)
        try {
          if (!setStateVar(scopedCtx, as, item, 'filter', { alias: true }))
            return undefined
          const passes = evaluateExpr(condition, scopedCtx)
          if (passes) {
            results.push(item)
            chargeResultSlot(ctx, 'filter')
          }
        } finally {
          releaseScope(scopedCtx)
        }
      }
    } finally {
      release()
    }
    return results
  },
  { docs: 'Filter Array', timeoutMs: 0, cost: 1 }
)

/*#
## reduce

Accumulates a single value from an array.

```javascript
const sum = numbers.reduce((acc, n) => acc + n, 0)
```
*/
/**
 * What a `reduce` holds BETWEEN iterations and for a turn: its accumulator, and the item. A root, through this
 * box whose content changes (see `holdRoot`), and nowhere else: a variable for the first value kept it for the
 * whole loop, though the program had let go of it. V8 keeps a waiting function's variables and what it was
 * working out, so what changes the box are functions of their own.
 */
interface Reducing {
  acc: unknown
  item?: unknown
}
const reducing = (ctx: RuntimeContext, initial: unknown): Reducing => ({
  acc: resolveValue(initial, ctx),
})
/** Take what the callback made, and give back its ledger entry if it is for that. */
function turnOver(
  held: Reducing,
  scopedCtx: RuntimeContext,
  accumulator: string
): HeapEntry | undefined {
  held.acc = callbackResult(scopedCtx) ?? held.acc
  // the entry is for the NAME: of another value than the one returned, it kept that alive
  const entry = scopedCtx.heapPerKey?.get(accumulator)
  return typeof held.acc === 'object' && entry?.ref === held.acc
    ? entry
    : undefined
}

export const reduce = defineAtom(
  'reduce',
  s.object({
    items: s.array(s.any),
    as: s.string,
    accumulator: s.string,
    initial: s.any,
    steps: s.array(s.any),
  }),
  s.any,
  async ({ items, as, accumulator, initial, steps }, ctx) => {
    const resolvedItems = resolveValue(items, ctx)
    const held = reducing(ctx, initial)
    if (!Array.isArray(resolvedItems))
      throw new Error('reduce: items is not an array')

    /**
     * The accumulator's ledger entry, carried ACROSS iterations.
     *
     * Each iteration gets a fresh child scope with an empty `heapPerKey`, so writing the
     * accumulator into it found no prior entry and re-walked the whole thing — O(n) per
     * step, O(n²) over the loop, on the most ordinary agent shape there is. Measured fuel
     * over 1k→8k items: 1624 → 4248 → 12495 → 40989, ~3× per doubling.
     *
     * Seeding the child with last iteration's entry is O(1) and lets the identity/append
     * paths in `trackHeapWrite` do their job: an unchanged accumulator costs nothing, and
     * one that grew costs only its new tail. Only the re-walk is spared: the bytes are
     * already in the run's estimate, which nothing refunds.
     */
    let accEntry: HeapEntry | undefined
    const release = holdRoot(ctx, held, resolvedItems)
    try {
      // as many as it had when it began, and none that a callback took off it
      const count = resolvedItems.length
      for (let i = 0; i < Math.min(count, resolvedItems.length); i++) {
        const item = resolvedItems[i]
        held.item = item
        // Check abort signal for clean cancellation
        if (ctx.signal?.aborted) throw new Error('Execution aborted')
        const scopedCtx = callbackScope(ctx)
        try {
          // Only when it is the SAME object — a body that rebuilds the accumulator (`map`
          // style) gets a fresh measurement, which is correct: it is a different value.
          if (accEntry && scopedCtx.heapPerKey) {
            scopedCtx.heapPerKey.set(accumulator, accEntry)
          }
          // The ITEM aliases the source array; the ACCUMULATOR does not — it can grow
          // without bound, so it stays fully accounted.
          if (!setStateVar(scopedCtx, as, item, 'reduce', { alias: true }))
            return undefined
          if (!setStateVar(scopedCtx, accumulator, held.acc, 'reduce'))
            return undefined
          await seq.exec({ op: 'seq', steps } as any, scopedCtx)
          if (ctx.error) return undefined
          accEntry = turnOver(held, scopedCtx, accumulator)
        } finally {
          releaseScope(scopedCtx)
        }
      }
    } finally {
      release()
    }
    return held.acc
  },
  { docs: 'Reduce Array', timeoutMs: 0, cost: 1 }
)

/*#
## find

Returns first item matching condition, or null.

```javascript
const admin = users.find(u => u.role === "admin")
```
*/
export const find = defineAtom(
  'find',
  s.object({
    items: s.array(s.any),
    as: s.string,
    condition: s.any, // ExprNode that evaluates to boolean
  }),
  s.any,
  async ({ items, as, condition }, ctx) => {
    const resolvedItems = resolveValue(items, ctx)
    if (!Array.isArray(resolvedItems))
      throw new Error('find: items is not an array')
    const release = holdRoot(ctx, resolvedItems)
    try {
      // as many as it had when it began (one that a callback took off it is `undefined`, as in JavaScript)
      const count = resolvedItems.length
      for (let i = 0; i < count; i++) {
        const item = resolvedItems[i]
        // Check abort signal for clean cancellation
        if (ctx.signal?.aborted) throw new Error('Execution aborted')
        if (clockDue(ctx) && !(await atClock(ctx, 'find'))) return undefined
        regexFuel(ctx, 'find')(ELEMENT_TEST_STEPS)
        const scopedCtx = createChildScope(ctx)
        try {
          if (!setStateVar(scopedCtx, as, item, 'find', { alias: true }))
            return undefined
          const matches = evaluateExpr(condition, scopedCtx)
          if (matches) {
            return item
          }
        } finally {
          releaseScope(scopedCtx)
        }
      }
    } finally {
      release()
    }
    return null
  },
  { docs: 'Find in Array', timeoutMs: 0, cost: 1 }
)

export const push = defineAtom(
  'push',
  s.object({ list: s.array(s.any), item: s.any }),
  s.array(s.any),
  async ({ list, item }, ctx) => {
    const resolvedList = resolveValue(list, ctx)
    const resolvedItem = resolveValue(item, ctx)
    if (isGuestSet(resolvedList))
      throw new AgentError('push cannot write into a Set (use add)', 'push')
    if (Array.isArray(resolvedList)) {
      // checked and charged BEFORE the insertion (seventeenth re-review)
      if (!chargeInsertion(ctx, [resolvedItem], 'push')) return undefined
      resolvedList.push(resolvedItem)
      restampReceiver(ctx, list)
    }
    return resolvedList
  },
  { docs: 'Push to Array', cost: 1 }
)

export const len = defineAtom(
  'len',
  s.object({ list: s.any }),
  s.number,
  async ({ list }, ctx) => {
    const val = resolveValue(list, ctx)
    return Array.isArray(val) || typeof val === 'string' ? val.length : 0
  },
  { docs: 'Length', cost: 1 }
)

// 6. String (Cost 1)
export const split = defineAtom(
  'split',
  s.object({ str: s.string, sep: s.string }),
  s.array(s.string),
  async ({ str, sep }, ctx) => {
    // The method, through the method table's gate: one implementation of `split` (v1 ASTs keep
    // this op; v2 compiles `s.split(x)` to the same call).
    return guestCall(
      ctx,
      resolveValue(str, ctx),
      'split',
      [resolveValue(sep, ctx)],
      'split'
    )
  },
  { docs: 'Split String', cost: 1 }
)
export const join = defineAtom(
  'join',
  s.object({ list: s.array(s.string), sep: s.string }),
  s.string,
  async ({ list, sep }, ctx) => {
    return guestCall(
      ctx,
      resolveValue(list, ctx),
      'join',
      [resolveValue(sep, ctx)],
      'join'
    )
  },
  { docs: 'Join String', cost: 1 }
)
/** Steps charged for each placeholder the v1 `template` atom fills (200 ns). */
export const TEMPLATE_PLACEHOLDER_STEPS = 100

export const template = defineAtom(
  'template',
  s.object({ tmpl: s.string, vars: s.record(s.any) }),
  s.string,
  async ({ tmpl, vars }: { tmpl: string; vars: Record<string, any> }, ctx) => {
    const resolvedTmpl = resolveValue(tmpl, ctx)
    if (typeof resolvedTmpl !== 'string')
      throw new AgentError("template's tmpl must be a string", 'template')
    // Interpolation is an amplifier — a placeholder may repeat, and each copy of a huge value is
    // a new allocation — so the bound counts every OCCURRENCE, before the string is built (I1).
    // (v2 compiles template literals to `+`; this op is for v1 ASTs.)
    // Each placeholder's value is resolved once, from the template's OWN vars — `{{constructor}}`
    // read the inherited `Object` and printed its source.
    const values = new NameMap<unknown>()
    let placeholders = 0
    let bound = resolvedTmpl.length * 2 + 64
    for (const [, key] of resolvedTmpl.matchAll(/\{\{(\w+)\}\}/g)) {
      admitName(ctx, key, 'a placeholder name', 'template')
      if (!values.has(key))
        values.set(key, resolveValue(ownValue(vars, key), ctx) ?? '')
      bound += stringFormBound(ctx, values.get(key)) // every occurrence is a copy
      placeholders++
    }
    // A placeholder is a match, a name check, a lookup and then a replacement callback: 50 to
    // 95 ns, where its five characters paid for 60 (12,800 of them ran at 115 to 150 µs per
    // fuel; found by `hostile-pace.test.ts`, 0.14.7).
    regexFuel(ctx, 'template')(placeholders * TEMPLATE_PLACEHOLDER_STEPS)
    allocate(ctx, bound, 'template')
    return resolvedTmpl.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) =>
      String(values.get(key) ?? '')
    )
  },
  { docs: 'String Template', cost: 1 }
)

export const regexMatch = defineAtom(
  'regexMatch',
  s.object({
    pattern: s.string,
    value: s.any,
  }),
  s.boolean,
  async ({ pattern, value }, ctx: RuntimeContext) => {
    // Resolved: a v2 program may pass the pattern in a variable, which arrived here as its
    // expression NODE — and `new RegExp` stringified that to '[object Object]'.
    const source = resolveValue(pattern, ctx)
    const resolvedValue = resolveValue(value, ctx)
    if (typeof source !== 'string' && !isGuestRegex(source))
      throw new AgentError(
        "regexMatch's pattern must be a string or a regex",
        'regexMatch'
      )
    primitiveOperand(resolvedValue, "regexMatch's value", 'regexMatch')
    // on the VM's own engine: linear in input × pattern, every step charged
    return vmStringMethod(ctx, String(resolvedValue), 'search', [source]) !== -1
  },
  {
    docs: 'Returns true if the value matches the regex pattern.',
    cost: 2,
  }
)

// 7. Object (Cost 1)
export const pick = defineAtom(
  'pick',
  s.object({ obj: s.record(s.any), keys: s.array(s.string) }),
  s.record(s.any),
  async ({ obj, keys }: { obj: Record<string, any>; keys: string[] }, ctx) => {
    const resolvedObj = resolveValue(obj, ctx)
    const resolvedKeys = resolveValue(keys, ctx)
    // Names, before they are priced: pricing an object in the list read all of its keys, for
    // every place it stood in, and charged nothing for that.
    if (Array.isArray(resolvedKeys))
      for (const k of resolvedKeys)
        if (typeof k !== 'string') astName(k, "pick's key")
    // `pick` builds one property per key: bounded by the KEY LIST, charged before (I1).
    allowPriced(
      ctx,
      [resolvedKeys],
      (part) =>
        Math.max(
          4 * shallowBytes(resolvedKeys),
          Array.isArray(resolvedKeys)
            ? namedBytes(resolvedKeys, undefined, part)
            : 0
        ) + 64,
      'pick'
    )
    const res: any = {}
    if (resolvedObj && Array.isArray(resolvedKeys)) {
      // OWN properties only: `pick(o, ['constructor'])` read the inherited `Object` function and
      // handed the guest a live host function.
      for (const k of resolvedKeys) {
        // own DATA, as before round 12 (`pick(arr, ['length'])` works); a function is never
        // picked, and the bind walk refuses one anyway (seventeenth re-review m4)
        if (k === 'size' && isGuestSet(resolvedObj)) {
          setGuestKey(res, k, guestMember(resolvedObj, k))
          continue
        }
        astName(k, "pick's key")
        const d = Object.getOwnPropertyDescriptor(resolvedObj ?? {}, k)
        if (d && 'value' in d && typeof d.value !== 'function')
          setGuestKey(res, k, d.value)
      }
    }
    return res
  },
  { docs: 'Pick Keys', cost: 1 }
)

/** What `omit` takes to make a key of one character of text, in bytes: 163 on Node, 120 on Bun (2026-12-29). */
const SPREAD_CHAR_BYTES = 168

export const omit = defineAtom(
  'omit',
  s.object({ obj: s.record(s.any), keys: s.array(s.string) }),
  s.record(s.any),
  async ({ obj, keys }: { obj: Record<string, any>; keys: string[] }, ctx) => {
    const resolvedObj = resolveValue(obj, ctx)
    const keyList: unknown[] = resolveValue(keys, ctx) ?? []
    // Unlike `pick`, `omit` copies up to the WHOLE source object. And it reads every key it is
    // given, twice (a name check and a Set): the list is charged as `pick` charges its own.
    // Charged by the object alone, 128,000 keys to omit from `{ a: 1 }` cost 1.6 fuel a call
    // and 4 ms (found by `hostile-pace.test.ts`, 0.14.7).
    allowPriced(
      ctx,
      [resolvedObj, keyList],
      (part) =>
        mergedBytes([resolvedObj], part) +
        // text spreads into one key a character: its place, its text, and its name in the listing
        (typeof resolvedObj === 'string'
          ? resolvedObj.length * SPREAD_CHAR_BYTES
          : 0) +
        4 * shallowBytes(keyList) +
        64,
      'omit'
    )
    const resolvedKeys = new NameSet()
    for (const k of keyList) {
      admitName(ctx, k, 'a key', 'omit')
      // only text names a key; a number would go in as itself, which V8 may find slowly
      if (typeof k === 'string') resolvedKeys.add(k)
    }
    const res: any = {}
    if (resolvedObj) {
      Object.keys(resolvedObj).forEach((k) => {
        if (!resolvedKeys.has(k)) setGuestKey(res, k, resolvedObj[k])
      })
    }
    return res
  },
  { docs: 'Omit Keys', cost: 1 }
)

export const merge = defineAtom(
  'merge',
  s.object({ a: s.record(s.any), b: s.record(s.any) }),
  s.record(s.any),
  async ({ a, b }, ctx) => {
    const ra = resolveValue(a, ctx)
    const rb = resolveValue(b, ctx)
    // Both operands are copied, so both are charged. Measured flat-charged: 400 merges
    // over a 400k-key object completed in 17.7 SECONDS having spent 400.3 fuel.
    // typed as Object.assign's sources: a string would spread into one key per character
    for (const [x, n] of [
      [ra, 1],
      [rb, 2],
    ] as const)
      if (x !== undefined && x !== null && !argOk('objOrArr', x))
        throw new AgentError(
          `merge's operand ${n} must be an object or an array`,
          'merge'
        )
    const both = [ra ?? {}, rb ?? {}]
    allowPriced(ctx, both, (part) => mergedBytes(both, part) + 64, 'merge')
    return copyOwn(copyOwn({}, ra), rb)
  },
  { docs: 'Merge Objects', cost: 1 }
)
export const keys = defineAtom(
  'keys',
  s.object({ obj: s.record(s.any) }),
  s.array(s.string),
  async ({ obj }, ctx) => {
    const input = resolveValue(obj, ctx) ?? {}
    // O(keys), not O(1) (flat-charged, `keys` cost 1.2 fuel for 100 keys AND for 100,000).
    return guestCall(ctx, builtins.Object, 'keys', [input], 'keys')
  },
  { docs: 'Object Keys', cost: 1 }
)

// 8. IO (Cost 5)

/*#
## httpFetch

HTTP requests, through the host's `fetch` capability or the built-in client.

```javascript
const data = httpFetch({ url: 'https://api.example.com/data' })
// POST needs the host to enable it for the run: context.allowedFetchMethods: ['POST']
const posted = httpFetch({
  url: 'https://api.example.com/items',
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: { name: 'New Item' }
})
```

Response types: `"json"` (default for JSON content-type), `"text"`, `"dataUrl"` (for images)

Security:
- Requires a `ctx.context.allowedFetchDomains` allowlist (or a custom `fetch` capability); without
  one, every URL is refused. Only `http:`/`https:`; no redirects are followed (a redirect returns
  `{ redirect: true, status, location }`, location absolute; a 304 is a response); a closed list of
  request headers (`context.allowedRequestHeaders` adds more); GET/HEAD only by default
  (`context.allowedFetchMethods` adds more); an allowlist entry admits the default port unless it
  names one; the body is read under `membraneMaxBytes`. A DEMONSTRATION capability: real
  deployments supply their own `fetch`, which gets the same admission of method and headers
- Automatically adds `X-Agent-Depth` header to prevent recursive agent loops
- A custom `fetch` capability receives the ADMITTED request (scheme, method and headers always;
  the domain allowlist when set) plus the depth header, and owns redirects, credentials and the
  destination policy when no allowlist is set
*/

/** Maximum agent request depth to prevent recursive loops */
const MAX_AGENT_DEPTH = 10

/**
 * Ops that also count against a GROUP quota (0.14.4 security review L8): three ops reach the same
 * model, so `quotas: { llmPredict: 3 }` left `llmPredictBattery` and `llmVision` uncapped.
 * `quotas: { llm: 3 }` caps all of them together; an op's own quota still applies too.
 */
export const QUOTA_GROUPS: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), {
    llmPredict: 'llm',
    llmPredictBattery: 'llm',
    llmVision: 'llm',
  })
)

/** Scope and call nesting between stack-unwinding awaits (see `exec`). */
const STACK_BREAK_EVERY = 32

/**
 * How long a host call that timed out has, once told to stop, before the run ends because it
 * did not (see `exec`). An aborted fetch rejects within a tick; a capability that ignores its
 * signal never does.
 */
export const ABANDON_GRACE_MS = 100

/** The reason a host call's signal aborts when the call is over: an `AbortError`, made once. */
const CALL_OVER: unknown = Object.freeze(
  typeof DOMException === 'function'
    ? new DOMException('The capability call is over', 'AbortError')
    : Object.assign(new Error('The capability call is over'), {
        name: 'AbortError',
      })
)

/**
 * Enter one level of an in-VM sub-agent (agentRun's token and inline routes), refused past
 * MAX_AGENT_DEPTH. Every level holds a context, a scope and host stack the heap measurement does
 * not see (about 60 KB), and only the HTTP route counted levels: a guest that passed its own AST
 * to agentRun recursed until fuel ran out, 800 MB of host memory under a 4 MB heap ceiling
 * (0.14.4 security review M3). runCode has the same limit (MAX_RUNCODE_DEPTH).
 */
function subAgentDepth(ctx: RuntimeContext): number {
  const depth = (ctx.agentDepth ?? 0) + 1
  if (depth > MAX_AGENT_DEPTH)
    throw new Error(
      `Sub-agent nesting limit exceeded (max ${MAX_AGENT_DEPTH}): an agent run inside another agent run, ${MAX_AGENT_DEPTH} deep`
    )
  return depth
}

/** Header name for tracking agent request depth */
const AGENT_DEPTH_HEADER = 'X-Agent-Depth'

/**
 * The depth header for a DEFAULT-path fetch, or none. It exists to catch agents calling back
 * into agent endpoints over HTTP. In a BROWSER it is a non-simple header, so on a cross-origin
 * request it forces a CORS preflight, and any API that does not allow the header fails with
 * "Failed to fetch" — every such API, for no benefit, since a third-party API is not an agent
 * endpoint (found running the AJS weather example on tjs.tosijs.net). So in a browser it goes
 * only to the page's own origin; a server runtime, which has no CORS, sends it everywhere.
 * A custom `fetch` capability receives the depth either way and decides for itself.
 */
export function depthHeaderFor(
  url: string,
  depth: number,
  env: { server: boolean; origin: string | undefined } = fetchEnvironment()
): Record<string, string> {
  if (!env.server && env.origin) {
    // An OPAQUE origin ('null': a sandboxed iframe, a file: or data: page) is same-origin with
    // nothing, so every request is cross-origin and the header would force a preflight.
    if (env.origin === 'null') return {}
    try {
      if (new URL(url, env.origin).origin !== env.origin) return {}
    } catch {
      return {}
    }
  }
  return { [AGENT_DEPTH_HEADER]: String(depth) }
}

/**
 * Where this fetch runs. SERVER means a runtime whose fetch never enforces CORS (Node, Bun,
 * Deno) — decided by the runtime, not by whether a `location` exists: test runners, SSR and
 * DOM shims (happy-dom) define one, and reading it as "browser" dropped the header
 * server-side, silently weakening recursion protection.
 */
function fetchEnvironment(): { server: boolean; origin: string | undefined } {
  const g = globalThis as any
  const server = !!(g.process?.versions?.node || g.Bun || g.Deno)
  return { server, origin: g.location?.origin }
}

/**
 * Check if a URL's domain is in the allowlist.
 * Supports exact matches and wildcard subdomains (*.example.com)
 */
function isDomainAllowed(url: URL, allowedDomains: string[]): boolean {
  try {
    const host = url.hostname.toLowerCase()
    // `new URL` writes the scheme's default port as '' (Tonio, 2026-10-03): an entry admits only
    // the default port unless it names one ('api.example.com:8443'). Matching the hostname alone
    // admitted every port of an allowed host (`:6379`, `:9200`) — rc.2 pre-tag re-review 5.
    const port = url.port

    for (const entry of allowedDomains) {
      const e = entry.toLowerCase()
      const colon = e.lastIndexOf(':')
      const hasPort =
        colon > 0 && /^\d+$/.test(e.slice(colon + 1)) && !e.endsWith(']')
      const p = hasPort ? e.slice(0, colon) : e
      // an entry that names the scheme's default port means the default port
      const named = hasPort ? e.slice(colon + 1) : ''
      const defaultPort = url.protocol === 'https:' ? '443' : '80'
      if ((named === defaultPort ? '' : named) !== port) continue
      if (p.startsWith('*.')) {
        // Wildcard: *.example.com matches sub.example.com and example.com
        const suffix = p.slice(1) // .example.com
        if (host.endsWith(suffix) || host === p.slice(2)) {
          return true
        }
      } else if (host === p) {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

/**
 * The request headers a guest may set: an ALLOWLIST (Tonio, 2026-10-03). It replaced a denylist
 * that four review rounds kept extending (`Host`, the framing headers, `Forwarded`,
 * `X-Forwarded-*`, `X-Original-URL`, and then `X-Original-Host`, `X-Host`, `X-Real-IP`, …): every
 * proxy invents another routing header, so "refuse the routing ones" never closes. These are the
 * headers an API call needs; anything else needs a host-supplied `fetch` capability.
 */
const ALLOWED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-language',
  'authorization',
  'cache-control',
  'content-language',
  'content-type',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-unmodified-since',
  'range',
  'user-agent',
  // X- names: a closed list too. An open "X- except the routing ones" was a denylist inside the
  // allowlist, and the next review found `X-Envoy-Original-Dst-Host`, `X-Originating-IP`, … (rc.2
  // pre-tag re-review 4). A host that needs more widens the list (`allowedRequestHeaders`).
  'x-api-key',
  'x-request-id',
  'x-correlation-id',
  'x-requested-with',
])

/**
 * Refuse (never silently drop) a guest header the BUILT-IN client does not admit: not on the list,
 * and not added by the host for this run (`context.allowedRequestHeaders`, exact names,
 * case-insensitive). The VM's own depth header is refused even if the host lists it.
 */
function admitHeaders(
  headers: Record<string, string>,
  hostAllowed: unknown
): void {
  const extra = new Set(
    Array.isArray(hostAllowed)
      ? hostAllowed
          .filter((h): h is string => typeof h === 'string')
          .map((h) => h.toLowerCase())
      : []
  )
  for (const name of Object.keys(headers)) {
    const n = name.toLowerCase()
    if (
      n === AGENT_DEPTH_HEADER.toLowerCase() ||
      !(ALLOWED_REQUEST_HEADERS.has(n) || extra.has(n))
    )
      throw new Error(
        `httpFetch: the '${quoted(
          name
        )}' header cannot be set by an agent (allowed: ${[
          ...ALLOWED_REQUEST_HEADERS,
          ...extra,
        ].join(
          ', '
        )}; the host can allow more: vm.run context.allowedRequestHeaders, or Eval/SafeFunction fetchPolicy.headers)`
      )
  }
}

/** The statuses that redirect (and only with a Location). */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
])

/**
 * The request methods an agent may use BY DEFAULT: read-only (Tonio, 2026-10-03: the built-in fetch
 * is a demonstration capability, "highly constrained being the default"; a real deployment supplies
 * its own fetch). A host enables POST, PUT, … for a run with `context.allowedFetchMethods`.
 * CONNECT/TRACE/TRACK are never admitted (they reached the wire on Bun).
 */
const ALLOWED_FETCH_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD'])

/** A method the agent may use: the standard set, plus any the host declared for the run. */
function admitsMethod(verb: string, hostAllowed: unknown): boolean {
  if (ALLOWED_FETCH_METHODS.has(verb)) return true
  if (verb === 'CONNECT' || verb === 'TRACE' || verb === 'TRACK') return false
  return (
    Array.isArray(hostAllowed) &&
    hostAllowed.some((m) => typeof m === 'string' && m.toUpperCase() === verb)
  )
}

/**
 * May `httpFetch` request this URL? ONE rule for every request (the built-in fetch follows no
 * redirects; an agent that fetches a `location` makes a new request, admitted here again):
 * the scheme is `http:` or `https:` in BOTH modes, checked first. Allowlist mode used to compare only
 * the hostname, so on Bun `file://<allowed-host>/etc/hosts` read a host file (rc.2 pre-tag review
 * B1). Then the allowlist when one is set, otherwise the private-range block plus localhost only.
 * Throws with the reason; returns nothing.
 */
/**
 * A relative URL that names NO host, decided by the real URL parser, never an imitation of it: a
 * hand-written "starts with two slashes" check missed the tab/LF/CR the parser strips between them,
 * so `/\t/evil.com/x` resolved cross-host (rc.2 cumulative review 4). Resolved against a special
 * base and against `file:///` (they parse differently), it must stay on each base's host. It also
 * may not contain what the parser silently strips or rewrites (C0 controls, space at the start,
 * backslash), so the raw string the host receives cannot be read two ways.
 */
function isHostlessRelative(url: string): boolean {
  if (/[\\\t\n\r]/.test(url) || (url.length > 0 && url.charCodeAt(0) <= 0x20))
    return false
  for (const base of ['http://sentinel.invalid/', 'file:///']) {
    let resolved: URL
    try {
      resolved = new URL(url, base)
    } catch {
      return false
    }
    if (resolved.host !== new URL(base).host) return false
  }
  return true
}

/**
 * A host's per-run policy list (`allowedFetchDomains`, `allowedFetchMethods`,
 * `allowedRequestHeaders`): an array of strings, or absent. A string was iterated one character at
 * a time, so `'api.example.com'` admitted single-letter hosts (cumulative review 3).
 */
export function policyList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))
    throw new Error(`${name} must be an array of strings`)
  return value
}

export function admitFetchUrl(
  url: string,
  allowedDomains: string[] | undefined,
  destinationRequired = true,
  // The host's explicit opt-in to loopback/private/link-local destinations (#3991). An
  // allowlist entry alone does not open the private network.
  allowPrivateNetwork = false,
  // Charges the run for each parse of the RAW string (`urlMeter`): one for an absolute URL,
  // two more for one that is not. Every call in the VM and the batteries passes it
  // (`string-natives.test.ts` parses for that).
  parsing?: (length: number) => void
): string {
  // Before ANY parser: see URL_MAX. The URL is not echoed; it is what was too long.
  if (url.length > URL_MAX)
    throw new Error(
      `Blocked URL: a URL may be at most ${URL_MAX} characters (got ${url.length}); send large data in the request body`
    )
  // Returns the URL that was ADMITTED, and that is the URL the caller sends. Admission and
  // forwarding used to act on different strings: a relative URL was checked after resolving it
  // against a made-up base, then the RAW input went to the host fetch, which resolved
  // `/\\api.example.com/x` against its real origin (a same-origin read, or `file:`/`capacitor:` on
  // an app shell) — rc.2 cumulative review 2. One string, decided once.
  let parsed: URL
  parsing?.(url.length)
  try {
    parsed = new URL(url)
  } catch (e) {
    // Not absolute. The built-in client has no origin to resolve against: refused. With an
    // allowlist set it names no host to check: refused ("a configured allowlist never silently
    // stops applying"). Otherwise it reaches only a host's own fetch, which owns the destination
    // and resolves it against its own origin (the scheme check cannot see what it resolves to).
    if (destinationRequired)
      throw new Error(`Invalid URL: ${quoted(url)}`, { cause: e })
    // Only a plain path names no other destination. A NETWORK-PATH reference (`//host/x` and
    // its backslash and control-character forms) names a host but borrows the page's SCHEME,
    // which may be `file:` or an app shell's: refused on every path ("the shape is admitted
    // always"; cumulative reviews 3 and 4).
    // resolved against two bases: two more parses of the same string
    parsing?.(url.length)
    parsing?.(url.length)
    if (!isHostlessRelative(url))
      throw new Error(
        `Fetch blocked: '${quoted(
          url
        )}' is not a plain relative path (it names a host, or contains characters a URL parser rewrites); write an absolute http(s) URL`,
        { cause: e }
      )
    if (allowedDomains)
      throw new Error(
        `Fetch blocked: '${quoted(
          url
        )}' is not an absolute URL, and an allowlist needs one to check`,
        { cause: e }
      )
    return url
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(
      `Blocked URL: only http: or https: URLs may be fetched (got ${parsed.protocol})`
    )
  if (allowedDomains) {
    if (!isDomainAllowed(parsed, allowedDomains))
      throw new Error(
        `Fetch blocked: domain not in allowlist. Allowed: ${allowedDomains.join(
          ', '
        )}`
      )
    // An allowlist was the WHOLE policy, so naming a loopback or private address (a typo, a
    // config copied from a dev setup) opened the internal network (#3991). That takes its own
    // opt-in now, on every path an allowlist governs.
    if (!allowPrivateNetwork && blockedDestination(parsed))
      throw new Error(
        `Fetch blocked: '${quoted(
          parsed.host
        )}' is a loopback or private address. An allowlist entry ` +
          `alone does not open the private network; the host can allow it with ` +
          `allowPrivateNetwork: true in the run context (fetchPolicy.privateNetwork for Eval).`
      )
    return parsed.href
  }
  // A host's own fetch without an allowlist owns its destination policy; only the shape (above)
  // is the VM's to admit.
  if (!destinationRequired) return parsed.href
  // No allowlist: nothing may be fetched. A private address gets the more specific message. (A
  // "localhost only" branch used to follow, unreachable: BLOCKED_HOSTS refuses localhost first.)
  if (blockedDestination(parsed))
    throw new Error(
      `Blocked URL: private/internal addresses not allowed in default fetch`
    )
  throw new Error(
    `Fetch blocked: no allowedFetchDomains configured. ` +
      `The host lists them in the run options, vm.run(ast, args, { context: { allowedFetchDomains: ['api.example.com'] } }), ` +
      `or passes a fetch capability.`
  )
}

/**
 * A response body read under a byte cap, stopping as soon as it is exceeded. `text()`, `json()` and
 * `arrayBuffer()` read the whole body first, so the membrane's cap applied only after an unbounded
 * read (rc.2 pre-tag review).
 */
async function readBounded(res: Response, cap: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel()
    throw new Error(
      `httpFetch: response too large (${declared} bytes exceeds the ${cap}-byte limit)`
    )
  }
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      await reader.cancel()
      throw new Error(
        `httpFetch: response too large (more than the ${cap}-byte limit)`
      )
    }
    parts.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

export const fetch = defineAtom(
  'httpFetch',
  s.object({
    url: s.string,
    method: s.string.optional,
    headers: s.record(s.string).optional,
    body: s.any.optional,
    responseType: s.string.optional, // 'json' | 'text' | 'dataUrl'
  }),
  s.any,
  async (step, ctx) => {
    const url = resolveValue(step.url, ctx)
    const method = resolveValue(step.method, ctx)
    const headers = resolveValue(step.headers, ctx) || {}
    const body = resolveValue(step.body, ctx)
    const responseType = resolveValue(step.responseType, ctx)
    // Typed before anything parses them: `new URL(DAG)` built the DAG's string form for free
    // (rc.2 seventh re-review B4), and a header value is converted by the host's fetch.
    if (typeof url !== 'string')
      throw new Error("httpFetch's url must be a string")
    for (const [name, v] of [
      ['method', method],
      ['responseType', responseType],
    ] as const)
      if (v !== undefined && typeof v !== 'string')
        throw new Error(`httpFetch's ${name} must be a string`)
    if (
      !isPlainObject(headers) ||
      !Object.keys(headers).every(
        (k) =>
          typeof Object.getOwnPropertyDescriptor(headers, k)?.value === 'string'
      )
    )
      throw new Error("httpFetch's headers must be an object of strings")
    // ONE admission of the agent's REQUEST, whoever sends it (Tonio, 2026-10-03). Its SHAPE (the
    // scheme, the method, the headers) is admitted on every path, always. Its DESTINATION
    // (`allowedFetchDomains`, ports) is admitted on every path WHEN SET, so a configured allowlist
    // never silently stops applying; without one, a host's own fetch owns the destination policy
    // and the built-in client fetches nothing. Partial applications were each the next review's
    // blocker: headers only for the built-in client (re-review 5), then the URL scheme left out of
    // the host path, so the documented safeFetch read `file://` on Bun (re-review 6).
    // the host's policy lists, validated up front on every request (a malformed one is an error
    // whether or not this request happens to consult it)
    const allowedDomains = policyList(
      ctx.context?.allowedFetchDomains,
      'allowedFetchDomains'
    )
    const allowedMethods = policyList(
      ctx.context?.allowedFetchMethods,
      'allowedFetchMethods'
    )
    const allowedHeaders = policyList(
      ctx.context?.allowedRequestHeaders,
      'allowedRequestHeaders'
    )
    // the ADMITTED url is the one sent, on both paths
    const target = admitFetchUrl(
      url,
      allowedDomains,
      !ctx.capabilities.fetch,
      // only a literal true: the host's deliberate choice, never a truthy accident
      ctx.context?.allowPrivateNetwork === true,
      urlMeter(ctx, 'httpFetch')
    )
    admitHeaders(headers as Record<string, string>, allowedHeaders)
    const verb = method === undefined ? undefined : String(method).toUpperCase()
    if (verb !== undefined && !admitsMethod(verb, allowedMethods))
      throw new Error(
        `httpFetch: method '${quoted(method)}' is not allowed (use ${[
          ...ALLOWED_FETCH_METHODS,
        ].join(
          ', '
        )}; the host can allow more: vm.run context.allowedFetchMethods, or Eval/SafeFunction fetchPolicy.methods)`
      )

    // Get current depth from context (set by receiving endpoint)
    const currentDepth: number = ctx.context?.requestDepth ?? 0
    // A host fills it from a header, which any caller can write. `Number('x')` is NaN: that passed
    // the limit, was sent on as NaN, and so turned the next hop's limit off too.
    if (!Number.isInteger(currentDepth) || currentDepth < 0)
      throw new Error(
        `httpFetch: context.requestDepth must be a whole number from 0 up (got ${quoted(
          String(currentDepth)
        )})`
      )

    // Check depth limit
    if (currentDepth >= MAX_AGENT_DEPTH) {
      throw new Error(
        `Agent request depth exceeded (max ${MAX_AGENT_DEPTH}). This prevents recursive agent loops.`
      )
    }

    if (ctx.capabilities.fetch) {
      // A host's own fetch receives the ADMITTED request (above) plus the depth header, and owns
      // what remains: redirects, credentials, and the destination when no allowlist is set.
      return ctx.capabilities.fetch(target, {
        method: verb,
        headers: {
          ...headers,
          [AGENT_DEPTH_HEADER]: String(currentDepth + 1),
        },
        body,
        signal: ctx.signal,
        responseType,
      })
    }

    // Default: global fetch with abort signal and depth header. It follows NO redirects (Tonio,
    // 2026-10-03): a 3xx comes back to the agent as data, `{ redirect: true, status, location }`, and
    // fetching `location` is a NEW request the agent makes, admitted like any other, with headers and
    // body chosen afresh. Four review rounds each found another rule of redirect-following the VM
    // had re-implemented wrong (credentials re-sent, the body re-sent on 307/308, then on 301/302
    // for PUT/PATCH/DELETE). A host that wants redirects followed supplies a `fetch` capability.
    if (typeof globalThis.fetch === 'function') {
      const res = await globalThis.fetch(target, {
        method: verb,
        headers: {
          ...(headers as Record<string, string>),
          ...depthHeaderFor(target, currentDepth + 1),
        },
        body: body ? jsonOf(ctx, body, 'httpFetch') : undefined,
        redirect: 'manual',
        // no ambient browser authority: the user's cookies and HTTP auth are not a capability
        // the host granted (a custom fetch can opt in)
        credentials: 'omit',
        signal: ctx.signal, // Pass abort signal for cancellation
      })
      // A REDIRECT is a 301/302/303/307/308 with a Location, or a browser's opaque redirect (which
      // hides it: location null). A 304 Not Modified, a 300 or a 3xx without Location is not, and
      // returns as a response (pre-tag re-review 4). `location` is resolved against the URL.
      const location = res.headers.get('location')
      if (
        res.type === 'opaqueredirect' ||
        (REDIRECT_STATUSES.has(res.status) && location !== null)
      ) {
        await res.body?.cancel().catch(() => undefined)
        let absolute: string | null = location
        // A Location is a server's string, and a guest may own the server: the same limit and
        // the same charge as its own URL. Past the limit it is returned as it came.
        if (location !== null && location.length <= URL_MAX) {
          urlMeter(ctx, 'httpFetch')(location.length)
          try {
            absolute = new URL(location, target).href
          } catch {
            absolute = location
          }
        }
        return { redirect: true, status: res.status, location: absolute }
      }

      const cap = ctx.membraneMaxBytes ?? MEMBRANE_MAX_BYTES
      const bytes = await readBounded(res, cap)
      const contentType =
        res.headers.get('content-type') || 'application/octet-stream'

      // Handle dataUrl response type - converts binary to data URI
      if (responseType === 'dataUrl') {
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000)
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        return `data:${contentType};base64,${btoa(binary)}`
      }

      const text = new TextDecoder().decode(bytes)
      // An explicit responseType wins (#4104: 'text' still parsed a JSON body); without one,
      // the content type decides.
      if (responseType === 'text') return text
      if (responseType === 'json' || contentType.includes('application/json'))
        return parseJsonText(text)
      return text
    }
    throw new Error("Capability 'fetch' missing and no global fetch available")
  },
  { docs: 'HTTP Fetch', timeoutMs: 30000, cost: 5 }
)

// 9. Store

/*#
## storeGet / storeSet

Persistent key-value storage. Requires `store` capability.

```javascript
// Save data
storeSet({ key: 'user:123', value: { name: 'Alice', prefs: {} } })

// Retrieve later
const user = storeGet({ key: 'user:123' })
```

**Warning:** Default in-memory store is not suitable for production.
*/
/**
 * The store a run uses: the host's, else the run's own default. Read HERE, when an atom needs it,
 * never up front: a host getter that throws fails the atom (monadically), not `vm.run`, and the
 * host object is never copied, wrapped or written (rc.2 pre-tag re-review 2). This is the public
 * helper a custom atom uses, and it returns the host's object itself, every method included
 * (re-review 9, M1: a view here broke `storeOf(ctx).delete` and identity). The VM's own atoms use
 * `guestStoreOf`, which checks the names a guest passes.
 */
export function storeOf(
  ctx: RuntimeContext
): NonNullable<Capabilities['store']> | undefined {
  return ctx.capabilities.store ?? ctx.defaultStore
}

/**
 * The store as the VM's own atoms reach it: a view of `storeOf(ctx)` whose methods refuse a key,
 * a collection name or a predicate's `canonical` longer than V8_HASHED_LENGTH (`admitName`), the
 * names a guest chose. Every core and battery atom that calls a store goes through here
 * (`capability-calls.probe.ts` recognizes it), so no guest name reaches any store, ours or a
 * host's, past V8's hashing length.
 * @internal
 */
export function guestStoreOf(
  ctx: RuntimeContext
): NonNullable<Capabilities['store']> | undefined {
  const raw: any = storeOf(ctx)
  if (!raw) return undefined
  // THE store funnel: every key and collection name reaching any store is a NAME, refused past
  // V8_HASHED_LENGTH (admitName; re-review 8), so a host store keyed the way our docs show is
  // safe too. Only the methods the VM calls, each present only if the store has it.
  const name = (n: unknown, what: string, op: string) => {
    admitName(ctx, n, what, op)
    return n
  }
  const view: any = {
    get: (k: unknown, call?: unknown) =>
      raw.get(name(k, 'the key', 'store.get'), call),
    set: (k: unknown, v: unknown, call?: unknown) =>
      raw.set(name(k, 'the key', 'store.set'), v, call),
  }
  if (typeof raw.query === 'function')
    view.query = (q: unknown, call?: unknown) => raw.query(q, call)
  if (typeof raw.queryPredicate === 'function')
    view.queryPredicate = (q: any, call?: unknown) => {
      name(q?.collection, 'the collection name', 'storeQueryWhere')
      // a store caches on `canonical` (or its predicateKey): a name like any other
      name(
        q?.predicate?.canonical,
        "the predicate's canonical form",
        'storeQueryWhere'
      )
      return raw.queryPredicate(q, call)
    }
  if (typeof raw.createCollection === 'function')
    view.createCollection = (
      c: unknown,
      schema: unknown,
      dimension: unknown,
      call?: unknown
    ) =>
      raw.createCollection(
        name(c, 'the collection name', 'createCollection'),
        schema,
        dimension,
        call
      )
  if (typeof raw.vectorAdd === 'function')
    view.vectorAdd = (c: unknown, doc: unknown, call?: unknown) =>
      raw.vectorAdd(name(c, 'the collection name', 'vectorAdd'), doc, call)
  if (typeof raw.vectorSearch === 'function')
    view.vectorSearch = (
      c: unknown,
      vector: unknown,
      k: unknown,
      filter: unknown,
      call?: unknown
    ) =>
      raw.vectorSearch(
        name(c, 'the collection name', 'vectorSearch'),
        vector,
        k,
        filter,
        call
      )
  return view
}

export const storeGet = defineAtom(
  'storeGet',
  s.object({ key: s.string }),
  s.any,
  async ({ key }, ctx) => {
    const k = resolveValue(key, ctx)
    return guestStoreOf(ctx)?.get(k, { signal: ctx.signal })
  },
  { docs: 'Store Get', cost: 5 }
)

export const storeSet = defineAtom(
  'storeSet',
  s.object({ key: s.string, value: s.any }),
  undefined,
  async ({ key, value }, ctx) => {
    const k = resolveValue(key, ctx)
    const v = resolveValue(value, ctx)
    const store = guestStoreOf(ctx)
    // The run's own default store keeps what it is given for the rest of the run: memory this
    // run holds, charged as it grows (it is a heap root; see vm.run). A host's store is the
    // host's memory.
    if (store && !ctx.capabilities.store) holdStoreEntry(ctx, k, v, 'storeSet')
    return store?.set(k, v, { signal: ctx.signal })
  },
  { docs: 'Store Set', cost: 5 }
)

export const storeQuery = defineAtom(
  'storeQuery',
  s.object({ query: s.any }),
  s.array(s.any),
  async ({ query }, ctx) =>
    guestStoreOf(ctx)?.query?.(resolveValue(query, ctx), {
      signal: ctx.signal,
    }) ?? [],
  { docs: 'Store Query', cost: 5 }
)

/*#
## storeQueryWhere (predicate pushdown)

Send the *predicate* to the data instead of dragging rows to the code.

`predicate` is meant to be a **canonical verified predicate** — build it at author/transpile
time with `canonicalizePredicate()` from `tjs-lang/lang`, then pass the resulting object.
Two spellings of the same predicate have the same `canonical` text, so a store can cache
on it.

```javascript
// canonical form produced outside the VM; the VM forwards it as data
const rows = storeQueryWhere({ collection: 'users', predicate: adultPredicate })
```

**The store receives guest data.** The VM checks only that `canonical` is a string; the
agent chooses every field, and `key`, `ast` and `entry` need not match `canonical`. So a
store evaluates only predicates it can re-verify (a `canonical` it recognizes, or an AST
its own evaluator interprets), never compiles code from what it was sent, and caches on
`canonical` (plus collection and limit), never on the `key` it was handed — the agent
chooses `key`. Recompute it with `predicateKey(canonical)` (SHA-256 since 0.14.2; before, a
32-bit hash an offline search could collide).

Requires a store that implements `queryPredicate`. If it doesn't, this fails with a
message pointing at the ordinary `storeQuery` + `filter` path rather than silently
returning everything — a filter that silently doesn't filter is an authorization bug.
*/
export const storeQueryWhere = defineAtom(
  'storeQueryWhere',
  s.object({
    predicate: s.any,
    collection: s.string.optional,
    limit: s.number.optional,
  }),
  s.array(s.any),
  async ({ predicate, collection, limit }, ctx) => {
    const pred = resolveValue(predicate, ctx)
    if (
      !pred ||
      typeof pred !== 'object' ||
      typeof pred.canonical !== 'string'
    ) {
      throw new Error(
        'storeQueryWhere: `predicate` must be a canonical verified predicate ' +
          '({ key, canonical, ast, entry }) — build one with canonicalizePredicate() ' +
          'from tjs-lang/lang.'
      )
    }
    const store = guestStoreOf(ctx)
    if (!store?.queryPredicate) {
      // Fail loudly rather than degrading to an unfiltered read: callers use this to
      // narrow data, and silently returning everything would be a data-exposure bug.
      throw new Error(
        "Capability 'store.queryPredicate' missing — this store can't evaluate " +
          'predicates. Use storeQuery + filter, or provide queryPredicate.'
      )
    }
    return (
      (await store.queryPredicate(
        {
          collection: resolveValue(collection, ctx),
          predicate: pred,
          limit: resolveValue(limit, ctx),
        },
        { signal: ctx.signal }
      )) ?? []
    )
  },
  { docs: 'Store Query (predicate pushdown)', cost: 5 }
)
export const vectorSearch = defineAtom(
  'storeVectorSearch',
  s.object({
    collection: s.string.optional,
    vector: s.array(s.number),
    // at least one result: a negative k inverted a top-k slice into the whole collection
    k: (s as any).integer.min(1).optional,
  }),
  s.array(s.any),
  async ({ collection, vector, k }, ctx) =>
    guestStoreOf(ctx)?.vectorSearch?.(
      resolveValue(collection, ctx),
      resolveValue(vector, ctx),
      resolveValue(k, ctx),
      undefined, // no filter
      { signal: ctx.signal }
    ) ?? [],
  {
    docs: 'Vector Search',
    cost: (input) => 5 + searchCount(input.k),
  }
)

/**
 * A vector search's result count, as its cost reads it. The cost is computed BEFORE the input is
 * validated, so it cannot trust `k`: `5 + k` made `k: -5` free (0.14.4 security review M9), and
 * the validation that refuses it would then have cost nothing. Anything but a count of at least
 * one is priced as the default; the schema refuses it after.
 */
export function searchCount(k: unknown): number {
  return typeof k === 'number' && k >= 1 ? k : 5
}

// 10. LLM

/*#
## llmPredict

Call language model. Requires `llm` capability with `predict` method.

```javascript
const response = llmPredict("Summarize this: " + text)

// With options
const structured = llmPredict(prompt, {
  model: "gpt-4",
  temperature: 0.7,
  responseFormat: { type: "json_object" }
})
```
*/
export const llmPredict = defineAtom(
  'llmPredict',
  s.object({ prompt: s.string, options: s.any.optional }),
  s.string,
  async ({ prompt, options }, ctx) => {
    if (!ctx.capabilities.llm?.predict)
      throw new Error("Capability 'llm.predict' missing")
    const resolved = resolveValue(options, ctx)
    // the response format and any tool schemas are GUEST schemas handed to a model server
    if (resolved !== undefined && resolved !== null) {
      if (typeof resolved !== 'object' || Array.isArray(resolved))
        throw new AgentError(
          'llmPredict options must be an object',
          'llmPredict'
        )
      for (const k of Object.keys(resolved))
        if (!LLM_OPTION_KEYS.has(k))
          throw new AgentError(
            `llmPredict option '${quoted(
              k
            )}' is not available in AsyncJS (allowed: ${[
              ...LLM_OPTION_KEYS,
            ].join(', ')})`,
            'llmPredict'
          )
      // null means absent, as it does in JSON (pinned by llm-option-types.test.ts)
      for (const [k, ok] of Object.entries(LLM_OPTION_TYPES))
        if (resolved[k] != null && !ok(resolved[k]))
          throw new AgentError(
            `llmPredict option '${k}' has the wrong type`,
            'llmPredict'
          )
      admitResponseFormat(resolved.responseFormat, 'llmPredict', ctx.fuel)
      admitTools(resolved.tools, 'llmPredict', ctx.fuel)
    }
    return ctx.capabilities.llm.predict(resolveValue(prompt, ctx), resolved, {
      signal: ctx.signal,
    })
  },
  { docs: 'LLM Predict', timeoutMs: 120000, cost: 100 }
)

/**
 * The input a sub-agent gets: a copy of its keys, and nothing here keeps the object it was given in.
 *
 * Resolved ONCE. The copy used to resolve each value a second time, so resolved DATA — a string that happened
 * to name a caller variable — was read again as a reference, handing the child a value nobody passed it
 * (seventeenth re-review M2).
 */
function subAgentInput(ctx: RuntimeContext, input: unknown) {
  const given = resolveValue(input, ctx)
  if (!given || typeof given !== 'object' || Array.isArray(given)) return given
  // null-prototype, as vm.run's args are: an inherited name is never an argument (m5)
  chargeKeysCopied(ctx, given, 'agentRun')
  const copy = Object.create(null)
  for (const k of Object.keys(given)) setGuestKey(copy, k, (given as any)[k])
  return copy
}

/**
 * The program a sub-agent runs: a copy the caller has no reference to. The caller's own was live, so a program
 * could take out of it the step that was running, which the VM went on holding where no root reached it. (Also:
 * what runs is what was checked.)
 *
 * v1: an inline AST is CODE for the child, the host's own, never a value of the caller. v1 resolution guesses
 * that a bare string naming a caller variable is a reference, so resolving the AST rewrote the child's own
 * strings ('args.v') with the caller's values (found reproducing the seventeenth re-review's M2). v2 has no
 * guessing: the agentId is an EXPRESSION whose value is the AST, and evaluating it in the caller is what the
 * program says (`{ x: k }` captures the caller's k).
 */
function subAgentProgram(ctx: RuntimeContext, agentId: any): any {
  if (
    (ctx.astVersion ?? AST_VERSION_LEGACY) < 2 &&
    agentId &&
    typeof agentId === 'object' &&
    'op' in agentId &&
    !('$expr' in agentId)
  )
    return agentId
  const program = resolveValue(agentId, ctx)
  return program && typeof program === 'object' && 'op' in program
    ? copyAstData(program, ctx, new Map())
    : program
}

function refuseReply(key: string): never {
  throw new Error(
    `Sub-agent failed: the '${key}' of its reply is a getter, or belongs to the reply's class, and isn't read. Return { result, error, fuelUsed } as plain data`
  )
}

export const agentRun = defineAtom(
  'agentRun',
  s.object({ agentId: s.any, input: s.any }), // agentId can be string token or AST object
  s.any,
  async ({ agentId, input }, ctx) => {
    const resolvedId = subAgentProgram(ctx, agentId)
    const resolvedInput = subAgentInput(ctx, input)

    // Check if this is a procedure token
    if (isProcedureToken(resolvedId)) {
      // Resolve the token to AST and execute directly
      const ast = await resolveProcedureToken(
        ctx.capabilities,
        resolvedId,
        'agentRun',
        { signal: ctx.signal }
      )

      // Execute the AST using the seq atom (recursive execution)
      // Create a child context with the input as args
      const agentDepth = subAgentDepth(ctx)
      const childCtx: RuntimeContext = {
        ...ctx,
        agentDepth,
        args: resolvedInput,
        state: newScopeState(ctx),
        consts: new NameSet(),
        // A sub-agent is a different program: its own memoize cache, or it could read — or
        // poison — the caller's entries by choosing the same key.
        memo: new NameMap(),
        output: undefined,
        error: undefined,
        // A sub-agent is an AGENT, under the agent's return rule — never a callback's
        // exemption inherited from the `map` it was started in.
        localCall: false,
        // Own ledger — the spread would share the caller's by reference, and a
        // sub-agent binding a name the caller also uses would free the caller's budget.
        heapPerKey: new NameMap(),
      }

      try {
        const seqAtom = ctx.resolver('seq')
        if (!seqAtom) throw new Error('seq atom not found')
        // Already gated inside resolveProcedureToken — repeated so the rule stays mechanical:
        // EVERY execution of a non-literal AST is immediately preceded by the gate on it.
        // `ast-version-boundaries.test.ts` checks exactly that, and cannot see through calls.
        checkAstVersion(ast, 'agentRun')
        childCtx.astVersion = astVersionOf(ast) ?? AST_VERSION_LEGACY
        // ITS helpers, not the caller's: the spread handed a sub-agent the caller's local
        // functions, so a call by name ran the caller's body, or missed its own.
        childCtx.helpers = (ast as any).helpers
        // the program too: a store may hand over one of its own for each call, and it is here until this ends
        ownRoots(childCtx, childCtx.memo, childCtx.args, ast)
        chargeUnbound(ctx, ast, 'agentRun')
        holdToContract(ctx, (ast as any).inputSchema, resolvedInput, 'input')
        await seqAtom.exec(ast, childCtx)

        if (childCtx.error) {
          throw new Error(reduceThrown(childCtx.error) || 'Sub-agent failed')
        }

        holdToContract(
          ctx,
          (ast as any).outputSchema,
          childCtx.output,
          'result'
        )
        return childCtx.output
      } finally {
        releaseScope(childCtx)
      }
    }

    // Check if resolvedId is an AST object (has 'op' property)
    if (resolvedId && typeof resolvedId === 'object' && 'op' in resolvedId) {
      // Execute the AST directly
      const agentDepth = subAgentDepth(ctx)
      const childCtx: RuntimeContext = {
        ...ctx,
        agentDepth,
        args: resolvedInput,
        state: newScopeState(ctx),
        consts: new NameSet(),
        // A sub-agent is a different program: its own memoize cache, or it could read — or
        // poison — the caller's entries by choosing the same key.
        memo: new NameMap(),
        output: undefined,
        error: undefined,
        // A sub-agent is an AGENT, under the agent's return rule — never a callback's
        // exemption inherited from the `map` it was started in.
        localCall: false,
        // Own ledger — see the sibling branch above. Here the AST is guest-supplied, so
        // the guest picks the binding names outright.
        heapPerKey: new NameMap(),
      }

      try {
        const seqAtom = ctx.resolver('seq')
        if (!seqAtom) throw new Error('seq atom not found')
        // The INLINE route — guest-supplied, no capability required. The first fix for the
        // 0.14.0 review's M3 gated only the token route and missed this one, which was the
        // review's own repro (0.14.0 re-review, M-1).
        checkAstVersion(resolvedId, 'agentRun')
        childCtx.astVersion = astVersionOf(resolvedId) ?? AST_VERSION_LEGACY
        childCtx.helpers = (resolvedId as any).helpers // its own (see above)
        ownRoots(childCtx, childCtx.memo, childCtx.args)
        holdToContract(
          ctx,
          (resolvedId as any).inputSchema,
          resolvedInput,
          'input'
        )
        await seqAtom.exec(resolvedId, childCtx)

        if (childCtx.error) {
          throw new Error(reduceThrown(childCtx.error) || 'Sub-agent failed')
        }

        holdToContract(
          ctx,
          (resolvedId as any).outputSchema,
          childCtx.output,
          'result'
        )
        return childCtx.output
      } finally {
        releaseScope(childCtx)
      }
    }

    // Fall back to capability-based agent lookup
    if (!ctx.capabilities.agent?.run)
      throw new Error("Capability 'agent.run' missing")

    // Through the outbound membrane: the host receives copies, paid for (`egressValue`).
    const sent = egressValue(ctx, 'agentRun', {
      agentId: resolvedId,
      input: resolvedInput,
    })
    const result = await ctx.capabilities.agent.run(sent.agentId, sent.input, {
      signal: ctx.signal,
    })

    // Check if this is a RunResult (has fuelUsed property) - unwrap it
    // (without a readable one it goes to the membrane whole, which refuses what isn't plain data)
    if (typeof replyField(result, 'fuelUsed', () => undefined) === 'number') {
      // It's a RunResult - check for error and propagate
      const failure = replyField(result, 'error', refuseReply)
      if (failure) throw new Error(reduceThrown(failure) || 'Sub-agent failed')
      return replyField(result, 'result', refuseReply)
    }

    return result
  },
  { docs: 'Run Sub-Agent (accepts procedure token, AST, or agent ID)', cost: 1 }
)

/**
 * ADMISSION for guest-built source, before the host's transpiler sees it.
 *
 * `runCode` and `transpileCode` passed any string straight to `code.transpile` at a flat cost
 * of 1. Transpilation is super-linear in source length and runs synchronously, so neither fuel
 * nor timeout bounded it: ~220KB took 1.2s charging 61 fuel, 500KB 6.6s (0.14.0 final
 * re-review 3, M-1) — the same class as `Eval`'s `maxSourceBytes`, reached from inside a run.
 * Refused over the cap BEFORE any work (a length check first: a string of more chars than
 * the cap has more bytes too, so a huge one is refused without being encoded), then charged
 * per character like any other operand. The cap is `guestSourceCap` (admission.ts).
 */

function admitSource(ctx: RuntimeContext, code: unknown, op: string): string {
  if (typeof code !== 'string') throw new Error(`${op}: code must be a string`)
  // The run's `maxSourceBytes` may LOWER this cap, never raise or disable it: one option, two
  // trust domains (re-reviews 10-12). The rule lives in the funnel — see `guestSourceCap`.
  const max = guestSourceCap(ctx.maxSourceBytes)
  if (sourceBytesOver(code, max) !== null)
    throw new Error(
      `${op}: source is over the ${max}-byte limit. Transpilation runs ` +
        `before fuel can stop it, so oversized source is refused rather than metered.`
    )
  // Priced as TRANSPILING, not as a string operand: per character at the string rate, an 8 KB
  // source cost 0.8 fuel for ~10 ms of typical transpile work and up to 343 ms of a hostile
  // one (0.14.4 security review L2). Measured ~1 µs a character typical, ~4 µs at worst now
  // that the AJS parameter transform bounds pattern nesting (MAX_PAREN_DEPTH).
  if (
    ctx.fuel &&
    (ctx.fuel.current -= code.length * TRANSPILE_FUEL_PER_CHAR) <= 0
  ) {
    ctx.error = new AgentError('Out of Fuel', op)
    throw new Error('Out of Fuel')
  }
  return code
}

/** Fuel per character of source a guest has transpiled (`transpileCode`, `runCode`). */
const TRANSPILE_FUEL_PER_CHAR = 0.05

/*#
## transpileCode (Code to AST)

Transpiles AsyncJS code to an AST without executing it.
Useful for generating agents to send to other services via fetch.

```javascript
// Generate an agent and send it to a worker
let code = llmPredict({ prompt: 'Write an AsyncJS data processor' })
let ast = transpileCode({ code })
// POST is enabled by the host for the run (context.allowedFetchMethods: ['POST'])
let result = httpFetch({
  url: 'https://worker.example.com/run',
  method: 'POST',
  body: JSON.stringify({ ast, args: { data: myData } })
})
```

Security: Only available when the `code.transpile` capability is provided.
*/
export const transpileCode = defineAtom(
  'transpileCode',
  s.object({
    code: s.string,
  }),
  s.any,
  async ({ code }, ctx) => {
    if (!ctx.capabilities.code?.transpile) {
      throw new Error(
        "Capability 'code.transpile' missing. Enable code transpilation by providing the code capability."
      )
    }

    const resolvedCode = admitSource(
      ctx,
      resolveValue(code, ctx),
      'transpileCode'
    )

    try {
      return ctx.capabilities.code.transpile(resolvedCode)
    } catch (e: any) {
      throw new Error(`Code transpilation failed: ${reduceThrown(e)}`, {
        cause: e,
      })
    }
  },
  { docs: 'Transpile AsyncJS code to AST', cost: 1 }
)

/*#
## runCode (Dynamic Code Execution)

Transpiles and executes AsyncJS code at runtime. The generated code is its
own program: it sees only the `args` it is given — not the caller's
variables or helpers — and shares the run's fuel, heap budget,
capabilities, and trace.

This enables agents to write and execute code to solve problems.

```javascript
// Agent writes code to solve a problem
let code = llmPredict({ prompt: 'Write AsyncJS to calculate fibonacci(10)' })
let result = runCode({ code, args: {} })
return { answer: result }
```

The code must be a valid AsyncJS function. The function's return value
becomes the result of runCode.

Security: Only available when the `code.transpile` capability is provided.
The transpiled code runs with the same permissions as the parent.
Recursion depth is limited to prevent stack overflow.
*/
/** Maximum nesting depth for runCode to prevent infinite recursion */
const MAX_RUNCODE_DEPTH = 10

/**
 * The program some source is, and a copy of the arguments' keys. A function of its own, so that the source and
 * the object the arguments came in are not kept in `runCode`'s variables until the program ends.
 */
function codeToRun(
  ctx: RuntimeContext,
  code: unknown,
  args: unknown
): { ast: { op: string; steps: any[] }; given: any } {
  const source = admitSource(ctx, resolveValue(code, ctx), 'runCode')
  let given = args ? resolveValue(args, ctx) : {}
  chargeKeysCopied(ctx, given, 'runCode')
  // null-prototype, as vm.run's args are (m5): an inherited name is never an argument
  if (given && typeof given === 'object' && !Array.isArray(given))
    given = copyOwn(Object.create(null), given)
  try {
    // Transpile the code to AST
    return { ast: ctx.capabilities.code!.transpile(source), given }
  } catch (e: any) {
    throw new Error(`Code transpilation failed: ${reduceThrown(e)}`, {
      cause: e,
    })
  }
}

export const runCode = defineAtom(
  'runCode',
  s.object({
    code: s.string,
    args: s.record(s.any).optional,
  }),
  s.any,
  async ({ code, args }, ctx) => {
    // Check recursion depth
    const currentDepth = ctx.runCodeDepth ?? 0
    if (currentDepth >= MAX_RUNCODE_DEPTH) {
      throw new Error(
        `runCode recursion limit exceeded (max ${MAX_RUNCODE_DEPTH}). ` +
          'This prevents infinite loops from dynamically generated code calling runCode.'
      )
    }

    if (!ctx.capabilities.code?.transpile) {
      throw new Error(
        "Capability 'code.transpile' missing. Enable dynamic code execution by providing the code capability."
      )
    }

    const { ast, given } = codeToRun(ctx, code, args)

    // Version BEFORE shape, as in AgentVM.run: a newer format should report its version, not
    // "must be a seq node". And the host's transpiler may be a different tjs-lang than this
    // VM — producer/interpreter version skew is exactly what the field exists to refuse.
    checkAstVersion(ast, 'runCode')
    if (ast.op !== 'seq') {
      throw new Error('Transpiled code must be a seq node')
    }

    // The dynamic code is its OWN PROGRAM, like a sub-agent: a fresh scope that sees only the
    // `args` it is handed, not the caller's variables or helpers. It shares the run — fuel,
    // heap account, capabilities, trace, and `error` (via `createChildScope`).
    //
    // It used to run in a CHILD of the caller's scope. Assignment then reached the caller's
    // variables (rc.2 review B2), and once that was stopped at a scope boundary, in-place
    // mutation still did — `allowed.push(…)`, `config.fill(…)` on any caller array, by name,
    // with no `args` involved (rc.2 re-review M2). And its reads exposed every caller binding
    // — keys, tokens — to code a model wrote. A boundary drawn on writes leaves reads and
    // mutation open; a fresh scope has nothing on the other side to reach. What it is GIVEN
    // in `args` it holds by reference, as a function holds its arguments.
    const childCtx = createChildScope(ctx)
    ctx.heapRoots.delete(childCtx.state) // replaced below: its own scope, not a child's
    childCtx.state = newScopeState(ctx)
    childCtx.heapPerKey = new NameMap()
    ledgerFor(childCtx.state, childCtx.heapPerKey)
    childCtx.consts = new NameSet()
    childCtx.helpers = (ast as any).helpers
    childCtx.memo = new NameMap() // its own cache, like its own scope (see agentRun)
    // The guest-built code is its OWN document: read it in its own format.
    childCtx.astVersion = astVersionOf(ast) ?? AST_VERSION_LEGACY
    try {
      childCtx.args = given
      ownRoots(childCtx, childCtx.memo, childCtx.args, ast)
      chargeUnbound(ctx, ast, 'runCode')
      childCtx.output = undefined
      childCtx.localCall = false // dynamic code is an agent, whatever scope started it
      childCtx.runCodeDepth = currentDepth + 1 // Increment depth for nested calls

      // Execute the transpiled code in the child context
      await seq.exec(ast as any, childCtx)

      // Propagate any error from child to parent. Redundant since `createChildScope`
      // made `error` a shared accessor, and kept because it is also the early RETURN —
      // deleting it would change control flow, not just remove a duplicate assignment.
      if (childCtx.error) {
        ctx.error = childCtx.error
        return
      }

      // Return the output from the dynamic code
      return childCtx.output
    } finally {
      releaseScope(childCtx)
    }
  },
  { docs: 'Run dynamically generated AsyncJS code', cost: 1 }
)

// 11. Parsing (Cost 1)
export const jsonParse = defineAtom(
  'jsonParse',
  s.object({ str: s.string }),
  s.any,
  async ({ str }, ctx) => {
    return guestCall(
      ctx,
      builtins.JSON,
      'parse',
      [resolveValue(str, ctx)],
      'jsonParse'
    )
  },
  { docs: 'Parse JSON', cost: 1 }
)
export const jsonStringify = defineAtom(
  'jsonStringify',
  s.object({ value: s.any }),
  s.string,
  async ({ value }, ctx) => {
    return guestCall(
      ctx,
      builtins.JSON,
      'stringify',
      [resolveValue(value, ctx)],
      'jsonStringify'
    )
  },
  { docs: 'Stringify JSON', cost: 1 }
)
export const xmlParse = defineAtom(
  'xmlParse',
  s.object({ str: s.string }),
  s.any,
  async ({ str }, ctx) => {
    if (!ctx.capabilities.xml?.parse)
      throw new Error("Capability 'xml.parse' missing")
    return ctx.capabilities.xml.parse(resolveValue(str, ctx), {
      signal: ctx.signal,
    })
  },
  { docs: 'Parse XML', cost: 1 }
)

// 12. Optimization

/*#
## memoize

In-memory caching within a single execution. Same key returns cached result.

```javascript
// Expensive computation cached by key
const result = memoize("expensive-" + id, () => {
  return heavyComputation(data)
})
```
*/
/**
 * A `memoize`/`cache` block's key, which is REQUIRED (Tonio, 2026-10-04). A key-less block used
 * to be keyed by `hash.exec(...)`, the step wrapper, which returns nothing, so every key-less block
 * shared the entry `undefined`. Keying it by a digest of its steps was no better: the steps are
 * the same when the data they read is not, so a block run with other inputs (or in a loop)
 * returned the first result, for `cache` across runs for 24 hours. Only the author knows what the
 * result depends on, so the author names it.
 */
function blockKey(key: unknown, ctx: RuntimeContext, op: string): string {
  const k = resolveValue(key, ctx)
  if (typeof k !== 'string')
    throw new AgentError(
      `'${op}': a key is required, a string naming what the result depends on`,
      op
    )
  admitName(ctx, k, 'the key', op)
  return k
}

export const memoize = defineAtom(
  'memoize',
  s.object({ key: s.string, steps: s.array(s.any) }),
  s.any,
  async ({ key, steps }, ctx) => {
    // In-memory memoization scoped to VM run
    if (!ctx.memo) ctx.memo = new NameMap()

    const k = blockKey(key, ctx, 'memoize')

    // Check if result exists
    if (ctx.memo.has(k)) {
      return ctx.memo.get(k)
    }

    // A memoized body is a CALLBACK: its `return` is the value, and may be a scalar.
    const scopedCtx = callbackScope(ctx)
    // the program can let go of the name its key came from
    const release = holdRoot(ctx, k)
    let result: any
    try {
      await seq.exec({ op: 'seq', steps } as any, scopedCtx)
      result = callbackResult(scopedCtx)
    } finally {
      release()
      releaseScope(scopedCtx)
    }

    // Store
    // A FAILED run must not be cached as a success.
    //
    // The body's error left `result` undefined, and the entry was written anyway — so the
    // retry read a hit and returned `undefined` with NO error, for the whole TTL. Fuel
    // exhaustion, atom timeout, capability denial and the heap-limit error were all
    // laundered into a clean success, and for `cache` that success is shared across
    // processes for 24h by default.
    //
    // `runCode` has had the right shape all along, a couple of hundred lines above: check
    // `ctx.error` before propagating a result. This is that check, in the two places that
    // PERSIST one.
    if (ctx.error) return undefined

    // The cache is a heap ROOT, and a store is an insertion into it: a result held only here
    // — never bound to a name — was never charged, so the estimate never rose and the true
    // measurement never ran. Ten unbound ~200KB results sat under a 1MB cap. Charged BEFORE
    // the store, so a refused result is never left in the cache (seventeenth re-review). Its key too: a
    // program can make those as long as it likes, and keep one for every call.
    if (!chargeInsertion(ctx, [k, result], 'memoize', ENTRY_BYTES))
      return undefined
    ctx.memo.set(k, result)
    return result
  },
  { docs: 'Memoize steps result in memory', cost: 1 }
)

/*#
## cache

Persistent caching across executions using store capability.

```javascript
// Builder API (cache takes steps, which AsyncJS source cannot express): 1 hour
Agent.take().cache(
  (b) => b.httpFetch({ url: 'https://api.weather.com/' + city }).as('weather'),
  'weather-' + city,
  3600000
)
```
*/
/**
 * An entry that is still good, or nothing. A function of its own, so that one which has expired is not kept in
 * `cache`'s variables while its steps run.
 */
async function cacheHit(
  ctx: RuntimeContext,
  store: any,
  cacheKey: string
): Promise<{ value: unknown } | undefined> {
  const cached = await store.get(cacheKey, { signal: ctx.signal })
  if (!cached) return undefined
  // Soft TTL: an entry this atom wrote is `{ val, _exp }`. Without one, assume it is valid (or legacy data).
  if (
    typeof cached !== 'object' ||
    !Object.prototype.hasOwnProperty.call(cached, '_exp')
  )
    return { value: cached }
  // Only a NUMBER is an expiry. A guest can write `cache:<key>` itself (`storeSet`), and
  // `<` on an array converts it, expanded per path for a shared one: seconds and GBs for
  // a few fuel, through the run's default store (0.14.5 re-review R1). Anything else is
  // an entry this atom did not write: a miss, recomputed and overwritten.
  // (an entry with NO `val` is a hit: steps that gave nothing are stored so by a store that keeps JSON)
  let readable = true
  const unread = () => void (readable = false)
  const exp = replyField(cached, '_exp', unread)
  const value = replyField(cached, 'val', unread)
  return readable && typeof exp === 'number' && cacheNow(ctx) < exp
    ? { value }
    : undefined
}

export const cache = defineAtom(
  'cache',
  s.object({
    key: s.string,
    steps: s.array(s.any),
    ttlMs: s.number.optional,
  }),
  s.any,
  async ({ key, steps, ttlMs }, ctx) => {
    // a number or absent: `now + ttlMs` with an array CONCATENATED its string form, expanded per
    // path for a shared one (0.14.5 pre-release review B1, found by dag-slots.test.ts)
    // (resolved first: cache resolves its own inputs, and a variable ttlMs arrived as a node)
    const ttl = resolveValue(ttlMs, ctx)
    if (
      ttl !== undefined &&
      (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 0)
    )
      throw new AgentError(
        'cache: ttlMs must be a non-negative number',
        'cache'
      )
    const store = guestStoreOf(ctx)
    if (!store) throw new Error("Capability 'store' missing for caching")

    // The key reaches the host store: capped by the outbound membrane like any other input
    // (cumulative review 6, M-4).
    const k: string = egressValue(ctx, 'cache', blockKey(key, ctx, 'cache'))
    const cacheKey = `cache:${k}`
    // the key the store sees, prefix included, is the name (re-review 9)
    admitName(ctx, cacheKey, 'the cache key with its "cache:" prefix', 'cache')
    const hit = await cacheHit(ctx, store, cacheKey)
    if (hit) return hit.value

    // A cached body is a CALLBACK: its `return` is the value, and may be a scalar.
    const scopedCtx = callbackScope(ctx)
    // the program can let go of the name its key came from
    const release = holdRoot(ctx, k, cacheKey)
    let result: any
    try {
      await seq.exec({ op: 'seq', steps } as any, scopedCtx)
      result = callbackResult(scopedCtx)
    } finally {
      release()
      releaseScope(scopedCtx)
    }

    // A FAILED run must not be cached as a success.
    //
    // The body's error left `result` undefined, and the entry was written anyway — so the
    // retry read a hit and returned `undefined` with NO error, for the whole TTL. Fuel
    // exhaustion, atom timeout, capability denial and the heap-limit error were all
    // laundered into a clean success, and for `cache` that success is shared across
    // processes for 24h by default.
    //
    // `runCode` has had the right shape all along, a couple of hundred lines above: check
    // `ctx.error` before propagating a result. This is that check, in the two places that
    // PERSIST one.
    if (ctx.error) return undefined

    // Store with TTL
    const expiry = cacheNow(ctx) + (ttl ?? 24 * 3600 * 1000)

    if ((ctx.fuel.current -= 5) <= 0) throw new Error('Out of Fuel')
    // Through the outbound membrane: the store receives a copy, paid for (`egressValue`).
    const entry = egressValue(ctx, 'cache', { val: result, _exp: expiry })
    // the run's own default store keeps it, as it keeps what `storeSet` gives it
    if (!ctx.capabilities.store) holdStoreEntry(ctx, cacheKey, entry, 'cache')
    await store.set(cacheKey, entry, { signal: ctx.signal })

    return result
  },
  { docs: 'Cache steps result in store with TTL', cost: 5 }
)

/**
 * The time a cache entry is judged by. An entry's expiry is the HOST's store policy, not a value
 * the guest reads, so without a granted clock it is the host's own; with one it is the granted
 * clock, so a replayed or simulated run sees the same hits and misses (#4091).
 */
const cacheNow = (ctx: RuntimeContext): number =>
  ctx.capabilities &&
  Object.prototype.hasOwnProperty.call(ctx.capabilities, 'clock') &&
  ctx.capabilities.clock
    ? guestNow(ctx, 'cache')
    : Date.now()

// 13. Utils
/** Longest string `random({ format: 'base36' })` draws: an id, not a buffer. */
export const MAX_RANDOM_LENGTH = 1024

export const random = defineAtom(
  'random',
  s.object({
    min: s.number.optional,
    max: s.number.optional,
    format: s.string.optional,
    length: s.number.optional,
  }),
  s.any,
  async ({ min, max, format, length }, ctx) => {
    const f = resolveValue(format, ctx) ?? 'float'
    const len = resolveValue(length, ctx) ?? 10
    const mn = resolveValue(min, ctx) ?? 0
    const mx = resolveValue(max, ctx) ?? 1
    if (f !== 'float' && f !== 'integer' && f !== 'base36')
      throw new Error(
        `random: format must be 'float', 'integer' or 'base36', got ${quoted(
          f
        )}`
      )
    if (typeof mn !== 'number' || typeof mx !== 'number')
      throw new Error('random: min and max must be numbers')

    // The host's random source, never the host's own RNG (#4091).
    if (f === 'base36') {
      // A small whole number, checked and charged before any character is drawn: the loop
      // used to build whatever length was asked, before any charge.
      if (
        typeof len !== 'number' ||
        !Number.isInteger(len) ||
        len < 0 ||
        len > MAX_RANDOM_LENGTH
      )
        throw new Error(
          `random: length must be a whole number from 0 to ${MAX_RANDOM_LENGTH}`
        )
      allocate(ctx, len * 2 + 16, 'random')
      const chars = '0123456789abcdefghijklmnopqrstuvwxyz'
      let result = ''
      for (let i = 0; i < len; i++)
        result += chars[Math.floor(guestRandom(ctx, 'random') * 36)]
      return result
    }

    const val = guestRandom(ctx, 'random')

    const range = mx - mn
    const result = val * range + mn

    if (f === 'integer') {
      return Math.floor(result)
    }
    return result
  },
  { docs: 'Generate Random', cost: 1 }
)

export const uuid = defineAtom(
  'uuid',
  s.object({}),
  s.string,
  async (_input, ctx) => {
    // A version-4 UUID from the host's random source, never the host's own RNG (#4091), so an
    // injected source makes it reproducible. Sixteen bytes, version and variant bits set.
    const bytes = Array.from({ length: 16 }, () =>
      Math.floor(guestRandom(ctx, 'uuid') * 256)
    )
    bytes[6] = (bytes[6] & 0x0f) | 0x40 // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10
    const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(
      12,
      16
    )}-${hex.slice(16, 20)}-${hex.slice(20)}`
  },
  { docs: 'Generate UUID', cost: 1 }
)

/**
 * The digests `hash` may ask the host for: the four WebCrypto has, and four more that some
 * hosts have (Bun; Node refuses them, with its own error, as it always did). A guest's
 * `algorithm` is LOOKED UP here and the host is given the name from this table, never the
 * guest's text: handed over as it was, `crypto.subtle.digest` converted and normalized the
 * whole string before refusing it, for nothing (a million lone surrogates: 10 ms a call on
 * Node for 1.8 fuel, in a loop; found by `hostile-pace.test.ts`, 0.14.7).
 */
const HASH_ALGORITHMS: Record<string, string> = Object.assign(
  Object.create(null),
  {
    'SHA-1': 'SHA-1',
    'SHA-256': 'SHA-256',
    'SHA-384': 'SHA-384',
    'SHA-512': 'SHA-512',
    // where the host has them
    'SHA-224': 'SHA-224',
    'SHA3-256': 'SHA3-256',
    'SHA3-384': 'SHA3-384',
    'SHA3-512': 'SHA3-512',
  }
)
export function hashAlgorithm(name: unknown): string {
  if (name === undefined || name === null || name === '') return 'SHA-256'
  // the longest name is eight characters: longer text is not one, and is not looked at
  const known =
    typeof name === 'string' && name.length <= 8
      ? HASH_ALGORITHMS[name.toUpperCase()]
      : undefined
  if (!known)
    throw new Error(
      'hash: algorithm must be one of SHA-1, SHA-256, SHA-384, SHA-512 (or SHA-224, SHA3-256, SHA3-384, SHA3-512 where the host has them)'
    )
  return known
}

/** The hex digest `hash` returns; shared with `cache`'s default key. */
async function digestHex(str: string, algo: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoder = new TextEncoder()
    const data = encoder.encode(str)
    const hashBuffer = await crypto.subtle.digest(algo, data)
    const hashArray = Array.from(new Uint8Array(hashBuffer))
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
  }

  // No WebCrypto, as on a page served over plain http. SHA-256 is our own; the others are refused:
  // this returned a 32-bit checksum whichever digest was asked for.
  if (algo === 'SHA-256') return sha256Hex(str)
  throw new Error(`hash: ${algo} is not available here. SHA-256 always is`)
}

export const hash = defineAtom(
  'hash',
  s.object({
    value: s.any,
    algorithm: s.string.optional, // e.g., 'SHA-256'
  }),
  s.string,
  async ({ value, algorithm }, ctx) => {
    // judged first: a name that is not one costs nothing to refuse
    const algo = hashAlgorithm(resolveValue(algorithm, ctx))
    const str = stringifyInput(ctx, resolveValue(value, ctx), 'hash')
    // The digest reads every byte, so charge for it. Flat-charged, `hash` cost 1.2 fuel for
    // 1KB and for 1MB alike.
    if (!chargeForSize(ctx, str, 'hash')) return undefined
    return digestHex(str, algo)
  },
  { docs: 'Hash a value', cost: 1 }
)

// 14. Console (logging, warnings, errors)

/*#
## console.log / console.warn / console.error

Logging utilities that integrate with trace and error flow.

```javascript
console.log("Debug info: " + value)   // Adds to trace
console.warn("Potential issue")        // Adds to trace + warnings summary
console.error("Fatal: " + msg)         // Triggers monadic error flow
```

- `log`: trace only (no side effects)
- `warn`: trace + appears in `result.warnings`
- `error`: stops execution, sets `result.error`
*/
export const consoleLog = defineAtom(
  'consoleLog',
  s.object({ message: s.any }),
  undefined,
  async ({ message }, ctx) => {
    const msg = resolveValue(message, ctx)
    if (ctx.trace) {
      holdMessage(ctx, msg, 'consoleLog', TRACE_EVENT_BYTES)
      ctx.trace.push({
        op: 'console.log',
        input: { message: msg },
        stateDiff: {},
        result: msg,
        fuelBefore: ctx.fuel.current,
        fuelAfter: ctx.fuel.current,
        timestamp: Date.now(),
      })
    }
  },
  { docs: 'Log to trace', cost: 0.1 }
)

export const consoleWarn = defineAtom(
  'consoleWarn',
  s.object({ message: s.any }),
  undefined,
  async ({ message }, ctx) => {
    const msg = resolveValue(message, ctx)
    const before = ctx.heapAccount.transient
    const msgStr = stringifyInput(ctx, msg, 'console')
    // Add to warnings summary: kept for the host until the run ends (a root), so charged
    if (!ctx.warnings) ctx.warnings = []
    const inFlight = ctx.heapAccount.transient - before
    holdMessage(ctx, msgStr, 'consoleWarn', SLOT_BYTES, inFlight)
    ctx.warnings.push(msgStr)
    // Add to trace for context
    if (ctx.trace) {
      holdMessage(ctx, msg, 'consoleWarn', TRACE_EVENT_BYTES)
      ctx.trace.push({
        op: 'console.warn',
        input: { message: msg },
        stateDiff: {},
        result: msg,
        fuelBefore: ctx.fuel.current,
        fuelAfter: ctx.fuel.current,
        timestamp: Date.now(),
      })
    }
  },
  { docs: 'Add warning', cost: 0.1 }
)

export const consoleError = defineAtom(
  'consoleError',
  s.object({ message: s.any }),
  undefined,
  async ({ message }, ctx) => {
    const msg = resolveValue(message, ctx)
    const msgStr = stringifyInput(ctx, msg, 'console')
    ctx.error = new AgentError(msgStr, 'console.error')
  },
  { docs: 'Emit error and stop', cost: 0.1 }
)

// --- Stored Procedures ---

/**
 * A sub-agent's declared contracts hold whichever way it is called (#3987). `vm.run` checks an
 * AST's `inputSchema` against its arguments and its `outputSchema` (#3834) against its result;
 * `agentRun`'s in-VM routes ran the sub-agent with neither, so `double({ n: 0 })` refused
 * `{ n: 'x' }` from a host and accepted it from another agent. Charged like every guest-schema
 * check (`chargeValidation`), and the schema is admitted first: it arrived with the AST, so it is
 * guest data. The host route needs nothing here: the host runs the sub-agent through `vm.run`.
 */
function holdToContract(
  ctx: RuntimeContext,
  schema: unknown,
  value: unknown,
  which: 'input' | 'result'
): void {
  if (schema === undefined) return
  const { schema: admitted, work } = toCheck(
    ctx,
    value,
    schema,
    'agentRun',
    false
  )
  if (!checkSchema(value, admitted, undefined, work))
    throw new AgentError(
      which === 'input'
        ? "Input validation failed: the sub-agent's arguments do not match its declared inputs"
        : "Result does not match the sub-agent's declared result type",
      'agentRun'
    )
}

/**
 * What a stored AST holds in memory, estimated: per object 96 bytes and per array 256, plus 16
 * per slot; per string 24 plus 2 per character; each container once (a shared one is held once).
 * Never less than its JSON length. The store's ceilings counted JSON characters, and `{}` is 3
 * characters of JSON: a default "10 MB" store held 218 MB of empty arrays (0.14.4 security
 * review M5). Measured on the membrane's copy (what the store keeps), in Bun: about 85 bytes per
 * object and 250 per array (it builds an array with a null prototype and restores it, which
 * leaves the slower representation). A transpiled program estimates at 5 to 9 times its JSON
 * (median 6.7 over the AJS examples; pinned by `procedure-defaults.test.ts`). Linear in the AST,
 * which `stringifyInput` has bounded and charged already.
 * @internal
 */
export function procedureBytes(ast: unknown, jsonLength: number): number {
  const seen = new Set<object>()
  let bytes = 0
  const stack: unknown[] = [ast]
  while (stack.length) {
    const v = stack.pop()
    if (typeof v === 'string') bytes += 24 + 2 * v.length
    else if (v !== null && typeof v === 'object' && !seen.has(v)) {
      seen.add(v)
      const values = valuesOf(v)
      bytes += (Array.isArray(v) ? 256 : 96) + 16 * values.length
      for (const x of values) stack.push(x)
    }
  }
  return Math.max(bytes, jsonLength)
}

export const storeProcedure = defineAtom(
  'storeProcedure',
  s.object({
    ast: s.any,
    ttl: s.number.optional,
    maxSize: s.number.optional,
  }),
  s.string,
  async ({ ast, ttl, maxSize }, ctx) => {
    const store = procedureStoreOf(ctx.capabilities, 'storeProcedure')
    const resolvedAst = resolveValue(ast, ctx)
    // BOUNDARY: an AST arrives from outside and is PERSISTED here. Gating at storage rather
    // than only at execution is the point — storing an AST this build cannot run defers the
    // failure to whoever resolves the token later, which is someone who did not write it and
    // has no context for the error. Fail at the door instead.
    checkAstVersion(resolvedAst, 'storeProcedure')
    // The guest's own limits: each may only LOWER the store's ceiling (until 0.14.4 the guest's
    // maxSize WAS the limit, and its ttl was kept as given).
    const ttlMs = procedureLimit('ttl', resolveValue(ttl, ctx))
    const maxBytes = procedureLimit('maxSize', resolveValue(maxSize, ctx))

    // Validate AST has an op
    if (!resolvedAst || typeof resolvedAst !== 'object' || !resolvedAst.op) {
      throw new Error('Invalid AST: must be an object with an "op" property')
    }

    // Measured (and charged) here, so a host's store is told the size rather than trusted to
    // measure it. The store applies its ceilings: size, count, bytes held, lifetime.
    const bytes = procedureBytes(
      resolvedAst,
      stringifyInput(ctx, resolvedAst, 'storeProcedure').length
    )
    // The store keeps the copy the outbound membrane made. No run can change it: nothing the VM
    // gives an agent is a reference into an AST (astData, resolveValue), so neither freezing it
    // nor normalising it to JSON is needed (each was tried and missed a route; 0.14.4
    // re-reviews). A JSON-backed store will keep a Date as its ISO string.
    // unknown: the store is the host's, and a host store can return anything
    const token: unknown = await store.put(
      resolvedAst,
      { bytes, ttlMs, maxBytes },
      { signal: ctx.signal }
    )
    if (!isProcedureToken(token) || token.length > MAX_PROCEDURE_TOKEN)
      throw new Error(
        `The procedure store returned ${
          typeof token === 'string'
            ? JSON.stringify(token.slice(0, 40))
            : typeof token
        }, not a 'proc_' token of at most ${MAX_PROCEDURE_TOKEN} characters`
      )
    return token
  },
  { docs: 'Store an AST and return a token for later execution', cost: 1 }
)

export const releaseProcedure = defineAtom(
  'releaseProcedure',
  s.object({ token: s.string }),
  s.boolean,
  async ({ token }, ctx) => {
    const store = procedureStoreOf(ctx.capabilities, 'releaseProcedure')
    const t = resolveValue(token, ctx)
    // Only a token a store could have issued reaches the store, as for get (0.14.4 re-review):
    // anything else was never stored, so there is nothing to release.
    if (!isProcedureToken(t) || t.length > MAX_PROCEDURE_TOKEN) return false
    return (await store.delete(t, { signal: ctx.signal })) === true
  },
  { docs: 'Release a stored procedure by token', cost: 0.1 }
)

export const clearExpiredProcedures = defineAtom(
  'clearExpiredProcedures',
  s.object({}),
  s.number,
  async (_input, ctx) =>
    await procedureStoreOf(ctx.capabilities, 'clearExpiredProcedures').sweep({
      signal: ctx.signal,
    }),
  { docs: 'Clear all expired procedures and return count', cost: 0.5 }
)

// --- Exports ---

export const coreAtoms = {
  seq,
  evaluate,
  if: iff,
  while: whileLoop,
  return: ret,
  try: tryCatch,
  Error: errorAtom,
  varSet,
  varAssign,
  constSet,
  varGet,
  varsImport,
  varsLet,
  varsExport,
  scope,
  callLocal,
  map,
  filter,
  reduce,
  find,
  push,
  len,
  split,
  join,
  template,
  regexMatch,
  pick,
  omit,
  merge,
  keys,
  httpFetch: fetch,
  storeGet,
  storeSet,
  storeQuery,
  storeQueryWhere,
  storeVectorSearch: vectorSearch,
  llmPredict,
  agentRun,
  transpileCode,
  runCode,
  jsonParse,
  jsonStringify,
  xmlParse,
  memoize,
  cache,
  random,
  uuid,
  hash,
  consoleLog,
  consoleWarn,
  consoleError,
  storeProcedure,
  releaseProcedure,
  clearExpiredProcedures,
}

/**
 * Effectful core atoms — anything that touches `ctx.capabilities`
 * (fetch/store/llm/agent/code), is nondeterministic (random/uuid), or has
 * observable side effects (console). Tagged centrally so the list reads as one
 * audit surface; a test asserts every capability-touching atom is in here.
 * Everything else defaults to `effects: 'pure'`.
 */
export const EFFECTFUL_CORE_OPS = [
  'httpFetch',
  'storeGet',
  'storeSet',
  'storeQuery',
  'storeQueryWhere',
  'storeVectorSearch',
  'llmPredict',
  'agentRun',
  'transpileCode',
  'runCode',
  'random',
  'uuid',
  'consoleLog',
  'consoleWarn',
  'consoleError',
  'storeProcedure',
  'releaseProcedure',
  'clearExpiredProcedures',
  'cache',
  'memoize',
  // Calls `ctx.capabilities.xml.parse(...)` and was tagged PURE — for two releases. The
  // consequences are not cosmetic: an untagged return skips the capability membrane,
  // so a `DOMParser` result reached guest state as a LIVE HOST `Document`, prototype chain
  // and all, with `methodCall` standing right there. The predicate verifier reads the same
  // tag, so any cluster calling it was certified pure and compiled to native JS.
  //
  // `atom-effects.test.ts` could not catch it: it iterates THIS LIST, the same constant
  // that assigns the tag, so it can only prove the list agrees with itself. See
  // `atom-effects-scan.test.ts`, which reads what the bodies actually do.
  'xmlParse',
] as const

/**
 * Core atoms are classified HERE, not by `defineAtom`'s default.
 *
 * Since 0.13.6 that default is `'io'`, because the public API's callers are embedders
 * bringing host data in (#38 — see `AtomEffects`). Core atoms are the opposite population:
 * they operate on data already inside the VM, so membraning them would deep-clone values
 * that never left. This sweep restores that, and keeps the audit surface a single list of
 * 21 rather than 31 scattered `effects: 'pure'` declarations.
 *
 * Both directions are set explicitly, so a core atom's class never depends on which default
 * happens to be in force — the thing that made the old arrangement fragile.
 */
const EFFECTFUL_SET: ReadonlySet<string> = new Set(EFFECTFUL_CORE_OPS)

/**
 * The IO atoms whose inputs are plain data (no steps, no inline AST), so the VM resolves them and
 * the outbound membrane applies. Excluded on purpose: `cache`/`memoize` take steps; `agentRun`
 * takes an inline AST (resolving it evaluated the child's expressions in the caller); `runCode`
 * resolves its own `args`.
 */
const LEAF_IO_OPS: ReadonlySet<string> = new Set([
  'httpFetch',
  'storeGet',
  'storeSet',
  'storeQuery',
  'storeQueryWhere',
  'storeVectorSearch',
  'llmPredict',
  'transpileCode',
  'xmlParse',
  'consoleLog',
  'consoleWarn',
  'consoleError',
  'storeProcedure',
  'releaseProcedure',
])
for (const [op, atom] of Object.entries(coreAtoms as Record<string, AtomDef>)) {
  atom.effects = EFFECTFUL_SET.has(op) ? 'io' : 'pure'
  // A core atom resolves its own inputs (control atoms must NOT have their `steps` resolved),
  // EXCEPT the leaf IO atoms: the VM resolves theirs, so every value they hand a capability
  // crosses the OUTBOUND membrane (`egressInput`). Their bodies' own `resolveValue` calls are the
  // identity under a resolved context, so their behaviour is unchanged.
  atom.resolveInputs = LEAF_IO_OPS.has(op)
}
