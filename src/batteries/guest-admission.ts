/**
 * What a model server may be sent, checked the way the VM checks it.
 *
 * The battery atoms are written on the VM's public surface (`tjs-lang/vm-ast`), as a host's own
 * atoms are. That surface has no function for admitting a SCHEMA an agent wrote (a tool's
 * `parameters`, a response format's `schema`), and a model server compiles such a schema into a
 * grammar outside every budget, so it has to be admitted before it is forwarded. Until the
 * surface carries one, this file is the battery's own copy of the VM's rule: the closed schema
 * dialect, the two shapes that carry a schema to a model (`admitTools`, `admitResponseFormat`)
 * and the one way agent text is quoted in a message.
 *
 * A COPY, and held as one: `guest-admission.test.ts` parses this file and `src/vm/runtime.ts`
 * and requires every declaration listed there to be the same text in both, so a change to the
 * VM's rule that is not made here fails a test. `admitGuestSchema` is the one function written
 * for this file (the VM's also unwraps a builder a host passed; an atom's input is a copy the
 * membrane built, and is never one).
 *
 * Do not edit a copied declaration here. Change it in the VM and copy it again.
 */
import { AgentError } from 'tjs-lang/vm-ast'

/** The emoji format's pattern, exactly as tosijs-schema writes it (the one `pattern` admitted). */
const EMOJI_PATTERN = '^\\p{Extended_Pictographic}+$'

// --- copied from src/vm/runtime.ts ---------------------------------------------------------

/**
 * Guest text quoted in a message, bounded (lens 6, text from untrusted input): a message built
 * from it whole copied it, uncharged, and a guest that caught the error could have it built
 * again on every iteration of a loop for almost no fuel. Names, keys, URLs and methods all
 * reach messages; this is the one way they are quoted.
 */
export function quoted(x: unknown): string {
  // A primitive only: String() of an object is the expansion this exists to prevent (an array
  // prints every element, recursively, and a shared one per path; 0.14.5 pre-release review B1).
  if (x !== null && (typeof x === 'object' || typeof x === 'function'))
    return Array.isArray(x)
      ? '<an array>'
      : typeof x === 'function'
      ? '<a function>'
      : '<an object>'
  const t = typeof x === 'string' ? x : String(x)
  return t.length > 80 ? `${t.slice(0, 80)}… (${t.length} characters)` : t
}

/**
 * A schema's `pattern` runs on the HOST's regex engine when a schema library validates — so a
 * guest-supplied pattern is refused (text is checked in the agent's body: string methods, or
 * the pattern atoms of `tjs-lang/pattern`). The library's own pattern (emoji) is admitted by
 * the identity of its text, and the VM checks it with a scan of its own. `Schema.isValid(s, Schema.pattern('^(a+)+$'))` ran 386ms past
 * a 50ms timeout (rc.2 seventh re-review B7).
 */
const LIBRARY_PATTERNS = new Set<string>([EMOJI_PATTERN])

/** The JSON-Schema type names a guest schema may use. */
const SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
])

/** A guest schema's walk runs before fuel exists (an AST's inputSchema), so it is capped. */
const GUEST_SCHEMA_MAX_NODES = 10_000

const GUEST_SCHEMA_MAX_DEPTH = 64

/** One admission walk: its node count, and the path to where it is (built into a string only
 * when something is refused — rc.2 fourteenth re-review M4). */
interface SchemaWalk {
  nodes: number
  /** the deepest node: validation descends at most one data level per schema level */
  depth: number
  trail: string[]
  op: string
}

function refuseSchema(w: SchemaWalk, why: string): never {
  throw new AgentError(
    `This schema is not available in AsyncJS (${
      w.trail.join('') || 'the schema'
    }: ${why}). Guest schemas may use only the validation keywords the VM admits; to check text against a pattern, use string methods or a pattern atom (tjs-lang/pattern) in the agent's body.`,
    w.op
  )
}

function countSchemaNode(w: SchemaWalk, depth: number): void {
  if (depth > w.depth) w.depth = depth
  if (++w.nodes > GUEST_SCHEMA_MAX_NODES)
    refuseSchema(w, `more than ${GUEST_SCHEMA_MAX_NODES} nodes`)
  if (depth > GUEST_SCHEMA_MAX_DEPTH)
    refuseSchema(w, `nested more than ${GUEST_SCHEMA_MAX_DEPTH} deep`)
}

/** The own data properties of a plain object; anything else is refused. */
function schemaEntries(w: SchemaWalk, v: unknown): Array<[string, unknown]> {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    refuseSchema(w, 'not a schema object')
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null)
    refuseSchema(w, 'not a plain object')
  const out: Array<[string, unknown]> = []
  // per key, refused past the node cap before reading more (L9: a schema object of a million
  // keys materialised every descriptor before the cap applied)
  for (const k of Object.keys(v)) {
    if (out.length >= GUEST_SCHEMA_MAX_NODES)
      refuseSchema(w, `more than ${GUEST_SCHEMA_MAX_NODES} nodes`)
    const d = Object.getOwnPropertyDescriptor(v, k)!
    if (!('value' in d)) {
      w.trail.push(`.${k}`)
      refuseSchema(w, 'an accessor')
    }
    out.push([k, d.value])
  }
  return out
}

function schemaArray(
  w: SchemaWalk,
  v: unknown,
  depth: number,
  each: (w: SchemaWalk, x: unknown, depth: number) => void
): void {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype)
    refuseSchema(w, 'not an array')
  for (let i = 0; i < v.length; i++) {
    countSchemaNode(w, depth)
    w.trail.push(`[${i}]`)
    each(w, v[i], depth)
    w.trail.pop()
  }
}

function admitPrimitive(w: SchemaWalk, x: unknown): void {
  if (
    !(
      x === null ||
      typeof x === 'string' ||
      typeof x === 'boolean' ||
      (typeof x === 'number' && Number.isFinite(x))
    )
  )
    refuseSchema(w, 'not a JSON primitive')
}

function admitJson(w: SchemaWalk, x: unknown, depth: number): void {
  countSchemaNode(w, depth)
  if (Array.isArray(x)) schemaArray(w, x, depth + 1, admitJson)
  else if (x && typeof x === 'object')
    for (const [k, y] of schemaEntries(w, x)) {
      w.trail.push(`.${k}`)
      admitJson(w, y, depth + 1)
      w.trail.pop()
    }
  else admitPrimitive(w, x)
}

function admitSchemaNode(w: SchemaWalk, v: unknown, depth: number): void {
  countSchemaNode(w, depth)
  if (typeof v === 'boolean') return // `true` / `false` schemas
  for (const [k, value] of schemaEntries(w, v)) {
    // an absent keyword (JSON drops it, and so does the validator)
    if (value === undefined) continue
    w.trail.push(`.${k}`)
    const check = GUEST_SCHEMA_KEYWORDS[k]
    if (!check) refuseSchema(w, `'${k}' is not an admitted keyword`)
    check(w, value, depth)
    w.trail.pop()
  }
}

const sub = (w: SchemaWalk, x: unknown, d: number) =>
  admitSchemaNode(w, x, d + 1)

const finiteNumber = (w: SchemaWalk, x: unknown) =>
  typeof x === 'number' && Number.isFinite(x)
    ? undefined
    : refuseSchema(w, 'not a finite number')

const aString = (w: SchemaWalk, x: unknown) =>
  typeof x === 'string' ? undefined : refuseSchema(w, 'not a string')

/**
 * The closed guest-schema dialect: every admitted keyword and exactly its value type. The
 * keywords are those tosijs-schema ENFORCES (`ENFORCED_KEYWORDS`; `guest-schema.test.ts` checks
 * this table is a subset of it), minus the ones that run host code (`$predicate`) or a regular
 * expression (`pattern`, except the library's own), plus annotations that do nothing.
 */
const GUEST_SCHEMA_KEYWORDS: Record<
  string,
  (w: SchemaWalk, v: unknown, depth: number) => void
> = Object.assign(Object.create(null), {
  type: (w: SchemaWalk, v: unknown, d: number) =>
    Array.isArray(v)
      ? schemaArray(w, v, d, (w2, x) =>
          SCHEMA_TYPES.has(x as string)
            ? undefined
            : refuseSchema(w2, 'not a type name')
        )
      : SCHEMA_TYPES.has(v as string) || refuseSchema(w, 'not a type name'),
  properties: (w: SchemaWalk, v: unknown, d: number) => {
    for (const [k, x] of schemaEntries(w, v)) {
      w.trail.push(`.${k}`)
      sub(w, x, d)
      w.trail.pop()
    }
  },
  items: (w: SchemaWalk, v: unknown, d: number) =>
    Array.isArray(v)
      ? schemaArray(w, v, d, (w2, x) => sub(w2, x, d))
      : sub(w, v, d),
  additionalProperties: sub,
  anyOf: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, (w2, x) => sub(w2, x, d)),
  oneOf: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, (w2, x) => sub(w2, x, d)),
  required: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, aString),
  enum: (w: SchemaWalk, v: unknown, d: number) =>
    schemaArray(w, v, d, admitPrimitive),
  const: admitPrimitive,
  minimum: finiteNumber,
  maximum: finiteNumber,
  exclusiveMinimum: finiteNumber,
  exclusiveMaximum: finiteNumber,
  multipleOf: finiteNumber,
  minLength: finiteNumber,
  maxLength: finiteNumber,
  minItems: finiteNumber,
  maxItems: finiteNumber,
  minProperties: finiteNumber,
  maxProperties: finiteNumber,
  // only the formats this release reviewed: anchored fixed-width regexes and linear scans
  format: (w: SchemaWalk, v: unknown) =>
    v === 'uri'
      ? refuseSchema(w, URI_REFUSAL)
      : typeof v === 'string' && GUEST_FORMATS.has(v)
      ? undefined
      : refuseSchema(w, 'not an admitted format'),
  // only the library's own patterns, by the identity of their text
  pattern: (w: SchemaWalk, v: unknown) =>
    typeof v === 'string' && LIBRARY_PATTERNS.has(v)
      ? undefined
      : refuseSchema(
          w,
          "a 'pattern' is a regular expression, and the VM runs none"
        ),
  title: aString,
  description: aString,
  default: (w: SchemaWalk, v: unknown, d: number) => admitJson(w, v, d + 1),
  examples: (w: SchemaWalk, v: unknown, d: number) => admitJson(w, v, d + 1),
  'x-tjs-undefined': (w: SchemaWalk, v: unknown) =>
    typeof v === 'boolean' ? undefined : refuseSchema(w, 'not a boolean'),
})

/** The formats reviewed for 0.14.0 (all linear). Pinned, not read live from the library, so a
 * new upstream format is not admitted until someone has looked at it; `guest-schema.test.ts`
 * fails if one of these stops being enforced upstream. */
/**
 * `uri` is checked by the host's URL parser, whose cost on Node grows with the string's length
 * times its distinct code points: 0.3 ms for 512 characters, 70 ms for 8 KB, against a validation
 * charge of a constant per value, so an array of references to one string bought tens of seconds
 * for a few hundred fuel (0.14.4 security review). A length cap cannot bring a parse down to what
 * one value is charged, so the format is refused (and `Schema.url`, which carries it, with it:
 * removing `Schema.url` instead would make it `undefined`, which validates anything).
 */
const URI_REFUSAL =
  "format 'uri' is not admitted: the host's URL parser costs more than validation can charge. Check the string yourself (startsWith('https://'))"

const GUEST_FORMATS: ReadonlySet<string> = new Set([
  'email',
  'uuid',
  'ipv4',
  'date',
  'date-time',
  'emoji',
])

/**
 * Admits a schema an agent wrote: every keyword in the closed dialect, with exactly its value
 * type; anything else is refused, naming its path (see `GUEST_SCHEMA_KEYWORDS`).
 */
function admitGuestSchema(schema: unknown, op: string): void {
  const walk: SchemaWalk = { nodes: 0, depth: 0, trail: [], op }
  admitSchemaNode(walk, schema, 0)
}

/**
 * A response format is a GUEST schema handed to a model server, whose grammar compiler (llama.cpp,
 * outlines) turns a `pattern` into an automaton outside every budget; a host may also validate the
 * reply against it. So its SHAPE is allowlisted — the forms the OpenAI-compatible APIs define — and
 * the schema it carries is admitted like any guest schema. Anything else is refused: a shape this
 * did not anticipate (`{ type: 'json_object', schema }`) passed through unadmitted (rc.2
 * fourteenth re-review M2). Every LLM door calls this, the core `llmPredict` included (M1).
 */
export function admitResponseFormat(format: any, op: string): any {
  if (format === undefined || format === null) return format
  const keys = format && typeof format === 'object' ? Object.keys(format) : []
  const refuse = (why: string): never => {
    throw new AgentError(
      `responseFormat is not available in AsyncJS: ${why}`,
      op
    )
  }
  if (format.type === 'text' || format.type === 'json_object') {
    if (keys.some((k) => k !== 'type'))
      refuse(`a '${quoted(format.type)}' format takes no other keys`)
    return format
  }
  if (
    format.type !== 'json_schema' ||
    keys.some((k) => k !== 'type' && k !== 'json_schema')
  )
    refuse(
      "use { type: 'json_schema', json_schema: { name, schema } } (Schema.response builds it)"
    )
  const js = format.json_schema
  if (
    !js ||
    typeof js !== 'object' ||
    Object.keys(js).some(
      (k) => !['name', 'strict', 'description', 'schema'].includes(k)
    )
  )
    refuse('json_schema takes name, strict, description and schema')
  // typed, not only named: an untyped field carried any guest value to the server, and the
  // request body serialized it (0.14.5 re-review 2, X1)
  if (js.name != null && typeof js.name !== 'string')
    refuse('json_schema.name must be a string')
  if (js.description != null && typeof js.description !== 'string')
    refuse('json_schema.description must be a string')
  if (js.strict != null && typeof js.strict !== 'boolean')
    refuse('json_schema.strict must be a boolean')
  admitGuestSchema(js.schema, op)
  return format
}

/**
 * Tool definitions carry guest schemas too. The SHAPE is allowlisted —
 * `{ type: 'function', function: { name, description?, parameters?, strict? } }` — and the
 * parameters schema admitted; any other spelling (`input_schema`, a flattened tool) is refused,
 * since an unanticipated shape is exactly what passed unexamined (fifteenth re-review M2).
 */
export function admitTools(tools: any, op: string): any {
  if (tools === undefined || tools === null) return tools
  const refuse = (why: string): never => {
    throw new AgentError(`tools are not available in AsyncJS: ${why}`, op)
  }
  if (!Array.isArray(tools)) refuse('tools must be an array')
  for (const t of tools) {
    if (
      !t ||
      typeof t !== 'object' ||
      t.type !== 'function' ||
      Object.keys(t).some((k) => k !== 'type' && k !== 'function')
    )
      refuse(
        "each tool is { type: 'function', function: { name, parameters } }"
      )
    const fn = t.function
    if (
      !fn ||
      typeof fn !== 'object' ||
      typeof fn.name !== 'string' ||
      Object.keys(fn).some(
        (k) => !['name', 'description', 'parameters', 'strict'].includes(k)
      )
    )
      refuse('a tool function takes name, description, parameters and strict')
    // typed, not only named (0.14.5 re-review 2, X1)
    if (fn.description != null && typeof fn.description !== 'string')
      refuse("a tool's description must be a string")
    if (fn.strict != null && typeof fn.strict !== 'boolean')
      refuse("a tool's strict must be a boolean")
    if (fn.parameters !== undefined) admitGuestSchema(fn.parameters, op)
  }
  return tools
}
