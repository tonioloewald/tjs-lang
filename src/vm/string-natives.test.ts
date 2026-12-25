/**
 * Every engine string scan in the VM and the batteries is listed, with why it cannot be made
 * slow by a guest (0.14.7).
 *
 * The engines' string built-ins are not all linear. Forward search takes haystack × needle for
 * a long needle with its mismatch in the middle; normalization and collation are worse than
 * linear in a run of combining marks. The VM hands a guest's strings to none of them now
 * without a bound: search goes through `searcher`, and `normalize` and `localeCompare` refuse
 * what they cannot do quickly (`string-methods.ts`).
 *
 * That was found by going down the METHOD TABLE, and it missed one: `parseReplacement`, the
 * VM's own code, called `indexOf('>')` once for every `$<` in a guest's replacement template
 * (15 s for 641 fuel). A sweep of what guests may call does not see what the VM calls on their
 * behalf. So this scan enumerates by CONSTRUCTION: every call of a searching, replacing,
 * normalizing or collating String method, on a receiver the type checker cannot prove is not a
 * string, in every shipped file of src/vm, src/batteries and src/pattern (readdir). Each is listed with the
 * reason its operands are bounded or are the host's. An entry covers a COUNT of sites, and a
 * stale entry fails.
 *
 * The list paid for itself the day it was written. Filling in the reasons found a second hole,
 * in a place no sweep of the method table reaches: the URL check every `httpFetch` goes through
 * stripped trailing dots with `/\.+$/`, which retries from every dot when the run does not end
 * the string. A hostname of 80,000 dots and a letter took 2.3 s on 30 fuel, in a VM with no
 * fetch configured at all. So the REGEX LITERALS in these files are listed too, each with why
 * it is linear on what it is given, and every one is also TIMED on long runs of the characters
 * it mentions, at two sizes: a pattern that slows faster than its input fails, whatever the
 * reason beside it says.
 *
 * And then the re-review found a third, where neither list looks (R2-B2, R2-M1): with the
 * pattern gone, the URL PARSER itself was the slow thing. `new URL` runs a hostname through
 * IDNA, which is quadratic in a hostname of combining marks or of distinct CJK characters: 3 s
 * for 30 fuel, still with nothing configured. A String method and a regex literal are two
 * ways the VM hands text to the host; a host FUNCTION or CONSTRUCTOR is the third. So those
 * are enumerated too: every call or `new` of something the host declares (the engine's
 * library, the DOM, Node, a dependency) that is given an argument the checker cannot prove is
 * not a string. Each NAME is classified (it does not read text, with why; or its sites are
 * listed), and each listed SITE has its reason. A new `new URL` fails by name.
 *
 * The regex engine left the VM in 0.15, and these lists followed it: four named files of
 * `src/lang` (`ENGINE_FILES`: the engine, its table, the methods over it, and the adapter a
 * predicate's value comes in through) are scanned beside the directories. What the engine runs
 * on is a predicate's input, which its author does not control; its pattern is the
 * predicate's own source. The rest of `src/lang` is the compiler and is not on this path.
 *
 * The fourth list (0.15) is what the third said it could not see: a METHOD of a host value
 * that is not a string. The Pattern battery (`src/pattern`, scanned since then) hands a guest's
 * text to tosijs-pattern through `p.findAll(text)`, a method of a local value, so that call
 * was on none of the three. Every such call (`Receiver.method`: a RegExp's `test`, an
 * encoder's `encode`, a Pattern's seven) is classified by kind. Strings, arrays and the native
 * collections keep their own lists (the first here; `native-collections.test.ts`).
 *
 * What it cannot see: a method reached through an alias or `.call`, a scan a library does
 * internally, a RegExp built at run time (`regex-doors.test.ts` holds that there are none), a
 * host function handed to a guest as a VALUE (those are the method table: `hostile-pace.test.ts`
 * calls every one on hostile text), a method of a value typed `any`, and code outside these
 * three directories and four files. `startsWith` and `endsWith` are not listed: they read at most the length
 * of their argument, once.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import ts from 'typescript'
import { transpile } from '../lang/index'
import { FUEL_PER_METER_STEP } from './string-methods'
import { AgentVM } from './vm'
import {
  hashAlgorithm,
  isBlockedUrl,
  URL_MAX,
  DATE_TEXT_MAX,
  urlParseSteps,
} from './runtime'
import { PACE_TAG, withinPace } from './pace-verdict.probe'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..', '..')
const SHIPPED_DIRS = ['src/vm', 'src/batteries', 'src/pattern']
/**
 * The regex engine and the door to it, where they have lived since 0.15: four NAMED files of
 * `src/lang`, not the directory (the rest of it is the compiler, which reads source its author
 * wrote). These four are handed a predicate's INPUT, which is hostile by this project's own
 * guardrail (`redos-lint.test.ts`): `regex.ts` (the engine), `regex-folds.ts` (its table),
 * `regex-string-methods.ts` (the methods over it) and `predicate-regex.ts` (the adapter a
 * predicate's value comes in through). The engine's PATTERN is the predicate's own source.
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

/** The String methods whose cost depends on more than the length of what they are called on. */
const SCANS = new Set([
  'indexOf',
  'lastIndexOf',
  'includes',
  'search',
  'match',
  'matchAll',
  'split',
  'replace',
  'replaceAll',
  'normalize',
  'localeCompare',
])

const HOST =
  "the host's or the VM's own text (a name, an op, a URL, a message), not a guest's string"
const SHORT_LITERAL =
  'a guest string searched for a short literal: the engine is linear in the receiver there, and the caller paid for its length'

/** `file › enclosing › method › receiver` → how many such sites, and why no guest makes it slow. */
const ALLOWED: Record<string, { n: number; why: string }> = {
  // --- the three the VM is built on
  'src/vm/string-methods.ts › searcher › indexOf › s': {
    n: 1,
    why: 'THE bounded engine search: only for a needle of at most NATIVE_NEEDLE_MAX characters, where the engine is linear in the haystack, charged for the haystack before it runs',
  },
  'src/vm/string-methods.ts › normalize › normalize › s': {
    n: 1,
    why: 'THE bounded normalize: text of at most UNICODE_TEXT_MAX characters, charged the square of its length first; ASCII never gets here (string-reorder.test.ts times every code point at the limit)',
  },
  "src/vm/string-methods.ts › normalize › normalize › ''": {
    n: 1,
    why: 'the EMPTY string, normalized so that the engine itself judges the form argument (its own RangeError)',
  },
  'src/vm/string-methods.ts › localeCompare › localeCompare › s': {
    n: 2,
    why: 'THE bounded compare, on its plain path and its other: both strings are at most UNICODE_TEXT_MAX characters and hold no run over MARK_RUN_MAX marks, charged first',
  },
  'src/vm/runtime.ts › builtins › includes › text': {
    n: 2,
    why: 'the text given to JSON.parse, searched for two short literals (can it spell `__proto__`?): the engine is linear in the receiver there, and the method table charged 8 times its length',
  },
  // --- the VM's own schema check (0.15): its formats are scans of its own, never a pattern
  'src/vm/schema-check.ts › at › indexOf › v': {
    n: 1,
    why: "the `email` format looking for one '@': a one-character needle written there, so one pass over the value, which the loop above it has just read in full; the value is one a caller of the check has charged for by size (the method table, the membrane, argument admission)",
  },
  'src/vm/schema-check.ts › dot › indexOf › v': {
    n: 1,
    why: "the same format looking for one '.' after the '@': a one-character needle, one pass over the rest of the same value",
  },
  'src/vm/schema-check.ts › EMOJI_RANGES › split › EMOJI_RANGES_HEX': {
    n: 1,
    why: 'the generated table of pictographic code points (emoji-ranges.ts), a constant of ours, split once when the module loads',
  },
  // --- the regex engine, in src/lang since 0.15 (ENGINE_FILES). Its PATTERN is the
  // predicate's own source; what it runs on, and a replacement template, can be the
  // predicate's input
  'src/lang/regex-string-methods.ts › close › indexOf › repl': {
    n: 1,
    why: "a replacement template (which can be a predicate's input) searched for one '>': a hit is skipped past and a miss ends the looking (noClose), so the template is scanned once in total; this was the scan that ran once per `$<` (0.14.7 review B1). regex-string-methods.test.ts counts and times it, with the mutant",
  },
  'src/lang/regex.ts › decodeFolds › split › text': {
    n: 1,
    why: 'the generated case-fold table (regex-folds.ts), a constant of ours',
  },
  'src/lang/regex.ts › ds › split › cls': {
    n: 1,
    why: 'one entry of that same generated table',
  },
  // (the key is the literal's SOURCE text, which writes its backslash twice)
  "src/lang/regex.ts › U_IDENTITY_ESCAPES › split › '^$\\\\.*+?()[]{}|/'": {
    n: 1,
    why: 'a string literal of ours, split once at load',
  },
  'src/lang/regex.ts › flags › includes › flagText': {
    n: 6,
    why: "a pattern's flags (the pattern's, never the input's) searched for one letter: linear in the flags, which compileRegex has already matched against /^[gimsuy]*$/ and charged",
  },
  'src/lang/regex.ts › re › includes › flagText': {
    n: 1,
    why: "a pattern's flags searched for one letter: linear in the flags, which compileRegex has already matched against /^[gimsuy]*$/ and charged",
  },
  // --- the fetch destination checks: a guest's URL, searched for short literals
  'src/vm/runtime.ts › halves › split › h': {
    n: 1,
    why: "an IPv6 literal from a parsed URL (the parser has normalized it: at most 45 characters), split on '::'",
  },
  'src/vm/runtime.ts › head › split › halves[0]': {
    n: 1,
    why: "half of that IPv6 literal, split on ':'",
  },
  'src/vm/runtime.ts › tail › split › halves[1]': {
    n: 1,
    why: "half of that IPv6 literal, split on ':'",
  },
  'src/vm/runtime.ts › colon › lastIndexOf › e': {
    n: 1,
    why: "an entry of the HOST's allowlist searched for ':', not a guest's string",
  },
  'src/vm/runtime.ts › fetch › includes › contentType': {
    n: 1,
    why: "a response's content-type header searched for a short literal: linear in the header, which the world sent and the host's fetch bounded",
  },
  // --- v1 names (a bare string in a persisted v1 AST): searched for '.'
  'src/vm/runtime.ts › resolveName › replace › val': {
    n: 1,
    why: SHORT_LITERAL,
  },
  'src/vm/runtime.ts › resolveName › includes › val': {
    n: 2,
    why: SHORT_LITERAL,
  },
  'src/vm/runtime.ts › parts › split › val': {
    n: 1,
    why: "a v1 name split on '.': linear, and its parts are walked once; the name is text of the AST, bounded by what admission took",
  },
  'src/vm/runtime.ts › resolveName › split › val': {
    n: 2,
    why: "a v1 name split on '.' for an error message, after the lookup failed: linear in the name",
  },
  'src/vm/runtime.ts › receiverRoot › split › node': {
    n: 1,
    why: "a v1 name split on '.' to find its root: linear in the name",
  },
  // --- dates
  'src/vm/runtime.ts › format › split › d.toISOString()': {
    n: 2,
    why: "the engine's own ISO text for a Date, 24 characters",
  },
  "src/vm/runtime.ts › format › split › d.toISOString().split('T')[1]": {
    n: 1,
    why: "the engine's own ISO text for a Date, 24 characters",
  },
  "src/vm/runtime.ts › format › replace › fmt .replace('YYYY', String(d.getUTCFullYear())) .replace('M":
    { n: 4, why: SHORT_LITERAL },
  "src/vm/runtime.ts › format › replace › fmt .replace('YYYY', String(d.getUTCFullYear()))":
    { n: 1, why: SHORT_LITERAL },
  'src/vm/runtime.ts › format › replace › fmt': { n: 1, why: SHORT_LITERAL },
  // --- the template atom
  'src/vm/runtime.ts › template › matchAll › resolvedTmpl': {
    n: 1,
    why: 'a guest template scanned with /\\{\\{(\\w+)\\}\\}/g (listed below: linear), its length charged by stringFormBound first',
  },
  'src/vm/runtime.ts › template › replace › resolvedTmpl': {
    n: 1,
    why: 'the same template and pattern; every placeholder was charged by stringFormBound and allocate() before the string is built',
  },
  // --- the VM's own words
  'src/vm/runtime.ts › membraneValueFrom › replace › r.reason': {
    n: 1,
    why: HOST,
  },
  'src/vm/runtime.ts › methodGate › replace › kind': { n: 1, why: HOST },
  'src/vm/runtime.ts › checkArgs › replace › type': { n: 2, why: HOST },
  'src/vm/vm.ts › run › includes › e.message': {
    n: 2,
    why: "an error's message searched for a short literal of ours: linear, and the message was capped where it entered",
  },
  // --- the vision battery's image URLs
  'src/batteries/atoms.ts › comma › indexOf › img': {
    n: 1,
    why: "a guest's data URL searched for ',': a one-character needle, linear, on a string the egress copy already bounded",
  },
  "src/batteries/atoms.ts › params › split › (comma < 0 ? '' : img.slice(5, comma))":
    {
      n: 1,
      why: "the media-type part of that data URL split on ';': linear in it",
    },
  'src/batteries/atoms.ts › admitImageUrls › split › refusalText(e)': {
    n: 1,
    why: "admitFetchUrl's own error message, capped at 8,192 characters by refusalText, split on a short literal",
  },
}

const BOUNDED_AHEAD =
  "the regex PARSER looking at most a fixed number of characters ahead in a PATTERN (`ahead(st, i, n)`), anchored at its start. The pattern is the predicate's own source since 0.15 (a guest's before), never its input"
const HOST_TEXT =
  "matched against the VM's or the host's own text, not a guest's string"
const PREFIX =
  'anchored at the start and reading a fixed number of characters: constant time'

/** `file › enclosing › /source/flags` → how many, and why it is linear on what it is given. */
const REGEXES: Record<string, { n: number; why: string }> = {
  // --- the regex engine's own parser (src/lang since 0.15): each reads a PATTERN
  'src/lang/regex.ts › m › /^\\{(\\d+)(,(\\d*))?\\}/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/lang/regex.ts › parseAtom › /^\\{\\d+(,\\d*)?\\}/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/lang/regex.ts › m › /^\\?<([A-Za-z_$][\\w$]*)>/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/lang/regex.ts › m › /^[0-9a-fA-F]{2}/': { n: 1, why: BOUNDED_AHEAD },
  'src/lang/regex.ts › m › /^\\{([0-9a-fA-F]{1,6})\\}/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/lang/regex.ts › m › /^[0-9a-fA-F]{4}/': { n: 1, why: BOUNDED_AHEAD },
  'src/lang/regex.ts › low › /^\\\\u([dD][c-fC-F][0-9a-fA-F]{2})/': {
    n: 1,
    why: BOUNDED_AHEAD,
  },
  'src/lang/regex.ts › charEscape › /[1-9]/': {
    n: 1,
    why: 'tested against ONE character',
  },
  'src/lang/regex.ts › compileRegex › /^[gimsuy]*$/': {
    n: 1,
    why: "a pattern's flags: one class, anchored at both ends, so one pass and one failure",
  },
  'src/vm/string-methods.ts › NONSTARTER_RUN › /[\\p{M}\\uFF9E\\uFF9F]{31}/u': {
    n: 1,
    why: 'the mark-run check, on a string of at most UNICODE_TEXT_MAX characters: one class with a fixed count, so a character is read at most 31 times; charged per character before it runs',
  },
  'src/vm/string-methods.ts › NON_ASCII › /[\\u0080-\\uffff]/': {
    n: 1,
    why: "is a guest's string all ASCII: ONE class and nothing else, so one pass that stops at the first character outside it; charged per character before it runs",
  },
  'src/vm/runtime.ts › SIX_CHARACTER_ESCAPE › /[\\u0000-\\u0007\\u000b\\u000e-\\u001f]/':
    {
      n: 1,
      why: 'does a derived string hold a control character JSON writes as six: ONE class and nothing else, so one pass that stops at the first; the method that made the string charged its length',
    },
  'src/vm/runtime.ts › LONE_SURROGATE › /[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]/':
    {
      n: 1,
      why: 'a lone surrogate, for an engine without isWellFormed: each alternative reads one character and looks one character to a side, so one pass',
    },
  'src/vm/runtime.ts › membraneValueFrom › /capability return/g': {
    n: 1,
    why: HOST_TEXT,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^127\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^10\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^192\\.168\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^172\\.(1[6-9]|2\\d|3[01])\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^169\\.254\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^0\\./': { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\./':
    { n: 1, why: PREFIX },
  'src/vm/runtime.ts › isBlockedIPv4 › /^192\\.0\\.0\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^198\\.1[89]\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › isBlockedIPv4 › /^(22[4-9]|2[3-5]\\d)\\./': {
    n: 1,
    why: PREFIX,
  },
  'src/vm/runtime.ts › dotted › /^(.*:)(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/':
    {
      n: 1,
      why: "an IPv6 literal from a parsed URL, at most 45 characters; and anchored at the start, so `.*` gives back one ':' at a time and each try reads at most 15 characters",
    },
  'src/vm/runtime.ts › out › /^[0-9a-f]{1,4}$/': {
    n: 1,
    why: 'one group of that IPv6 literal: anchored, at most four characters',
  },
  'src/vm/runtime.ts › template › /\\{\\{(\\w+)\\}\\}/g': {
    n: 2,
    why: "a guest's template: a try starts only at `{{`, reads the word that follows and gives it back once; `{` is not a word character, so no two tries read the same word, and the whole is one pass",
  },
  'src/vm/runtime.ts › hasPort › /^\\d+$/': {
    n: 1,
    why: "the port of an entry in the HOST's allowlist",
  },
  'src/vm/runtime.ts › isHostlessRelative › /[\\\\\\t\\n\\r]/': {
    n: 1,
    why: "a guest's URL searched for any ONE of four characters: one class, no repetition, one pass",
  },
  'src/vm/vm.ts › outOfFuel › /-byte membrane budget/': {
    n: 1,
    why: HOST_TEXT,
  },
  'src/batteries/atoms.ts › admitImageUrls › /^image\\/[a-z0-9.+-]+$/': {
    n: 1,
    why: "the media type of a guest's data URL: one class, anchored at both ends, so one pass and one failure",
  },
  'src/batteries/audit.ts › looksLikeVisionModel › /(-vl|vl-|vision|llava|pixtral|gemma-?[3-9]|qwen[\\d.]*-vl)/i':
    {
      n: 1,
      why: "a model id reported by the host's own model server; the one repetition reads digits that follow `qwen`, which no other try can start inside",
    },
  'src/batteries/audit.ts › isEmbeddingModel › /embed/i': {
    n: 1,
    why: "a model id reported by the host's own model server, searched for a literal",
  },
}

// ---------------------------------------------------------------- host functions

/** The marker for a name whose every site is listed in HOST_SITES. */
const BY_SITE = 'BY SITE'
const NO_TEXT =
  'looks at what kind of value it was given, or at a number; it reads no text'
const KEEPS =
  'keeps the message it is given and reads none of it (the text is the VM own, with guest values quoted and capped)'
const ONE_KEY =
  'one property looked up or defined by its key: the key is hashed once, and a name a guest uses as a key is capped (native-collections.test.ts)'
const OWN_PROPERTIES =
  "walks a value's own properties, linear in their number; given a string it would list its characters, never parse them"
const DIAGNOSTIC =
  "the host's own diagnostics: text of ours, written to the host's console"

/**
 * Every host function or constructor the VM calls with something that may be a string:
 * why it does not READ that text, or `BY_SITE` (each call is then listed below).
 */
const HOST_NAMES: Record<string, string> = {
  'new Error': KEEPS,
  'new TypeError': KEEPS,
  'new DOMException': KEEPS,
  'new Event': 'names an event type with a literal of ours',
  'Array.isArray': NO_TEXT,
  'ArrayBuffer.isView': NO_TEXT,
  'Number.isInteger': NO_TEXT,
  'Number.isSafeInteger': NO_TEXT,
  'Math.max': NO_TEXT,
  clearTimeout: NO_TEXT,
  'String.fromCharCode': NO_TEXT,
  'String.fromCodePoint': NO_TEXT,
  'Object.getPrototypeOf': NO_TEXT,
  'Object.freeze': NO_TEXT,
  'Object.getOwnPropertyDescriptor': ONE_KEY,
  'Object.prototype.hasOwnProperty.call': ONE_KEY,
  'Object.hasOwn': ONE_KEY,
  'Object.defineProperty': ONE_KEY,
  'Object.keys': OWN_PROPERTIES,
  'Object.entries': OWN_PROPERTIES,
  'Object.values': OWN_PROPERTIES,
  'Object.assign': OWN_PROPERTIES,
  'Object.fromEntries': OWN_PROPERTIES,
  'Array.from':
    "copies an iterable's items, linear in their number; the method table bounds and charges it",
  'Array.of': 'makes an array of its arguments',
  String:
    'a string comes back as it is; any other value is an implicit conversion, which implicit-conversions.test.ts lists site by site',
  Symbol: 'a description of ours, kept',
  'new Set':
    "the letters of a pattern's flags, already matched against a class",
  'Object.seal':
    "seals the regex adapter's own object, so that a predicate can add nothing to it; reads no text",
  fromJSON:
    "tosijs-pattern reading a pattern's JSON: it refuses what is over its own limits on size, depth and text, and the atom charges for every node of it before it is read (FUEL_PER_PATTERN_NODE)",
  'Symbol.for':
    "a registry key of ours, written in schema-kit.ts (the schema builders' brand); no guest text",
  'Promise.reject': 'carries a value; reads nothing',
  'console.log': DIAGNOSTIC,
  'console.warn': DIAGNOSTIC,
  'console.error': DIAGNOSTIC,
  'process.stdout.write': DIAGNOSTIC,
  // --- these read, parse or send text: every call is listed
  'new URL': BY_SITE,
  'new globalThis.Date': BY_SITE,
  'JSON.parse': BY_SITE,
  'JSON.stringify': BY_SITE,
  Number: BY_SITE,
  parseInt: BY_SITE,
  btoa: BY_SITE,
  fetch: BY_SITE,
  'globalThis.fetch': BY_SITE,
  'crypto.subtle.digest': BY_SITE,
  structuredClone: BY_SITE,
  'document.querySelector': BY_SITE,
  'document.querySelectorAll': BY_SITE,
  'localStorage.getItem': BY_SITE,
  'localStorage.setItem': BY_SITE,
  'window.localStorage.getItem': BY_SITE,
  'window.localStorage.setItem': BY_SITE,
}

const FEW_DIGITS =
  'a few digits a bounded pattern has already matched, read as a number'
const HOST_GRANT =
  'createBrowserCapabilities builds DOM and storage capabilities for a HOST that chooses to grant them; a guest reaches them only through that grant, and what a selector costs is in the page the host gave it'
const MODEL_SERVER =
  "the host's own model server: a URL the host configured, or a response body from it"
const HOST_CACHE = "the batteries' own model-audit cache, written by this code"

/** `file › fn › name` → how many such calls, and why no guest makes it slow. */
const HOST_SITES: Record<string, { n: number; why: string }> = {
  // --- URLs: the parser is quadratic in a hostile hostname, so its input is bounded
  'src/vm/runtime.ts › admitFetchUrl › new URL': {
    n: 1,
    why: "THE parse of a guest's URL: at most URL_MAX characters, refused before the parser otherwise, and charged the square of its length first (urlParseSteps)",
  },
  'src/vm/runtime.ts › isHostlessRelative › new URL': {
    n: 2,
    why: "a guest's relative URL against a base, and that constant base alone: at most URL_MAX characters, each parse charged by admitFetchUrl before this runs",
  },
  'src/vm/runtime.ts › isBlockedUrl › new URL': {
    n: 1,
    why: "the exported check, for a host's own use: at most URL_MAX characters reach the parser (the VM judges the URL it already parsed, blockedDestination)",
  },
  'src/vm/runtime.ts › depthHeaderFor › new URL': {
    n: 1,
    why: 'the ADMITTED url, in a browser only: what admitFetchUrl returned, already normalized by the one charged parse (re-parsing that is linear) or a plain relative path',
  },
  'src/vm/runtime.ts › fetch › new URL': {
    n: 1,
    why: "a redirect's Location, which a guest's server can write: at most URL_MAX characters, charged like the guest's own URL; longer, it is returned unparsed",
  },
  'src/vm/runtime.ts › res › globalThis.fetch': {
    n: 1,
    why: 'the admitted URL handed to the engine fetch: the normalized form of at most URL_MAX characters',
  },
  // --- dates
  'src/vm/runtime.ts › timestampOf › new globalThis.Date': {
    n: 1,
    why: "a guest's date text: at most DATE_TEXT_MAX characters reach the engine's date parser; longer text is not a date",
  },
  // --- JSON
  'src/vm/runtime.ts › value › JSON.parse': {
    n: 1,
    why: "THE guest's JSON.parse: one pass over the text, charged by the method table for its length before the call (hostile-pace.test.ts holds its pace on nested, flat and malformed text)",
  },
  'src/vm/runtime.ts › builtins › JSON.stringify': {
    n: 1,
    why: "THE guest's JSON.stringify: what it writes is measured and charged by the method table before the call (JsonMeasure)",
  },
  'src/vm/runtime.ts › jsonOf › JSON.stringify': {
    n: 1,
    why: 'a request body leaving the VM: measured and charged at the egress door before it is written',
  },
  'src/vm/runtime.ts › unshareString › JSON.stringify': {
    n: 1,
    why: 'one string through a JSON round trip, to copy it: linear, and charged as the allocation it is (derived-strings.test.ts)',
  },
  'src/vm/runtime.ts › unshareString › JSON.parse': {
    n: 1,
    why: 'the other half of that round trip',
  },
  'src/vm/runtime.ts › fetch › JSON.parse': {
    n: 1,
    why: 'a response body of at most membraneMaxBytes: one linear pass, and what it builds crosses the membrane and is billed there',
  },
  'src/vm/runtime.ts › storeProcedure › JSON.stringify': {
    n: 1,
    why: 'forty characters of a token, quoted into an error',
  },
  'src/vm/admission.ts › describe › JSON.stringify': {
    n: 1,
    why: "a HOST's run option that was refused, quoted into the error the host reads",
  },
  'src/vm/ast-version.ts › describeRaw › JSON.stringify': {
    n: 1,
    why: "an AST's version field that was refused, quoted into the error: linear in a value AST admission has measured",
  },
  // --- numbers
  'src/lang/regex.ts › parseQuantifier › Number': {
    n: 2,
    why: "the digits of a `{m,n}` in a pattern (the predicate's own source): linear in them, and compileRegex charged for the pattern's length",
  },
  'src/lang/regex.ts › charEscape › parseInt': { n: 4, why: FEW_DIGITS },
  'src/lang/regex.ts › unit › parseInt': { n: 1, why: FEW_DIGITS },
  'src/lang/regex.ts › ds › parseInt': {
    n: 1,
    why: 'one entry of the generated case-fold table, a constant of ours',
  },
  'src/lang/regex-string-methods.ts › nn › Number': {
    n: 1,
    why: "two digit characters of a replacement template (which can be a predicate's input), read as a number: `$10`",
  },
  'src/lang/regex-string-methods.ts › parseReplacement › Number': {
    n: 3,
    why: "one or two digit characters of a replacement template (which can be a predicate's input), read as a number",
  },
  'src/vm/schema-check.ts › EMOJI_RANGES › parseInt': {
    n: 1,
    why: 'one entry of the generated table of pictographic code points, a constant of ours, read once when the module loads',
  },
  'src/vm/runtime.ts › asIndex › Number': {
    n: 1,
    why: 'a key of a value crossing the membrane, read as an array index: linear in the key, which the walk has counted',
  },
  'src/vm/runtime.ts › n › Number': {
    n: 1,
    why: 'the same key, in isArrayIndex',
  },
  'src/vm/runtime.ts › out › parseInt': {
    n: 1,
    why: 'one group of an IPv6 literal from a parsed URL: at most four hex digits',
  },
  'src/vm/runtime.ts › declared › Number': {
    n: 1,
    why: "a response's content-length header: the world's text, bounded by the HTTP client's header limit, read as a number",
  },
  // --- bytes
  'src/vm/runtime.ts › fetch › btoa': {
    n: 1,
    why: 'a response body of at most membraneMaxBytes, written as base64: linear',
  },
  'src/vm/runtime.ts › hashBuffer › crypto.subtle.digest': {
    n: 1,
    why: 'a hash of bytes the atom was charged for (linear, and off the thread), under one of four algorithm names of OURS: a guest names one and hashAlgorithm looks it up',
  },
  // --- schemas
  'src/vm/runtime.ts › GUEST_SCHEMA › structuredClone': {
    n: 1,
    why: "a schema constant of the VM's own schema kit, copied once at load",
  },
  'src/vm/runtime.ts › admittedSchema › structuredClone': {
    n: 1,
    why: 'a guest schema after admission, which bounds its size and its depth',
  },
  // --- capabilities a host builds
  'src/vm/atoms/browser.ts › createBrowserCapabilities › document.querySelector':
    { n: 1, why: HOST_GRANT },
  'src/vm/atoms/browser.ts › createBrowserCapabilities › document.querySelectorAll':
    { n: 1, why: HOST_GRANT },
  'src/vm/atoms/browser.ts › createBrowserCapabilities › localStorage.getItem':
    { n: 1, why: HOST_GRANT },
  'src/vm/atoms/browser.ts › createBrowserCapabilities › localStorage.setItem':
    { n: 1, why: HOST_GRANT },
  // --- the batteries' model server and cache
  'src/batteries/llm.ts › j › JSON.parse': { n: 1, why: MODEL_SERVER },
  'src/batteries/llm.ts › response › fetch': { n: 2, why: MODEL_SERVER },
  'src/batteries/audit.ts › res › fetch': { n: 2, why: MODEL_SERVER },
  'src/batteries/audit.ts › checkStructured › JSON.parse': {
    n: 1,
    why: MODEL_SERVER,
  },
  'src/batteries/audit.ts › data › JSON.parse': { n: 2, why: HOST_CACHE },
  'src/batteries/audit.ts › cached › window.localStorage.getItem': {
    n: 1,
    why: HOST_CACHE,
  },
  'src/batteries/audit.ts › writeCache › window.localStorage.setItem': {
    n: 1,
    why: HOST_CACHE,
  },
}

const OWN_PATTERN =
  'one of our own patterns, on text the VM is given: every regex literal in these directories is on the second list, where it is timed, and nothing here builds a RegExp from a string (regex-doors.test.ts)'
const PATTERN_ENGINE =
  "tosijs-pattern's engine on a guest's text, under `maxSteps`: no more steps than the fuel left can pay for and at most MAX_STEPS_PER_CALL, every step it takes charged; pattern-atoms.test.ts holds the time per fuel on patterns and text chosen against the engine, on Bun and on Node"

/**
 * `Receiver.method` → why no guest makes it slow: the methods of a LOCAL value whose type the
 * host or a dependency declares (the fourth list; `hostMethodCalls`).
 */
const HOST_METHODS: Record<string, string> = {
  'RegExp.test': OWN_PATTERN,
  'RegExp.exec': OWN_PATTERN,
  'TextEncoder.encode':
    'one pass over the text: a source no longer than its cap (sourceBytesOver checks the length first), and the text `hash` and `cache` digest, which hostile-pace.test.ts times on long text',
  'Function.apply':
    'THE call of a guest-callable method: only a function the method table admits, on arguments the table has typed and charged for (vm-budgets.test.ts probes every one)',
  'AbortSignal.addEventListener': "the event's name, written there",
  'AbortSignal.removeEventListener': "the event's name, written there",
  'AbortController.abort':
    'a reason of ours, a constant; nothing reads it as text',
  'Headers.get':
    "a header's name, written there, on the world's response; what comes back is listed where it is used",
  'path.join': HOST_CACHE,
  'fs.readFile': HOST_CACHE,
  'fs.mkdir': HOST_CACHE,
  'fs.writeFile': HOST_CACHE,
  'Pattern.matches': PATTERN_ENGINE,
  'Pattern.occursIn': PATTERN_ENGINE,
  'Pattern.find': PATTERN_ENGINE,
  'Pattern.findAll': PATTERN_ENGINE,
  'Pattern.replaceAll': PATTERN_ENGINE,
  'Pattern.split': PATTERN_ENGINE,
  'Pattern.parse': PATTERN_ENGINE,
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

/** The files, type-checked once (the two scans below share it). */
const TYPED = new Map<string, ReturnType<typeof typecheck>>()
function typecheck(files: string[], root: string) {
  const cfgPath = ts.findConfigFile(ROOT, ts.sys.fileExists, 'tsconfig.json')!
  const cfg = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfgPath, ts.sys.readFile).config,
    ts.sys,
    ROOT
  )
  const program = ts.createProgram(
    files.map((f) => join(root, f)),
    cfg.options
  )
  const checker = program.getTypeChecker()
  // an expression that IS a string, or that the checker cannot rule out as one
  const STRINGY =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.Any |
    ts.TypeFlags.Unknown |
    ts.TypeFlags.TypeParameter
  const maybeString = (e: ts.Expression): boolean => {
    const t = checker.getTypeAtLocation(e)
    return t.isUnion()
      ? t.types.some((u) => u.flags & STRINGY)
      : !!(t.flags & STRINGY)
  }
  return { program, checker, maybeString }
}
function typed(files: string[], root: string) {
  const key = root + '\n' + files.join('\n')
  if (!TYPED.has(key)) TYPED.set(key, typecheck(files, root))
  return TYPED.get(key)!
}

/**
 * Every call or `new` of something the HOST declares (the engine's library, the DOM, Node, a
 * dependency in node_modules), given at least one argument that may be a string. Not methods
 * of a local value: the callee is a global, or a property path from one (`JSON.parse`).
 * Returns the names found, and for each a count per `file › fn › name`.
 */
export function hostCalls(
  files: string[],
  root = ROOT
): { names: Record<string, number>; sites: Record<string, number> } {
  const { program, checker, maybeString } = typed(files, root)
  const hostDeclared = (sym: ts.Symbol | undefined): boolean => {
    if (!sym) return false
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    const decls = sym.declarations ?? []
    return (
      decls.length > 0 &&
      decls.every((d) => {
        const sf = d.getSourceFile()
        return (
          program.isSourceFileDefaultLibrary(sf) ||
          sf.fileName.includes('/node_modules/')
        )
      })
    )
  }
  const rootOf = (e: ts.Expression): ts.Expression => {
    while (ts.isPropertyAccessExpression(e)) e = e.expression
    return e
  }
  const names: Record<string, number> = {}
  const sites: Record<string, number> = {}
  for (const f of files) {
    const sf = program.getSourceFile(join(root, f))!
    const visit = (n: ts.Node) => {
      if (
        (ts.isCallExpression(n) || ts.isNewExpression(n)) &&
        n.arguments?.length
      ) {
        const callee = n.expression
        const base = rootOf(callee)
        if (
          ts.isIdentifier(base) &&
          (base.text === 'globalThis' ||
            hostDeclared(checker.getSymbolAtLocation(base))) &&
          (ts.isIdentifier(callee) ||
            (ts.isPropertyAccessExpression(callee) &&
              hostDeclared(checker.getSymbolAtLocation(callee.name)))) &&
          n.arguments.some((a) => ts.isSpreadElement(a) || maybeString(a))
        ) {
          const name =
            (ts.isNewExpression(n) ? 'new ' : '') +
            callee.getText(sf).replace(/\s+/g, '')
          names[name] = (names[name] ?? 0) + 1
          const key = `${f} › ${enclosingName(n)} › ${name}`
          sites[key] = (sites[key] ?? 0) + 1
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { names, sites }
}

/** Receivers with lists of their own: the first list here, and native-collections.test.ts. */
const LISTED_ELSEWHERE = new Set([
  'Array',
  'ReadonlyArray',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'WeakMap',
  'WeakSet',
])

/**
 * Every call of a METHOD of a local value whose type the host or a dependency declares, given
 * at least one argument that may be a string: `p.findAll(text)` on a tosijs-pattern Pattern,
 * `encoder.encode(s)`, `re.test(s)`. The third list reads globals and property paths from
 * them, so the call that hands a guest's text to tosijs-pattern was on no list (0.15).
 * Strings, arrays and the native collections are left to their own lists.
 * Returns `Receiver.method` → count, and each site as `file:line`.
 */
export function hostMethodCalls(
  files: string[],
  root = ROOT
): { kinds: Record<string, number>; sites: Record<string, string[]> } {
  const { program, checker, maybeString } = typed(files, root)
  const hostDeclared = (sym: ts.Symbol | undefined): boolean => {
    if (!sym) return false
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    const decls = sym.declarations ?? []
    return (
      decls.length > 0 &&
      decls.every((d) => {
        const sf = d.getSourceFile()
        return (
          program.isSourceFileDefaultLibrary(sf) ||
          sf.fileName.includes('/node_modules/')
        )
      })
    )
  }
  const rootOf = (e: ts.Expression): ts.Expression => {
    while (ts.isPropertyAccessExpression(e)) e = e.expression
    return e
  }
  /** The receiver's type by name, or null where another list has it. */
  const receiverName = (e: ts.Expression): string | null => {
    const t = checker.getNonNullableType(checker.getTypeAtLocation(e))
    const parts = t.isUnion() ? t.types : [t]
    if (parts.every((u) => u.flags & ts.TypeFlags.StringLike)) return null
    if (parts.every((u) => checker.isArrayType(u) || checker.isTupleType(u)))
      return null
    const names = [
      ...new Set(
        parts.map(
          (u) =>
            u.aliasSymbol?.name ?? u.symbol?.name ?? checker.typeToString(u)
        )
      ),
    ]
    if (names.every((n) => LISTED_ELSEWHERE.has(n))) return null
    // a module's namespace has no name of its own: use the one the code gives it (`path`, `fs`)
    return names.some((n) => n.startsWith('__'))
      ? e.getText().replace(/\s+/g, '')
      : names.join('|')
  }
  const kinds: Record<string, number> = {}
  const sites: Record<string, string[]> = {}
  for (const f of files) {
    const sf = program.getSourceFile(join(root, f))!
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        n.arguments.length &&
        (ts.isPropertyAccessExpression(n.expression) ||
          ts.isPropertyAccessChain(n.expression))
      ) {
        const callee = n.expression
        const base = rootOf(callee)
        const fromGlobal =
          ts.isIdentifier(base) &&
          (base.text === 'globalThis' ||
            hostDeclared(checker.getSymbolAtLocation(base)))
        if (
          !fromGlobal &&
          hostDeclared(checker.getSymbolAtLocation(callee.name)) &&
          n.arguments.some((a) => ts.isSpreadElement(a) || maybeString(a))
        ) {
          const receiver = receiverName(callee.expression)
          if (receiver !== null) {
            const kind = `${receiver}.${callee.name.text}`
            kinds[kind] = (kinds[kind] ?? 0) + 1
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart())
            ;(sites[kind] ??= []).push(`${f}:${line + 1}`)
          }
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { kinds, sites }
}

/** Every such call in `files`, as `file › fn › method › receiver` → count. */
export function scan(files: string[], root = ROOT): Record<string, number> {
  const { program, maybeString } = typed(files, root)
  const out: Record<string, number> = {}
  for (const f of files) {
    const sf = program.getSourceFile(join(root, f))!
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        (ts.isPropertyAccessExpression(n.expression) ||
          ts.isPropertyAccessChain(n.expression)) &&
        SCANS.has(n.expression.name.text) &&
        maybeString(n.expression.expression)
      ) {
        const receiver = n.expression.expression
          .getText(sf)
          .replace(/\s+/g, ' ')
          .slice(0, 60)
        const key = `${f} › ${enclosingName(n)} › ${
          n.expression.name.text
        } › ${receiver}`
        out[key] = (out[key] ?? 0) + 1
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** Every regex literal in `files`, as `file › fn › /source/flags` → count. */
function regexLiterals(files: string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const f of files) {
    const sf = ts.createSourceFile(
      f,
      readFileSync(join(ROOT, f), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const visit = (n: ts.Node) => {
      if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
        const key = `${f} › ${enclosingName(n)} › ${n.getText(sf)}`
        out[key] = (out[key] ?? 0) + 1
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** The pattern a listed literal is, rebuilt, to be timed. (Test-only: the text is ours.) */
function regexOf(key: string): RegExp {
  const literal = key.slice(key.indexOf(' › /') + 3)
  const close = literal.lastIndexOf('/')
  return new RegExp(literal.slice(1, close), literal.slice(close + 1))
}

/**
 * Inputs that make a careless pattern slow: a long run of one character the pattern mentions,
 * alone, then followed by, and then preceded by, a character it does not expect.
 */
function hostileInputs(re: RegExp, n: number): string[] {
  const mentioned = new Set<string>(['a', '1', '.', ' ', ':', '{', '\u0301'])
  const source = re.source
    .replace(/\\d/g, '1')
    .replace(/\\w/g, 'a')
    .replace(/\\s/g, ' ')
    .replace(/\\(.)/g, '$1')
  for (const c of source) if (mentioned.size < 24) mentioned.add(c)
  const out: string[] = []
  for (const c of mentioned) {
    const run = c.repeat(n)
    out.push(run, run + '\u0000', '\u0000' + run, `{{${run}`, `${run}:1.2.3.x`)
  }
  return out
}

describe('no engine string scan takes a guest string without a bound', () => {
  const found = scan(FILES)

  it('the scan sees the sites (apparatus)', () => {
    expect(FILES).toContain('src/vm/string-methods.ts')
    expect(FILES).toContain('src/batteries/store.ts')
    // the three the VM is built on: the bounded native search, and the two bounded natives
    const inStringMethods = Object.keys(found).filter((k) =>
      k.startsWith('src/vm/string-methods.ts')
    )
    expect(inStringMethods.some((k) => k.includes('› indexOf ›'))).toBe(true)
    expect(inStringMethods.some((k) => k.includes('› normalize ›'))).toBe(true)
    expect(inStringMethods.some((k) => k.includes('› localeCompare ›'))).toBe(
      true
    )
    expect(Object.keys(found).length).toBeGreaterThan(20)
  })

  it('all four lists read the regex engine where it lives now (apparatus)', () => {
    for (const file of ENGINE_FILES) expect(FILES).toContain(file)
    // one site of each list, by name: a scan, a regex literal, a host function, a host method
    expect(
      found['src/lang/regex-string-methods.ts › close › indexOf › repl']
    ).toBe(1)
    expect(
      regexLiterals(FILES)['src/lang/regex.ts › compileRegex › /^[gimsuy]*$/']
    ).toBe(1)
    expect(
      hostCalls(FILES).sites['src/lang/regex.ts › charEscape › parseInt']
    ).toBe(4)
    expect(
      hostMethodCalls(FILES).sites['RegExp.exec'].some((at) =>
        at.startsWith('src/lang/regex.ts:')
      )
    ).toBe(true)
  })

  it('it tells a string from an array (apparatus)', () => {
    // a scratch file OUTSIDE the repo, checked the same way: string receivers, arrays, an any
    const dir = mkdtempSync(join(tmpdir(), 'string-natives-'))
    try {
      writeFileSync(
        join(dir, 'probe.ts'),
        `export const a = (s: string, xs: number[], u: any, t: 'x' | 'y') =>\n  [s.indexOf('q'), xs.indexOf(1), u.includes('q'), t.localeCompare('z'), xs.includes(2), s.startsWith('q')]\n`
      )
      const got = Object.entries(scan(['probe.ts'], dir))
      expect(
        got
          .map(([k, n]) => `${k.split(' › ').slice(2).join(' › ')} ${n}`)
          .sort()
      ).toEqual(['includes › u 1', 'indexOf › s 1', 'localeCompare › t 1'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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

  it('every reason is a reason', () => {
    for (const [k, { why }] of Object.entries({ ...ALLOWED, ...REGEXES }))
      expect([k, why.length > 25]).toEqual([k, true])
    expect([HOST.length, SHORT_LITERAL.length].every((n) => n > 25)).toBe(true)
  })
})

describe('every regex literal in the VM is linear on what it is given', () => {
  const found = regexLiterals(FILES)

  it('the scan sees them (apparatus)', () => {
    expect(Object.keys(found).length).toBeGreaterThan(20)
    expect(Object.keys(found).some((k) => k.includes('NONSTARTER_RUN'))).toBe(
      true
    )
  })

  it('every literal is listed, at its count', () => {
    const unlisted = Object.entries(found)
      .filter(([k, n]) => REGEXES[k]?.n !== n)
      .map(([k, n]) => `${k} (${n})`)
    expect(unlisted).toEqual([])
  })

  it('no stale entry', () => {
    expect(Object.keys(REGEXES).filter((k) => !(k in found))).toEqual([])
  })

  // The reasons are argument; this is measurement. A pattern that backtracks takes 16 times as
  // long on four times the input, and at these sizes that is seconds against microseconds.
  const [SMALL, LARGE] = [20_000, 80_000]
  const timeOf = (re: RegExp, n: number) => {
    let worst = 0
    for (const input of hostileInputs(re, n)) {
      const t = performance.now()
      re.lastIndex = 0
      re.test(input)
      input.replace(re, '')
      worst = Math.max(worst, performance.now() - t)
    }
    return worst
  }

  it('the probe catches the pattern that was there (apparatus)', () => {
    // at a quarter of the sizes below: it is the slow one, and the test should not be
    const was = /\.+$/
    const [small, large] = [timeOf(was, 5_000), timeOf(was, 20_000)]
    expect(large).toBeGreaterThan(small * 8)
    expect(large).toBeGreaterThan(50)
  }, 60_000)

  it('none slows faster than its input', () => {
    const slow: string[] = []
    for (const key of Object.keys(found)) {
      const re = regexOf(key)
      const small = timeOf(re, SMALL)
      const large = timeOf(re, LARGE)
      // four times the input: linear is about 4, a backtracking pattern 16 or more
      if (large > 50 && large > small * 8)
        slow.push(`${key}: ${small.toFixed(1)} ms -> ${large.toFixed(1)} ms`)
    }
    expect(slow).toEqual([])
  }, 120_000)
})

describe('no host function is handed a guest string without a bound', () => {
  const found = hostCalls(FILES)

  it('the scan sees the calls (apparatus)', () => {
    // the parse every httpFetch makes, and the guest's own JSON.parse
    expect(found.sites['src/vm/runtime.ts › admitFetchUrl › new URL']).toBe(1)
    expect(found.sites['src/vm/runtime.ts › value › JSON.parse']).toBe(1)
    expect(Object.keys(found.names).length).toBeGreaterThan(30)
  })

  it('it tells a host function from a local one, and a string from a number (apparatus)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-calls-'))
    try {
      writeFileSync(
        join(dir, 'probe.ts'),
        [
          'const mine = (s: string) => s',
          'export const a = (s: string, n: number, u: any) => [',
          '  new URL(s), new URL(u, "http://x/"), JSON.parse(s), parseFloat(s), encodeURIComponent(u),',
          '  Math.max(n, 2), mine(s), s.trim(), new Date(n), new Date(s), globalThis.decodeURI(s),',
          ']',
        ].join('\n')
      )
      const got = hostCalls(['probe.ts'], dir).names
      expect(got).toEqual({
        'new URL': 2,
        'JSON.parse': 1,
        parseFloat: 1,
        encodeURIComponent: 1,
        'new Date': 1,
        'globalThis.decodeURI': 1,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('every name is classified', () => {
    expect(
      Object.keys(found.names).filter((name) => !(name in HOST_NAMES))
    ).toEqual([])
    expect(
      Object.keys(HOST_NAMES).filter((name) => !(name in found.names))
    ).toEqual([])
  })

  it('every call of a name that reads text is listed, at its count', () => {
    const bySite = Object.entries(found.sites).filter(
      ([k]) => HOST_NAMES[k.split(' › ')[2]] === BY_SITE
    )
    expect(bySite.length).toBeGreaterThan(30)
    expect(
      bySite
        .filter(([k, n]) => HOST_SITES[k]?.n !== n)
        .map(([k, n]) => `${k} (${n})`)
    ).toEqual([])
    expect(
      Object.keys(HOST_SITES).filter((k) => !bySite.some(([s]) => s === k))
    ).toEqual([])
  })

  it('every reason is a reason', () => {
    for (const [k, why] of [
      ...Object.entries(HOST_NAMES),
      ...Object.entries(HOST_SITES).map(([k, v]) => [k, v.why] as const),
    ])
      expect([k, why === BY_SITE || why.length > 25]).toEqual([k, true])
  })

  it('every URL admission in the VM and the batteries is metered', () => {
    // admitFetchUrl charges each parse through its fifth argument, or (the form an atom calls,
    // 0.15) reads the meter from the run context it is handed; a call with neither parses free.
    // The context form is recognized by the TYPE of its second argument: an `any` is not one.
    const { program, checker } = typed(FILES, ROOT)
    const unmetered: string[] = []
    let byMeter = 0
    let byContext = 0
    for (const f of FILES) {
      const sf = program.getSourceFile(join(ROOT, f))!
      const visit = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === 'admitFetchUrl'
        ) {
          const second = n.arguments[1]
          if (n.arguments.length >= 5) byMeter++
          else if (
            second !== undefined &&
            checker.typeToString(checker.getTypeAtLocation(second)) ===
              'RuntimeContext'
          )
            byContext++
          else unmetered.push(`${f} › ${enclosingName(n)}`)
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    // the VM's own httpFetch passes its meter; the battery atoms pass the run context
    expect(byMeter).toBeGreaterThanOrEqual(1)
    expect(byContext).toBeGreaterThanOrEqual(1)
    expect(unmetered).toEqual([])
  })

  it('apparatus: a URL admission with no meter and no run context is found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tjs-admit-'))
    try {
      writeFileSync(
        join(dir, 'probe.ts'),
        `interface RuntimeContext { fuel: number }
declare function admitFetchUrl(url: string, policy: RuntimeContext | string[] | undefined, a?: unknown, b?: unknown, meter?: unknown): string
export function free(u: string) { return admitFetchUrl(u, ['a.test']) }
export function loose(u: string, ctx: any) { return admitFetchUrl(u, ctx, 'x') }
export function metered(u: string, m: () => void) { return admitFetchUrl(u, undefined, true, false, m) }
export function byContext(u: string, ctx: RuntimeContext) { return admitFetchUrl(u, ctx, 'x') }
`
      )
      const { program, checker } = typed(['probe.ts'], dir)
      const sf = program.getSourceFile(join(dir, 'probe.ts'))!
      const verdicts: Record<string, string> = {}
      const visit = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === 'admitFetchUrl'
        ) {
          const second = n.arguments[1]
          verdicts[enclosingName(n)] =
            n.arguments.length >= 5
              ? 'meter'
              : second !== undefined &&
                checker.typeToString(checker.getTypeAtLocation(second)) ===
                  'RuntimeContext'
              ? 'context'
              : 'unmetered'
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
      expect(verdicts).toEqual({
        free: 'unmetered',
        loose: 'unmetered',
        metered: 'meter',
        byContext: 'context',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- what the lists found

/** Runs `f` (awaited) and reports the longest string handed to the URL parser meanwhile. */
async function longestParsed<T>(
  f: () => T | Promise<T>
): Promise<{ result: T; longest: number }> {
  const Real = globalThis.URL
  let longest = 0
  globalThis.URL = new Proxy(Real, {
    construct(target, args) {
      longest = Math.max(longest, String(args[0]).length)
      return new (target as any)(...args)
    },
  })
  try {
    return { result: await f(), longest }
  } finally {
    globalThis.URL = Real
  }
}

describe('no method of a host value is handed a guest string without a bound', () => {
  // The third list reads globals and property paths from them. A method of a LOCAL value is
  // host code all the same: `p.findAll(text)` is where the Pattern battery hands a guest's
  // text to tosijs-pattern, and it was on no list (0.15).
  const found = hostMethodCalls(FILES)

  it('the scan sees the calls (apparatus)', () => {
    expect(found.kinds['Pattern.findAll']).toBe(1)
    expect(found.sites['Pattern.findAll'][0]).toMatch(
      /^src\/pattern\/index\.ts:\d+$/
    )
    expect(found.kinds['Function.apply']).toBe(2)
  })

  it('it tells a host value from ours, and leaves strings, arrays and collections to their lists (apparatus)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-methods-'))
    try {
      writeFileSync(
        join(dir, 'probe.ts'),
        [
          'class Mine { read(s: string) { return s } }',
          'export const a = (s: string, n: number, m: Map<string, number>, xs: string[]) => {',
          '  const enc = new TextEncoder(), mine = new Mine(), re = /x/, url = new URL("http://x/")',
          '  return [enc.encode(s), mine.read(s), re.test(s), url.searchParams.get(s),',
          '    s.indexOf(s), xs.includes(s), m.get(s), n.toFixed(2), JSON.parse(s)]',
          '}',
        ].join('\n')
      )
      expect(hostMethodCalls(['probe.ts'], dir).kinds).toEqual({
        'TextEncoder.encode': 1,
        'RegExp.test': 1,
        'URLSearchParams.get': 1,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('every kind is classified, and none is stale', () => {
    expect(
      Object.keys(found.kinds)
        .filter((kind) => !(kind in HOST_METHODS))
        .map((kind) => `${kind} (${found.sites[kind].join(', ')})`)
    ).toEqual([])
    expect(
      Object.keys(HOST_METHODS).filter((kind) => !(kind in found.kinds))
    ).toEqual([])
  })

  it('every reason is a reason', () => {
    for (const [kind, why] of Object.entries(HOST_METHODS))
      expect([kind, why.length > 30]).toEqual([kind, true])
  })
})

describe('what the list found: a URL whose hostname is a run of dots', () => {
  const dotted = (n: number) => `http://a${'.'.repeat(n)}b/`

  it('the check is one pass over the hostname', () => {
    // 2.3 s at 80,000 dots before the pattern went; the limit now ends it far sooner
    const url = dotted(URL_MAX - 10)
    expect(url.length).toBe(URL_MAX)
    const t = performance.now()
    expect(isBlockedUrl(url)).toBe(false)
    expect(performance.now() - t).toBeLessThan(50)
  })

  it('and it still strips them: a trailing dot is the same host', () => {
    for (const [url, blocked] of [
      ['http://localhost/', true],
      ['http://localhost./', true],
      ['http://localhost.../', true],
      ['http://metadata.google.internal./', true],
      ['http://127.0.0.1./', true],
      ['http://example.com./', false],
      ['http://example.com/', false],
      ['http://a.b..c./', false],
    ] as const)
      expect([url, isBlockedUrl(url)]).toEqual([url, blocked])
  })
})

const ch = (...codes: number[]) => String.fromCodePoint(...codes)
/** A hostname of `n` UTF-16 units that the URL parser is slow on. */
const HOSTILE_HOSTS: Record<string, (n: number) => string> = {
  // re-review R2-B2: 3.4 s at 80,000 on Node for 54 fuel
  'combining marks out of order': (n) =>
    'a' + ch(0x301).repeat(n >> 1) + ch(0x316).repeat(n >> 1),
  // 450 ms at 20,000 on Node; the worst there at the limit
  'distinct CJK characters': (n) => {
    let s = 'a'
    for (let i = 0; i < n; i++) s += String.fromCharCode(0x4e00 + (i % 20000))
    return s
  },
  // the worst on Bun at the limit
  'Tibetan vowel signs after accents': (n) =>
    'a' + ch(0x301).repeat(n >> 1) + ch(0xf81).repeat(n >> 1),
  'a run of dots': (n) => 'a' + '.'.repeat(n) + 'b',
  'marks joined by Hangul jamo': (n) =>
    'a' + (ch(0x301) + ch(0x1161) + ch(0x316) + ch(0x11a8)).repeat(n >> 2),
}
const urlOf = (host: string) => `http://${host}.com/`
/** The hostile host that makes a URL of exactly `total` characters (the path pads it). */
const urlOfLength = (make: (n: number) => string, total: number) => {
  let n = total
  let url = urlOf(make(n))
  while (url.length > total) url = urlOf(make(--n))
  return url + 'x'.repeat(total - url.length)
}

describe('the URL limit', () => {
  it(`a URL of ${URL_MAX} characters is parsed, and one more is refused before the parser`, async () => {
    const ast = transpile(
      `function f({ url }) { const r = httpFetch({ url }); return { r } }`
    ).ast
    const run = (url: string) =>
      new AgentVM({}, { coreAtoms: 'all' }).run(ast, { url })
    const at = 'https://example.com/' + 'p'.repeat(URL_MAX - 20)
    expect(at.length).toBe(URL_MAX)
    const taken = await longestParsed(() => run(at))
    expect(taken.result.error?.message).toContain(
      'no allowedFetchDomains configured'
    )
    expect(taken.longest).toBe(URL_MAX)
    const over = await longestParsed(() => run(at + 'p'))
    expect(over.result.error?.message).toBe(
      `Blocked URL: a URL may be at most ${URL_MAX} characters (got ${
        URL_MAX + 1
      }); send large data in the request body`
    )
    expect(over.longest).toBe(0)
  })

  it('the exported check refuses an overlong URL without parsing it', async () => {
    const seen = await longestParsed(() =>
      isBlockedUrl('https://example.com/' + 'p'.repeat(URL_MAX))
    )
    expect([seen.result, seen.longest]).toEqual([true, 0])
  })

  it('the limits are the ones the docs and the changelog name', () => {
    expect([URL_MAX, DATE_TEXT_MAX]).toEqual([2048, 256])
  })

  it('a URL is charged the square of its length', () => {
    expect(urlParseSteps(100) * FUEL_PER_METER_STEP).toBeLessThan(0.5)
    expect(urlParseSteps(URL_MAX) / urlParseSteps(URL_MAX / 2)).toBeGreaterThan(
      3.9
    )
  })

  it('a date is given to the engine only if it is short', async () => {
    const ast = transpile(
      `function f({ s }) { return { t: Date.parse(s).timestamp } }`
    ).ast
    const run = async (s: string) => {
      const r = await new AgentVM().run(ast, { s })
      return r.error ? r.error.message.slice(0, 12) : r.result?.t
    }
    const iso = '2024-01-02T03:04:05.000Z'
    expect(await run(iso)).toBe(Date.parse(iso))
    // past the limit the engine's parser is never asked: the text is simply not a date
    const Real = globalThis.Date
    let longest = 0
    globalThis.Date = new Proxy(Real, {
      construct(target, args) {
        if (typeof args[0] === 'string')
          longest = Math.max(longest, args[0].length)
        return new (target as any)(...args)
      },
    })
    try {
      expect(await run(iso)).toBe(Real.parse(iso))
      expect(longest).toBe(iso.length)
      longest = 0
      expect(await run(iso + ' '.repeat(DATE_TEXT_MAX))).toBe('Invalid date')
      expect(longest).toBe(0)
    } finally {
      globalThis.Date = Real
    }
  })
})

describe("what the sweep found: the hash atom's algorithm", () => {
  const ast = transpile(`function f({ value, algorithm }) {
  let out = 'none'
  try { out = hash({ value, algorithm }) } catch (e) { out = 'refused' }
  return { out }
}`).ast
  const run = async (algorithm: string) =>
    (await new AgentVM().run(ast, { value: 'x', algorithm })).result?.out

  it('a name is one of four, in any case, and the default is SHA-256', async () => {
    const sha256 = await run('SHA-256')
    expect(sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(await run('sha-256')).toBe(sha256)
    expect(await run('')).toBe(sha256)
    expect(await run('SHA-1')).toMatch(/^[0-9a-f]{40}$/)
    expect(await run('SHA-384')).toMatch(/^[0-9a-f]{96}$/)
    expect(await run('sha-512')).toMatch(/^[0-9a-f]{128}$/)
    for (const not of ['MD5', 'SHA-257', 'sha256', '__proto__', 'constructor'])
      expect([not, await run(not)]).toEqual([not, 'refused'])
    // Four more names are passed on for a host that has them (Bun does, Node does not): what
    // the guest gets is what that host gave before, a digest or the host's own refusal.
    for (const [name, hex] of [
      ['SHA-224', 56],
      ['sha3-256', 64],
      ['SHA3-384', 96],
      ['SHA3-512', 128],
    ] as const) {
      expect(hashAlgorithm(name)).toBe(name.toUpperCase())
      const got = await run(name)
      expect([name, got === 'refused' || got.length === hex]).toEqual([
        name,
        true,
      ])
    }
    for (const inherited of ['toString', 'valueOf', 'hasOwn'])
      expect(() => hashAlgorithm(inherited)).toThrow('must be one of SHA-1')
  })

  it('text that is not a name is refused without the host seeing it', async () => {
    // a million lone surrogates took 10 ms a call on Node, for 1.8 fuel, in a loop
    const hostile = String.fromCharCode(0xd800).repeat(1_000_000)
    await run('warm')
    let best = Infinity
    for (let i = 0; i < 3; i++) {
      const t = performance.now()
      expect(() => hashAlgorithm(hostile)).toThrow('must be one of SHA-1')
      best = Math.min(best, performance.now() - t)
    }
    expect(best).toBeLessThan(1)
    expect(await run(hostile)).toBe('refused')
  })
})

describe('what the sweep found: JSON.parse ran a callback for every value', () => {
  // The callback refused an own `__proto__` key. The text is parsed plain now, and the value
  // is walked for that key only when the text can spell it.
  const ast = transpile(`function f({ text }) {
  let out = 'none'
  try { out = JSON.parse(text) } catch (e) { out = 'refused' }
  return { out }
}`).ast
  const BS = String.fromCharCode(92)
  const U = BS + 'u005f' // an underscore, written as an escape
  const run = async (text: string) => {
    const Real = JSON.parse
    let withCallback = 0
    let plain = 0
    JSON.parse = function (this: unknown, ...args: any[]) {
      if (args[0] === text) {
        if (args.length > 1) withCallback++
        else plain++
      }
      return Real.apply(this, args as [string])
    } as typeof JSON.parse
    try {
      const r = await new AgentVM().run(ast, { text })
      return { out: r.result?.out, withCallback, plain }
    } finally {
      JSON.parse = Real
    }
  }

  it('text that cannot spell the key is parsed plain, with the same answer', async () => {
    for (const text of [
      '{"a":[1,2,{"b":null}],"c":"x","d":1.5e3,"e":true}',
      '[0,0,0,0]',
      '"a string"',
      '{"__proto_":1,"_proto__":2,"proto":3}',
      '["__pro","to__"]',
    ])
      expect([text, await run(text)]).toEqual([
        text,
        { out: JSON.parse(text), withCallback: 0, plain: 1 },
      ])
  })

  it('the key is refused however it is spelled, at any depth', async () => {
    for (const text of [
      '{"__proto__":{"polluted":1}}',
      '{"a":[{"__proto__":1}]}',
      `{"${U}_proto__":{"polluted":1}}`,
      `{"a":{"_${U}proto_${U}":1}}`,
      `{"${BS}u005F${BS}u005Fproto${BS}u005f${BS}u005f":1}`,
    ]) {
      // apparatus: the text really does hold that key
      expect(Object.keys(JSON.parse(text)).concat(text).join(' ')).toContain(
        'proto'
      )
      const got = await run(text)
      expect([text, got.out, got.withCallback]).toEqual([text, 'refused', 0])
    }
    expect(({} as any).polluted).toBeUndefined()
  })

  it('text that could spell it and does not is checked, and answers the same', async () => {
    for (const text of [
      '{"a":"__proto__"}',
      `{"a":"caf${BS}u00e9"}`,
      `["${BS}u0041"]`,
    ])
      expect([text, await run(text)]).toEqual([
        text,
        { out: JSON.parse(text), withCallback: 0, plain: 1 },
      ])
  })
})

// A guest's httpFetch K times, each refused: the URL is parsed (and paid for) every time.
const fetchProgram = (k: number) => `function f({ url }) {
  let refused = 0
  let j = 0
  while (j < ${k}) {
    try { const r = httpFetch({ url }) } catch (e) { refused = refused + 1 }
    j = j + 1
  }
  return { refused }
}`
const CEILING_US = 100
const [K1, K2] = [5, 45]
const FETCH_RUN = { fuel: 1e9, timeoutMs: 120_000 }

/** The quickest of three runs: one garbage collection or a busy machine is not the price. */
async function quickest<T extends { ms: number }>(
  run: () => Promise<T>
): Promise<T> {
  let best = await run()
  for (let i = 0; i < 2; i++) {
    const r = await run()
    if (r.ms < best.ms) best = r
  }
  return best
}

function judgeFetch(name: string, r1: any, r2: any) {
  expect([name, r1.error, r2.error]).toEqual([name, undefined, undefined])
  const usPerFuel = ((r2.ms - r1.ms) * 1000) / (r2.fuel - r1.fuel)
  expect({
    name,
    usPerFuel,
    ok: withinPace(usPerFuel, CEILING_US),
  }).toMatchObject({
    ok: true,
  })
}

describe('what the list found: a URL whose hostname the PARSER is slow on (Bun)', () => {
  for (const [name, make] of Object.entries(HOSTILE_HOSTS)) {
    it(`${name}: far over the limit, refused at once with nothing configured`, async () => {
      const ast = transpile(fetchProgram(1)).ast
      const url = urlOf(make(80_000))
      await new AgentVM({}, { coreAtoms: 'all' }).run(ast, { url: 'http://w/' })
      const t = performance.now()
      const seen = await longestParsed(() =>
        // default fuel, and the timeout the review used
        new AgentVM({}, { coreAtoms: 'all' }).run(
          ast,
          { url },
          { timeoutMs: 100 }
        )
      )
      const r = seen.result
      const ms = performance.now() - t
      expect([r.error?.message, r.result]).toEqual([undefined, { refused: 1 }])
      expect(seen.longest).toBe(0)
      expect({ name, ms, prompt: ms < 250 }).toMatchObject({ prompt: true })
    })

    for (const [where, capabilities] of [
      ['with nothing configured', {}],
      ['with a host fetch', { fetch: async () => ({ ok: true }) }],
    ] as const)
      it(`${name}: at the limit, paid for at the pace of fuel, ${where}${PACE_TAG}`, async () => {
        const url = urlOfLength(make, URL_MAX)
        expect(url.length).toBe(URL_MAX)
        const run = async (k: number) => {
          const ast = transpile(fetchProgram(k)).ast
          const t = performance.now()
          const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
            ast,
            { url },
            { ...FETCH_RUN, capabilities }
          )
          return {
            ms: performance.now() - t,
            fuel: r.fuelUsed,
            error: r.error?.message,
          }
        }
        await run(K1) // warm
        judgeFetch(
          name,
          await quickest(() => run(K1)),
          await quickest(() => run(K2))
        )
        // seven runs of it: 3.8 s of the default 5 on GitHub's runner
      }, 60_000)
  }
})

describe('a URL that is not absolute is parsed three times, and pays three times', () => {
  // With a host fetch a relative URL is allowed, if it names no host. Finding that out resolves
  // it against two bases: `//host/x` puts a hostile hostname through the parser twice more.
  const host = HOSTILE_HOSTS['Tibetan vowel signs after accents'](URL_MAX - 8)
  const url = '//' + host + '/' + 'x'.repeat(URL_MAX - host.length - 3)
  const run = async (k: number) => {
    const ast = transpile(fetchProgram(k)).ast
    const t = performance.now()
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast,
      { url },
      { ...FETCH_RUN, capabilities: { fetch: async () => ({ ok: true }) } }
    )
    return {
      ms: performance.now() - t,
      fuel: r.fuelUsed,
      error: r.error?.message,
      result: r.result,
    }
  }

  it(`refused, at the pace of fuel, each parse charged${PACE_TAG}`, async () => {
    expect(url.length).toBe(URL_MAX)
    await run(K1)
    const [r1, r2] = [
      await quickest(() => run(K1)),
      await quickest(() => run(K2)),
    ]
    expect(r2.result).toEqual({ refused: K2 })
    judgeFetch('network-path reference', r1, r2)
    const fuelPerCall = (r2.fuel - r1.fuel) / (K2 - K1)
    const oneParse = urlParseSteps(URL_MAX) * FUEL_PER_METER_STEP
    expect({ fuelPerCall, paid: fuelPerCall >= 3 * oneParse }).toMatchObject({
      paid: true,
    })
  })
})

describe('what the list found: a URL whose hostname the PARSER is slow on (Node, against dist/)', () => {
  const dist = join(ROOT, 'dist', 'tjs-vm-ast.js')
  const lang = join(ROOT, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  const cases = Object.fromEntries(
    Object.entries(HOSTILE_HOSTS).map(([name, make]) => [
      name,
      { over: urlOf(make(80_000)), at: urlOfLength(make, URL_MAX) },
    ])
  )
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const cases = ${JSON.stringify(cases)}
      const program = ${JSON.stringify([
        fetchProgram(1),
        fetchProgram(K1),
        fetchProgram(K2),
      ])}
      const vm = () => new AgentVM({}, { coreAtoms: 'all' })
      const quickest = async (run) => { let b = await run(); for (let i = 0; i < 2; i++) { const r = await run(); if (r.ms < b.ms) b = r } return b }
      const out = {}
      for (const [name, c] of Object.entries(cases)) {
        const timed = async (src, url, opts) => {
          const ast = transpile(src).ast
          const t = performance.now()
          const r = await vm().run(ast, { url }, opts)
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message, result: r.result }
        }
        await timed(program[0], 'http://w/', {})
        const over = await timed(program[0], c.over, { timeoutMs: 100 })
        await timed(program[1], c.at, ${JSON.stringify(FETCH_RUN)})
        out[name] = {
          over,
          r1: await quickest(() => timed(program[1], c.at, ${JSON.stringify(
            FETCH_RUN
          )})),
          r2: await quickest(() => timed(program[2], c.at, ${JSON.stringify(
            FETCH_RUN
          )})),
        }
      }
      console.log(JSON.stringify(out))
    `
    // The script goes in on stdin: Linux refuses a single argument over 128 KB (E2BIG), which
    // macOS does not, so with `-e` these rows never started on a Linux machine.
    const proc = Bun.spawn(['node', '--input-type=module', '-'], {
      stdin: new Blob([script]),
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    if (line.startsWith('{')) results = JSON.parse(line)
    else failure = err.slice(0, 800)
  }, 180_000)
  for (const name of Object.keys(HOSTILE_HOSTS))
    it(`${name}${PACE_TAG}`, () => {
      if (!existsSync(dist)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      const { over, r1, r2 } = results[name]
      expect([over.error, over.result]).toEqual([undefined, { refused: 1 }])
      expect({ name, ms: over.ms, prompt: over.ms < 250 }).toMatchObject({
        prompt: true,
      })
      judgeFetch(name, r1, r2)
    })
})
