/**
 * The procedure store, as a capability the host grants (#4897).
 *
 * `storeProcedure` keeps an AST and returns a token (`proc_…`) that `agentRun` or `vm.run` can
 * call later. Until 0.14.4 the store was a module-level `Map` that any guest could write with no
 * capability, sized by its own `maxSize` and kept for its own `ttl`. tosijs-platform's 0.7.0
 * review measured it: five fuel-exhausted runs left 115 entries and 23 MB, and a token stored by
 * one VM ran in every other VM in the process. Nothing counted it against `maxHeapBytes`, which
 * measures one run.
 *
 * Now the host passes a store, `capabilities: { procedures: createProcedureStore() }`, and with
 * none every procedure atom and token is refused. The store's ceilings are the host's. A guest's
 * `ttl` and `maxSize` can only lower them. Tokens are scoped to the store that issued them: a
 * host that keeps tenants apart gives each its own.
 *
 * A host may supply its own store (Redis, a database). Implement {@link ProcedureStore}. Each
 * method may return a promise.
 */

/** Token prefix: how `agentRun` and `vm.run` tell a stored procedure from an AST or source. */
export const PROCEDURE_TOKEN_PREFIX = 'proc_'

/** Default TTL for a stored procedure: 1 hour. Also the default ceiling. */
export const DEFAULT_PROCEDURE_TTL = 60 * 60 * 1000

/**
 * Default largest AST one procedure may hold, as the VM estimates its memory: 1 MB. (100 KB of
 * JSON until 0.14.5; a transpiled program estimates at 5 to 9 times its JSON, median 6.7 over
 * the AJS examples, so the same programs fit. Pinned by `procedure-defaults.test.ts`.)
 */
export const DEFAULT_MAX_AST_SIZE = 1024 * 1024

/** Default most bytes a store holds at once, as estimated memory: 64 MB, one default heap ceiling. */
export const DEFAULT_MAX_STORE_BYTES = 64 * 1024 * 1024

/**
 * Longest token the VM hands a store or accepts from one. createProcedureStore's are 41
 * characters; a host store's own ids have room. A guest's string of any length used to reach
 * the store as a key (0.14.4 review).
 */
export const MAX_PROCEDURE_TOKEN = 256

/** Is this a procedure token? */
export function isProcedureToken(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PROCEDURE_TOKEN_PREFIX)
}

/** What `storeProcedure` asks of the store. The VM has measured `bytes` and charged for it. */
export interface ProcedurePut {
  /**
   * The AST's size in memory, estimated by the VM (containers, slots and characters), and never
   * less than its JSON length. Until 0.14.5 it was the JSON length, and `[]` is 3 characters of
   * JSON and up to 250 bytes of memory: a default "10 MB" store held 218 MB.
   */
  bytes: number
  /** The guest's requested lifetime in ms, if it gave one. The store's ceiling still applies. */
  ttlMs?: number
  /** The guest's own size limit, if it gave one. The store's ceiling still applies. */
  maxBytes?: number
}

/**
 * Where stored procedures live: the `procedures` capability. The VM hands `put` a copy of the
 * guest's AST that has crossed the outbound membrane (JSON data and Dates), and version-checks
 * what `get` returns before running it. Nothing the VM gives an agent is a reference into an AST
 * (an array or object held as data in a v2 AST is refused; a v1 AST's is copied), so a store may
 * return the same object every time, or a fresh parse.
 *
 * A store's contract: `get` returns what `put` received, or a JSON copy of it. A JSON-backed store
 * (Redis, a database) changes what JSON cannot hold, so a stored program can compute differently
 * there: a Date comes back as its ISO string, `undefined` keys and array slots as missing or
 * `null`, and `Infinity`/`NaN` as `null`. A host's own store
 * enforces its own ceilings: `createProcedureStore` is the one that applies
 * `ProcedureStoreOptions`, and a store of your own must refuse past its limits and honour
 * `request.ttlMs` and `request.maxBytes` as lower bounds only.
 */
/**
 * The last argument of every store call made from a run (0.14.5): a signal that aborts when the
 * call times out or the run ends. A store of your own should honour it: a call still running
 * after its timeout, once told to stop, ends the run.
 */
export interface ProcedureCall {
  signal?: AbortSignal
}

export interface ProcedureStore {
  /** Keep `ast`, returning its token (`proc_…`). Throw to refuse: too large, full, bad TTL. */
  put(
    ast: unknown,
    request: ProcedurePut,
    call?: ProcedureCall
  ): string | Promise<string>
  /** The AST for `token`, or `undefined` when it is unknown or has expired. */
  get(token: string, call?: ProcedureCall): unknown | Promise<unknown>
  /** Forget `token`. True when it was there. */
  delete(token: string, call?: ProcedureCall): boolean | Promise<boolean>
  /** Drop expired entries, returning how many went. */
  sweep(call?: ProcedureCall): number | Promise<number>
}

export interface ProcedureStoreOptions {
  /** Most procedures held at once (default 1000). A `put` past it is refused. */
  maxEntries?: number
  /** Most bytes held at once, as the VM estimates their memory (default 64 MB). A `put` past it is refused. */
  maxBytes?: number
  /** Largest AST one procedure may hold, as the VM estimates its memory (default 1 MB). */
  maxAstBytes?: number
  /** Longest lifetime, in ms (default and ceiling 1 hour). */
  maxTtlMs?: number
  /** The clock expiry reads (default `Date.now`). A test passes a fixed one. */
  clock?: { now: () => number }
}

interface Entry {
  ast: unknown
  bytes: number
  expiresAt: number
}

function limit(name: string, value: number | undefined, fallback: number) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !(value > 0))
    throw new Error(
      `createProcedureStore: ${name} must be a positive number, got ${String(
        value
      )}`
    )
  return value
}

function newToken(): string {
  const c: any = (globalThis as any).crypto
  if (c?.randomUUID) return PROCEDURE_TOKEN_PREFIX + c.randomUUID()
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16)) as Uint8Array
    return (
      PROCEDURE_TOKEN_PREFIX +
      Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
    )
  }
  // A token is a bearer credential within its store; a guessable one is a hole.
  throw new Error(
    'createProcedureStore needs crypto.getRandomValues to issue unguessable tokens'
  )
}

/** An in-memory {@link ProcedureStore} with host ceilings on count, bytes and lifetime. */
export function createProcedureStore(
  options: ProcedureStoreOptions = {}
): ProcedureStore {
  const maxEntries = limit('maxEntries', options.maxEntries, 1000)
  const maxBytes = limit('maxBytes', options.maxBytes, DEFAULT_MAX_STORE_BYTES)
  const maxAstBytes = limit(
    'maxAstBytes',
    options.maxAstBytes,
    DEFAULT_MAX_AST_SIZE
  )
  const maxTtlMs = limit('maxTtlMs', options.maxTtlMs, DEFAULT_PROCEDURE_TTL)
  const now = options.clock ? () => options.clock!.now() : () => Date.now()
  const entries = new Map<string, Entry>()
  let held = 0
  // The earliest expiry among the entries: until then nothing has expired, so a sweep (and a
  // put that would be refused) is O(1). Sweeping on every put made filling the store O(N²).
  let nextExpiry = Infinity

  const drop = (token: string) => {
    const e = entries.get(token)
    if (!e) return false
    entries.delete(token)
    held -= e.bytes
    return true
  }
  const sweep = () => {
    const t = now()
    if (!(t > nextExpiry)) return 0
    let n = 0
    nextExpiry = Infinity
    for (const [token, e] of entries)
      if (t > e.expiresAt) {
        if (drop(token)) n++
      } else if (e.expiresAt < nextExpiry) nextExpiry = e.expiresAt
    return n
  }

  return {
    put(ast, { bytes, ttlMs, maxBytes: asked }) {
      const cap = Math.min(maxAstBytes, asked ?? Infinity)
      if (bytes > cap)
        throw new Error(
          `AST too large: ${bytes} bytes exceeds the limit of ${cap} bytes`
        )
      // Expired entries make room only when a ceiling would refuse.
      if (entries.size >= maxEntries || held + bytes > maxBytes) sweep()
      if (entries.size >= maxEntries)
        throw new Error(
          `The procedure store is full: ${maxEntries} procedures (the host's maxEntries)`
        )
      if (held + bytes > maxBytes)
        throw new Error(
          `The procedure store is full: ${held} of ${maxBytes} bytes held (the host's maxBytes)`
        )
      const token = newToken()
      const expiresAt = now() + Math.min(ttlMs ?? maxTtlMs, maxTtlMs)
      entries.set(token, { ast, bytes, expiresAt })
      if (expiresAt < nextExpiry) nextExpiry = expiresAt
      held += bytes
      return token
    },
    get(token) {
      const e = entries.get(token)
      if (!e) return undefined
      if (now() > e.expiresAt) {
        drop(token)
        return undefined
      }
      return e.ast
    },
    delete: drop,
    sweep,
  }
}
