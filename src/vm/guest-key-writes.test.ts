/**
 * Every write of a COMPUTED key in the VM goes through `setGuestKey`, or is listed here with
 * the reason its key cannot be guest-chosen. The same for the regex engine, which left the VM
 * for `src/lang` in 0.15 and is scanned where it lives (`ENGINE_FILES`): what reaches it is a
 * predicate's input, and that is the same kind of data.
 *
 * `obj[k] = v` with `k === '__proto__'` does not add a property: it replaces the object's
 * prototype, hiding the payload from the heap walk (own properties only) while the guest can
 * still read it. The rc.2 review found it at one site (B4); the fix routed three sites through
 * `setGuestKey`; the re-review then found six more (`pick`, `omit`, `varsExport`, `agentRun`,
 * the legacy return projection, `convertExampleToSchema`) holding ~19MB under an 8MB cap. A
 * sibling-site miss that survived two review rounds is a rule, not a defect — so the rule is
 * this test, and a new site fails here instead of in the next review.
 *
 * The scan PARSES (TypeScript's parser): a regex cannot tell `a[k] = v` from `a[k] == v`, a
 * string, or a comment, and a guard blind to its own corpus passes vacuously.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { BATTERY_ATOM_FILES } from './battery-atom-files.probe'

const VM_DIR = import.meta.dir

/** `file › function › target` → why that key is the HOST's, not the guest's. */
const ALLOWED: Record<string, string> = {
  'runtime.ts › setGuestKey › obj[key]': 'the guarded write itself',
  'runtime.ts › unshareString › JSON.parse':
    'parses the JSON of ONE string, so the result is a string, never an object with keys',
  'runtime.ts › setStateVar › target[key]':
    'scope write; `assertSafeProperty(key)` refuses __proto__/constructor/prototype first',
  'runtime.ts › set › (target as any)[field]':
    "`field` iterates the literal tuple ['error', 'output']",
  'runtime.ts › exec › local[key]':
    "`key` is this atom's registered name (fixed when the HOST defined it; the step reached a registered atom to get here) or its group from the frozen QUOTA_GROUPS table",
  'runtime.ts › exec › ctx.quotaUsed![key]':
    "`key` is this atom's registered name (fixed when the HOST defined it; the step reached a registered atom to get here) or its group from the frozen QUOTA_GROUPS table",
  'vm.ts › chooseCoreAtoms › Object.fromEntries':
    "keys are coreAtoms' own names (filtered from Object.entries(coreAtoms)); the VM's constructor, never a guest",
  'runtime.ts › recordVmEvent › Object.fromEntries':
    "the keys are the recording call site's own (`op`, `cause`, `value`, `root`), copied with each value's text capped; never a guest's, and the result goes to the flight recorder, not guest state",
  'runtime.ts › tryAndCatch › {[paramName]}':
    "`paramName` is the catch parameter, checked a string by astName (or 'error'); it is bound into the catch scope through setStateVar, which refuses __proto__",
  'runtime.ts › depthHeaderFor › {[AGENT_DEPTH_HEADER]}':
    'a module constant (the header name)',
  'runtime.ts › <module> › {[AGENT_DEPTH_HEADER]}':
    'a module constant (the header name)',
  'helper-args-heap.probe.ts › <module> › {[AST_VERSION_KEY]}':
    'a module constant (the AST version key), in a probe',
  'string-methods.ts › lastIndexOf › fail[i]':
    "`i` is the function's own loop counter (1 to the pattern length) into the Int32Array it allocated; never a guest key",
  'schema-check.ts › <module> › Object.assign':
    'the FORMATS table: the keys are the format names written in that file, onto a null-prototype object, once at load',
  'schema-kit.ts › builder › Object.defineProperty':
    "the key is the builder brand (a registered symbol the module holds), on a builder object the function just made; never a guest's key",
  'schema-kit.ts › object › properties[key]':
    "`key` is a property name in one of the VM's OWN atom schemas (the kit is not offered to hosts or guests), refused if it is a prototype key, and `properties` is null-prototype",
  'string-methods.ts › searcher › fail[i]':
    "the same table for the forward search: `i` is the function's own loop counter into the Int32Array it allocated; never a guest key",
  'vm.ts › chooseCoreAtoms › kept[op]':
    '`op` is a name the HOST listed in `coreAtoms`, refused unless it is an own property of coreAtoms (so never __proto__ or toString)',
  'admission.ts › admitRunOptions › out[name]':
    '`name` iterates RUN_OPTION_KINDS (host), and `out` is null-prototype',
  'runtime.ts › readArrayData › copy[i]':
    "the membrane's own array copy, built with a NULL prototype until the walk completes, at a numeric index from the scan loop",
  'runtime.ts › membraneValue › Object.setPrototypeOf':
    "gives each ARRAY copy the membrane built its real prototype (Array.prototype) once the walk completes; the target is the VM's own fresh array, the prototype a VM constant (object copies are built on theirs)",
  'runtime.ts › readArrayData › Object.setPrototypeOf':
    "builds the membrane's own array copy with a NULL prototype (a VM constant), so its writes cannot reach an inherited setter",
  'runtime.ts › putSlot › DEFINE_PROPERTY':
    "the membrane's own OBJECT copy: an own data property DEFINED (not assigned), so no inherited setter runs and __proto__ is just a key",
  'runtime.ts › putSlot › (parent as any)[key]':
    "the membrane's own copy, built with a NULL prototype until the walk completes: an assignment there can only create an own data property (no prototype, so no setter and no __proto__ accessor)",
  'runtime.ts › createChildScope › Object.defineProperty':
    "the literal key 'error' on a VM context",
  'runtime.ts › sigTable › out[name]':
    'method names from the VM source (the table literals), onto Object.create(null)',
  'runtime.ts › egressInput › Object.assign':
    'a membrane copy of the resolved input onto Object.create(null): with no prototype, a `__proto__` key is an ordinary own property',
  'runtime.ts › egressInput › out[key]':
    "`key` iterates STEP_CONTROL_KEYS (op, result, resultConst, resultAssign): the VM's own names",
  'vm.ts › run › Object.assign':
    'the admitted (membrane-copied) arguments onto Object.create(null): with no prototype there is no __proto__ setter, so the key is an ordinary own property',
  'runtime.ts › rollback › target[key]':
    "setStateVar's rollback restores the binding it just wrote; `key` passed assertSafeProperty at the top of setStateVar",
  'runtime.ts › <module> › Object.fromEntries':
    'static tables (GUEST_SCHEMA, method signatures, the Math/Schema/console namespaces) keyed by literals in the VM source; module scope runs at import, before any guest exists',
  'runtime.ts › <module> › structuredClone':
    "tosijs-schema's own built-in schemas, cloned into GUEST_SCHEMA at import (host data)",
  'runtime.ts › <module> › JSON.parse':
    "the default fetch's body; it is an IO atom's return, so it enters guest data only through the membrane, which refuses an own '__proto__' key",
  'runtime.ts › parse › JSON.parse':
    "guest JSON.parse: the parsed value is refused if it holds an own '__proto__' key at any depth (refuseProtoKeysIn); text holding neither `__proto__` nor a `\\u` escape cannot spell that key and is not walked (0.14.7; string-natives.test.ts has the rows)",
  'runtime.ts › fromEntries › Object.fromEntries':
    "guest Object.fromEntries: the result is refused if it holds an own '__proto__' key",
  'runtime.ts › admittedSchema › structuredClone':
    "clones a schema converted from a guest value, which holds no own '__proto__' key: every door into guest data refuses one (membrane, run arguments, pure-atom returns, JSON.parse, fromEntries, regex groups)",
  'date-tz.probe.ts › <module> › JSON.parse':
    'a probe script that prints host Date behaviour; not loaded by the VM',
  'runtime.ts › inputsResolvedContext › Object.defineProperty':
    "`field` iterates the literal tuple ['error', 'output']",
  'runtime.ts › <module> › Object.assign':
    '`builtins` / `unsupportedBuiltins`: host object literals onto Object.create(null)',
  '../batteries/guest-admission.ts › <module> › Object.assign':
    "the battery's copy of the VM's `GUEST_SCHEMA_KEYWORDS` (held to its text by guest-admission.test.ts): a host object literal of keyword names onto Object.create(null)",
  'admission.ts › admitRunOptions › table[op]':
    '`table` is null-prototype, where __proto__ is an ordinary own key, and frozen after',
  // --- the regex engine, in src/lang since 0.15 (ENGINE_FILES below). What it is handed is a
  // predicate's INPUT, hostile as a guest's value is; its PATTERN is the predicate's own
  // source, which is trusted. None of these keys comes from the input.
  '../lang/regex.ts › <module> › {[PROGRAM]}':
    "a module symbol (the compiled program's slot)",
  '../lang/regex.ts › compileRegex › Object.defineProperty':
    "the engine's own PROGRAM symbol, on a regex object the engine just built",
  '../lang/regex.ts › add › mark[state]':
    'an Int32Array indexed by closure state (engine-internal)',
  '../lang/regex.ts › add › stackPc[sp]':
    "the closure stack's own array, indexed by its depth (engine-internal)",
  '../lang/regex.ts › add › stackCaps[sp++]':
    "the closure stack's own array, indexed by its depth (engine-internal)",
  '../lang/regex.ts › compileRegex › stateBase[pc + 1]':
    'an Int32Array indexed by program counter (engine-internal)',
  '../lang/regex.ts › foldsOf › foldTables[k]':
    '`k` is 0 or 1 (the `u` flag), into a module-internal array',
  '../lang/regex.ts › add › n[ins.n]':
    "a thread's capture slots (a numeric array), indexed by the compiled program",
  '../lang/regex.ts › add › n[g * 2]':
    "a thread's capture slots, indexed by group number",
  '../lang/regex.ts › add › n[g * 2 + 1]':
    "a thread's capture slots, indexed by group number",
  '../lang/regex.ts › add › n[capSlots + ins.r]':
    "a thread's empty-check registers (engine-internal)",
  '../lang/regex-string-methods.ts › matchArray › Object.assign':
    "named groups onto Object.create(null): the names are the PATTERN's (the predicate's own source, never its input), and a group named '__proto__' is refused when the pattern compiles (regex.ts), since the groups object is handed to the predicate's code",
  '../lang/regex-string-methods.ts › matchArray › Object.fromEntries':
    "the same group names: the pattern's, refused '__proto__' when it compiles (regex.ts)",
  '../lang/predicate-regex.ts › <module> › {[Symbol.match]}':
    'a well-known symbol written in the class body: a method NAME of the RegExp protocol, never data',
  '../lang/predicate-regex.ts › <module> › {[Symbol.search]}':
    'a well-known symbol written in the class body: a method NAME of the RegExp protocol, never data',
  '../lang/predicate-regex.ts › <module> › {[Symbol.split]}':
    'a well-known symbol written in the class body: a method NAME of the RegExp protocol, never data',
  '../lang/predicate-regex.ts › <module> › {[Symbol.replace]}':
    'a well-known symbol written in the class body: a method NAME of the RegExp protocol, never data',
  '../lang/predicate-regex.ts › <module> › {[Symbol.matchAll]}':
    'a well-known symbol written in the class body: a method NAME of the RegExp protocol, never data',
}

const SETTING_CALLS = new Set([
  'Reflect.set',
  'Reflect.defineProperty',
  'Reflect.setPrototypeOf',
  'Object.assign',
  'Object.defineProperty',
  'Object.defineProperties',
  'Object.setPrototypeOf',
  // Natives that CREATE keys from data (0.14.0 final review B1, the #4099 class): an own
  // `__proto__` key they produce is a plain property in the VM and a prototype replacement in a
  // host that merges the result. Each site says why its keys are refused or the host's.
  'JSON.parse',
  'Object.fromEntries',
  'Object.groupBy',
  'structuredClone',
])

const ASSIGNMENT_OPS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
])

function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text
    if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      ts.isVariableDeclaration(n.parent) &&
      ts.isIdentifier(n.parent.name)
    )
      return n.parent.name.text
    if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text
    if (
      ts.isPropertyAssignment(n) &&
      ts.isIdentifier(n.name) &&
      (ts.isArrowFunction(n.initializer) ||
        ts.isFunctionExpression(n.initializer))
    )
      return n.name.text
  }
  return '<module>'
}

function computedWrites(file: string): string[] {
  const src = readFileSync(join(VM_DIR, file), 'utf8')
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  // First pass: an ALIAS of a setting call is one too (`const DEFINE_PROPERTY =
  // Object.defineProperty`; runtime.ts captures intrinsics at load, cumulative review 19 S1). A
  // separate pass, because an alias may be declared after the function that calls it.
  const collectAliases = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      SETTING_CALLS.has(node.initializer.getText(sf))
    )
      SETTING_CALLS.add(node.name.text)
    ts.forEachChild(node, collectAliases)
  }
  collectAliases(sf)
  const visit = (node: ts.Node) => {
    if (
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPS.has(node.operatorToken.kind)
    ) {
      let left: ts.Expression = node.left
      while (ts.isParenthesizedExpression(left)) left = left.expression
      if (
        ts.isElementAccessExpression(left) &&
        !ts.isStringLiteral(left.argumentExpression) &&
        !ts.isNumericLiteral(left.argumentExpression)
      ) {
        const target = `${left.expression.getText(
          sf
        )}[${left.argumentExpression.getText(sf)}]`
        found.push(`${file} › ${enclosingName(node)} › ${target}`)
      }
    }
    // Calls that set keys or prototypes by other means: the native `Object.assign` invokes
    // the `__proto__` SETTER for an own `__proto__` key in its source (the guest
    // `Object.assign` was exactly this bug), and the rest take a key or prototype as data.
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf)
      if (SETTING_CALLS.has(callee))
        found.push(`${file} › ${enclosingName(node)} › ${callee}`)
    }
    // Destructuring / for-of TARGETS are writes too: `[obj[k]] = xs`, `for (obj[k] of xs)`.
    if (
      ts.isArrayLiteralExpression(node) ||
      ts.isObjectLiteralExpression(node)
    ) {
      const isTarget =
        (ts.isBinaryExpression(node.parent) &&
          node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          node.parent.left === node) ||
        (ts.isForOfStatement(node.parent) && node.parent.initializer === node)
      if (isTarget)
        for (const el of ts.isArrayLiteralExpression(node)
          ? node.elements
          : node.properties.map((p) =>
              ts.isPropertyAssignment(p) ? p.initializer : p
            ))
          if (
            ts.isElementAccessExpression(el as ts.Node) &&
            !ts.isStringLiteral(
              (el as ts.ElementAccessExpression).argumentExpression
            )
          )
            found.push(
              `${file} › ${enclosingName(node)} › destructure ${(
                el as ts.Node
              ).getText(sf)}`
            )
    }
    // A COMPUTED KEY in an object literal converts its key like `obj[k] = v` does: an array
    // `['__proto__']` names `__proto__`, and a shared-reference array is expanded per path to
    // build its string (try's catch parameter did this; 0.14.4 security review).
    if (
      ts.isComputedPropertyName(node) &&
      !ts.isStringLiteral(node.expression) &&
      !ts.isNumericLiteral(node.expression)
    )
      found.push(
        `${file} › ${enclosingName(node)} › {[${node.expression.getText(sf)}]}`
      )
    if (
      ts.isForOfStatement(node) &&
      ts.isElementAccessExpression(node.initializer)
    )
      found.push(
        `${file} › ${enclosingName(node)} › for-of ${node.initializer.getText(
          sf
        )}`
      )
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/**
 * The regex engine and the door to it, where they have lived since 0.15 (`src/lang`). Four
 * NAMED files, not the directory: the rest of `src/lang` is the compiler, which reads source
 * its author wrote. These four run on a predicate's INPUT, which is hostile by this project's
 * own guardrail (`redos-lint.test.ts`), exactly as a guest's value is: `regex.ts` (the
 * engine), `regex-folds.ts` (its table), `regex-string-methods.ts` (the methods over it) and
 * `predicate-regex.ts` (the adapter a predicate's value comes in through).
 */
const ENGINE_FILES = [
  '../lang/regex.ts',
  '../lang/regex-folds.ts',
  '../lang/regex-string-methods.ts',
  '../lang/predicate-regex.ts',
]

const files = [
  ...(readdirSync(VM_DIR, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts')
  ),
  ...ENGINE_FILES,
  // the battery atoms: host atoms since 0.15, still handed a guest's values (they were
  // `atoms/batteries.ts` in this directory, and so on this list)
  ...BATTERY_ATOM_FILES,
]

describe('guest-keyed writes go through setGuestKey', () => {
  const all = files.flatMap(computedWrites)

  it('and it reads the battery atoms where they live now (apparatus check)', () => {
    for (const file of BATTERY_ATOM_FILES) {
      expect(files).toContain(file)
      // read without error (a moved file would throw here, not pass as "nothing found")
      expect(() => computedWrites(file)).not.toThrow()
    }
    // the atoms write no computed key; the copied dialect builds its one table at load
    expect(computedWrites('../batteries/atoms.ts')).toEqual([])
    expect(all).toContain(
      '../batteries/guest-admission.ts › <module> › Object.assign'
    )
  })

  it('the scan sees the corpus (apparatus check)', () => {
    expect(files).toContain('runtime.ts')
    // The guarded write itself must be found — a scan that finds nothing passes vacuously.
    expect(all).toContain('runtime.ts › setGuestKey › obj[key]')
  })

  it('and it reads the regex engine where it lives now (apparatus check)', () => {
    // each of the four files is read (a missing one throws in readFileSync), and the three
    // that write a computed key are seen doing it
    for (const file of ENGINE_FILES)
      expect(() => computedWrites(file)).not.toThrow()
    expect(all).toContain('../lang/regex.ts › add › n[g * 2]')
    expect(all).toContain(
      '../lang/regex-string-methods.ts › matchArray › Object.assign'
    )
    expect(all).toContain(
      '../lang/predicate-regex.ts › <module> › {[Symbol.replace]}'
    )
    // regex-folds.ts is a table: it writes no key, and the scan agrees
    expect(computedWrites('../lang/regex-folds.ts')).toEqual([])
  })

  it('no unlisted computed-key write', () => {
    expect(all.filter((w) => !(w in ALLOWED))).toEqual([])
  })

  it('no stale allowlist entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !all.includes(k))).toEqual([])
  })
})
