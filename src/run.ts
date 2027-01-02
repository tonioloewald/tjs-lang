/**
 * What a program made with TJS carries: the functions that its JavaScript calls, and that JavaScript may call too.
 */
import { Check, type Rule } from './fits'

export { Check, Each, Either, Fits, Ruled } from './fits'
export { Equals, SameContents } from './same'
export type { Rule } from './fits'

/** TJS's `typeof`: what JavaScript's says, and `'null'` for `null`. */
export const TypeOf = (value: unknown): string =>
  value === null ? 'null' : typeof value

/** What an `async` function gives back, if a rule accepts it: a promise is asked when it has something. */
export const Gives = <T>(
  example: unknown,
  value: T,
  place: string,
  more: string
): T =>
  typeof (value as any)?.then === 'function'
    ? ((value as any).then((its: unknown) =>
        Check(example, its, place, more)
      ) as T)
    : Check(example, value, place, more)

/** Gives a compiled rule the name it has in TJS, and what it asks, for messages. */
export const Name = (rule: Rule, name: string, says?: string): void => {
  Object.defineProperty(rule, 'name', { value: name, configurable: true })
  rule.says = says
}
