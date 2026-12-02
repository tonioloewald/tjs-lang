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
 * and read by the loader, `.tjs` transpiled with its own tests OFF (so nothing recurses), plain
 * JavaScript taken as is. `runAllTests` evaluates each in a scope of its own, as ES modules have,
 * and binds the importer's names to what they export.
 *
 * Nothing here may make a test worse off than before. A module that cannot be loaded (a package,
 * a missing file, TypeScript without an opted-in converter, a file over the size cap, a parse or
 * transpile failure, a top-level `await`) is simply not provided, so the names it would bind stay
 * unbound and the tests that use them are inconclusive, as they always were. Pure: no filesystem
 * and no Node import here, because the browser bundle includes this file and the host supplies
 * the loader.
 */
import { parse } from 'acorn'
import { stripModuleSyntaxParsed } from './strip-exports'

/** The part of a `ModuleLoader` the test run uses. */
export interface TestImportLoader {
  loadSource(
    specifier: string,
    importerPath?: string
  ): { path: string; source: string; kind: 'tjs' | 'js' } | null
}

/** `local` in the importer is export `imported` of module `id` (`'*'`: the namespace). */
export interface TestImportBinding {
  local: string
  imported: string
  /** As written in the import */
  specifier: string
  /** Null when the module was not provided: the name then stays unbound. */
  id: string | null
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
  /** Its code as a script body: imports removed, `export` dropped */
  body: string
  /** Modules to evaluate first, in source order */
  requests: string[]
  imports: TestImportBinding[]
  exports: TestExport[]
}

export interface TestImportGraph {
  /** The importing module's own bindings */
  imports: TestImportBinding[]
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
 * Collect the modules `code` imports, for its tests. Undefined when there is nothing to provide
 * (no loader, nothing imported by path), which leaves the test run exactly as it was.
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
  const loader = options.loader as TestImportLoader | undefined
  if (!loader || typeof loader.loadSource !== 'function') return undefined
  // Which specifiers are loadable is the loader's decision (`loadSource` refuses packages).
  const program = tryParse(code)
  if (!program?.body.some((n: any) => n.type === 'ImportDeclaration'))
    return undefined

  const modules = new Map<string, TestModule>()
  // pending: being built (an import cycle reaches it); failed: not provided.
  const pending = new Set<string>()
  const failed = new Set<string>()
  let budget = MAX_TEST_IMPORT_MODULES

  const provide = (specifier: string, importer: string): string | null => {
    let loaded: ReturnType<TestImportLoader['loadSource']>
    try {
      loaded = loader.loadSource(specifier, importer)
    } catch {
      return null
    }
    if (!loaded) return null
    const id = loaded.path
    if (modules.has(id) || pending.has(id)) return id
    if (failed.has(id)) return null
    if (loaded.source.length > MAX_TEST_IMPORT_BYTES || budget <= 0) {
      failed.add(id)
      return null
    }
    budget--
    pending.add(id)
    try {
      const js =
        loaded.kind === 'tjs'
          ? options.compile(loaded.source, compileOptions(loader, id))
          : loaded.source
      const ast = tryParse(js)
      const body = ast && !awaitsAtTopLevel(ast) && stripModuleSyntaxParsed(js)
      if (!ast || !body) {
        failed.add(id)
        return null
      }
      const shape = moduleShape(ast, (s) => provide(s, id))
      modules.set(id, { id, body, ...shape })
      return id
    } catch {
      failed.add(id)
      return null
    } finally {
      pending.delete(id)
    }
  }

  try {
    const root = moduleShape(program, (s) =>
      options.skip?.has(s) ? null : provide(s, options.importer)
    )
    if (modules.size === 0) return undefined
    return { imports: root.imports, requests: root.requests, modules }
  } catch {
    // Never let providing imports break a test run that would otherwise have happened.
    return undefined
  }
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

/** A module's imports, exports and requests, each specifier resolved through `provide`. */
function moduleShape(
  program: any,
  provide: (specifier: string) => string | null
): Pick<TestModule, 'requests' | 'imports' | 'exports'> {
  const requests: string[] = []
  const imports: TestImportBinding[] = []
  const exports: TestExport[] = []
  const request = (specifier: string): string | null => {
    const id = provide(specifier)
    if (id !== null && !requests.includes(id)) requests.push(id)
    return id
  }
  for (const node of program.body) {
    switch (node.type) {
      case 'ImportDeclaration': {
        const id = request(node.source.value)
        for (const s of node.specifiers)
          imports.push({
            specifier: node.source.value,
            local: s.local.name,
            imported:
              s.type === 'ImportDefaultSpecifier'
                ? 'default'
                : s.type === 'ImportNamespaceSpecifier'
                ? '*'
                : nameOf(s.imported),
            id,
          })
        break
      }
      case 'ExportNamedDeclaration':
        if (node.source) {
          const id = request(node.source.value)
          for (const s of node.specifiers)
            exports.push({
              kind: 'from',
              name: nameOf(s.exported),
              id,
              imported: nameOf(s.local),
            })
        } else if (node.declaration) {
          const d = node.declaration
          const names =
            d.type === 'VariableDeclaration'
              ? d.declarations.flatMap((v: any) => boundNames(v.id))
              : d.id
              ? [d.id.name]
              : []
          for (const n of names)
            exports.push({ kind: 'local', name: n, local: n })
        } else {
          for (const s of node.specifiers)
            exports.push({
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
        exports.push({
          kind: 'local',
          name: 'default',
          local: named ? d.id.name : '__default_export',
        })
        break
      }
      case 'ExportAllDeclaration': {
        const id = request(node.source.value)
        exports.push(
          node.exported
            ? {
                kind: 'from',
                name: nameOf(node.exported),
                id,
                imported: '*',
              }
            : { kind: 'star', id }
        )
        break
      }
    }
  }
  return { requests, imports, exports }
}
