/**
 * A TypeScript module whose types, and some of whose values, are DECLARED in it and live elsewhere (board
 * #2228): `scripts/compat-fixtures/ambient-types.ts`, converted and run beside what TypeScript makes of it.
 *
 * The converter's first rule for `declare` dropped `declare interface` and `declare type`, and the compat
 * scan stayed at 1973 of 1973, because none of its six projects has one. That scan sees only what doesn't
 * convert or parse; here a declared value that was made up, or a type that was lost, fails as well.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { fromTS } from './emitters/from-ts'
import { tjs } from './index'

const source = readFileSync(
  join(import.meta.dir, '../../scripts/compat-fixtures/ambient-types.ts'),
  'utf8'
)
const converted = fromTS(source, {
  emitTJS: true,
  filename: 'ambient-types.ts',
})

const load = (code: string) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

/** The values the module says are on the page. */
class TileMap {
  layer = -1
  constructor(public el: string, public options: any) {}
}
const page: Record<string, unknown> = {
  VERSION: '2.1',
  currentUnits: 'metric',
  createMap: (el: string, options: any) => new TileMap(el, options),
  measure: (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]),
  Layer: { Streets: 0, Satellite: 4 },
  Control: class {},
  Geo: {
    EARTH_RADIUS: 6371,
    parse: (text: string) => {
      const [lat, lng] = text.split(',').map(Number)
      return { lat, lng }
    },
  },
}

/** What the module gives, whoever compiled it. */
const uses = (m: any) => {
  const [a, b] = [m.place('a', '0,0'), m.place('b', '3,4')]
  const all = {}
  return {
    exports: Object.keys(m).sort(),
    about: m.about(),
    map: { ...m.open('map', { center: [60.2, 24.9] }) },
    places: [a, b],
    distances: [
      m.distance({ from: a, to: b }),
      m.distance({ from: a, to: b, units: 'imperial' }),
    ],
    scale: new m.ScaleControl().render(7.4),
    owner: 'owner' in new m.ScaleControl(),
    listeners: [m.listen(all, 'x', () => {}), m.listen(all, 'x', () => {})],
  }
}

describe('a module of ambient declarations', () => {
  const had: Record<string, PropertyDescriptor | undefined> = {}
  beforeAll(() => {
    for (const name of Object.keys(page)) {
      had[name] = Object.getOwnPropertyDescriptor(globalThis, name)
      Object.defineProperty(globalThis, name, {
        value: page[name],
        configurable: true,
        writable: true,
      })
    }
  })
  afterAll(() => {
    for (const name of Object.keys(page))
      if (had[name]) Object.defineProperty(globalThis, name, had[name]!)
      else delete (globalThis as any)[name]
  })

  it('does what it does when TypeScript compiles it', async () => {
    const theirs = await load(
      ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
        },
      }).outputText
    )
    const ours = await load(tjs(converted.code, { runTests: false }).code)
    const [mine, want] = [uses(ours), uses(theirs)]
    // a type is a value in TJS, so an exported one is an export
    expect(mine.exports).toEqual([...want.exports, 'Place', 'Trip'].sort())
    expect({ ...mine, exports: 0 }).toEqual({ ...want, exports: 0 })
    expect(want.distances).toEqual(['5.0 km', '3.1 mi'])
  })

  it('keeps every declared type, and makes up no declared value', () => {
    for (const name of [
      'MapOptions',
      'Marker',
      'Units',
      'Listeners',
      'Handler',
    ])
      expect(converted.code).toMatch(
        new RegExp(`(Type|Union|FunctionPredicate) ${name}\\b`)
      )
    for (const name of [
      'VERSION',
      'currentUnits',
      'createMap',
      'measure',
      'Layer',
      'Corner',
      'TileMap',
      'Control',
      'Geo',
    ])
      expect(converted.code).not.toMatch(
        new RegExp(`(function|class|const|let|var|Enum|Type|Union) ${name}\\b`)
      )
    expect(converted.code).toContain('open(id: string, options: MapOptions)')
  })

  it('and says which it could not write', () => {
    expect(converted.warnings?.join('\n')).toContain("'TileMap'")
    expect(converted.warnings?.join('\n')).toContain("'Geo.Point'")
  })
})
