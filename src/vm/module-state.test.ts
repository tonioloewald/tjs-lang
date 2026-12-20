/**
 * Nothing in the VM keeps guest data at module scope, where it outlives the run (#4940, the
 * #4897 class). Nor does the regex engine (in `src/lang` since 0.15, scanned where it lives:
 * `ENGINE_FILES`) keep a predicate's input there.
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
  'runtime.ts › LLM_OPTION_TYPES': TABLE,
  'schema-kit.ts › OPTIONAL':
    "a WeakSet of the kit's own builders (which are optional): an entry dies with its builder, and a builder is made by the VM's atom definitions, never from a guest's value",
  'batteries/index.ts › localModels':
    "the local model server's audit (the host's models), built once; never guest data",
  'batteries/index.ts › llm':
    'an LLM client over that audit: closures over the base URL and model ids, no per-run state',
  'batteries/index.ts › initializationAttempted': 'a flag: the audit ran once',
  'batteries/audit.ts › announcedCachePath':
    'a flag: the audit cache path was logged once',
  'batteries/atoms.ts › batteryAtoms': `${TABLE} (atom definitions)`,
  // the battery's copies of the VM's tables (guest-admission.test.ts holds each to its text)
  'batteries/guest-admission.ts › LIBRARY_PATTERNS': TABLE,
  'batteries/guest-admission.ts › SCHEMA_TYPES': TABLE,
  'batteries/guest-admission.ts › GUEST_FORMATS': TABLE,
  'core-atom-inputs.ts › CORE_ATOM_INPUTS': `${TABLE} (generated)`,
  'deep-freeze.ts › DEEP_FROZEN':
    'a WeakSet of host tables deep-frozen at load (GUEST_SCHEMA, admitted IO schemas); never a guest value',
  'guest-methods.ts › GUEST_METHODS': TABLE,
  'runtime.ts › ALLOWED_FETCH_METHODS': TABLE,
  'runtime.ts › ALLOWED_REQUEST_HEADERS': TABLE,
  'runtime.ts › ARG_NAMES': TABLE,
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
  'runtime.ts › OWNED_ROOTS': WEAK,
  'runtime.ts › REDIRECT_STATUSES': TABLE,
  'runtime.ts › RESOLVED_ORIGIN': WEAK,
  'runtime.ts › SAFE_METHOD_NAMES': TABLE,
  'runtime.ts › SCHEMA_DATA_KEYWORDS': TABLE,
  'runtime.ts › CHECKED_SCHEMA_KEYWORDS': TABLE,
  'runtime.ts › ANNOTATION_SCHEMA_KEYWORDS': TABLE,
  'runtime.ts › SCHEMA_MAP_KEYWORDS': TABLE,
  'runtime.ts › SCHEMA_TYPES': TABLE,
  'runtime.ts › SCOPE_FRAMES': WEAK,
  'runtime.ts › SET_INDEX': WEAK,
  'runtime.ts › SIGS': TABLE,
  'runtime.ts › STATE_LEDGERS': WEAK,
  'runtime.ts › STEP_CONTROL_KEYS': TABLE,
  'runtime.ts › channelYield':
    'a lazily built yield function (a MessageChannel), the same for every run; holds no data',
  'runtime.ts › coreAtoms': `${TABLE} (the core atom definitions)`,
  'runtime.ts › methodBudgets': `${TABLE} (the method table)`,
  'runtime.ts › namespaceSet':
    'the builtin namespace objects, collected on first use; host objects, the same for every run',
  // --- the regex engine, in src/lang since 0.15 (ENGINE_FILES): nothing of a predicate's
  // input, or of one predicate's pattern, is kept where the next call would find it
  'lang/regex.ts › DIGIT': `${TABLE} (character class ranges)`,
  'lang/regex.ts › LINE_TERMINATORS': `${TABLE} (character class ranges)`,
  'lang/regex.ts › SPACE': `${TABLE} (character class ranges)`,
  'lang/regex.ts › WORD': `${TABLE} (character class ranges)`,
  'lang/regex.ts › WORD_IU': `${TABLE} (character class ranges)`,
  'lang/regex.ts › U_IDENTITY_ESCAPES': `${TABLE} (what u mode lets a backslash escape)`,
  'lang/regex.ts › foldTables':
    "the case-fold tables, decoded from generated data on first use; the same for every call, never a pattern's or an input's data",
  'lang/regex.ts › classWork':
    "a probe counter, set to zero when a match starts and read inside that one synchronous match (the engine's only callback is the caller's meter, which does not come back in); a number, never a predicate's input",
}

const shipped = (f: string) =>
  f.endsWith('.ts') &&
  !f.endsWith('.test.ts') &&
  !f.endsWith('.d.ts') &&
  !f.endsWith('.probe.ts')
// src/vm, and src/batteries: the batteries' store was one per process too (0.14.5 pre-release
// review M-B), and a guard has to look where the defect lived
const BATTERIES_DIR = join(VM_DIR, '..', 'batteries')
/**
 * ...and the regex engine with the door to it, where they have lived since 0.15: four NAMED
 * files of `src/lang`, not the directory (the rest of it is the compiler, which keeps no
 * state for anyone's data). The engine runs on a predicate's INPUT, which its author does not
 * control, and one process compiles and runs many predicates: state at module scope there
 * would outlive a call the way the procedure store outlived a run.
 */
const LANG_DIR = join(VM_DIR, '..', 'lang')
const ENGINE_FILES = [
  'lang/regex.ts',
  'lang/regex-folds.ts',
  'lang/regex-string-methods.ts',
  'lang/predicate-regex.ts',
]
const files = [
  ...(readdirSync(VM_DIR, { recursive: true }) as string[]).filter(shipped),
  ...(readdirSync(BATTERIES_DIR) as string[])
    .filter(shipped)
    .map((f) => `batteries/${f}`),
  ...ENGINE_FILES,
]

function moduleState(file: string): string[] {
  const src = readFileSync(
    file.startsWith('batteries/')
      ? join(BATTERIES_DIR, file.slice('batteries/'.length))
      : file.startsWith('lang/')
      ? join(LANG_DIR, file.slice('lang/'.length))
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

  it('and it reads the regex engine where it lives now (apparatus check)', () => {
    for (const file of ENGINE_FILES) {
      expect(files).toContain(file)
      // read without error (a moved file would throw here, not pass as "nothing found")
      expect(() => moduleState(file)).not.toThrow()
    }
    // the engine's one module `let` and one of its tables, found by name
    expect(all).toContain('lang/regex.ts › classWork')
    expect(all).toContain('lang/regex.ts › foldTables')
    // the other three keep nothing at module scope, and the scan agrees
    for (const file of ENGINE_FILES.slice(1))
      expect([file, moduleState(file)]).toEqual([file, []])
  })

  it('no unlisted module-scope container', () => {
    expect(all.filter((k) => !(k in ALLOWED))).toEqual([])
  })

  it('no stale entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !all.includes(k))).toEqual([])
  })
})
