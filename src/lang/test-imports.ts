/**
 * The modules a file imports, prepared so its transpile-time tests can call them (#40).
 *
 * The test harness runs a module's code as a function body (`runAllTests`), where an `import`
 * cannot resolve, so it was stripped and every imported name was unbound: a signature example
 * calling an imported `clamp` was INCONCLUSIVE ("clamp is not defined"), so a wrong example in
 * any function that calls an import passed the build. Most real modules import something.
 *
 * When the host hands the transpiler a loader (`moduleLoaderFor` in the CLI and the Bun plugins,
 * or any `ModuleLoader` an API caller passes), this collects the imported modules: each resolved
 * by the loader, `.tjs` transpiled with its own tests OFF (so nothing recurses), and the rest
 * either loaded by the host already (the CLI and the plugins: `.ts`, `.js`, packages, #4583) or
 * plain JavaScript to run as is. `runAllTests` evaluates each in a scope of its own, as ES
 * modules have, and binds the importer's names to what they export, live (`live-imports.ts`).
 * A prepared module is kept in the loader's `TestImportCache` for the next file the run checks,
 * so a module is transpiled once per run, not once per file that reaches it (the 0.14.1 review's
 * M7); each file still evaluates its imports afresh.
 *
 * Nothing here may make a test worse off than before. A module that cannot be loaded (a missing
 * file, a package or TypeScript without a host loader, a file over the size cap, a parse or
 * transpile failure, a top-level `await`) is simply not provided, so the names it would bind stay
 * unbound and the tests that use them cannot run, as before. Each such binding carries the
 * REASON, so a test that needed it can say which import failed and why. Pure: no filesystem and
 * no Node import here, because the browser bundle includes this file and the host supplies the
 * loader.
 */
import { parse } from 'acorn'
import { stripModuleSyntaxParsed } from './strip-exports'
import { rewriteImportReferences } from './live-imports'

/** The part of a `ModuleLoader` the test run uses (see `ModuleLoader.loadSource`). */
export interface TestImportLoader {
  loadSource(
    specifier: string,
    importerPath?: string
  ):
    | { path: string; kind: 'tjs' | 'js'; source: string }
    | { path: string; kind: 'module'; exports: object }
    | { error: string }
    | null
}

/** `local` in the importer is export `imported` of module `id` (`'*'`: the namespace). */
export interface TestImportBinding {
  local: string
  imported: string
  /** As written in the import */
  specifier: string
  /** Null when the module was not provided: the name then stays unbound. */
  id: string | null
  /** Why the module was not provided (`id` null) */
  reason?: string
}

export type TestExport =
  | { kind: 'local'; name: string; local: string }
  /** `export { a as b } from`, `export * as ns from` (`imported: '*'`) */
  | { kind: 'from'; name: string; id: string | null; imported: string }
  /** `export * from` */
  | { kind: 'star'; id: string | null }

export interface TestModule {
  /** The module's resolved path */
  id: string
  /**
   * Its code as a script body: imports removed, `export` dropped, and each reference to an
   * imported name rewritten to read `__tjs_ti.live`, so it sees the exporting module's current
   * value (`''` for a host module). See `live-imports.ts`.
   */
  body: string
  /** A module the host loaded: its namespace, used as is (no body, imports or exports) */
  namespace?: object
  /** Modules to evaluate first, in source order */
  requests: string[]
  imports: TestImportBinding[]
  exports: TestExport[]
}

export interface TestImportGraph {
  /** The importing module's own bindings */
  imports: TestImportBinding[]
  /** The modules' file names, for messages (`id` → `mymath.tjs`) */
  labels?: Map<string, string>
  /** Modules the importing module evaluates first, in source order */
  requests: string[]
  /** Every module provided, by id */
  modules: Map<string, TestModule>
}

/**
 * Bigger files are not provided. Transpiling is super-linear in file size (a 2MB generated file
 * hangs `preprocess`; see `test:compat-scan`), and a vendored bundle imported by one tested
 * function must not turn a `tjs check` that took milliseconds into one that hangs.
 */
export const MAX_TEST_IMPORT_BYTES = 400_000
/** A graph larger than this stops growing; the rest is not provided (inconclusive). */
export const MAX_TEST_IMPORT_MODULES = 256

const PARSE = {
  ecmaVersion: 'latest' as const,
  sourceType: 'module' as const,
  allowAwaitOutsideFunction: true,
}

function tryParse(code: string): any | null {
  try {
    return parse(code, PARSE)
  } catch {
    return null
  }
}

/** An export or import name: an identifier, or a string (`export { a as "b-c" }`). */
function nameOf(node: any): string {
  return node.type === 'Identifier' ? node.name : String(node.value)
}

/** Identifiers a declaration binds, through destructuring patterns. */
function boundNames(node: any, out: string[] = []): string[] {
  if (!node) return out
  switch (node.type) {
    case 'Identifier':
      out.push(node.name)
      break
    case 'ObjectPattern':
      for (const p of node.properties)
        boundNames(p.type === 'RestElement' ? p.argument : p.value, out)
      break
    case 'ArrayPattern':
      for (const e of node.elements) boundNames(e, out)
      break
    case 'AssignmentPattern':
      boundNames(node.left, out)
      break
    case 'RestElement':
      boundNames(node.argument, out)
      break
  }
  return out
}

/** Does the module await at top level? Such a module cannot run synchronously. */
function awaitsAtTopLevel(node: any): boolean {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(awaitsAtTopLevel)
  if (node.type === 'AwaitExpression') return true
  if (node.type === 'ForOfStatement' && node.await) return true
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'ClassBody'
  )
    return false
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue
    const v = node[key]
    if (v && typeof v === 'object' && awaitsAtTopLevel(v)) return true
  }
  return false
}

/**
 * An imported module, prepared for a test run from its source alone: what the cache keeps. Its
 * import and export declarations are recorded with their specifiers UNRESOLVED, because what a
 * specifier resolves to is the loader's business on each run; the body is final.
 */
type PreparedModule =
  | { body: string; declarations: Declaration[] }
  | { error: string }

/** A module's top-level import and export declarations, in source order. */
type Declaration =
  | {
      kind: 'import'
      specifier: string
      bindings: Array<{ local: string; imported: string }>
    }
  | {
      kind: 'from'
      specifier: string
      names: Array<{ name: string; imported: string }>
    }
  /** `export * from` (`as` absent) and `export * as ns from` */
  | { kind: 'star'; specifier: string; as?: string }
  | { kind: 'local'; name: string; local: string }

/**
 * Prepared modules for test imports, shared by every file a run checks (the 0.14.1 review's M7).
 *
 * Every file under test used to transpile its whole `.tjs` import closure itself, so checking a
 * directory was quadratic in the length of an import chain: a 40-module chain did 780 import
 * transpiles (N(N-1)/2) and took 6.6s where v0.14.0 took 0.5s; at 80 modules, 25s. Now each
 * imported module is transpiled once per run.
 *
 * What is shared is COMPILED CODE, never a module instance: each file under test evaluates its
 * imports afresh (`evaluateImportGraph`), so one file's tests cannot see state another file's
 * tests left in a module. (A module the HOST loads, `.ts`/`.js`/packages under the CLI, is the
 * host's own cached instance, as it always was.)
 *
 * An entry is keyed by the module's resolved path, the loader's `composeWasm`, and its kind, and
 * is used only while its SOURCE is the same, compared whole, so an edited file is never served
 * stale. Under `composeWasm` a module's compiled code depends on the modules it imports too, so
 * nothing is cached for such a run. Least recently used entries go first past `maxEntries`
 * entries or `maxChars` characters (sources and bodies), so a long-running process (a Bun plugin
 * under `--watch`) stays bounded.
 */
export class TestImportCache {
  private entries = new Map<
    string,
    { source: string; prepared: PreparedModule }
  >()
  private chars = 0

  constructor(
    readonly maxEntries = 2048,
    readonly maxChars = 64 * 1024 * 1024
  ) {}

  /** The prepared module for `key`, if it was prepared from exactly `source`. */
  get(key: string, source: string): PreparedModule | undefined {
    const entry = this.entries.get(key)
    if (!entry || entry.source !== source) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.prepared
  }

  set(key: string, source: string, prepared: PreparedModule): void {
    this.remove(key)
    this.entries.set(key, { source, prepared })
    this.chars += size(source, prepared)
    for (const k of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.chars <= this.maxChars)
        break
      this.remove(k)
    }
  }

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
    this.chars = 0
  }

  private remove(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.chars -= size(entry.source, entry.prepared)
  }
}

const size = (source: string, prepared: PreparedModule) =>
  source.length + ('body' in prepared ? prepared.body.length : 0)

/**
 * How many imported `.tjs` modules test runs have TRANSPILED in this process: the work the cache
 * saves, counted where it happens (each call to the `compile` callback). A diagnostic, read by
 * the test that holds a directory check to O(N) transpiles for an N-module chain.
 */
export const testImportStats = { transpiles: 0 }

/**
 * Collect the modules `code` imports, for its tests. Undefined when there is nothing to provide
 * (no loader, nothing imported by path), which leaves the test run exactly as it was.
 *
 * A loader may carry a `testImportCache` (a `TestImportCache`; `moduleLoaderFor` gives every
 * loader it makes the process's own), and then a module prepared for one file's tests is reused
 * for the next file's. Without one, a module is prepared once per call.
 *
 * @param code the importing module's emitted JavaScript (what the harness runs)
 * @param importer its `filename`, passed to the loader as the importer
 * @param compile TJS source → emitted JavaScript with tests off (the transpiler passes itself),
 *   given the `filename` and `moduleLoader` to compile it with
 * @param skip specifiers the caller provides another way (`resolvedImports`)
 */
export function collectTestImports(
  code: string,
  options: {
    importer: string
    loader: unknown
    compile: (
      source: string,
      options: { filename: string; moduleLoader: unknown }
    ) => string
    skip?: ReadonlySet<string>
  }
): TestImportGraph | undefined {
  const program = tryParse(code)
  if (!program?.body.some((n: any) => n.type === 'ImportDeclaration'))
    return undefined
  const loader = options.loader as TestImportLoader | undefined
  const modules = new Map<string, TestModule>()
  const root = declarationsOf(program)
  // Without a loader nothing is provided, but the importer's bindings still say why.
  if (!loader || typeof loader.loadSource !== 'function') {
    const shape = resolveShape(root, () => ({
      reason:
        'imports are loaded only when the transpiler is given a moduleLoader (the tjs CLI and the Bun plugins pass one)',
    }))
    return { imports: shape.imports, requests: [], modules }
  }
  // By shape, not `instanceof`: the loader may come from another bundle's copy of this module.
  const shared = (loader as any).testImportCache
  const cache: Pick<TestImportCache, 'get' | 'set'> =
    typeof shared?.get === 'function' && typeof shared?.set === 'function'
      ? shared
      : new TestImportCache()
  // Under composition a module's compiled code depends on the modules it imports (their
  // `wasm function`s are composed into it), so its own source does not identify it.
  const cacheable = (loader as any).composeWasm === false
  // pending: being built (an import cycle reaches it); failed: not provided, and why.
  const pending = new Set<string>()
  const failed = new Map<string, string>()
  let budget = MAX_TEST_IMPORT_MODULES

  /** A module's prepared form: from the cache when its source is unchanged. */
  const prepare = (
    id: string,
    kind: 'tjs' | 'js',
    source: string
  ): PreparedModule => {
    const key = `${kind}:${id}`
    if (cacheable) {
      const hit = cache.get(key, source)
      if (hit) return hit
    }
    const prepared = prepareModule(kind, source, () => {
      testImportStats.transpiles++
      return options.compile(source, compileOptions(loader, id))
    })
    if (cacheable) cache.set(key, source, prepared)
    return prepared
  }

  const provide = (specifier: string, importer: string): Provided => {
    let loaded: ReturnType<TestImportLoader['loadSource']>
    try {
      loaded = loader.loadSource(specifier, importer)
    } catch (e: any) {
      return { reason: String(e?.message ?? e) }
    }
    if (!loaded) return { reason: 'not found' }
    if ('error' in loaded) return { reason: loaded.error }
    const id = loaded.path
    if (modules.has(id) || pending.has(id)) return { id }
    const known = failed.get(id)
    if (known !== undefined) return { reason: known }
    const fail = (reason: string): Provided => {
      failed.set(id, reason)
      return { reason }
    }
    if (loaded.kind === 'module') {
      modules.set(id, {
        id,
        body: '',
        namespace: loaded.exports,
        requests: [],
        imports: [],
        exports: [],
      })
      return { id }
    }
    if (loaded.source.length > MAX_TEST_IMPORT_BYTES)
      return fail(
        `over the ${MAX_TEST_IMPORT_BYTES}-byte limit for test imports`
      )
    if (budget <= 0)
      return fail(
        `the test's imports reach over ${MAX_TEST_IMPORT_MODULES} modules`
      )
    budget--
    pending.add(id)
    try {
      const prepared = prepare(id, loaded.kind, loaded.source)
      if ('error' in prepared) return fail(prepared.error)
      const shape = resolveShape(prepared.declarations, (s) => provide(s, id))
      modules.set(id, { id, body: prepared.body, ...shape })
      return { id }
    } catch (e: any) {
      return fail(firstLine(e))
    } finally {
      pending.delete(id)
    }
  }

  try {
    const shape = resolveShape(root, (s) =>
      options.skip?.has(s)
        ? { reason: 'resolvedImports' }
        : provide(s, options.importer)
    )
    const labels = new Map<string, string>()
    for (const id of modules.keys())
      labels.set(id, id.split(/[\\/]/).pop() || id)
    return {
      imports: shape.imports,
      requests: shape.requests,
      modules,
      labels,
    }
  } catch {
    // Never let providing imports break a test run that would otherwise have happened.
    return undefined
  }
}

/**
 * Prepare one imported module from its source: compiled (`compile`, for `.tjs`), checked to run
 * synchronously, its module syntax removed, its references to its imports made live
 * (`live-imports.ts`), and its declarations read. A failure is a value, so it is cached too.
 */
function prepareModule(
  kind: 'tjs' | 'js',
  source: string,
  compile: () => string
): PreparedModule {
  try {
    let js: string
    try {
      js = kind === 'tjs' ? compile() : source
    } catch (e: any) {
      return { error: `did not transpile: ${firstLine(e)}` }
    }
    const ast = tryParse(js)
    if (!ast) return { error: 'does not parse as a module' }
    if (awaitsAtTopLevel(ast))
      return { error: 'awaits at top level, so it cannot run synchronously' }
    const stripped = stripModuleSyntaxParsed(js)
    if (!stripped) return { error: 'does not parse as a module' }
    const declarations = declarationsOf(ast)
    // Its imports read the exporting modules' CURRENT values, as ES module bindings do.
    const locals = new Set<string>()
    for (const d of declarations)
      if (d.kind === 'import') for (const b of d.bindings) locals.add(b.local)
    const body = rewriteImportReferences(stripped, locals)
    if (body === null) return { error: 'does not parse as a script body' }
    return { body, declarations }
  } catch (e: any) {
    return { error: firstLine(e) }
  }
}

type Provided = { id: string } | { reason: string }

function firstLine(e: any): string {
  return String(e?.message ?? e).split('\n')[0]
}

/**
 * How an imported module is compiled: under its BASENAME, which is the label the CLI and the
 * Bun plugins give a file (`mymath.tjs:1:add.a`), so a test reading an imported function's
 * error message sees what the running program prints. The transpiler passes that label to the
 * loader as the importer, so the loader it gets maps the label back to the path, as
 * `moduleLoaderFor` does for the file under test.
 */
function compileOptions(
  loader: any,
  path: string
): { filename: string; moduleLoader: unknown } {
  const label = path.split(/[\\/]/).pop() || path
  const from = (importer?: string) => (importer === label ? path : importer)
  return {
    filename: label,
    moduleLoader: {
      composeWasm: loader.composeWasm,
      load: (s: string, i?: string) =>
        typeof loader.load === 'function' ? loader.load(s, from(i)) : null,
      resolve: (s: string, i?: string) =>
        typeof loader.resolve === 'function'
          ? loader.resolve(s, from(i))
          : null,
      loadSource: (s: string, i?: string) => loader.loadSource(s, from(i)),
    },
  }
}

/** A module's import and export declarations, in source order, specifiers unresolved. */
function declarationsOf(program: any): Declaration[] {
  const out: Declaration[] = []
  for (const node of program.body) {
    switch (node.type) {
      case 'ImportDeclaration':
        out.push({
          kind: 'import',
          specifier: node.source.value,
          bindings: node.specifiers.map((s: any) => ({
            local: s.local.name,
            imported:
              s.type === 'ImportDefaultSpecifier'
                ? 'default'
                : s.type === 'ImportNamespaceSpecifier'
                ? '*'
                : nameOf(s.imported),
          })),
        })
        break
      case 'ExportNamedDeclaration':
        if (node.source) {
          out.push({
            kind: 'from',
            specifier: node.source.value,
            names: node.specifiers.map((s: any) => ({
              name: nameOf(s.exported),
              imported: nameOf(s.local),
            })),
          })
        } else if (node.declaration) {
          const d = node.declaration
          const names: string[] =
            d.type === 'VariableDeclaration'
              ? d.declarations.flatMap((v: any) => boundNames(v.id))
              : d.id
              ? [d.id.name]
              : []
          for (const n of names) out.push({ kind: 'local', name: n, local: n })
        } else {
          for (const s of node.specifiers)
            out.push({
              kind: 'local',
              name: nameOf(s.exported),
              local: nameOf(s.local),
            })
        }
        break
      case 'ExportDefaultDeclaration': {
        const d = node.declaration
        // `stripModuleSyntaxParsed` keeps a named declaration's name and binds anything else
        // to `__default_export`.
        const named =
          (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') &&
          d.id
        out.push({
          kind: 'local',
          name: 'default',
          local: named ? d.id.name : '__default_export',
        })
        break
      }
      case 'ExportAllDeclaration':
        out.push({
          kind: 'star',
          specifier: node.source.value,
          ...(node.exported ? { as: nameOf(node.exported) } : {}),
        })
        break
    }
  }
  return out
}

/** A module's imports, exports and requests, each specifier resolved through `provide`. */
function resolveShape(
  declarations: Declaration[],
  provide: (specifier: string) => Provided
): Pick<TestModule, 'requests' | 'imports' | 'exports'> {
  const requests: string[] = []
  const imports: TestImportBinding[] = []
  const exports: TestExport[] = []
  const reasons = new Map<string, string>()
  const request = (specifier: string): string | null => {
    const got = provide(specifier)
    if ('reason' in got) {
      reasons.set(specifier, got.reason)
      return null
    }
    if (!requests.includes(got.id)) requests.push(got.id)
    return got.id
  }
  for (const d of declarations) {
    switch (d.kind) {
      case 'import': {
        const id = request(d.specifier)
        const reason = reasons.get(d.specifier)
        for (const b of d.bindings)
          imports.push({
            specifier: d.specifier,
            local: b.local,
            imported: b.imported,
            id,
            ...(id === null && reason !== undefined ? { reason } : {}),
          })
        break
      }
      case 'from': {
        const id = request(d.specifier)
        for (const n of d.names)
          exports.push({ kind: 'from', name: n.name, id, imported: n.imported })
        break
      }
      case 'local':
        exports.push({ kind: 'local', name: d.name, local: d.local })
        break
      case 'star': {
        const id = request(d.specifier)
        exports.push(
          d.as !== undefined
            ? { kind: 'from', name: d.as, id, imported: '*' }
            : { kind: 'star', id }
        )
        break
      }
    }
  }
  return { requests, imports, exports }
}
