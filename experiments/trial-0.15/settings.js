/**
 * An app's settings are declared once, as a schema, and shown where each platform shows an app's settings. Each
 * property is a setting: a toggle, a choice, a number, text, or a titled group of them.
 * This is tosijs-native's `src/settings.tjs` (Apache-2.0) as JavaScript: version 1 of the second trial.
 */
import { s, validate } from 'tosijs-schema'

// What every setting may carry besides its value.
const LABELS = {
  title: s.string.optional,
  description: s.string.optional,
  readOnly: s.boolean.optional,
}

const TOGGLE = s.object({ type: s.const('boolean'), default: s.boolean, ...LABELS })

// `lang`: the title is in that language, so it is shown as written, never translated, and marked
// as that language (a language picker's names, each in its own language).
const OPTION = s.object({ const: s.union([s.string, s.number]), title: s.string.optional, lang: s.string.optional })

const CHOICE_OF_CONSTS = s.object({
  anyOf: s.array(OPTION).min(1),
  default: s.union([s.string, s.number]),
  ...LABELS,
})

const CHOICE_OF_ONE = s.object({
  oneOf: s.array(OPTION).min(1),
  default: s.union([s.string, s.number]),
  ...LABELS,
})

const CHOICE_LIST = s.object({
  type: s.const('string'),
  enum: s.array(s.string).min(1),
  default: s.string,
  ...LABELS,
})

const NUMBER = s.object({
  type: s.enum(['number', 'integer']),
  default: s.number,
  minimum: s.number.optional,
  maximum: s.number.optional,
  multipleOf: s.number.optional,
  ...LABELS,
})

const TEXT = s.object({
  type: s.const('string'),
  default: s.string,
  minLength: s.integer.optional,
  maxLength: s.integer.optional,
  pattern: s.string.optional,
  format: s.enum(['email', 'uri']).optional,
  ...LABELS,
})

const GROUP = s.object({
  type: s.const('object'),
  title: s.string,
  description: s.string.optional,
  properties: s.record(s.any),
  required: s.array(s.string).optional,
  additionalProperties: s.const(false).optional,
})

// The schema a settings schema must fit (its settings are checked one by one, below, so a
// problem is named by the setting it is in).
export const SETTINGS_SCHEMA = s.object({
  type: s.const('object'),
  title: s.string.optional,
  description: s.string.optional,
  properties: s.record(s.any),
  required: s.array(s.string).optional,
  additionalProperties: s.const(false).optional,
})

export const SETTING_KINDS = ['toggle', 'choice', 'number', 'text']

// A tosijs-schema builder's plain JSON Schema, or the schema itself.
export function settingsSchemaOf(value) {
  if (value != null && typeof value === 'object' && value.schema != null && typeof value.validate === 'function') {
    return value.schema
  }
  return value
}

// Which kind of setting a schema is, or null when it is none: a group is 'group'.
function kindOf(setting) {
  if (setting == null || typeof setting !== 'object') return null
  if (setting.anyOf != null || setting.oneOf != null || setting.enum != null) return 'choice'
  if (setting.type === 'boolean') return 'toggle'
  if (setting.type === 'number' || setting.type === 'integer') return 'number'
  if (setting.type === 'string') return 'text'
  if (setting.type === 'object') return 'group'
  return null
}

function shapeOf(setting) {
  if (setting.anyOf != null) return CHOICE_OF_CONSTS
  if (setting.oneOf != null) return CHOICE_OF_ONE
  if (setting.enum != null) return CHOICE_LIST
  return { toggle: TOGGLE, number: NUMBER, text: TEXT }[kindOf(setting)]
}

const KEY = /^[A-Za-z][A-Za-z0-9_]*$/

const firstReason = (data, schema) => {
  let reason = ''
  const fits = validate(data, schema, {
    onError: (at, message) => {
      if (reason === '') reason = at === 'root' ? message : `${at}: ${message}`
    },
  })
  return fits ? null : reason || 'does not fit'
}

const SHOWN =
  'a toggle (boolean), a choice (a union of consts, or an enum), a number or text, or a titled group of them'

function settingProblems(path, setting, problems) {
  const kind = kindOf(setting)
  if (kind == null) {
    problems.push(`settings.${path} is not a setting a settings page can show (a setting is ${SHOWN})`)
    return
  }
  const reason = firstReason(setting, shapeOf(setting))
  if (reason != null) {
    problems.push(`settings.${path} (a ${kind} setting): ${reason}`)
    return
  }
  if (!validate(setting.default, setting)) {
    problems.push(`settings.${path}: its default ${JSON.stringify(setting.default)} is not a value it allows`)
  }
  if (kind === 'number' && setting.minimum != null && setting.maximum != null && setting.minimum > setting.maximum) {
    problems.push(`settings.${path}: its minimum is above its maximum`)
  }
}

/**
`settingsProblems(schema)` lists what is wrong with a settings schema, each naming the
setting it is in; `defineConfig` reports them with the rest of the config's.
*/
export function settingsProblems(value) {
  const problems = []
  const schema = settingsSchemaOf(value)
  const reason = firstReason(schema, SETTINGS_SCHEMA)
  if (reason != null) {
    problems.push(`capability "settings" is an object schema of settings, s.object({ ... }) (${reason})`)
    return problems
  }
  for (const key of Object.keys(schema.properties)) {
    const setting = schema.properties[key]
    if (!KEY.test(key)) problems.push(`settings: "${key}" is not a plain name ([A-Za-z][A-Za-z0-9_]*)`)
    if (kindOf(setting) !== 'group') {
      settingProblems(key, setting, problems)
      continue
    }
    const groupReason = firstReason(setting, GROUP)
    if (groupReason != null) {
      problems.push(`settings.${key} (a group): ${groupReason}`)
      continue
    }
    for (const child of Object.keys(setting.properties)) {
      if (!KEY.test(child)) problems.push(`settings.${key}: "${child}" is not a plain name ([A-Za-z][A-Za-z0-9_]*)`)
      if (kindOf(setting.properties[child]) === 'group') {
        problems.push(`settings.${key}.${child}: a group holds settings, not groups`)
      } else settingProblems(`${key}.${child}`, setting.properties[child], problems)
    }
  }
  return problems
}

/**
`settingFields(schema)` is every setting in order, flat: `{ key, kind, schema, group }`, where
`key` is the stored key (`display.size` in a group), and `group` is the group's key and title,
or null. The API, the web fallback and the builds (the iOS Settings bundle) all read it.
*/
export function settingFields(value) {
  const schema = settingsSchemaOf(value)
  const fields = []
  if (schema == null || schema.properties == null) return fields
  for (const key of Object.keys(schema.properties)) {
    const setting = schema.properties[key]
    if (kindOf(setting) !== 'group') {
      fields.push({ key, kind: kindOf(setting), schema: setting, group: null })
      continue
    }
    const group = { key, title: setting.title ?? key, description: setting.description ?? null }
    for (const child of Object.keys(setting.properties ?? {})) {
      const inner = setting.properties[child]
      fields.push({ key: `${key}.${child}`, kind: kindOf(inner), schema: inner, group })
    }
  }
  return fields
}

// The most values a stepped number lists before it is a slider.
const LIST_MOST = 25

/**
`settingChoices(schema)` is a choice setting's `[{ value, title }]`, in order: a union of
consts gives each const and its title, an enum each value as its own title. A stepped number
(an integer, or one with a `multipleOf`) between a minimum and a maximum, with at most 25
values, lists its numbers too, each its own title: it is picked like a choice, since a slider
says nothing of its value (the owner found a page of them perplexing). Anything else has none.
*/
export function settingChoices(setting) {
  const options = setting.anyOf ?? setting.oneOf
  if (options != null) return options.map((option) => ({ value: option.const, title: option.title ?? String(option.const), ...(option.lang ? { lang: option.lang } : {}) }))
  if (setting.enum != null) return setting.enum.map((value) => ({ value, title: String(value) }))
  const step = setting.multipleOf ?? (setting.type === 'integer' ? 1 : null)
  const numeric = setting.type === 'integer' || setting.type === 'number'
  if (!numeric || step == null || setting.minimum == null || setting.maximum == null || setting.readOnly) return []
  const count = Math.floor((setting.maximum - setting.minimum) / step) + 1
  if (count < 1 || count > LIST_MOST) return []
  return Array.from({ length: count }, (_, i) => {
    const value = Number((setting.minimum + i * step).toFixed(6))
    return { value, title: String(value) }
  })
}

/**
`settingValue(field, raw)` is what a stored value means: `raw` read as the setting's kind (a
text field stores a number as a string; a toggle may come back as 0 or 1) and checked against
its schema. It is `{ value, valid }`, and the default when `raw` is missing or refused.
*/
export function settingValue(field, raw) {
  const fallback = { value: field.schema.default, valid: raw == null }
  if (raw == null) return fallback
  let value = raw
  if (field.kind === 'number' && typeof raw === 'string' && raw.trim() !== '') value = Number(raw)
  if (field.kind === 'toggle' && (raw === 0 || raw === 1)) value = raw === 1
  if (field.kind === 'toggle' && (raw === 'true' || raw === 'false')) value = raw === 'true'
  if (field.kind === 'choice' && typeof raw === 'string' && settingChoices(field.schema).some((choice) => typeof choice.value === 'number')) {
    const number = Number(raw)
    if (settingChoices(field.schema).some((choice) => choice.value === number)) value = number
  }
  return validate(value, field.schema) ? { value, valid: true } : { value: field.schema.default, valid: false }
}

// Whether a setting's schema allows a value, as given (no reading a string as a number).
export function settingAllows(field, value) {
  return validate(value, field.schema)
}

/**
`settingsFrom(schema, flat)` turns stored values (`{ 'display.size': 4 }`) into the nested
object `values()` answers, every setting present: the default where nothing is stored.
*/
export function settingsFrom(value, flat = {}) {
  const values = {}
  for (const field of settingFields(value)) {
    const read = settingValue(field, flat[field.key]).value
    if (field.group == null) values[field.key] = read
    else {
      values[field.group.key] = values[field.group.key] ?? {}
      values[field.group.key][field.key.slice(field.group.key.length + 1)] = read
    }
  }
  return values
}
