/**
 * CSS style-object structure (phase 4) — the recursive, open shape TS structural
 * types and JSON Schema can't express, and the `$predicate` schemas that carry
 * it. This is the thesis deliverable: a JSON-Schema node whose *structural* part
 * (`type: 'object'`) a naive validator checks, and whose `$predicate` a
 * predicate-aware validator runs to validate the whole recursive CSS structure —
 * progressive enhancement, one serializable artifact.
 *
 * The combined source concatenates the color + dimension leaf clusters and adds
 * the structure predicates, so `isStyleValue`/`isStyleObject` compose the leaves
 * directly. `isStyleObject` is LAST — the entry the `$predicate` schema runs.
 *
 * Value precision is intentionally two-tier (as in the PoC): the *structure* is
 * validated strictly (keys must be CSS properties or selectors/at-rules; a
 * property maps to a value, a selector to a nested rule), while a generic leaf
 * value falls back to "non-empty string or finite number" so a valid-but-
 * unmodelled value (a shorthand, a not-yet-covered property) is never rejected.
 * Per-property precision comes from the specific value schemas (`cssColorSchema`
 * etc.) and, later, property-aware validation (phase 3 shorthands).
 */
import type { PredicateSchema } from '../lang/predicate-schema'
import { trustPredicate } from '../lang/predicate'
import { CSS_COLOR_SOURCE } from './predicates'
import { CSS_DIMENSION_SOURCE } from './dimensions'
import { CSS_SHORTHAND_FRAGMENT } from './shorthands'
import { CSS_PROPERTY_NAMES } from './property-names'

/** The recursive structure predicates, layered on the leaf clusters. */
const CSS_STRUCTURE_FRAGMENT = `
// Properties whose value grammar is CLOSED — a value that fails the leaf
// predicate is genuinely invalid, so it's safe to enforce (normalized:
// lower-cased, dashes stripped, so 'background-color' === 'backgroundColor').
var CSS_COLOR_PROPS = ['color','backgroundcolor','bordercolor','bordertopcolor','borderrightcolor','borderbottomcolor','borderleftcolor','outlinecolor','caretcolor','columnrulecolor','textdecorationcolor','accentcolor','fill','stroke','floodcolor','stopcolor','lightingcolor']

// The CLOSED set of standard property names, dashed and lower-case (GitHub #5:
// the old shape-only check accepted 'align-kontent'). Generated — see
// property-names.ts for the sources and the date.
var CSS_PROPERTY_NAMES = ${JSON.stringify(CSS_PROPERTY_NAMES)}
var CSS_PROPERTY_NAME_MAX = ${CSS_PROPERTY_NAMES.reduce(
  (max, name) => Math.max(max, name.length),
  0
)}

// A custom property is a GRAMMAR, not a list: '--' then ident code points
// (letters, digits, '-', '_', non-ASCII). Case-sensitive, as the names are;
// '--' alone is reserved.
function isCustomPropertyName(k) {
  return /^--[a-zA-Z0-9_\\u0080-\\uffff-]+$/.test(k)
}
// Vendor-prefixed, also a grammar: '-webkit-' / '-moz-' / '-ms-' / '-o-' and an
// ident, or the DOM's camelCase forms of those (WebkitX, webkitX, MozX, msX —
// React's spelling — MsX, OX).
function isVendorPropertyName(k) {
  return /^-(webkit|moz|ms|o)-[a-z][a-z0-9-]*[a-z0-9]$/.test(k)
      || /^(Webkit|webkit|Moz|ms|Ms|O)[A-Z][a-zA-Z0-9]*$/.test(k)
}
function cssKebabChar(c) {
  return c >= 'A' && c <= 'Z' ? '-' + c.toLowerCase() : c
}
// A style-object key is spelled one of two ways, and both must name a listed
// property: the dashed CSS name ('align-content', lower-case) or the DOM's
// camelCase attribute ('alignContent': no dashes, each hump a dash). A mixed
// spelling ('align-Content', 'Color') is neither — a style object handed to
// element.style or to a camel-to-dash serializer would drop it silently.
function isStandardPropertyName(k) {
  // No listed name is longer, and a camelCase spelling is never longer than its
  // dashed one — so a huge key is refused before it is copied or split.
  if (k.length > CSS_PROPERTY_NAME_MAX) { return false }
  if (k === k.toLowerCase()) { return CSS_PROPERTY_NAMES.includes(k) }
  if (k.includes('-')) { return false }
  return CSS_PROPERTY_NAMES.includes(k.split('').map(cssKebabChar).join(''))
}
function isCssProperty(k) {
  if (typeof k !== 'string' || k.length === 0) { return false }
  if (k.startsWith('--')) { return isCustomPropertyName(k) }
  // the one DOM attribute that is not the camelCase of its property's name
  if (k === 'cssFloat') { return true }
  return isStandardPropertyName(k) || isVendorPropertyName(k)
}
function isSelectorOrAtRule(k) {
  if (typeof k !== 'string' || k.length === 0) { return false }
  if (k.startsWith('@')) { return true }
  return /[ :>~+.#&*\\[\\]]/.test(k)
}
function isStyleValue(val) {
  if (typeof val === 'number') { return isFinite(val) }
  if (typeof val !== 'string' || val.length === 0) { return false }
  // Precise recognition for known leaves; permissive tail keeps the whole
  // structure total (a shorthand / unmodelled value is a non-empty string).
  return isColorValue(val) || isDimension(val) || isGlobalKeyword(val)
      || isCssVar(val) || isCssCalc(val) || val.length > 0
}
function cssPropNorm(prop) {
  return typeof prop === 'string' ? prop.toLowerCase().replace(/-/g, '') : ''
}
// Property-AWARE value check: tighten only the closed value grammars (color,
// animation, transition) — a wrong value there is a real error; everything else
// stays permissive (keyword-heavy props like width/display accept idents we don't
// enumerate, so enforcing would false-reject valid CSS). Universal escapes
// (global keyword / var() / calc()) are valid on any property.
function isStyleValueFor(prop, val) {
  if (isGlobalKeyword(val) || isCssVar(val) || isCssCalc(val)) { return true }
  var p = cssPropNorm(prop)
  if (CSS_COLOR_PROPS.includes(p)) { return isColorValue(val) }
  if (p === 'animation') { return isAnimation(val) }
  if (p === 'transition') { return isTransition(val) }
  return isStyleValue(val)
}
function isStyleEntry(pair) {
  var k = pair[0]
  var val = pair[1]
  if (isSelectorOrAtRule(k)) { return isStyleObject(val) }
  if (isCssProperty(k)) { return isStyleValueFor(k, val) }
  return false
}
function isStyleObject(o) {
  if (typeof o !== 'object' || o === null) { return false }
  return Object.entries(o).every(isStyleEntry)
}
`

/**
 * The full CSS style predicate cluster: color + dimension + shorthand leaves +
 * recursive, property-aware structure. Entry = `isStyleObject` (last function).
 * Serializable — this is exactly what a `$predicate` schema carries.
 */
export const CSS_STYLE_SOURCE =
  CSS_COLOR_SOURCE +
  '\n' +
  CSS_DIMENSION_SOURCE +
  '\n' +
  CSS_SHORTHAND_FRAGMENT +
  '\n' +
  CSS_STRUCTURE_FRAGMENT

/** Entry predicates exported by the style cluster (for compile/verify). */
export const CSS_STYLE_ENTRIES = [
  'isCssProperty',
  'isSelectorOrAtRule',
  'isStyleValue',
  'isStyleValueFor',
  'isStyleObject',
] as const

/**
 * A `$predicate` JSON-Schema for a CSS style object (à la a tosijs styleSpec):
 * naive validators check only `type: 'object'`; predicate-aware validators run
 * `isStyleObject`, validating the whole recursive structure (nested selectors,
 * property/value shapes). Progressive enhancement from one serializable schema.
 */
export function cssStyleSchema(): PredicateSchema {
  return {
    type: 'object',
    title: 'CSSStyleObject',
    description:
      'An open, recursive CSS style object (properties + nested selectors/at-rules).',
    $predicate: trustPredicate(CSS_STYLE_SOURCE),
  }
}

/**
 * A `$predicate` schema for a single CSS **color** value (entry `isColorValue`,
 * so a trailing `!important` is tolerated). Naive validators check `type:
 * 'string'`; aware ones validate the color grammar.
 */
export function cssColorSchema(): PredicateSchema {
  return {
    type: 'string',
    title: 'CSSColor',
    $predicate: trustPredicate(CSS_COLOR_SOURCE),
  }
}

/**
 * A `$predicate` schema for a CSS **dimension** value (length/%/angle/time/
 * number; entry `isDimension`). No structural `type` — a dimension may be a
 * string (`10px`) or a number — so aware validators do all the work.
 */
export function cssDimensionSchema(): PredicateSchema {
  return {
    title: 'CSSDimension',
    $predicate: trustPredicate(CSS_DIMENSION_SOURCE),
  }
}
