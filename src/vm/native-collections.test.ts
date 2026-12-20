/**
 * Every native Map and Set in the VM and the batteries is listed with why its keys are not long
 * guest strings (0.14.5 re-reviews 7 and 8, M4).
 *
 * V8 hashes a string longer than 16,383 characters by its length alone, so equal-length long keys
 * share one chain in a native Map or Set and every lookup compares their contents (measured on
 * Node: ~30x at 1,500 keys; a guest Set ran ~90x the time its fuel paid for). Bun does not, so
 * nothing in a Bun suite shows it. The guest Set's index was fixed first; the review found the same
 * class in `memoize`, the stores and `omit`. So this scan enumerates by CONSTRUCTION, every
 * `new Map`/`new Set` in every shipped file of src/vm and src/batteries (readdir), parsed. An entry
 * covers a COUNT of sites, and a stale entry fails.
 *
 * The regex engine is scanned too, where it has lived since 0.15 (four named files of
 * `src/lang`: `ENGINE_FILES`). It left the VM, and what it runs on did not change kind: a
 * predicate's input is a string its author does not control.
 *
 * What it cannot see: a constructor reached through an alias (`const M = Map; new M()`), a
 * collection built by a library or a builtin (`Map.groupBy`, `Object.groupBy`), and code outside
 * those directories and files. A hand check at re-review 8 found none of these holding guest
 * strings.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..', '..')
const SHIPPED_DIRS = ['src/vm', 'src/batteries']
/**
 * The regex engine and the door to it, where they have lived since 0.15. Four NAMED files of
 * `src/lang`, not the directory: the rest of it is the compiler, which reads source its author
 * wrote. These four run on a predicate's INPUT, which is hostile by this project's own
 * guardrail (`redos-lint.test.ts`), as a guest's value is.
 */
const ENGINE_FILES = [
  'src/lang/regex.ts',
  'src/lang/regex-folds.ts',
  'src/lang/regex-string-methods.ts',
  'src/lang/predicate-regex.ts',
]
const FILES = [
  ...SHIPPED_DIRS.flatMap((dir) =>
    (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter(
        (f) =>
          f.endsWith('.ts') &&
          !f.endsWith('.d.ts') &&
          !/\.(test|probe|bench)\.ts$/.test(f) &&
          !f.includes('ast-fixtures')
      )
      .map((f) => `${dir}/${f}`)
  ),
  ...ENGINE_FILES,
]

const OBJECTS = 'keyed by objects (identity), never strings'
const HOST = 'a fixed set of names the VM or the host wrote, not a guest'
const NAMES =
  'keyed by variable names, which come from the program (tracked separately)'

/** `file › enclosing › Map|Set` → how many such sites, and why no long guest string keys one. */
const ALLOWED: Record<string, { n: number; why: string }> = {
  'src/vm/runtime.ts › SLICING_STRING_METHODS › Set': { n: 1, why: HOST },
  'src/vm/guest-key-map.ts › add › Set': {
    n: 1,
    why: 'GuestKeySet, created when first needed: members of at most V8 hashing length only (isLongKey routes the rest to the digest map)',
  },
  'src/vm/guest-key-map.ts › add › Map': {
    n: 1,
    why: 'GuestKeySet, created when first needed: long members keyed by a 64-character SHA-256 of their UTF-16 code units',
  },
  'src/vm/runtime.ts › RELATIONAL_OPS › Set': { n: 1, why: HOST },
  'src/batteries/store.ts › collections › Map': {
    n: 1,
    why: 'store keys and collection names: capped at V8 hashing length by the VM store funnel (guestStoreOf, admitName)',
  },
  'src/batteries/store.ts › kvStore › Map': {
    n: 1,
    why: 'store keys and collection names: capped at V8 hashing length by the VM store funnel (guestStoreOf, admitName); a host calling the store directly with long keys gets V8 chains (documented)',
  },
  'src/vm/vm.ts › memo › Map': {
    n: 1,
    why: 'memoize and cache keys: capped at V8 hashing length (blockKey, admitName)',
  },
  'src/vm/vm.ts › memoryStore › Map': {
    n: 1,
    why: 'store keys and collection names: capped at V8 hashing length by the VM store funnel (guestStoreOf, admitName)',
  },
  'src/vm/runtime.ts › memoize › Map': {
    n: 1,
    why: 'memoize and cache keys: capped at V8 hashing length (blockKey, admitName)',
  },
  'src/vm/runtime.ts › resolvedKeys › Set': {
    n: 1,
    why: '`omit` keys: capped at V8 hashing length (admitName); a long object key looked up in it meets no chain of its own length',
  },
  'src/vm/runtime.ts › values › Map': {
    n: 1,
    why: 'template placeholder names: capped at V8 hashing length (admitName)',
  },
  'src/vm/runtime.ts › heights › Map': { n: 1, why: OBJECTS },
  'src/vm/guest-methods.ts › GUEST_METHODS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › sizes › Map': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › strings › Map': {
    n: 1,
    why: 'JsonMeasure.stringBytes caches a string only up to V8_HASHED_LENGTH characters',
  },
  'src/vm/runtime.ts › lastLong › Map': {
    n: 1,
    why: 'keyed by a string LENGTH (a number)',
  },
  'src/vm/runtime.ts › onPath › Set': { n: 2, why: OBJECTS },
  'src/vm/runtime.ts › BUILTIN_ADVICE › Map': {
    n: 1,
    why: 'keyed by builtin functions (objects)',
  },
  'src/vm/runtime.ts › BLOCKED_HOSTS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › createChildScope › Map': { n: 1, why: NAMES },
  'src/vm/runtime.ts › allKeys › Set': { n: 1, why: NAMES },
  'src/vm/runtime.ts › has › Set': {
    n: 1,
    why: 'the builtin namespace objects',
  },
  'src/vm/runtime.ts › LIBRARY_PATTERNS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SCHEMA_TYPES › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › GUEST_FORMATS › Set': { n: 1, why: HOST },
  // the battery's copies of those three tables (guest-admission.test.ts holds each to its text)
  'src/batteries/guest-admission.ts › LIBRARY_PATTERNS › Set': {
    n: 1,
    why: HOST,
  },
  'src/batteries/guest-admission.ts › SCHEMA_TYPES › Set': { n: 1, why: HOST },
  'src/batteries/guest-admission.ts › GUEST_FORMATS › Set': {
    n: 1,
    why: HOST,
  },
  'src/vm/runtime.ts › methodBudgets › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › LLM_OPTION_KEYS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SAFE_METHOD_NAMES › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › MUTATING_METHODS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › EQUALITY_OPS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › ancestors › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › astData › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › STEP_CONTROL_KEYS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SCHEMA_MAP_KEYWORDS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SCHEMA_DATA_KEYWORDS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › CHECKED_SCHEMA_KEYWORDS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › ANNOTATION_SCHEMA_KEYWORDS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › markConst › Set': { n: 1, why: NAMES },
  'src/vm/runtime.ts › scopedCtx › Set': { n: 1, why: NAMES },
  'src/vm/runtime.ts › scopedCtx › Map': { n: 1, why: NAMES },
  'src/vm/runtime.ts › ALLOWED_REQUEST_HEADERS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › extra › Set': {
    n: 1,
    why: "the host's `allowedHeaders` policy list",
  },
  'src/vm/runtime.ts › REDIRECT_STATUSES › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › ALLOWED_FETCH_METHODS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › childCtx › Set': { n: 2, why: NAMES },
  'src/vm/runtime.ts › childCtx › Map': {
    n: 4,
    why: 'heapPerKey (keyed by variable names, tracked separately) and a sub-agent memo (memoize and cache keys: capped at V8 hashing length (blockKey, admitName))',
  },
  'src/vm/runtime.ts › runCode › Map': {
    n: 2,
    why: 'heapPerKey (keyed by variable names, tracked separately) and the memo (memoize and cache keys: capped at V8 hashing length (blockKey, admitName))',
  },
  'src/vm/runtime.ts › runCode › Set': { n: 1, why: NAMES },
  'src/vm/runtime.ts › seen › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › EFFECTFUL_SET › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › LEAF_IO_OPS › Set': { n: 1, why: HOST },
  'src/vm/procedure-store.ts › entries › Map': {
    n: 1,
    why: 'keyed by tokens the store mints itself',
  },
  'src/vm/vm.ts › seen › Set': { n: 1, why: OBJECTS },
  'src/vm/vm.ts › effectful › Set': { n: 1, why: HOST },
  'src/vm/vm.ts › run › Set': {
    n: 1,
    why: 'the quota group names (QUOTA_GROUPS), for a warning',
  },
  'src/vm/vm.ts › heapRoots › Set': { n: 1, why: OBJECTS },
  'src/vm/vm.ts › ctx › Set': { n: 1, why: NAMES },
  'src/vm/vm.ts › ctx › Map': { n: 1, why: NAMES },
  'src/vm/deep-freeze.ts › seen › Set': { n: 1, why: OBJECTS },
  // --- the regex engine, in src/lang since 0.15 (ENGINE_FILES). What it is handed is a
  // predicate's INPUT, hostile as a guest's string is; its PATTERN is the predicate's own
  // source, which is trusted.
  'src/lang/regex.ts › foldsOf › Map': {
    n: 1,
    why: 'keyed by code points (numbers), from the generated fold table',
  },
  'src/lang/regex.ts › st › Map': {
    n: 1,
    why: "a pattern's group names, at most GROUP_NAME_MAX (257) characters (one bounded look-ahead): never past V8's hashing length, and the pattern's, never the input's",
  },
  'src/lang/regex.ts › U_IDENTITY_ESCAPES › Set': {
    n: 1,
    why: 'single characters, constant',
  },
  'src/lang/regex.ts › compileRegex › Set': {
    n: 1,
    why: 'the flag characters, checked against /^[gimsuy]*$/ first',
  },
  'src/lang/regex.ts › cs › Map': { n: 2, why: OBJECTS },
  'src/lang/regex.ts › cache › Map': {
    n: 1,
    why: "RegexCompiler (the predicate verifier and compiler): keyed by the regex literals of the predicate's own SOURCE, which is trusted and bounded by its compile budget; never by a predicate's input",
  },
  'src/lang/regex-string-methods.ts › t › Map': {
    n: 2,
    why: "group numbers, and the `$<name>` references of a replacement template, which CAN be a predicate's input: only names of at most GROUP_NAME_MAX characters are keyed (a longer one names no group), and regex-string-methods.test.ts times 1,500 long ones in node, with the mutant that keys them all",
  },
}

function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isPropertyDeclaration(p)) &&
      p.name
    )
      return p.name.getText()
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name))
      return p.name.text
    if (ts.isClassDeclaration(p) && p.name) return p.name.text
  }
  return '<module>'
}

function sites(): Record<string, number> {
  const out: Record<string, number> = {}
  for (const file of FILES) {
    const sf = ts.createSourceFile(
      file,
      readFileSync(join(ROOT, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const visit = (n: ts.Node) => {
      if (ts.isNewExpression(n)) {
        const callee = n.expression.getText(sf).replace(/^globalThis\./, '')
        if (callee === 'Map' || callee === 'Set') {
          const key = `${file} › ${enclosingName(n)} › ${callee}`
          out[key] = (out[key] ?? 0) + 1
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

describe('no native collection is keyed by a long guest string', () => {
  const found = sites()
  it('the scan sees the sites (apparatus)', () => {
    expect(FILES).toContain('src/vm/guest-key-map.ts')
    expect(FILES).toContain('src/batteries/store.ts')
    expect(Object.keys(found).length).toBeGreaterThan(20)
  })
  it('and it reads the regex engine where it lives now (apparatus)', () => {
    for (const file of ENGINE_FILES) expect(FILES).toContain(file)
    // the two the engine really has, by name: the compiler's cache and the template's shape
    expect(found['src/lang/regex.ts › cache › Map']).toBe(1)
    expect(found['src/lang/regex-string-methods.ts › t › Map']).toBe(2)
  })
  it('every site is listed, at its count', () => {
    const unlisted = Object.entries(found)
      .filter(([k, n]) => ALLOWED[k]?.n !== n)
      .map(([k, n]) => `${k} (${n})`)
    expect(unlisted).toEqual([])
  })
  it('no stale entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !(k in found))).toEqual([])
  })
})
