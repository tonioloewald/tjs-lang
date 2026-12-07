/**
 * `tjs-lang/css` — CSS validation built from verified-safe predicates.
 *
 * The "computational half" of a CSS schema: precise, total validators for the
 * open value grammars TS/JSON-Schema cave to `string` on (colors here in
 * phase 1; lengths, shorthands and the recursive style-object structure land in
 * later phases — see TODO.md #4). Every validator is compiled from a
 * predicate-safe source cluster (`./predicates`), so it is pure, synchronous,
 * fuel-bounded, and ReDoS-clean — safe to run on untrusted input.
 *
 * Autocomplete rides the same source: `suggestColor()` mines the named-color set
 * and the open functional stubs (`var(--`, `color-mix(`, …), validating mined
 * values through the compiled predicate so completions are guaranteed valid.
 */
import { brandPredicate } from '../types/predicate-brand'
import {
  compilePredicate as compileVerified,
  verifyPredicate,
  suggest,
  PredicateFuelExhausted,
  type PredicateVerifyResult,
  type Suggestion,
} from '../lang/predicate'

/**
 * Compile a cluster whose every entry is TOTAL: a value too large to judge within the
 * predicate's fuel is not a valid CSS value, so it answers `false` instead of throwing
 * `PredicateFuelExhausted` (0.14.4 security review L10: a megabyte of animation layers threw,
 * against "safe to run on untrusted input"). Any other error still propagates.
 */
function compilePredicate(
  source: string,
  entries: string[]
): Record<string, (v: unknown) => boolean> {
  const compiled = compileVerified(source, entries) as Record<
    string,
    (v: unknown) => boolean
  >
  const total: Record<string, (v: unknown) => boolean> = {}
  for (const name of entries) {
    const fn = compiled[name]
    // every argument passes through (`isStyleValueFor` takes two)
    total[name] = (...args: unknown[]) => {
      try {
        return (fn as (...a: unknown[]) => boolean)(...args)
      } catch (e) {
        // by name too: the class can be another bundle's copy of it
        if (
          e instanceof PredicateFuelExhausted ||
          (e as Error)?.name === 'PredicateFuelExhausted'
        )
          return false
        throw e
      }
    }
  }
  return total
}
import { CSS_COLOR_SOURCE, CSS_COLOR_ENTRIES } from './predicates'
import { CSS_DIMENSION_SOURCE, CSS_DIMENSION_ENTRIES } from './dimensions'
import { CSS_STYLE_SOURCE, CSS_STYLE_ENTRIES } from './style'
import { CSS_SHORTHAND_SOURCE, CSS_SHORTHAND_ENTRIES } from './shorthands'

export {
  CSS_COLOR_SOURCE,
  CSS_COLOR_ENTRIES,
  CSS_NAMED_COLORS,
} from './predicates'
export {
  CSS_DIMENSION_SOURCE,
  CSS_DIMENSION_ENTRIES,
  CSS_LENGTH_UNITS,
  CSS_GLOBAL_KEYWORDS,
} from './dimensions'
export {
  CSS_PROPERTY_NAMES,
  CSS_PROPERTY_NAMES_PROVENANCE,
} from './property-names'
export {
  CSS_STYLE_SOURCE,
  CSS_STYLE_ENTRIES,
  cssStyleSchema,
  cssColorSchema,
  cssDimensionSchema,
} from './style'
export {
  CSS_SHORTHAND_SOURCE,
  CSS_SHORTHAND_ENTRIES,
  cssAnimationSchema,
  cssTransitionSchema,
} from './shorthands'

/** Every predicate-source cluster the library ships, keyed for verify/drift. */
const CSS_SOURCES: Record<string, string> = {
  color: CSS_COLOR_SOURCE,
  dimension: CSS_DIMENSION_SOURCE,
  style: CSS_STYLE_SOURCE,
  shorthand: CSS_SHORTHAND_SOURCE,
}

type ColorValidators = Record<
  (typeof CSS_COLOR_ENTRIES)[number],
  (v: unknown) => boolean
>
type DimensionValidators = Record<
  (typeof CSS_DIMENSION_ENTRIES)[number],
  (v: unknown) => boolean
>

// Compiled once, on first use (verification + `new Function` are one-time).
let _color: ColorValidators | null = null
function colorValidators(): ColorValidators {
  if (!_color) {
    _color = compilePredicate(
      CSS_COLOR_SOURCE,
      CSS_COLOR_ENTRIES as unknown as string[]
    ) as ColorValidators
  }
  return _color
}

let _dimension: DimensionValidators | null = null
function dimensionValidators(): DimensionValidators {
  if (!_dimension) {
    _dimension = compilePredicate(
      CSS_DIMENSION_SOURCE,
      CSS_DIMENSION_ENTRIES as unknown as string[]
    ) as DimensionValidators
  }
  return _dimension
}

type StyleValidators = Record<
  (typeof CSS_STYLE_ENTRIES)[number],
  (v: unknown) => boolean
>
let _style: StyleValidators | null = null
function styleValidators(): StyleValidators {
  if (!_style) {
    _style = compilePredicate(
      CSS_STYLE_SOURCE,
      CSS_STYLE_ENTRIES as unknown as string[]
    ) as StyleValidators
  }
  return _style
}

type ShorthandValidators = Record<
  (typeof CSS_SHORTHAND_ENTRIES)[number],
  (v: unknown) => boolean
>
let _shorthand: ShorthandValidators | null = null
function shorthandValidators(): ShorthandValidators {
  if (!_shorthand) {
    _shorthand = compilePredicate(
      CSS_SHORTHAND_SOURCE,
      CSS_SHORTHAND_ENTRIES as unknown as string[]
    ) as ShorthandValidators
  }
  return _shorthand
}

/** Is `v` a valid CSS color (named, hex, rgb/hsl, modern fn, or `var(--…)`)? */
export const isColor = brandPredicate(
  (v: unknown): boolean => colorValidators().isColor(v),
  'isColor'
)
/** Like {@link isColor}, but tolerates a trailing `!important`. */
export const isColorValue = brandPredicate(
  (v: unknown): boolean => colorValidators().isColorValue(v),
  'isColorValue'
)
/** Is `v` a CSS named color (incl. `transparent`/`currentcolor`)? */
export const isNamedColor = brandPredicate(
  (v: unknown): boolean => colorValidators().isNamedColor(v),
  'isNamedColor'
)
/** Is `v` a CSS hex color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`)? */
export const isHexColor = brandPredicate(
  (v: unknown): boolean => colorValidators().isHexColor(v),
  'isHexColor'
)

// --- dimensions / numbers / keywords (phase 2) ------------------------------

/** Is `v` a CSS `<length>` (unit'd, unitless `0`, or `var()`/`calc()`)? */
export const isLength = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isLength(v),
  'isLength'
)
/** Is `v` a CSS `<percentage>` (`50%`)? */
export const isPercentage = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isPercentage(v),
  'isPercentage'
)
/** Is `v` a CSS `<number>` (numeric, or a numeric string)? */
export const isNumber = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isNumber(v),
  'isNumber'
)
/** Is `v` a CSS `<integer>`? */
export const isInteger = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isInteger(v),
  'isInteger'
)
/** Is `v` a CSS `<angle>` (`45deg`, `1turn`, `1.5rad`, `100grad`)? */
export const isAngle = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isAngle(v),
  'isAngle'
)
/** Is `v` a CSS `<time>` (`200ms`, `1s`)? */
export const isTime = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isTime(v),
  'isTime'
)
/** Is `v` any CSS dimension/number (length, %, angle, time, resolution, number)? */
export const isDimension = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isDimension(v),
  'isDimension'
)
/** Is `v` a CSS-wide keyword (`inherit`/`initial`/`unset`/`revert`/`revert-layer`)? */
export const isGlobalKeyword = brandPredicate(
  (v: unknown): boolean => dimensionValidators().isGlobalKeyword(v),
  'isGlobalKeyword'
)

// --- recursive style-object structure (phase 4) -----------------------------

/**
 * Is `v` a valid CSS **style object** — an open, recursive map of CSS properties
 * to values and selectors/at-rules to nested style objects? Validates the whole
 * structure (keys are properties or selectors; property values are style values,
 * selector values are nested rules), recursively and fuel-bounded. This is the
 * shape TS/JSON-Schema can't express.
 */
export const isStyleObject = brandPredicate(
  (v: unknown): boolean => styleValidators().isStyleObject(v),
  'isStyleObject'
)
/** Is `v` a valid leaf CSS value (a known color/dimension/keyword, else a non-empty string / finite number)? */
export const isStyleValue = brandPredicate(
  (v: unknown): boolean => styleValidators().isStyleValue(v),
  'isStyleValue'
)
/**
 * Property-AWARE leaf check: given the property name, tightens the closed value
 * grammars (color/animation/transition) so `isStyleValueFor('color', 'notacolor')`
 * is `false` while `isStyleValueFor('padding', 'anything')` stays permissive.
 * This is what makes {@link isStyleObject} catch real value errors.
 */
// NOT a `Predicate`: a BINARY relation (is `val` valid *for* `prop`), and the brand means
// "decides about one value". The rule and its rationale live with their enforcement, in
// `brandPredicate` (src/types/predicate-brand.ts) — this file used to be the only place the
// carve-out existed, which is precisely how `compilePredicate` came to brand relations anyway.
// Left unbranded by simply not calling `brandPredicate`; calling it would also decline.
export const isStyleValueFor = (prop: unknown, val: unknown): boolean =>
  (styleValidators().isStyleValueFor as (p: unknown, v: unknown) => boolean)(
    prop,
    val
  )
/**
 * Is `k` a CSS property name? Checked against a CLOSED set of real property names
 * ({@link CSS_PROPERTY_NAMES}, generated from the W3C property index plus mdn-data), so a
 * typo like `align-kontent` is `false` (GitHub #5). Accepts the two spellings a style object
 * uses — dashed (`align-content`) and the DOM's camelCase (`alignContent`, `cssFloat`) — plus
 * two open grammars: custom properties (`--anything`) and vendor prefixes (`-webkit-`, `-moz-`,
 * `-ms-`, `-o-` and an ident, or `WebkitX`/`webkitX`/`MozX`/`msX`/`MsX`/`OX`).
 * Matching is case-sensitive: CSS text is case-insensitive, so lower-case a name taken from a
 * stylesheet before asking.
 */
export const isCssProperty = brandPredicate(
  (k: unknown): boolean => styleValidators().isCssProperty(k),
  'isCssProperty'
)
/** Is `k` a selector or at-rule key (nests a rule) rather than a property? */
export const isSelectorOrAtRule = brandPredicate(
  (k: unknown): boolean => styleValidators().isSelectorOrAtRule(k),
  'isSelectorOrAtRule'
)

// --- order-flexible shorthands (phase 3) ------------------------------------

/** Is `v` a valid CSS `animation` shorthand (comma-separated, order-free tokens)? */
export const isAnimation = brandPredicate(
  (v: unknown): boolean => shorthandValidators().isAnimation(v),
  'isAnimation'
)
/** Is `v` a valid CSS `transition` shorthand (comma-separated layers)? */
export const isTransition = brandPredicate(
  (v: unknown): boolean => shorthandValidators().isTransition(v),
  'isTransition'
)
/** Is `v` a CSS `<easing-function>` (keyword, `cubic-bezier(…)`, `steps(…)`, `linear(…)`)? */
export const isTimingFunction = brandPredicate(
  (v: unknown): boolean => shorthandValidators().isTimingFunction(v),
  'isTimingFunction'
)

/**
 * Verify every CSS predicate-source cluster is predicate-safe (pure,
 * synchronous, ReDoS-clean). Returns the combined result (safe iff all clusters
 * are; diagnostics carry the cluster name). Always safe for the shipped source —
 * exposed so downstream tools (and the drift test) can assert it, and so a
 * consumer embedding a source in a `$predicate` schema can re-check before
 * trusting it.
 */
export function verifyCss(): PredicateVerifyResult {
  const predicates: string[] = []
  const diagnostics: PredicateVerifyResult['diagnostics'] = []
  for (const [name, source] of Object.entries(CSS_SOURCES)) {
    const r = verifyPredicate(source)
    predicates.push(...r.predicates)
    for (const d of r.diagnostics)
      diagnostics.push({ ...d, predicate: `${name}:${d.predicate}` })
  }
  return { safe: diagnostics.length === 0, predicates, diagnostics }
}

/**
 * Autocomplete candidates for a CSS color value. Returns concrete named colors
 * (validated through the compiled predicate) plus open-ended stubs mined from
 * the functional forms (`var(--`, `color-mix(`, `oklch(`, …). Prefix-filtered.
 */
export function suggestColor(prefix = '', limit = 50): Suggestion[] {
  return suggest(CSS_COLOR_SOURCE, {
    entry: 'isColor',
    prefix,
    limit,
  })
}

// Re-exported so a consumer of this subpath can write `isColor instanceof Predicate` without
// also importing `tjs-lang`. Fused through a global slot (predicate-brand.ts), so it is the
// SAME class the main entry exports — otherwise instanceof would be false across bundles,
// which is the defect this exists to avoid rather than create.
export { Predicate } from '../types/predicate-brand'
