/**
 * Nothing in the VM keeps guest data at module scope, where it outlives the run (#4940, the
 * #4897 class).
 *
 * #4897: the procedure store was a module-level map that any guest wrote, with no capability,
 * under limits the guest chose, shared by every VM in the process. It passed every review until a
 * consumer found it, and the batteries' store had the same shape (0.14.4 security review M4). A
 * sentence in CLAUDE.md did not stop it, so this is a list: every module-scope mutable container
 * in `src/vm/**` (a `new Map/Set/WeakMap/WeakSet/Array`, an array or object literal, a module
 * `let`) is found by PARSING, and must be listed here with the reason it holds no guest data
 * across runs. A new one fails until someone writes that reason. A stale entry fails too.
 *
 * What this cannot see: a container reached through a function's closure at module scope (none
 * today), a mutation of an imported object, or state in a capability (which is the host's, and
 * the right place for anything that must outlive a run).
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const VM_DIR = join(import.meta.dir)

const TABLE = 'a constant table built at load and never written after'
const WEAK =
  'a WeakMap/WeakSet keyed by a context, scope or guest object: an entry dies with its key, so nothing outlives the run that made the key'

const ALLOWED: Record<string, string> = {
  'admission.ts › RUN_OPTION_KINDS': TABLE,
  'schema-check.ts › WEIGHT': TABLE,
  'own-keys.ts › NONE': `${TABLE} (empty)`,
  'runtime.ts › NOT_INPUTS': TABLE,
  'runtime.ts › LLM_OPTION_TYPES': TABLE,
  'batteries/index.ts › localModels':
    "the local model server's audit (the host's models), built once; never guest data",
  'batteries/index.ts › llm':
    'an LLM client over that audit: closures over the base URL and model ids, no per-run state',
  'batteries/index.ts › initializationAttempted': 'a flag: the audit ran once',
  'batteries/audit.ts › announcedCachePath':
    'a flag: the audit cache path was logged once',
  'atoms/index.ts › batteryAtoms': `${TABLE} (atom definitions)`,
  'core-atom-inputs.ts › CORE_ATOM_INPUTS': `${TABLE} (generated)`,
  'deep-freeze.ts › DEEP_FROZEN':
    'a WeakSet of host tables deep-frozen at load (GUEST_SCHEMA, admitted IO schemas); never a guest value',
  'guest-methods.ts › GUEST_METHODS': TABLE,
  'regex.ts › DIGIT': `${TABLE} (character class ranges)`,
  'regex.ts › LINE_TERMINATORS': `${TABLE} (character class ranges)`,
  'regex.ts › SPACE': `${TABLE} (character class ranges)`,
  'regex.ts › WORD': `${TABLE} (character class ranges)`,
  'regex.ts › WORD_IU': `${TABLE} (character class ranges)`,
  'regex.ts › U_IDENTITY_ESCAPES': `${TABLE} (what u mode lets a backslash escape)`,
  'regex.ts › foldTables':
    'the case-fold tables, decoded from generated data on first use; the same for every run, never guest data',
  'regex.ts › classWork':
    'a probe counter, reset and read inside one synchronous match (the engine is never re-entered); a number, never guest data',
  'runtime.ts › ALLOWED_FETCH_METHODS': TABLE,
  'runtime.ts › ALLOWED_REQUEST_HEADERS': TABLE,
  'runtime.ts › ARG_NAMES': TABLE,
  'runtime.ts › SET_PAIR': TABLE,
  'runtime.ts › BLOCKED_HOSTS': TABLE,
  'runtime.ts › BUILTIN_ADVICE': `${TABLE} (host prototypes to advice)`,
  'runtime.ts › CONST_BINDINGS': WEAK,
  'runtime.ts › DATE_VALUES': WEAK,
  'runtime.ts › ERROR_OWNER': WEAK,
  'runtime.ts › EFFECTFUL_CORE_OPS': `${TABLE} (\`as const\`)`,
  'runtime.ts › EFFECTFUL_SET': TABLE,
  'runtime.ts › EQUALITY_OPS': TABLE,
  'runtime.ts › RELATIONAL_OPS': TABLE,
  'runtime.ts › SLICING_STRING_METHODS': TABLE,
  'runtime.ts › GLOBAL_SIGS': TABLE,
  'runtime.ts › GUEST_FORMATS': TABLE,
  'runtime.ts › IO_OUTPUT_SCHEMAS': `${WEAK} (keyed by an atom definition, the host's)`,
  'runtime.ts › IO_SCHEMAS': `${WEAK} (keyed by an atom definition, the host's)`,
  'runtime.ts › IO_SCHEMA_REFUSALS': `${WEAK} (keyed by an atom definition, the host's)`,
  'runtime.ts › KIND_NAMES': TABLE,
  'runtime.ts › LEAF_IO_OPS': TABLE,
  'runtime.ts › LIBRARY_PATTERNS': TABLE,
  'runtime.ts › LLM_OPTION_KEYS': TABLE,
  'runtime.ts › MUTATING_METHODS': TABLE,
  'runtime.ts › NAMESPACES': TABLE,
  'runtime.ts › NAMESPACE_OBJECTS':
    'a lookup over the builtin namespaces (namespaceSet); no state of its own',
  'held-bytes.ts › LONGEST': WEAK,
  'runtime.ts › NAMED_ARRAYS': WEAK,
  'runtime.ts › MATCHES_OF_LONG_TEXT': WEAK,
  'runtime.ts › OWNED_ROOTS': WEAK,
  'runtime.ts › PLAIN_LISTS': WEAK,
  'runtime.ts › HOLDINGS': WEAK,
  'runtime.ts › REDIRECT_STATUSES': TABLE,
  'runtime.ts › REPLACED': WEAK,
  'runtime.ts › RESOLVED_ORIGIN': WEAK,
  'runtime.ts › SAFE_METHOD_NAMES': TABLE,
  'runtime.ts › SCHEMA_DATA_KEYWORDS': TABLE,
  'runtime.ts › SCHEMA_MAP_KEYWORDS': TABLE,
  'runtime.ts › SCHEMA_TYPES': TABLE,
  'runtime.ts › SCOPE_FRAMES': WEAK,
  'runtime.ts › SET_INDEX': WEAK,
  'runtime.ts › SIGS': TABLE,
  'runtime.ts › SCOPE_STATES': WEAK,
  'runtime.ts › STATE_LEDGERS': WEAK,
  'runtime.ts › TRACE_INPUTS': `${WEAK} (keyed by a run's trace, then by a step)`,
  'runtime.ts › STEP_CONTROL_KEYS': TABLE,
  'runtime.ts › channelYield':
    'a lazily built yield function (a MessageChannel), the same for every run; holds no data',
  'runtime.ts › coreAtoms': `${TABLE} (the core atom definitions)`,
  'runtime.ts › methodBudgets': `${TABLE} (the method table)`,
  'runtime.ts › namespaceSet':
    'the builtin namespace objects, collected on first use; host objects, the same for every run',
  'transpiler-slot.ts › transpileImpl':
    "the host's transpiler, set once by the entry that bundles one; never guest data",
  'vm.ts › deprecationNoted':
    'a flag: the vm.run(source) deprecation was recorded once per process; a boolean',
}

const shipped = (f: string) =>
  f.endsWith('.ts') &&
  !f.endsWith('.test.ts') &&
  !f.endsWith('.d.ts') &&
  !f.endsWith('.probe.ts')
// src/vm, and src/batteries: the batteries' store was one per process too (0.14.5 pre-release
// review M-B), and a guard has to look where the defect lived
const BATTERIES_DIR = join(VM_DIR, '..', 'batteries')
const files = [
  ...(readdirSync(VM_DIR, { recursive: true }) as string[]).filter(shipped),
  ...(readdirSync(BATTERIES_DIR) as string[])
    .filter(shipped)
    .map((f) => `batteries/${f}`),
]

function moduleState(file: string): string[] {
  const src = readFileSync(
    file.startsWith('batteries/')
      ? join(BATTERIES_DIR, file.slice('batteries/'.length))
      : join(VM_DIR, file),
    'utf8'
  )
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue
    const isLet = (st.declarationList.flags & ts.NodeFlags.Let) !== 0
    for (const d of st.declarationList.declarations) {
      let init = d.initializer
      while (
        init &&
        (ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init) ||
          ts.isParenthesizedExpression(init))
      )
        init = init.expression
      const mutable =
        isLet ||
        (init &&
          ((ts.isNewExpression(init) &&
            /^(Map|Set|WeakMap|WeakSet|Array)$/.test(
              init.expression.getText(sf)
            )) ||
            ts.isArrayLiteralExpression(init) ||
            ts.isObjectLiteralExpression(init)))
      if (mutable) found.push(`${file} › ${d.name.getText(sf)}`)
    }
  }
  return found
}

describe('module-scope state in the VM is listed, with why it outlives no run', () => {
  const all = files.flatMap(moduleState)

  it('the scan sees the corpus (apparatus check)', () => {
    expect(files).toContain('runtime.ts')
    // a known table and a known WeakMap must be found, or the scan passes vacuously
    expect(all).toContain('runtime.ts › SIGS')
    expect(all).toContain('runtime.ts › STATE_LEDGERS')
  })

  it('no unlisted module-scope container', () => {
    expect(all.filter((k) => !(k in ALLOWED))).toEqual([])
  })

  it('no stale entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !all.includes(k))).toEqual([])
  })
})
