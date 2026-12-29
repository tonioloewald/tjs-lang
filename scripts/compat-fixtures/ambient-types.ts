/**
 * What a page that loads its libraries with <script> tags looks like in TypeScript: most of the types,
 * and some of the values, are declared here and live elsewhere. None of the six projects in the compat
 * corpus is written so, and the converter once dropped every type declared this way (board #2228).
 *
 * `src/lang/ambient-types.test.ts` converts this, runs it, and compares it with what TypeScript makes of it;
 * `bun run test:compat-scan` converts it with the rest of the corpus.
 */
/* eslint-disable @typescript-eslint/no-namespace, @typescript-eslint/no-unused-vars -- what it is here for */

declare interface MapOptions {
  center: [number, number]
  zoom?: number
  attribution?: string | false
}

declare interface Marker {
  readonly id: string
  at: [number, number]
  label?: string
  remove(): void
}

declare type Units = 'metric' | 'imperial'
declare type Handler<T> = (event: T) => void
declare type Listeners = { [name: string]: Handler<Marker>[] }

// values that live on the page
declare const VERSION: string
declare let currentUnits: Units
declare function createMap(el: string, options: MapOptions): TileMap
declare function measure(a: [number, number], b: [number, number]): number
declare function measure(a: Marker, b: Marker): number
declare enum Layer {
  Streets,
  Satellite = 4,
}
declare const enum Corner {
  TopLeft,
  BottomRight = 3,
}

declare class TileMap {
  constructor(el: string, options: MapOptions)
  readonly options: MapOptions
  add(marker: Marker): this
  layer: Layer
}

declare abstract class Control<T> {
  abstract render(value: T): string
}

declare namespace Geo {
  interface Point {
    lat: number
    lng: number
  }
  function parse(text: string): Point
  const EARTH_RADIUS: number
}

// adds to a module's types
declare module 'acorn' {
  interface Node {
    onMap?: Geo.Point
  }
}

declare global {
  interface Window {
    maps: { [id: string]: unknown }
  }
}

export declare type Place = { name: string; at: Geo.Point }
export declare interface Trip {
  from: Place
  to: Place
  units?: Units
}

/** An ambient interface as a parameter, and an ambient class as a result. */
export function open(id: string, options: MapOptions): TileMap {
  const map = createMap(id, { zoom: 3, ...options })
  map.layer = Layer.Satellite
  return map
}

/** An ambient function, an ambient namespace's type, and an ambient variable. */
export function distance(trip: Trip): string {
  const { from, to } = trip
  const km = measure([from.at.lat, from.at.lng], [to.at.lat, to.at.lng])
  return (trip.units ?? currentUnits) === 'imperial'
    ? `${(km * 0.621371).toFixed(1)} mi`
    : `${km.toFixed(1)} km`
}

/** An ambient namespace's function. */
export function place(name: string, text: string): Place {
  return { name, at: Geo.parse(text) }
}

/** A class that extends an ambient abstract one, and one with an ambient field. */
export class ScaleControl extends Control<number> {
  declare readonly owner: TileMap
  width = 100
  render(value: number): string {
    return `${value.toFixed(0)}/${this.width}`
  }
}

/** An ambient type with a parameter of its own. */
export function listen(
  all: Listeners,
  name: string,
  handler: Handler<Marker>
): number {
  return (all[name] ??= []).push(handler)
}

export const about = (): string => `maps ${VERSION}, ${Geo.EARTH_RADIUS} km`
