/**
 * Every native Map and Set in the VM and the batteries is listed with why its keys are none of the
 * three that V8 hashes badly: long guest strings (0.14.5 re-reviews 7 and 8, M4), guest strings that
 * write a number, and numbers a guest chose (`guest-key-map.ts` says why each is slow).
 *
 * V8 hashes a string longer than 16,383 characters by its length alone, so equal-length long keys
 * share one chain in a native Map or Set and every lookup compares their contents (measured on
 * Node: ~30x at 1,500 keys; a guest Set ran ~90x the time its fuel paid for). Bun does not, so
 * nothing in a Bun suite shows it. The guest Set's index was fixed first; the review found the same
 * class in `memoize`, the stores and `omit`. So this scan enumerates by CONSTRUCTION, every
 * `new Map`/`new Set` in every shipped file of src/vm and src/batteries (readdir), parsed. An entry
 * covers a COUNT of sites, and a stale entry fails.
 *
 * A `NameMap` or a `NameSet` is a Map or Set that is safe for the last two, and its keys are names,
 * held to V8's hashing length by `admitName` or by being the program's own; so those are not listed.
 *
 * What it cannot see: a constructor reached through an alias (`const M = Map; new M()`), a
 * collection built by a library or a builtin (`Map.groupBy`, `Object.groupBy`), and code outside
 * src/vm and src/batteries. A hand check at re-review 8 found none of these holding guest strings.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..', '..')
const SHIPPED_DIRS = ['src/vm', 'src/batteries']
const FILES = SHIPPED_DIRS.flatMap((dir) =>
  (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter(
      (f) =>
        f.endsWith('.ts') &&
        !f.endsWith('.d.ts') &&
        !/\.(test|probe|bench)\.ts$/.test(f) &&
        !f.includes('ast-fixtures')
    )
    .map((f) => `${dir}/${f}`)
)

const OBJECTS = 'keyed by objects (identity), never strings'
const HOST = 'a fixed set of names the VM or the host wrote, not a guest'

/** `file › enclosing › Map|Set` → how many such sites, and why no long guest string keys one. */
const ALLOWED: Record<string, { n: number; why: string }> = {
  'src/vm/runtime.ts › SLICING_STRING_METHODS › Set': { n: 1, why: HOST },
  'src/vm/guest-key-map.ts › set › Map': {
    n: 1,
    why: "NameMap's second collection: number text behind a letter, at most eleven characters",
  },
  'src/vm/guest-key-map.ts › add › Set': {
    n: 3,
    why: "NameSet's second collection, and GuestKeySet's for numbers and number text: each behind a letter, short. And GuestKeySet's plain one: members that are none of the three (numberKey and isLongKey route the rest)",
  },
  'src/vm/guest-key-map.ts › add › Map': {
    n: 1,
    why: 'GuestKeySet, created when first needed: long members keyed by a 64-character SHA-256 of their UTF-16 code units, in hex (so never ten digits)',
  },
  'src/vm/runtime.ts › RELATIONAL_OPS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › heights › Map': { n: 1, why: OBJECTS },
  'src/vm/regex.ts › foldsOf › Map': {
    n: 1,
    why: "keyed by code points (numbers) of the generated fold table, never a guest's: a guest's are only looked up",
  },
  'src/vm/regex.ts › st › Map': {
    n: 1,
    why: "group names, at most GROUP_NAME_MAX (257) characters (one bounded look-ahead): never past V8's hashing length, and never number text, because no group name starts with a digit",
  },
  'src/vm/regex.ts › U_IDENTITY_ESCAPES › Set': {
    n: 1,
    why: 'single characters, constant',
  },
  'src/vm/regex.ts › compileRegex › Set': {
    n: 1,
    why: 'the flag characters, checked against /^[gimsuy]*$/ first',
  },
  'src/vm/regex.ts › cs › Map': { n: 2, why: OBJECTS },
  'src/vm/regex.ts › cache › Map': {
    n: 1,
    why: "RegexCompiler (the transpiler and the predicate verifier, outside the VM's boundary), keyed by pattern sources its compile budget bounds",
  },
  'src/vm/string-methods.ts › t › Map': {
    n: 1,
    why: 'group numbers, of at most two digits (`$99`)',
  },
  'src/vm/guest-methods.ts › GUEST_METHODS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › sizes › Map': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › strings › Map': {
    n: 1,
    why: 'JsonMeasure.stringBytes caches a string only up to V8_HASHED_LENGTH characters, and never number text',
  },
  // the objects `mergedBytes` was given
  'src/vm/runtime.ts › seen › Map': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › counts › Map': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › payLook › Set': { n: 1, why: OBJECTS },
  'src/vm/regex.ts › cs › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › idle › Map': {
    n: 1,
    why: 'keyed by the objects JsonMeasure sized, never by text',
  },
  'src/vm/runtime.ts › lastLong › Map': {
    n: 1,
    why: 'keyed by the LENGTH of a string longer than V8_HASHED_LENGTH (a number): every distinct one is that many characters held, so a run cannot hold enough of them to make a chain that matters',
  },
  'src/vm/runtime.ts › onPath › Set': { n: 2, why: OBJECTS },
  'src/vm/runtime.ts › BUILTIN_ADVICE › Map': {
    n: 1,
    why: 'keyed by builtin functions (objects)',
  },
  'src/vm/runtime.ts › BLOCKED_HOSTS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › has › Set': {
    n: 1,
    why: 'the builtin namespace objects',
  },
  'src/vm/runtime.ts › LIBRARY_PATTERNS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SCHEMA_TYPES › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › GUEST_FORMATS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › methodBudgets › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › LLM_OPTION_KEYS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SAFE_METHOD_NAMES › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › MUTATING_METHODS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › EQUALITY_OPS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › ancestors › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › astData › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › subAgentProgram › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › subAgentProgram › Map': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › STEP_CONTROL_KEYS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SCHEMA_MAP_KEYWORDS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › SCHEMA_DATA_KEYWORDS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › ALLOWED_REQUEST_HEADERS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › extra › Set': {
    n: 1,
    why: "the host's `allowedHeaders` policy list",
  },
  'src/vm/runtime.ts › REDIRECT_STATUSES › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › ALLOWED_FETCH_METHODS › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › seen › Set': { n: 1, why: OBJECTS },
  'src/vm/runtime.ts › EFFECTFUL_SET › Set': { n: 1, why: HOST },
  'src/vm/runtime.ts › LEAF_IO_OPS › Set': { n: 1, why: HOST },
  'src/vm/procedure-store.ts › entries › Map': {
    n: 1,
    why: 'keyed by tokens the store mints itself',
  },
  'src/vm/vm.ts › copies › Map': { n: 1, why: OBJECTS },
  'src/vm/vm.ts › seen › Set': { n: 1, why: OBJECTS },
  'src/vm/vm.ts › effectful › Set': { n: 1, why: HOST },
  'src/vm/vm.ts › run › Set': {
    n: 1,
    why: 'the quota group names (QUOTA_GROUPS), for a warning',
  },
  'src/vm/vm.ts › heapRoots › Set': { n: 1, why: OBJECTS },
  'src/vm/deep-freeze.ts › seen › Set': { n: 1, why: OBJECTS },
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

describe('no native collection is keyed by what V8 hashes badly', () => {
  const found = sites()
  it('the scan sees the sites (apparatus)', () => {
    expect(FILES).toContain('src/vm/guest-key-map.ts')
    expect(FILES).toContain('src/batteries/store.ts')
    expect(Object.keys(found).length).toBeGreaterThan(20)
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
