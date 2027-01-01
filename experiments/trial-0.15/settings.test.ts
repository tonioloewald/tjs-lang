/**
 * The second trial's two versions of one file do the same: the tests it has in tosijs-native, and then every kind of
 * setting, whole and broken, with everything that a platform may have stored for it.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { s } from 'tosijs-schema'
import { tryCalls } from '../../core/src/calls'
import { write } from '../../core/src/write'
import * as javascript from './settings.js'

const dir = mkdtempSync(join(tmpdir(), 'trial-'))
afterAll(() => rmSync(dir, { recursive: true }))
symlinkSync(
  join(import.meta.dir, '../../node_modules'),
  join(dir, 'node_modules')
)
const source = await Bun.file(join(import.meta.dir, 'settings.tjs.txt')).text()
writeFileSync(join(dir, 'settings.tjs'), source)
writeFileSync(
  join(dir, 'settings.js'),
  write(source, { run: join(import.meta.dir, '../../core/src/run.ts') })
)
const VERSIONS: Record<string, any> = {
  JavaScript: javascript,
  TJS: await import(join(dir, 'settings.js')),
}

describe.each(Object.keys(VERSIONS))('%s', (version) => {
  const { settingChoices, settingsProblems } = VERSIONS[version]
  it('a choice in a language of its own keeps it', () => {
    const titles = [
      { value: '', title: 'The device’s language' },
      { value: 'fr', title: 'Français', lang: 'fr' },
    ]
    const anyOf = titles.map(({ value, ...more }) => ({
      const: value,
      ...more,
    }))
    const language = { anyOf, default: '' }
    expect(settingChoices(language)).toEqual(titles)
    expect(
      settingsProblems({ type: 'object', properties: { language } })
    ).toEqual([])
  })

  it('a stepped number is listed when it has few values; a free one is not', () => {
    const listed = (more: object) =>
      settingChoices({ type: 'integer', ...more }).map((one: any) => one.title)
    expect(listed({ minimum: 1, maximum: 3 })).toEqual(['1', '2', '3'])
    expect(listed({ minimum: 15, maximum: 60, multipleOf: 15 })).toEqual([
      ...['15', '30', '45', '60'],
    ])
    expect(listed({ minimum: 0, maximum: 1, type: 'number' })).toEqual([])
    expect(listed({ minimum: 0, maximum: 100 })).toEqual([])
    expect(listed({ minimum: 1, maximum: 3, readOnly: true })).toEqual([])
  })
})

const SETTINGS: Record<string, any> = {
  sound: { type: 'boolean', default: true, title: 'Sound' },
  speed: {
    anyOf: [{ const: 'slow', title: 'Slow' }, { const: 'fast' }],
    default: 'slow',
  },
  level: { oneOf: [{ const: 1 }, { const: 2, title: 'Two' }], default: 2 },
  colour: { type: 'string', enum: ['red', 'blue'], default: 'red' },
  volume: { type: 'number', minimum: 0, maximum: 100, default: 70 },
  size: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
  name: { type: 'string', maxLength: 5, default: '' },
  display: {
    type: 'object',
    title: 'Display',
    properties: {
      size: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
      dark: { type: 'boolean', default: false },
    },
  },
}
const WRONG: any[] = [
  undefined,
  null,
  true,
  0,
  3,
  NaN,
  '',
  'x',
  [],
  [1],
  {},
  { type: 'object' },
  { type: 'array' },
  { type: 'number', default: 'x' },
  { type: 'integer', minimum: 5, maximum: 1, default: 3 },
  { enum: [] },
  { anyOf: 'x' },
]
const STORED: any[] = [
  undefined,
  null,
  true,
  false,
  0,
  1,
  2,
  3,
  70.5,
  1000,
  NaN,
  '',
  ' ',
  '0',
  '1',
  '2',
  '70',
  'true',
  'false',
  'slow',
  'fast',
  'red',
  'much too long',
  [],
  {},
]
/** What a call gives, or that it threw. */
const given = (call: () => unknown) => {
  try {
    return call()
  } catch {
    return 'it throws'
  }
}

describe('the two do the same', () => {
  const both = (call: (version: any) => unknown) =>
    Object.values(VERSIONS).map((version) => given(() => call(version)))
  const schema = (properties: any) => ({ type: 'object', properties })

  it('for each setting, and each value that may be stored', () => {
    for (const [name, setting] of Object.entries(SETTINGS))
      for (const stored of STORED) {
        const [ours, theirs] = both(
          ({
            settingsFrom,
            settingFields,
            settingValue,
            settingAllows,
            settingChoices,
          }) => {
            const fields = settingFields(schema({ [name]: setting }))
            return {
              fields,
              choices: fields.map((field: any) => settingChoices(field.schema)),
              values: fields.map((field: any) =>
                given(() => settingValue(field, stored))
              ),
              allows: fields.map((field: any) =>
                given(() => settingAllows(field, stored))
              ),
              all: given(() =>
                settingsFrom(schema({ [name]: setting }), {
                  [name]: stored,
                  'display.size': stored,
                })
              ),
            }
          }
        )
        expect({ name, stored, is: ours }).toEqual({ name, stored, is: theirs })
      }
  })

  it('for a schema made with tosijs-schema', () => {
    const made = s.object({
      sound: s.boolean.default(true),
      display: s
        .object({ size: s.integer.min(1).max(5).default(3) })
        .title('Display'),
    })
    const [ours, theirs] = both(({ settingsProblems, settingsFrom }) => [
      settingsProblems(made),
      settingsFrom(made, { 'display.size': '4' }),
      settingsFrom(made),
    ])
    expect(ours).toEqual([
      [],
      { sound: true, display: { size: 4 } },
      { sound: true, display: { size: 3 } },
    ])
    expect(theirs).toEqual(ours)
  })

  it('for what is wrong with a schema', () => {
    let found = 0
    const ask = (value: unknown) => {
      const [ours, theirs] = both((version) => version.settingsProblems(value))
      expect({ value, is: ours }).toEqual({ value, is: theirs })
      found += Array.isArray(ours) ? ours.length : 0
    }
    for (const wrong of WRONG) {
      ask(wrong)
      ask(schema(wrong))
      ask(schema({ a: wrong, 'b c': SETTINGS.sound }))
      ask(
        schema({
          a: {
            ...SETTINGS.display,
            properties: { b: wrong, c: SETTINGS.display },
          },
        })
      )
      for (const [name, setting] of Object.entries(SETTINGS))
        for (const key of Object.keys(setting))
          ask(schema({ [name]: { ...setting, [key]: wrong } }))
    }
    expect(found).toBeGreaterThan(300)
  })
})

it('every first line gives what it says', async () => {
  expect(await tryCalls(join(dir, 'settings.tjs'))).toEqual({
    right: 7,
    wrong: [],
    untried: [],
  })
})
