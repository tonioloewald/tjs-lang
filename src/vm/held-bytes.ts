/**
 * What an engine keeps for an object or a list beyond its slots and its names' text, which the heap
 * estimate counts (`estimateBytes`). Measured on Node and Bun by `engine-bytes.test.ts`, which holds
 * these to what the engines really take.
 */
import { isNumberText, NameMap, V8_HASHED_LENGTH } from './guest-key-map'

/** An object's header. */
export const OBJECT_BYTES = 24
/** An object of this many keys, before its slots: an engine starts one with room for four. */
export const objectBytes = (keys: number): number =>
  OBJECT_BYTES + 8 * Math.max(0, 4 - keys)
/**
 * A list, and the slots an engine leaves ready in it. Once a line of the VM has made a list of 25, Bun gives
 * every list that line makes room for as many: about 350 bytes for a list of one.
 */
export const LIST_BYTES = 176
/**
 * A string's header. Only the empty one takes none: the engines share a single letter too, but not one
 * that `toLowerCase` (Node) or `replace` (Bun) made. On Bun two letters are 64 bytes: a cell, and a block
 * of the allocator's that its own heap figure leaves out.
 */
export const TEXT_BYTES = 32
/** A number that is no 32-bit whole number, where a slot holds a pointer to it. */
export const FRACTION_BYTES = 16
/**
 * Any other number. Mostly its slot is all it takes, but a list on Node that has held a fraction and then
 * something that is no number keeps 16 bytes for each number in it, and nothing in the list says so.
 */
export const WHOLE_BYTES = 8
/**
 * A step in a sequence of names no object of the run has had: the engines describe each sequence
 * once and share it, and so does our own record of the sequences seen.
 */
export const NAME_STEP_BYTES = 288

/** An entry of a `Map`: its key, its value and its place in the table. */
export const ENTRY_BYTES = 64

/**
 * The same text in one piece. An engine keeps `a + b` as a node that points at both, about 32 bytes, so
 * text grown a character at a time held twelve times its length. Reading a character makes it whole, if
 * the answer is used: `charCodeAt` is dropped where it isn't.
 */
export const whole = (text: string): string =>
  text.charCodeAt(0) === 0xffff ? text.slice(0) : text

/**
 * The bytes `text` holds, wherever it stands. Every value a program keeps is measured by this, so it is
 * also where text is made whole, whatever built it.
 */
export const textBytes = (text: string): number =>
  (text.length > 0 ? TEXT_BYTES : 0) + whole(text).length * 2

/** Does a slot hold a pointer to this number, not the number? */
export const isFraction = (x: number): boolean => (x | 0) !== x
/** What a number may take beyond its slot. */
export const numberBytes = (x: number): number =>
  isFraction(x) ? FRACTION_BYTES : WHOLE_BYTES

export const isIndexText = (k: unknown): boolean =>
  isNumberText(k) && ((k as string).length === 1 || (k as string)[0] !== '0')

/**
 * The table an engine keeps for an object's number-like names. It is a list, up to the largest of
 * them: `{ '1000': x }` is 1,517 slots on Node. A key past its end makes it half as long again as
 * that key, unless it is 1,024 or more past it or the list would be mostly empty: then a table of the
 * keys there are. Added smallest first they stretch it furthest, so that is what is counted.
 */
export function indexTableBytes(indexes: number[]): number {
  if (indexes.length === 0) return 0
  const sorted = Float64Array.from(indexes).sort()
  const grown = (k: number) => Math.floor((k + 1) * 1.5) + 16
  const full = (slots: number, keys: number) => slots <= 27 * keys
  const sparse = 144 + 64 * sorted.length
  let slots = 0
  let least = 0
  for (let i = 0; i < sorted.length; i++) {
    const k = sorted[i]
    if (k < slots) continue
    const next = grown(k)
    if (k - slots < 1024 && (next <= 5000 || full(next, i + 1))) slots = next
    else {
      // where Node gives the list up, Bun goes on, to about this; and Bun keeps the list there was
      // beside the table that takes over from it
      least = 8 * slots + sparse
      if (k - slots < 1024 && k < 100_000) least = Math.max(least, 8400)
      slots = -1
      break
    }
  }
  const last = grown(sorted[sorted.length - 1])
  if (slots < 0 && full(last, sorted.length)) slots = last
  return slots < 0 ? Math.max(least, sparse) : 8 * slots
}

/**
 * What such a table costs in fuel, beside other bytes: an engine only fills it with one value. It is a
 * sixteenth: with that, 400 objects of four such names cross at 97 µs a unit on Node, where they cost
 * nothing before 0.14.16 and took 406. As memory it counts whole.
 */
export const TABLE_FUEL = 1 / 16

/** A price, and how much of it is these tables. */
export interface TablePart {
  tables: number
}

/** What an object with these names keeps for the number-like ones. */
export function indexNamesBytes(names: readonly unknown[]): number {
  let indexes: number[] | undefined
  for (const k of names) if (isIndexText(k)) (indexes ??= []).push(Number(k))
  return indexes ? indexTableBytes(indexes) : 0
}

/** The same for an object's own `Object.keys`, which list the number-like ones first. */
export function indexKeysBytes(keys: readonly string[]): number {
  if (keys.length === 0 || !isIndexText(keys[0])) return 0
  const indexes: number[] = []
  for (const k of keys) {
    if (!isIndexText(k)) break
    indexes.push(Number(k))
  }
  return indexTableBytes(indexes)
}

/**
 * What the number-like names in a JSON text come to once it is parsed, all its objects together, or
 * more than `limit` when it is. One pass, before `JSON.parse` makes any of them: one call can make
 * thousands. The text may be anything, so the pass keeps nothing for an object until it has such a
 * name: it kept a list for each `{`, and a text of those alone took half a gigabyte.
 */
export function jsonIndexBytes(text: string, limit: number): number {
  let total = 0
  let depth = 0
  // the names of the objects still open, one after another, and for each that has any, how deep it
  // is and where its names start
  const names: number[] = []
  const open: number[] = []
  const close = () => {
    total += indexTableBytes(names.splice(open.pop() as number))
    open.pop()
  }
  for (let i = 0; i < text.length && total <= limit; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x7b) depth++
    else if (c === 0x7d) {
      if (open.length > 0 && open[open.length - 2] === depth) close()
      depth--
    } else if (c === 0x22) {
      const start = i + 1
      i = textEnd(text, start)
      // ten digits at most, each of them six characters if it is escaped
      const first = text.charCodeAt(start)
      if (
        i - start > 60 ||
        !((first >= 0x30 && first <= 0x39) || first === 0x5c)
      )
        continue
      let next = i + 1
      while (text.charCodeAt(next) <= 0x20) next++
      if (text.charCodeAt(next) !== 0x3a) continue
      const name = digitsOf(text.slice(start, i))
      if (!isIndexText(name)) continue
      if (open.length === 0 || open[open.length - 2] !== depth)
        open.push(depth, names.length)
      names.push(Number(name))
    }
  }
  // a parser may have made the objects a text leaves open
  while (open.length > 0 && total <= limit) close()
  return total
}

/** Where a JSON string that starts at `from` ends: its closing quote, or the end of the text. */
function textEnd(text: string, from: number): number {
  for (let at = from; ; at++) {
    at = text.indexOf('"', at)
    if (at < 0) return text.length
    let slashes = 0
    while (at - slashes > from && text.charCodeAt(at - 1 - slashes) === 0x5c)
      slashes++
    if (slashes % 2 === 0) return at
  }
}

/** A JSON string's digits: one may be written \u0031, and nothing else in a number is escaped. */
function digitsOf(raw: string): string {
  if (!raw.includes('\\')) return raw
  let digits = ''
  for (let i = 0; i < raw.length; i++)
    if (raw[i] !== '\\') digits += raw[i]
    else if (raw.slice(i + 1, i + 5) === 'u003') {
      digits += raw[i + 5] ?? ''
      i += 5
    } else return ''
  return digits
}

/** Lists that were longer once. An engine may keep the room, so the longest a list was counts. */
const LONGEST = new WeakMap<object, number>()

/** A list was `length` long before a change that may have shortened it. */
export function noteLonger(list: unknown[], length: number): void {
  if (list.length < length && length > (LONGEST.get(list) ?? 0))
    LONGEST.set(list, length)
}

/**
 * The slots a list has room for once something was put in front of its end: an engine that moves it
 * leaves more than it needs. Bun left twice the length, and a list of 181 held 2.6 times its count.
 */
export const roomInFront = (length: number): number => Math.ceil(length * 1.5)

/** A list has room for `slots`, whatever its length. */
export function noteRoom(list: unknown[], slots: number): void {
  if (slots > slotsHeld(list)) LONGEST.set(list, slots)
}

/** The slots a list holds: those in use, or as many as it ever had. */
export const slotsHeld = (list: unknown[]): number =>
  Math.max(list.length, LONGEST.get(list) ?? 0)

/**
 * The sequences of names a run's objects have had, so that each step is charged once.
 *
 * A step is the names before it and its own name, both exact: by a hash of them, names made to meet
 * were charged as one, and a run held seven times its ceiling. So each name has a number, and each
 * sequence, and a step is a pair of those.
 */
export class NameSequences {
  private names = new NameMap<number>()
  /** for each name, by its number: the sequence it first followed, and the one it made of that */
  private after: number[] = []
  private made: number[] = []
  /** every other step, by the two numbers */
  private steps = new NameMap<number>()
  private last: readonly string[] = []
  /** the sequence each of `last`'s names ended */
  private ends: number[] = []
  private count = 0

  /** The sequence `name` makes of the sequence `at`, and the bytes that adds. */
  private step(at: number, name: string): [sequence: number, bytes: number] {
    // V8 would compare a longer one with every other (guest-key-map.ts). It is new each time: its text
    // costs two hundred times the step
    if (name.length > V8_HASHED_LENGTH) return [++this.count, NAME_STEP_BYTES]
    const id = this.names.get(name)
    if (id === undefined) {
      this.names.set(name, this.after.length)
      this.after.push(at)
      this.made.push(++this.count)
      // its text, which this record holds from now on
      return [this.count, NAME_STEP_BYTES + textBytes(name)]
    }
    if (this.after[id] === at) return [this.made[id], 0]
    const key = `s${at.toString(36)}_${id.toString(36)}`
    const known = this.steps.get(key)
    if (known !== undefined) return [known, 0]
    this.steps.set(key, ++this.count)
    return [this.count, NAME_STEP_BYTES]
  }

  /** What this object's names add. `names` are its `Object.keys`. */
  add(names: readonly string[]): number {
    const { last, ends } = this
    let same = 0
    while (same < names.length && names[same] === last[same]) same++
    if (same === names.length && same === last.length) return 0
    let total = 0
    ends.length = same
    let at = same > 0 ? ends[same - 1] : 0
    for (let i = same; i < names.length; i++) {
      if (!isIndexText(names[i])) {
        const [next, bytes] = this.step(at, names[i])
        at = next
        total += bytes
      }
      ends.push(at)
    }
    this.last = names
    return total
  }
}
