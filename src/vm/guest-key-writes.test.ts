/**
 * Every write of a COMPUTED key in the VM goes through `setGuestKey`, or is listed here with
 * the reason its key cannot be guest-chosen.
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

const VM_DIR = import.meta.dir

/** `file › function › target` → why that key is the HOST's, not the guest's. */
const ALLOWED: Record<string, string> = {
  'json-text.ts › parseJsonText › JSON.parse':
    "the one parse of a guest's or a server's text. It can make an own `__proto__` key: the guest's `JSON.parse` refuses the value then (refuseProtoKeysIn, whenever the text can spell the name), and a response's crosses the membrane, which copies it by its own rule",
  'json-text.ts › unmark › o[i]':
    "`i` is the function's own loop counter, over an array JSON.parse made",
  'json-text.ts › unmark › o[k]':
    '`k` is an OWN key of an object JSON.parse has just made, an own `__proto__` included, so this writes a string over a data property and never reaches the setter',
  'own-keys.ts › putOwn › Object.defineProperty':
    'an own `__proto__` copied as the data property it is, as `{ ...source }` copies it: never the setter',
  'own-keys.ts › putOwn › (target as any)[k]':
    'every other own key: `__proto__` is taken by the branch above',
  'guest-key-map.ts › <module> › {[Symbol.iterator]}':
    'a method named by a well-known symbol',
  'index-names.probe.ts › keyed › Object.fromEntries':
    'test apparatus: names the probe makes, all numbers',
  'index-names.probe.ts › <module> › Object.fromEntries':
    'test apparatus: names the probe makes, all numbers',
  'number-names.probe.ts › <module> › {[200 + (i % 800)]}':
    'test apparatus: names the probe makes, all numbers',
  'engine-bytes.probe.ts › <module> › JSON.parse':
    'test apparatus: reads the programs the test wrote',
  'held-refs.probe.ts › <module> › Object.assign':
    "test apparatus: a field on an error a host's atom throws",
  'held-refs.probe.ts › <module> › JSON.parse':
    'test apparatus: reads the programs the test wrote',
  'held-refs.probe.ts › transpile › structuredClone':
    'test apparatus: a program of its own for each call',
  'held-search.probe.ts › <module> › Object.assign':
    "test apparatus: a field on an error a host's atom throws",
  'held-search.probe.ts › <module> › JSON.parse':
    'test apparatus: reads the programs the test wrote',
  'pricing-memory.probe.ts › <module> › Object.fromEntries':
    'test apparatus: names the probe makes, for one short process',
  'read-at-limit.probe.ts › readAtLimit › JSON.parse':
    'test apparatus: reads the programs the test wrote',
  'read-at-limit.probe.ts › probeNow › JSON.parse':
    'test apparatus: reads what the probe printed',
  'index-names.probe.ts › patternPaces › out[name]':
    "test apparatus: the probe's own row titles",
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
  'regex.ts › <module> › {[PROGRAM]}':
    "a module symbol (the compiled program's slot)",
  'helper-args-heap.probe.ts › <module> › {[AST_VERSION_KEY]}':
    'a module constant (the AST version key), in a probe',
  'schema-check.ts › <module> › Object.assign':
    'the FORMATS table: the keys are the format names written in that file, onto a null-prototype object, once at load',
  'string-methods.ts › lastIndexOf › fail[i]':
    "`i` is the function's own loop counter (1 to the pattern length) into the Int32Array it allocated; never a guest key",
  'string-methods.ts › searcher › fail[i]':
    "the same table for the forward search: `i` is the function's own loop counter into the Int32Array it allocated; never a guest key",
  'vm.ts › chooseCoreAtoms › kept[op]':
    '`op` is a name the HOST listed in `coreAtoms`, refused unless it is an own property of coreAtoms (so never __proto__ or toString)',
  'admission.ts › admitRunOptions › out[name]':
    '`name` iterates RUN_OPTION_KINDS (host), and `out` is null-prototype',
  'runtime.ts › readArrayData › copy[i]':
    "the membrane's own array copy, built with a NULL prototype until the walk completes, at a numeric index from the scan loop",
  'runtime.ts › walkAndCopy › Object.setPrototypeOf':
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
  'regex.ts › compileRegex › Object.defineProperty':
    'the VM-owned PROGRAM symbol, on a regex object the VM built',
  'regex.ts › add › mark[state]':
    'an Int32Array indexed by closure state (VM-internal)',
  'runtime.ts › egressInput › out[key]':
    "`key` iterates STEP_CONTROL_KEYS (op, result, resultConst, resultAssign): the VM's own names",
  'runtime.ts › rollback › target[key]':
    "setStateVar's rollback restores the binding it just wrote; `key` passed assertSafeProperty at the top of setStateVar",
  'regex.ts › add › stackPc[sp]':
    "the closure stack's own array, indexed by its depth (VM-internal)",
  'regex.ts › add › stackCaps[sp++]':
    "the closure stack's own array, indexed by its depth (VM-internal)",
  'regex.ts › compileRegex › stateBase[pc + 1]':
    'an Int32Array indexed by program counter (VM-internal)',
  'regex.ts › foldsOf › foldTables[k]':
    '`k` is 0 or 1 (the `u` flag), into a module-internal array',
  'regex.ts › add › n[ins.n]':
    "a thread's capture slots, indexed by the compiled program",
  'regex.ts › add › n[g * 2]':
    "a thread's capture slots, indexed by group number",
  'regex.ts › add › n[g * 2 + 1]':
    "a thread's capture slots, indexed by group number",
  'regex.ts › add › n[capSlots + ins.r]':
    "a thread's empty-check registers (VM-internal)",
  'string-methods.ts › matchArray › Object.assign':
    "named groups onto Object.create(null); a group named '__proto__' is refused when the pattern compiles (regex.ts), since the groups object reaches the host's result",
  'string-methods.ts › matchArray › Object.fromEntries':
    "the group names, refused '__proto__' when the pattern compiles (regex.ts)",
  'runtime.ts › <module> › Object.fromEntries':
    'static tables (GUEST_SCHEMA, method signatures, the Math/Schema/console namespaces) keyed by literals in the VM source; module scope runs at import, before any guest exists',
  'runtime.ts › <module> › structuredClone':
    "tosijs-schema's own built-in schemas, cloned into GUEST_SCHEMA at import (host data)",
  'runtime.ts › fromEntries › Object.fromEntries':
    "guest Object.fromEntries: the result is refused if it holds an own '__proto__' key",
  'runtime.ts › admittedSchema › structuredClone':
    "clones a schema converted from a guest value, which holds no own '__proto__' key: every door into guest data refuses one (membrane, run arguments, pure-atom returns, JSON.parse, fromEntries, regex groups)",
  'schema-work.probe.ts › setKey › o[k]':
    'a probe over schemas and values it writes itself; not loaded by the VM',
  'schema-work.probe.ts › keyed › Object.fromEntries':
    'the same probe: the keys are `key0`, `key1`…',
  'schema-work.probe.ts › workRows › Object.fromEntries':
    'the same probe: names it makes itself',
  "schema-work.probe.ts › admissionCases › {['p'.repeat(20_000) + i]}":
    'the same probe: twenty long names it makes itself',
  'schema-work.probe.ts › flat › JSON.parse':
    'the same probe: one string, flattened',
  'own-process.probe.ts › alone › JSON.parse':
    'what the test’s own child process printed; the guest ran there',
  'date-tz.probe.ts › <module> › JSON.parse':
    'a probe script that prints host Date behaviour; not loaded by the VM',
  'runtime.ts › inputsResolvedContext › Object.defineProperty':
    "`field` iterates the literal tuple ['error', 'output']",
  'runtime.ts › <module> › Object.assign':
    '`builtins` / `unsupportedBuiltins`: host object literals onto Object.create(null)',
  'admission.ts › admitRunOptions › table[op]':
    '`table` is null-prototype, where __proto__ is an ordinary own key, and frozen after',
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

const files = (readdirSync(VM_DIR, { recursive: true }) as string[]).filter(
  (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts')
)

describe('guest-keyed writes go through setGuestKey', () => {
  const all = files.flatMap(computedWrites)

  it('the scan sees the corpus (apparatus check)', () => {
    expect(files).toContain('runtime.ts')
    // The guarded write itself must be found — a scan that finds nothing passes vacuously.
    expect(all).toContain('runtime.ts › setGuestKey › obj[key]')
  })

  it('no unlisted computed-key write', () => {
    expect(all.filter((w) => !(w in ALLOWED))).toEqual([])
  })

  it('no stale allowlist entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !all.includes(k))).toEqual([])
  })
})
