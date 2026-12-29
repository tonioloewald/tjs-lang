/**
 * TJS Code Generation Quality Tests
 *
 * Tests that generated code (from TS→TJS conversion, docs, etc.) is correct and idiomatic.
 * Focuses on output quality rather than just "doesn't crash".
 */

import { describe, it, expect } from 'bun:test'
import { fromTS } from './emitters/from-ts'
import { generateDocs } from './docs'
import { tjs } from './index'
import { createRuntime } from './runtime'

describe('TS → TJS conversion quality', () => {
  describe('function parameters', () => {
    it('converts required string param to colon syntax', () => {
      const ts = `function greet(name: string): string { return name }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('name: string')
      expect(code).not.toContain("name: ''")
    })

    it('converts required number param to colon syntax', () => {
      const ts = `function double(x: number): number { return x * 2 }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('x: number')
      expect(code).not.toContain('x: 0.0')
    })

    it('keeps an optional param optional', () => {
      const ts = `function greet(name?: string): string { return name || 'World' }`
      const { code } = fromTS(ts, { emitTJS: true })

      // `T | undefined`, NOT `?:`. TJS's `?:` is documented as "same as `name = value`"
      // (TJS-SYNTAX.md), so it is precisely the wrong spelling for a TypeScript
      // optional, which means "undefined when omitted" and never "defaults to an example".
      //
      // This briefly asserted `?:`, to fix the emitted metadata saying `required: true` for a
      // parameter the converter had just called optional. That traded a metadata bug for a
      // BEHAVIOUR bug: every optional gained its type example as a default, and radash's
      // `toKey ? toKey(item) : item` then called a truthy FunctionPredicate object. Only
      // radash's own suite caught it — the output was valid JavaScript doing the wrong thing.
      // The metadata is now fixed at its source, so the union is right on both axes.
      expect(code).toContain('name: string | undefined')
    })

    it('preserves explicit default values', () => {
      const ts = `function greet(name: string = 'World'): string { return name }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain("name = 'World'")
    })

    it('converts boolean param correctly', () => {
      const ts = `function toggle(flag: boolean): boolean { return !flag }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('flag: boolean')
    })

    it('converts optional boolean param to union with undefined', () => {
      const ts = `function greet(name: string, excited?: boolean): string { return excited ? name + '!' : name }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('excited: boolean | undefined')
    })

    it('converts array param correctly', () => {
      const ts = `function sum(nums: number[]): number { return nums.reduce((a, b) => a + b, 0) }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('nums: [number]')
    })

    it('converts object param correctly', () => {
      const ts = `function getAge(user: { name: string; age: number }): number { return user.age }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('name: string')
      expect(code).toContain('age: number')
    })

    it('handles multiple params in order', () => {
      const ts = `function add(a: number, b: number): number { return a + b }`
      const { code } = fromTS(ts, { emitTJS: true })

      // Should have both params with colon syntax
      expect(code).toMatch(/add\(a: number, b: number\)/)
    })

    it('handles mixed required and optional params', () => {
      const ts = `function fetch(url: string, timeout?: number): void { }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('url: string')
      expect(code).toContain('timeout: number | undefined')
    })
  })

  describe('return types', () => {
    it('converts string return type to -! syntax (skip signature test)', () => {
      const ts = `function getName(): string { return 'test' }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':! string')
    })

    it('converts number return type to -! syntax', () => {
      const ts = `function getCount(): number { return 42 }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':! number')
    })

    it('converts boolean return type to -! syntax', () => {
      const ts = `function isValid(): boolean { return true }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':! boolean')
    })

    it('converts object return type to -! syntax', () => {
      const ts = `function getUser(): { name: string; age: number } { return { name: '', age: 0 } }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':!')
      expect(code).toContain('name: string')
      expect(code).toContain('age: number')
    })

    it('converts array return type to -! syntax', () => {
      const ts = `function getItems(): string[] { return [] }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':! [string]')
    })

    it('omits void return type', () => {
      const ts = `function doSomething(): void { console.log('done') }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).not.toContain(':!')
      expect(code).not.toMatch(/\)\s*:/)
    })

    it('handles Promise return types by unwrapping', () => {
      const ts = `async function fetchData(): Promise<string> { return 'data' }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':! string')
      expect(code).not.toContain('Promise')
    })
  })

  describe('type aliases and interfaces', () => {
    it('converts simple interface to Type', () => {
      const ts = `interface User { name: string; age: number }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('Type User')
      expect(code).toContain("name: ''")
      expect(code).toContain('age: 0.0')
    })

    it('converts type alias to Type', () => {
      const ts = `type Point = { x: number; y: number }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('Type Point')
      expect(code).toContain('x: 0.0')
      expect(code).toContain('y: 0.0')
    })

    it('converts string literal union to Union', () => {
      const ts = `type Direction = 'up' | 'down' | 'left' | 'right'`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('Union Direction')
      expect(code).toContain("'up'")
      expect(code).toContain("'down'")
      expect(code).toContain("'left'")
      expect(code).toContain("'right'")
    })

    it('converts enum to Enum', () => {
      const ts = `enum Status { Pending, Active, Done }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('Enum Status')
      expect(code).toContain('Pending')
      expect(code).toContain('Active')
      expect(code).toContain('Done')
    })

    it('converts string enum with values', () => {
      const ts = `enum Color { Red = 'red', Green = 'green', Blue = 'blue' }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('Enum Color')
      expect(code).toContain("Red = 'red'")
      expect(code).toContain("Green = 'green'")
      expect(code).toContain("Blue = 'blue'")
    })
  })

  describe('classes', () => {
    it('converts class with constructor', () => {
      const ts = `
class User {
  name: string
  constructor(name: string) {
    this.name = name
  }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('class User')
      expect(code).toContain('constructor(name: string)')
    })

    it('strips private keyword without converting to # syntax', () => {
      const ts = `
class Counter {
  private count: number = 0
  increment() { this.count++ }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      // private keyword stripped, field name kept as-is
      expect(code).not.toContain('private')
      expect(code).not.toContain('#count')
      expect(code).toContain('this.count')
    })

    it('converts method return types', () => {
      const ts = `
class Calculator {
  add(a: number, b: number): number {
    return a + b
  }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('add(a: number, b: number):! number')
    })

    it('converts getters and setters', () => {
      const ts = `
class Box {
  private _value: number = 0
  get value(): number { return this._value }
  set value(v: number) { this._value = v }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('get value()')
      expect(code).toContain('set value(')
    })

    it('preserves extends clause', () => {
      const ts = `
class Animal {
  name: string = ''
}
class Dog extends Animal {
  bark() { return 'woof' }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('class Dog extends Animal')
    })

    it('converts static methods', () => {
      const ts = `
class MathUtils {
  static double(x: number): number {
    return x * 2
  }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('static double(x: number):! number')
    })

    it('converts async methods', () => {
      const ts = `
class Api {
  async fetch(url: string): Promise<string> {
    return ''
  }
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('async fetch')
      expect(code).toContain(':! string')
    })
  })

  describe('nullable types', () => {
    it('converts T | null to T | null', () => {
      const ts = `function maybe(x: string | null): string | null { return x }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('string | null')
    })

    it('converts T | undefined to T | undefined', () => {
      const ts = `function maybe(x: number | undefined): number | undefined { return x }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('number | undefined')
    })
  })

  describe('function body preservation', () => {
    it('strips type assertions from body', () => {
      const ts = `function cast(x: any): string { return x as string }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('return x')
      expect(code).not.toContain('as string')
    })

    it('strips angle bracket assertions from body', () => {
      const ts = `function cast(x: any): string { return <string>x }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('return x')
      // The angle bracket syntax gets stripped
    })

    it('preserves async/await', () => {
      const ts = `async function delay(ms: number): Promise<void> { await new Promise(r => setTimeout(r, ms)) }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('async function')
      expect(code).toContain('await')
    })
  })

  describe('arrow functions', () => {
    it('converts const arrow function to function declaration', () => {
      const ts = `const double = (x: number): number => x * 2`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('function double')
      expect(code).toContain('x: number')
      expect(code).toContain(':! number')
    })

    it('converts arrow function with block body', () => {
      const ts = `const add = (a: number, b: number): number => { return a + b }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('function add')
      expect(code).toContain('return a + b')
    })
  })

  describe('warnings', () => {
    it('warns about generic type parameters', () => {
      const ts = `function identity<T>(x: T): T { return x }`
      const { warnings } = fromTS(ts, { emitTJS: true })

      expect(warnings).toBeDefined()
      expect(warnings?.some((w) => w.includes('Generic type parameter'))).toBe(
        true
      )
    })

    it('warns about unknown types', () => {
      const ts = `function use(x: SomeUnknownType): void { }`
      const { warnings } = fromTS(ts, { emitTJS: true })

      expect(warnings).toBeDefined()
      expect(warnings?.some((w) => w.includes('Unknown type'))).toBe(true)
    })
  })
})

describe('TJS → JS transpilation quality', () => {
  describe('colon syntax transformation', () => {
    it('strips colon type annotations from output (required params get no default)', () => {
      const source = `function greet(name: 'World') { return name }`
      const { code } = tjs(source)

      // Required params (`:` syntax) should have no default in JS
      expect(code).toContain('function greet(name)')
      expect(code).not.toContain("name: 'World'")
      // `const __cv_name = …` (the check's alias) is not a default; a word boundary tells them apart.
      expect(code).not.toMatch(/(?<![\w$])name = /)
    })

    it('preserves defaults for optional params (= syntax)', () => {
      const source = `function greet(name = 'World') { return name }`
      const { code } = tjs(source)

      expect(code).toContain("name = 'World'")
    })
  })

  describe('__tjs metadata', () => {
    it('includes param types in metadata', () => {
      const source = `function greet(name: 'World'): 'World' { return name }`
      const { code, types } = tjs(source)

      expect(code).toContain('__tjs')
      // types is now keyed by function name
      expect(types?.greet?.params?.name?.type?.kind).toBe('string')
    })

    it('includes return type in metadata', () => {
      const source = `function double(x: 0): 0 { return x * 2 }`
      const { code, types } = tjs(source)

      expect(code).toContain('__tjs')
      // types is now keyed by function name
      expect(types?.double?.returns?.kind).toBe('integer')
    })

    it('marks required params correctly', () => {
      const source = `function required(a: 0, b = 0) { return a + b }`
      const { types } = tjs(source)

      // types is now keyed by function name
      expect(types?.required?.params?.a?.required).toBe(true)
      expect(types?.required?.params?.b?.required).toBe(false)
    })
  })
})

describe('documentation generation quality', () => {
  describe('function signatures', () => {
    it('preserves original signature in markdown', () => {
      const source = `function greet(name: 'World'): '' { return name }`
      const { markdown } = generateDocs(source)

      // Signature is preserved as-is - the types ARE the docs
      expect(markdown).toContain("function greet(name: 'World'): ''")
    })

    it('preserves optional params with defaults', () => {
      const source = `function greet(name = 'World'): '' { return name }`
      const { markdown } = generateDocs(source)

      expect(markdown).toContain("name = 'World'")
    })
  })

  describe('signature as documentation', () => {
    it('shows params in signature', () => {
      const source = `function add(a: 0, b: 0): 0 { return a + b }`
      const { markdown } = generateDocs(source)

      expect(markdown).toContain('a: 0')
      expect(markdown).toContain('b: 0')
    })

    it('shows return type in signature', () => {
      const source = `function double(x: 0): 0 { return x * 2 }`
      const { markdown } = generateDocs(source)

      expect(markdown).toContain(': 0')
    })
  })
})

describe('round-trip quality', () => {
  it('TS → TJS → JS produces valid code', () => {
    const ts = `function add(a: number, b: number): number { return a + b }`

    // TS → TJS
    const { code: tjsCode } = fromTS(ts, { emitTJS: true })
    expect(tjsCode).toContain('function add')

    // TJS → JS
    const { code: jsCode } = tjs(tjsCode)
    expect(jsCode).toContain('function add')
    expect(jsCode).toContain('__tjs')

    // Should be evaluable
    const fn = new Function(jsCode + '; return add')()
    expect(fn(2, 3)).toBe(5)
  })

  it('preserves semantics through conversion', () => {
    // Use -! to skip signature test since we're testing round-trip semantics,
    // not that the return example matches (TS->TJS can't infer actual return values)
    const ts = `
function greet(name: string, excited?: boolean): string {
  return excited ? name + '!' : name
}
`
    const { code: tjsCode } = fromTS(ts, { emitTJS: true })
    // Replace -> with -! to skip signature validation for this test
    const tjsCodeUnsafe = tjsCode.replace('-> ', '-! ')
    const { code: jsCode } = tjs(tjsCodeUnsafe)

    const fn = new Function(jsCode + '; return greet')()
    expect(fn('Hello', true)).toBe('Hello!')
    expect(fn('Hello', false)).toBe('Hello')
  })
})

// =============================================================================
// COMPREHENSIVE PIPELINE TESTS
// These tests verify each step of the transpiler pipeline independently
// =============================================================================

describe('Pipeline Step 1: TS → TJS', () => {
  // ==========================================================================
  // SANITY CHECKS - These MUST pass. If they fail, the transpiler is broken.
  // ==========================================================================
  describe('sanity checks', () => {
    it('console.log works', () => {
      const ts = `console.log('hello world')`
      const { code } = fromTS(ts, { emitTJS: true })
      expect(code).toContain("console.log('hello world')")
    })

    it('single function works', () => {
      const ts = `function add(a: number, b: number): number { return a + b }`
      const { code } = fromTS(ts, { emitTJS: true })
      expect(code).toContain('function add')
      expect(code).toContain('return a + b')
    })

    it('const declaration works', () => {
      const ts = `const x = 42`
      const { code } = fromTS(ts, { emitTJS: true })
      expect(code).toContain('const x = 42')
    })

    it('let declaration works', () => {
      const ts = `let y = 'hello'`
      const { code } = fromTS(ts, { emitTJS: true })
      expect(code).toContain("let y = 'hello'")
    })

    it('function + console.log works', () => {
      const ts = `
function greet(name: string): string { return 'Hi ' + name }
console.log(greet('World'))
`
      const { code } = fromTS(ts, { emitTJS: true })
      expect(code).toContain('function greet')
      expect(code).toContain("console.log(greet('World'))")
    })

    it('multiple statements all preserved', () => {
      const ts = `
const PI = 3.14159
function circle(r: number): number { return PI * r * r }
const area = circle(10)
console.log(area)
`
      const { code } = fromTS(ts, { emitTJS: true })
      expect(code).toContain('const PI = 3.14159')
      expect(code).toContain('function circle')
      expect(code).toContain('const area = circle(10)')
      expect(code).toContain('console.log(area)')
    })
  })

  describe('multiple functions in one file', () => {
    it('transpiles multiple functions correctly', () => {
      const ts = `
function add(a: number, b: number): number {
  return a + b
}

function multiply(a: number, b: number): number {
  return a * b
}

function greet(name: string): string {
  return 'Hello, ' + name
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      // All functions should be present (TS transpiler uses :! to skip signature tests)
      expect(code).toContain('function add(a: number, b: number):! number')
      expect(code).toContain('function multiply(a: number, b: number):! number')
      expect(code).toContain('function greet(name: string):! string')

      // Should be valid TJS (no TypeScript syntax remaining)
      expect(code).not.toContain(': 0.0')
      expect(code).not.toContain(": ''")
    })

    it('preserves function order', () => {
      const ts = `
function first(): void { }
function second(): void { }
function third(): void { }
`
      const { code } = fromTS(ts, { emitTJS: true })

      const firstIdx = code.indexOf('function first')
      const secondIdx = code.indexOf('function second')
      const thirdIdx = code.indexOf('function third')

      expect(firstIdx).toBeLessThan(secondIdx)
      expect(secondIdx).toBeLessThan(thirdIdx)
    })

    it('preserves non-function statements between functions', () => {
      const ts = `
function first(): number { return 1 }
const MULTIPLIER = 10
function second(): number { return first() * MULTIPLIER }
console.log(second())
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('function first')
      expect(code).toContain('const MULTIPLIER = 10')
      expect(code).toContain('function second')
      expect(code).toContain('console.log(second())')

      // Order matters
      const firstIdx = code.indexOf('function first')
      const multIdx = code.indexOf('const MULTIPLIER')
      const secondIdx = code.indexOf('function second')
      const logIdx = code.indexOf('console.log')

      expect(firstIdx).toBeLessThan(multIdx)
      expect(multIdx).toBeLessThan(secondIdx)
      expect(secondIdx).toBeLessThan(logIdx)
    })
  })

  describe('output is valid TJS syntax', () => {
    it('uses colon syntax for required params', () => {
      const ts = `function test(x: number, y: string): void { }`
      const { code } = fromTS(ts, { emitTJS: true })

      // TJS uses example values, not type names
      expect(code).toContain('x: number')
      expect(code).toContain('y: string')
      expect(code).not.toContain('x: 0.0')
      expect(code).not.toContain("y: ''")
    })

    it('uses union with undefined for optional params', () => {
      const ts = `function test(x?: number, y?: string): void { }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('x: number | undefined')
      expect(code).toContain('y: string | undefined')
    })

    it('uses -! syntax for return types (skip signature test)', () => {
      const ts = `function test(): number { return 42 }`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain(':! number')
      expect(code).not.toContain(': 0.0')
    })

    it('no TypeScript syntax remains in output', () => {
      const ts = `
interface User { name: string; age: number }
type Status = 'active' | 'inactive'
function process(user: User, status: Status): boolean {
  return status === 'active'
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      // No TS-specific syntax
      expect(code).not.toMatch(/:\s*string\b/)
      expect(code).not.toMatch(/:\s*number\b/)
      expect(code).not.toMatch(/:\s*boolean\b/)
      expect(code).not.toContain('interface ')
    })
  })

  describe('complex TypeScript patterns', () => {
    it('handles nested object types', () => {
      const ts = `
function getAddress(user: { name: string; address: { street: string; city: string } }): string {
  return user.address.city
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('name: string')
      expect(code).toContain('street: string')
      expect(code).toContain('city: string')
    })

    it('handles array of objects', () => {
      const ts = `
function getNames(users: { name: string; age: number }[]): string[] {
  return users.map(u => u.name)
}
`
      const { code } = fromTS(ts, { emitTJS: true })

      expect(code).toContain('[{')
      expect(code).toContain('name: string')
      expect(code).toContain('age: number')
    })
  })
})

describe('Pipeline Step 2: TJS → JS', () => {
  describe('multiple functions in one file', () => {
    it('transpiles multiple functions correctly', () => {
      // Use -! to skip signature tests (we're testing transpilation, not return values)
      const tjsSource = `
function add(a: 0, b: 0):! 0 {
  return a + b
}

function multiply(a: 0, b: 0):! 0 {
  return a * b
}

function greet(name: ''):! '' {
  return 'Hello, ' + name
}
`
      const { code, types } = tjs(tjsSource)

      // All functions should be present in output
      expect(code).toContain('function add')
      expect(code).toContain('function multiply')
      expect(code).toContain('function greet')

      // All functions should have __tjs metadata
      expect(code).toContain('add.__tjs')
      expect(code).toContain('multiply.__tjs')
      expect(code).toContain('greet.__tjs')

      // Types object should have all functions
      expect(types).toHaveProperty('add')
      expect(types).toHaveProperty('multiply')
      expect(types).toHaveProperty('greet')
    })

    it('each function has correct metadata', () => {
      // Use -! to skip signature tests
      const tjsSource = `
function add(a: 0, b: 0):! 0 {
  return a + b
}

function greet(name: '', excited = false):! '' {
  return excited ? name + '!' : name
}
`
      const { types } = tjs(tjsSource)

      // add function
      expect(types?.add?.params?.a?.required).toBe(true)
      expect(types?.add?.params?.b?.required).toBe(true)
      expect(types?.add?.returns?.kind).toBe('integer')

      // greet function
      expect(types?.greet?.params?.name?.required).toBe(true)
      expect(types?.greet?.params?.excited?.required).toBe(false)
      expect(types?.greet?.returns?.kind).toBe('string')
    })
  })

  describe('output is valid JavaScript', () => {
    it('produces executable JavaScript', () => {
      // Use -! to skip signature test
      const tjsSource = `
function double(x: 0):! 0 {
  return x * 2
}
`
      const { code } = tjs(tjsSource)

      // Should be valid JS we can execute
      const fn = new Function(code + '; return double')()
      expect(fn(21)).toBe(42)
    })

    it('includes runtime validation', () => {
      // Use -! to skip signature test
      const tjsSource = `
function greet(name: ''):! '' {
  return 'Hello, ' + name
}
`
      const { code } = tjs(tjsSource)

      // Should have type checking in the function body
      expect(code).toContain('typeof')
      // Should use __tjs.typeError() for proper monadic errors
      expect(code).toContain('__tjs.typeError')
      // Should check for error pass-through
      expect(code).toContain('instanceof Error')
    })

    it('__tjs metadata is valid JSON structure', () => {
      // Use -! to skip signature test
      const tjsSource = `
function test(a: 0, b: ''):! true {
  return a > 0
}
`
      const { code } = tjs(tjsSource)

      // Extract the __tjs assignment
      const match = code.match(/test\.__tjs\s*=\s*(\{[\s\S]*?\});?\s*$/)
      expect(match).toBeTruthy()

      // Should be parseable as JSON (when we remove trailing semicolon)
      const jsonStr = match![1]
      expect(() => JSON.parse(jsonStr)).not.toThrow()
    })
  })

  describe('functions with tests', () => {
    it('runs inline tests during transpilation', () => {
      // Use -! to skip signature test - we only want to count explicit tests
      const tjsSource = `
function add(a: 0, b: 0):! 0 {
  return a + b
}

test 'add works' {
  expect(add(2, 3)).toBe(5)
}
`
      const { testResults } = tjs(tjsSource, { runTests: 'report' })

      expect(testResults).toBeDefined()
      // Should have 1 explicit test (signature test is skipped with -!)
      expect(testResults?.filter((t) => !t.isSignatureTest).length).toBe(1)
      expect(testResults?.find((t) => !t.isSignatureTest)?.passed).toBe(true)
    })
  })

  describe('structural equality (== and !=)', () => {
    // NOTE: As of the mode inversion, JS semantics are the default.
    // TjsEquals directive enables structural equality transformation.

    it('preserves == as-is by default (JS semantics)', () => {
      const tjsSource = `function isEqual(a: {x: 0}, b: {x: 0}):! true { return a == b }`
      const { code } = tjs(tjsSource)

      // Without TjsEquals, == is NOT transformed
      expect(code).not.toContain('Is(')
      expect(code).toContain('==')
    })

    it('transforms == to Eq()', () => {
      const tjsSource = `function isEqual(a: {x: 0}, b: {x: 0}):! true { return a == b }`
      const { code } = tjs(tjsSource)

      // Should transform == to Eq()
      expect(code).toContain('Eq(')
      // Should add Eq import at top
      expect(code).toContain('Eq')
    })

    it('transforms != to NotEq()', () => {
      const tjsSource = `function notEqual(a: {x: 0}, b: {x: 0}):! true { return a != b }`
      const { code } = tjs(tjsSource)

      // Should transform != to NotEq()
      expect(code).toContain('NotEq(')
      expect(code).toContain('NotEq')
    })

    it('preserves === for identity comparison', () => {
      const tjsSource = `function isSame(a: {x: 0}, b: {x: 0}):! true { return a === b }`
      const { code } = tjs(tjsSource)

      // Should preserve === unchanged
      expect(code).toContain('===')
      // Should NOT transform to Is()
      expect(code).not.toContain('Is(')
    })

    it('does NOT add Is/IsNot imports when not needed', () => {
      // Use unsafe (!) to skip all validation, then no __tjs needed
      const tjsSource = `function add(! a: 0, b: 0):! 0 { return a + b }`
      const { code } = tjs(tjsSource)

      // No equality ops and fully unsafe = no __tjs reference
      expect(code).not.toContain('const { Is')
      // Note: __tjs IS now needed for typeError() in safe functions
      // But this function is fully unsafe so no validation code is added
      expect(code).not.toContain('__tjs.typeError')
    })

    it('adds only Eq when only == is used', () => {
      const tjsSource = `function eq(a: 0, b: 0):! true { return a == b }`
      const { code } = tjs(tjsSource)

      expect(code).toContain('Eq(')
      expect(code).toContain('Eq')
      expect(code).not.toContain('NotEq')
    })

    it('adds only NotEq when only != is used', () => {
      const tjsSource = `function neq(a: 0, b: 0):! true { return a != b }`
      const { code } = tjs(tjsSource)

      expect(code).toContain('NotEq(')
      expect(code).toContain('NotEq')
    })

    it('adds both Eq and NotEq when both == and != are used', () => {
      const tjsSource = `function test(a: 0, b: 0):! true { return a == b || a != b }`
      const { code } = tjs(tjsSource)

      expect(code).toContain('Eq(')
      expect(code).toContain('NotEq(')
    })

    it('does NOT add imports for === only even', () => {
      const tjsSource = `function strict(a: 0, b: 0):! true { return a === b }`
      const { code } = tjs(tjsSource)

      expect(code).not.toContain('const { Is')
      expect(code).toContain('===')
    })

    it('honest equality works at runtime', async () => {
      const { installRuntime } = await import('./runtime')
      installRuntime()

      const tjsSource = `function isEqual(! a: null, b: null):! true { return a == b }`
      const { code } = tjs(tjsSource)

      const isEqual = new Function(code + '; return isEqual')()

      // Honest equality: same value = true
      expect(isEqual(1, 1)).toBe(true)
      // Different values = false
      expect(isEqual(1, 2)).toBe(false)
      // No coercion: 0 != '' (unlike JS ==)
      expect(isEqual(0, '')).toBe(false)
    })

    it('typeof transform skips string/template/comment bodies (regression)', () => {
      // Previously the typeof→TypeOf rewrite was a naive regex that also
      // mangled `'typeof x'` inside string literals. The replacement is now
      // tokenizer-aware.
      const tjsSource = `
const label = 'typeof null is null'
const tpl = \`type marker: typeof x\`
// typeof y
const t = typeof null
`
      const { code } = tjs(tjsSource)
      expect(code).toContain("'typeof null is null'")
      expect(code).toContain('`type marker: typeof x`')
      expect(code).toContain('TypeOf(null)')
    })

    it('applies TjsEquals to test/mock bodies (regression)', () => {
      // Native TJS has TjsEquals on by default. Test bodies are extracted as
      // raw text before parsing, so == inside them must also be transformed.
      const tjsSource = `const foo = '' == false

test 'top-level == is transformed' {
  expect(foo).toBe(false)
}

test '== inside test block is transformed' {
  expect('' == false).toBe(false)
  expect('' != false).toBe(true)
}

test '=== identity is preserved' {
  expect('' === false).toBe(false)
  expect(0 === 0).toBe(true)
}
`
      const { testResults } = tjs(tjsSource, { runTests: 'report' })
      const failures = (testResults || []).filter((r) => !r.passed)
      expect(failures).toEqual([])
    })
  })

  describe('ASI protection (unconditional since 2026-08-02)', () => {
    it('inserts semicolon before IIFE to prevent footgun', () => {
      const tjsSource = `function test():! 0 {
  const x = 1
  (() => console.log('iife'))()
  return x
}`
      const { code } = tjs(tjsSource)

      // Should insert semicolon before the IIFE
      expect(code).toContain(';(() =>')
    })

    it('inserts semicolon before array literal on new line', () => {
      const tjsSource = `function test():! 0 {
  const x = 1
  [1, 2, 3].forEach(console.log)
  return x
}`
      const { code } = tjs(tjsSource)

      // Should insert semicolon before the array
      expect(code).toContain(';[1, 2, 3]')
    })

    it('does NOT insert semicolon when previous line has operator', () => {
      const tjsSource = `function test():! 0 {
  const result = 1 +
    (2 + 3)
  return result
}`
      const { code } = tjs(tjsSource)

      // Should NOT add semicolon - the + continues to next line
      expect(code).not.toContain(';(2 + 3)')
      expect(code).toContain('1 +')
      expect(code).toContain('(2 + 3)')
    })

    it('does NOT insert semicolon after opening brace', () => {
      // Test that we don't add ; after [ or {
      const tjsSource = `function test():! 0 {
  const arr = [
    (x => x + 1)
  ]
  return arr[0](1)
}`
      const { code } = tjs(tjsSource)

      // Should NOT add semicolon after [
      expect(code).not.toContain('[;')
      expect(code).toContain('[\n')
    })

    it('does NOT insert semicolon after return keyword', () => {
      const tjsSource = `function test():! 0 {
  return (
    1 + 2
  )
}`
      const { code } = tjs(tjsSource)

      // Should NOT add semicolon after return
      expect(code).toContain('return (')
      expect(code).not.toContain('return\n  ;(')
    })

    it('does NOT insert semicolon after comma (multi-line array)', () => {
      const tjsSource = `function test():! [] {
  return [
    1,
    (2 + 3),
    4
  ]
}`
      const { code } = tjs(tjsSource)

      // Should NOT add semicolon after comma
      expect(code).not.toContain(';(2 + 3)')
    })

    it('TjsStrict enables TjsStandard', () => {
      const tjsSource = `TjsStrict
function test():! 0 {
  const x = 1
  (() => console.log('iife'))()
  return x
}`
      const { code } = tjs(tjsSource)

      // TjsStrict should enable TjsStandard
      expect(code).toContain(';(() =>')
    })

    it('works correctly at runtime', () => {
      const tjsSource = `function test():! 0 {
  let result = 42
  (() => { result = result + 1 })()
  return result
}`
      const { code } = tjs(tjsSource)
      const fn = new Function(code + '; return test')()

      // Should work: IIFE runs separately, doesn't try to call result
      expect(fn()).toBe(43)
    })

    it('without TjsStandard, IIFE would be footgun (JS behavior)', () => {
      // This demonstrates the footgun that TjsStandard prevents
      // Without the directive, the code passes through unchanged
      const tjsSource = `TjsCompat
function getNumber():! 0 { return 42 }
function test():! 0 {
  const x = getNumber
  (() => {})()
  return 1
}`
      const { code } = tjs(tjsSource)

      // Without TjsStandard, no semicolon is inserted
      // This means x(...) would be called with IIFE as argument
      expect(code).not.toContain(';(() =>')
    })
  })
})

describe('Full Pipeline: TS → TJS → JS', () => {
  describe('complete transformations', () => {
    it('single function through full pipeline', () => {
      // Step 1: TypeScript source
      const ts = `
function calculate(a: number, b: number, operation: string): number {
  if (operation === 'add') return a + b
  if (operation === 'multiply') return a * b
  return 0
}
`
      // Step 2: TS → TJS
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })
      expect(tjsCode).toContain('a: number')
      expect(tjsCode).toContain('b: number')
      expect(tjsCode).toContain('operation: string')
      expect(tjsCode).toContain(':! number') // TS transpiler uses :! to skip signature tests

      // Step 3: TJS → JS (already has -! from TS transpiler)
      const { code: jsCode, types } = tjs(tjsCode)

      // Verify JS output
      expect(jsCode).toContain('function calculate')
      expect(jsCode).toContain('calculate.__tjs')
      expect(types?.calculate).toBeDefined()

      // Step 4: Execute
      const fn = new Function(jsCode + '; return calculate')()
      expect(fn(5, 3, 'add')).toBe(8)
      expect(fn(5, 3, 'multiply')).toBe(15)
    })

    it('multiple functions through full pipeline', () => {
      const ts = `
function add(a: number, b: number): number {
  return a + b
}

function subtract(a: number, b: number): number {
  return a - b
}

function multiply(a: number, b: number): number {
  return a * b
}
`
      // TS → TJS
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })

      // Verify TJS has all functions
      expect(tjsCode).toContain('function add')
      expect(tjsCode).toContain('function subtract')
      expect(tjsCode).toContain('function multiply')

      // TJS → JS (already has -! from TS transpiler)
      const { code: jsCode, types } = tjs(tjsCode)

      // Verify all functions in JS
      expect(types?.add).toBeDefined()
      expect(types?.subtract).toBeDefined()
      expect(types?.multiply).toBeDefined()

      // Execute all functions
      const result = new Function(
        jsCode + '; return { add, subtract, multiply }'
      )()
      expect(result.add(10, 5)).toBe(15)
      expect(result.subtract(10, 5)).toBe(5)
      expect(result.multiply(10, 5)).toBe(50)
    })

    it('complex types through full pipeline', () => {
      const ts = `
function processUser(user: { name: string; age: number }): string {
  return user.name + ' is ' + user.age + ' years old'
}
`
      // TS → TJS
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })
      expect(tjsCode).toContain('name: string')
      expect(tjsCode).toContain('age: number')

      // TJS → JS (already has -! from TS transpiler)
      const { code: jsCode, types } = tjs(tjsCode)

      // Verify metadata captures object shape
      expect(types?.processUser?.params?.user?.type?.kind).toBe('object')
      expect(types?.processUser?.params?.user?.type?.shape?.name?.kind).toBe(
        'string'
      )
      expect(types?.processUser?.params?.user?.type?.shape?.age?.kind).toBe(
        'number'
      )

      // Execute
      const fn = new Function(jsCode + '; return processUser')()
      expect(fn({ name: 'Alice', age: 30 })).toBe('Alice is 30 years old')
    })
  })

  describe('runtime validation from TS types', () => {
    // Install runtime for MonadicError
    const { installRuntime } = require('./runtime')
    installRuntime()

    it('validates object type at runtime', () => {
      const ts = `
function greet(user: { name: string; age: number }): string {
  return 'Hello, ' + user.name
}
`
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })
      // Already has -! from TS transpiler
      const { code: jsCode } = tjs('safety inputs\n' + tjsCode)

      const greet = new Function(jsCode + '; return greet')()

      // Valid input works
      const validResult = greet({ name: 'Alice', age: 30 })
      expect(validResult).toBe('Hello, Alice')

      // Non-object input returns MonadicError (extends Error)
      const invalidResult = greet('not an object')
      expect(invalidResult).toBeInstanceOf(Error)

      // Stage 0 of dictionary defaults (docs/dictionary-defaults.md): required
      // object params now enforce their MEMBER contract, with a precise path.
      // (In real TS, greet({name: 'Bob'}) is a compile error — the runtime
      // contract now matches the static one the TS→TJS chain advertises.
      // Before 2026-07-18 this passed: validation was typeof-object only.)
      const missingProps = greet({ name: 'Bob' })
      expect(missingProps).toBeInstanceOf(Error)
      expect((missingProps as any).path).toContain('greet.user.age')
    })

    it('validates primitive types at runtime', () => {
      const ts = `
function add(a: number, b: number): number {
  return a + b
}
`
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })
      // Already has -! from TS transpiler
      const { code: jsCode } = tjs('safety inputs\n' + tjsCode)

      const add = new Function(jsCode + '; return add')()

      // Valid input works
      expect(add(2, 3)).toBe(5)

      // Invalid input returns MonadicError (extends Error)
      const invalidResult = add('two', 3)
      expect(invalidResult).toBeInstanceOf(Error)
    })
  })

  describe('metadata correctness through pipeline', () => {
    it('preserves param types through TS → TJS → JS', () => {
      const ts = `
function test(
  str: string,
  num: number,
  bool: boolean,
  arr: string[],
  obj: { x: number }
): void { }
`
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })
      const { types } = tjs(tjsCode)

      expect(types?.test?.params?.str?.type?.kind).toBe('string')
      expect(types?.test?.params?.num?.type?.kind).toBe('number')
      expect(types?.test?.params?.bool?.type?.kind).toBe('boolean')
      expect(types?.test?.params?.arr?.type?.kind).toBe('array')
      expect(types?.test?.params?.obj?.type?.kind).toBe('object')
    })

    it('preserves required vs optional through pipeline', () => {
      const ts = `
function test(required: string, optional?: number): void { }
`
      const { code: tjsCode } = fromTS(ts, { emitTJS: true })
      const { types } = tjs(tjsCode)

      expect(types?.test?.params?.required?.required).toBe(true)
      // A TS optional stays optional through the pipeline, and keeps its type. It used to
      // become `optional: number | undefined` — a REQUIRED param that tolerates undefined —
      // so this pair of assertions was the defect written down as the specification.
      expect(types?.test?.params?.optional?.required).toBe(false)
      // `union`, because the annotation genuinely IS `number | undefined`. `required: false`
      // is the part that was wrong and is fixed at its source; the descriptor kind is
      // unchanged from v0.13.6. Collapsing `T | undefined` to `T` + optional would be a
      // better descriptor for a consumer — filed in TODO.md rather than done in passing,
      // since it changes a published metadata shape.
      expect(types?.test?.params?.optional?.type?.kind).toBe('union')
    })
  })
})

/**
 * Monadic Error Handling Tests
 *
 * Critical tests for proper error propagation through function chains.
 * The monadic pattern ensures:
 * 1. Errors pass through without being processed (no work done)
 * 2. Type errors return real Error objects, not plain objects
 * 3. User code can't accidentally swallow errors as data
 */
describe('Monadic error handling', () => {
  // Install runtime globally for tests
  const { installRuntime, MonadicError } = require('./runtime')
  installRuntime() // Sets globalThis.__tjs

  describe('error pass-through (monadic propagation)', () => {
    // Propagation is decided at a FAILED type check: a value that is already a
    // MonadicError is returned unchanged. (It used to be a pre-check that returned ANY
    // `Error` from ANY function before its body ran — so a function declared to TAKE an
    // error, `e: Error` or `x: unknown`, could never receive one.) A plain `Error` where
    // something else was expected is now an honest type error, still never processed.
    const upstream = (msg: string) =>
      new MonadicError(msg, '<test>', 'integer', 'string')

    it('passes through a MonadicError input without processing', () => {
      const tjsSource = `
function double(x: 0):! 0 {
  return x * 2
}
`
      const { code } = tjs(tjsSource)
      // Runtime is already installed globally, code references globalThis.__tjs
      const double = new Function(code + '; return double')()

      // Pass an error as input
      const inputError = upstream('upstream failure')
      const result = double(inputError)

      // Should return the same error, not process it
      expect(result).toBe(inputError)
    })

    it('a plain Error where a number is expected is a TYPE error, not processed', () => {
      const { code } = tjs(`function double(x: 0):! 0 {\n  return x * 2\n}`)
      const double = new Function(code + '; return double')()
      const plain = new Error('not ours')
      const result = double(plain)
      expect(result).toBeInstanceOf(MonadicError)
      expect(result).not.toBe(plain)
      expect(result.path).toContain('double.x')
    })

    it('a function DECLARED to take an error receives one', () => {
      const { code } = tjs(
        `function describe(e: Error):! '' {\n  return 'caught: ' + e.message\n}\n` +
          `function isErr(x: any):! false {\n  return x instanceof Error\n}`
      )
      const { describe: d, isErr } = new Function(
        code + '; return { describe, isErr }'
      )()
      expect(d(new Error('boom'))).toBe('caught: boom')
      expect(d(upstream('ours'))).toBe('caught: ours')
      expect(isErr(new Error('x'))).toBe(true)
      expect(isErr(upstream('y'))).toBe(true)
    })

    it('passes through error in multi-param function', () => {
      const tjsSource = `
function add(a: 0, b: 0):! 0 {
  return a + b
}
`
      const { code } = tjs(tjsSource)
      const add = new Function(code + '; return add')()

      const inputError = upstream('bad value')

      // Error in first param
      expect(add(inputError, 5)).toBe(inputError)

      // Error in second param
      expect(add(5, inputError)).toBe(inputError)
    })

    it('propagates error through function chain', () => {
      const tjsSource = `
function step1(x: 0):! 0 {
  return x * 2
}

function step2(x: 0):! 0 {
  return x + 10
}

function step3(x: 0):! 0 {
  return x / 2
}
`
      const { code } = tjs(tjsSource)
      const fns = new Function(code + '; return { step1, step2, step3 }')()

      // Chain: step3(step2(step1(error)))
      const inputError = upstream('start with error')
      const result = fns.step3(fns.step2(fns.step1(inputError)))

      // Same error flows through all three functions
      expect(result).toBe(inputError)
    })
  })

  describe('type error emission', () => {
    it('returns MonadicError on type mismatch', () => {
      const tjsSource = `
function greet(name: ''):! '' {
  return 'Hello, ' + name
}
`
      const { code } = tjs(tjsSource)
      const greet = new Function(code + '; return greet')()

      // Pass wrong type
      const result = greet(42)

      // Should be a MonadicError (extends Error)
      expect(result).toBeInstanceOf(Error)
      expect(result).toBeInstanceOf(MonadicError)
      // Path now includes source location: "<source>:line:func.param"
      expect(result.path).toContain('greet.name')
      expect(result.expected).toBe('string')
    })

    it('includes path for nested params', () => {
      const tjsSource = `
function process({ name: '', age: 0 }):! '' {
  return name + ' is ' + age
}
`
      const { code } = tjs(tjsSource)
      const process = new Function(code + '; return process')()

      // Pass wrong type for name
      const result = process({ name: 123, age: 30 })

      expect(result).toBeInstanceOf(MonadicError)
      // Path includes source location
      expect(result.path).toContain('process.name')
    })

    it('user code cannot accidentally process error as data', () => {
      const tjsSource = `
function getData(id: 0):! { value: 0 } {
  return { value: id * 10 }
}
`
      const { code } = tjs(tjsSource)
      const getData = new Function(code + '; return getData')()

      const result = getData('not-a-number')

      // Error is an Error, not a plain object
      expect(result).toBeInstanceOf(Error)

      // Trying to access .value won't work like it would with plain object
      // This prevents accidental error swallowing
      expect(result.value).toBeUndefined()

      // But error properties are accessible
      expect(result.message).toContain('Expected integer')
    })

    it('returns MonadicError when a function param receives a non-function', () => {
      const { code } = tjs(`function f(fn = (x) => x): 0 { return fn(5) }`)
      const f = new Function(code + '; return f')()

      // Passing a function: works
      expect(f((n: number) => n * 2)).toBe(10)

      // Passing a non-function: MonadicError
      for (const bad of [42, 'hello', { x: 1 }, [1, 2], true]) {
        const result = f(bad)
        expect(result).toBeInstanceOf(MonadicError)
        expect(result.expected).toBe('function')
        expect(result.path).toContain('f.fn')
      }
    })

    describe('checkFnShape — pass-time shape check for function params', () => {
      it('passes a correctly-typed TJS function through unchanged', () => {
        // strLength has __tjs metadata declaring (string) => integer,
        // matching counter's expected shape via cross-ref inference.
        const { code } = tjs(`function strLength(s: ''): 0 { return s.length }
function map(arr: [''], counter = strLength): [0] { return arr.map(counter) }`)
        const fns = new Function(code + '\nreturn { strLength, map }')()
        expect(fns.map(['hello', 'hi'])).toEqual([5, 2])
      })

      it('returns ONE MonadicError when a typed callback has the wrong return shape', () => {
        // badFn declares (string) => boolean — counter expects (string) => integer.
        const { code } = tjs(`function strLength(s: ''): 0 { return s.length }
function badFn(s: ''): true { return true }
function map(arr: [''], counter = strLength): [0] { return arr.map(counter) }`)
        const fns = new Function(code + '\nreturn { badFn, map }')()
        const r = fns.map(['hi', 'world'], fns.badFn)
        expect(r).toBeInstanceOf(MonadicError)
        expect(r.expected).toBe('integer')
        expect(r.path).toContain('map.counter(return)')
      })

      it('passes untyped arrows through unchanged (no per-call wrapping)', () => {
        // x => false has no __tjs metadata. checkFnShape sees no metadata
        // and returns the function unchanged. The body runs unmolested
        // and returns whatever the body returns. The user's mental model:
        // "if I pass an untyped function, you trust it".
        const { code } = tjs(`function strLength(s: ''): 0 { return s.length }
function map(arr: [''], counter = strLength): [0] { return arr.map(counter) }`)
        const fns = new Function(code + '\nreturn { map }')()
        // (x) => false returns boolean for each call. Result is array of
        // booleans, NOT array of MonadicErrors. The outer return doesn't
        // validate items by default (no :?).
        const r = fns.map(['hi', 'world'], (_x: string) => false)
        expect(Array.isArray(r)).toBe(true)
        expect(r).toEqual([false, false])
      })

      it('does not emit checkFnShape when shape is empty (all-any)', () => {
        // `(x) => x` infers params=[{x: any}], returns: any
        // → nothing useful to check → emitter omits the call
        const { code: code3 } = tjs(`function h(fn = (x) => x): 0 { return 0 }`)
        expect(code3).not.toContain('__tjs.checkFnShape')
      })

      it('emits checkFnShape when only the return type is known', () => {
        // `() => 5` infers no params, returns: integer
        const { code } = tjs(`function k(make = () => 5): 0 { return make() }`)
        expect(code).toContain('__tjs.checkFnShape')
      })

      it('array param with embedded MonadicError propagates the first error', () => {
        // The "errors propagate, not accumulate" rule: when an array
        // input contains a MonadicError, the receiving function emits
        // that error directly instead of saying "expected array, got X".
        const { code } = tjs(`function first(s: ['hi']): 'hi' { return s[0] }`)
        const fns = new Function(code + '\nreturn { first }')()
        const fakeError = Object.assign(new Error('preexisting'), {
          name: 'MonadicError',
          path: 'somewhere.x',
          expected: 'integer',
          actual: 'string',
        })
        const r = fns.first([fakeError, 'world'])
        expect(r).toBeInstanceOf(Error)
        expect(r.path).toBe('somewhere.x') // the propagated error, not a new one
        expect(r.message).toBe('preexisting')
      })

      it('module-level errors do not attribute to function declaration line', () => {
        // Reported case: an error in top-level imperative code (here `x` is
        // undefined) caused signature tests to fail with `line: 1` (the
        // function declaration's line), so the editor marked line 1 instead
        // of letting the user find the actual error on line 5.
        const { testResults } = tjs(
          `function f(s: ''): 0 { return s.length }\n\nconsole.log(x)`,
          { runTests: 'report' }
        )
        const sig = testResults?.find((t) => t.isSignatureTest)
        expect(sig).toBeDefined()
        // The module couldn't execute (runtime ReferenceError on `x`), so the
        // test couldn't run → inconclusive, never a build-blocking failure.
        expect(sig?.passed).toBe(false)
        expect(sig?.inconclusive).toBe(true)
        expect(sig?.error).toContain('could not be executed')
        // Critical: no line attribution → editor won't mark a misleading line
        expect(sig?.line).toBeUndefined()
      })

      it("user's reported case: x => false passes through cleanly", () => {
        // The original frustration: `mapStrings(['hi'], x => false)` was
        // producing array of MonadicErrors. Now untyped arrows pass
        // through and the function body runs unmolested.
        const { code } = tjs(`function strLength(s: 'hello'): 5 {
  return s.length
}
function mapStrings(s: ['hello', 'foo'], counter = strLength): [5, 3] {
  return s.map(counter)
}`)
        const fns = new Function(code + '\nreturn { mapStrings }')()
        const r = fns.mapStrings(['hello', 'world'], (_x: string) => false)
        // Untyped arrow → no checks → array of booleans (no error pollution)
        expect(r).toEqual([false, false])
        expect(r.every((v: any) => v instanceof Error)).toBe(false)
      })

      it("propagates a referenced function's signature (cross-ref)", () => {
        // `counter = strLength` should give `counter` strLength's signature
        // `(s: '') => 0`, even though the AST default is just an Identifier.
        const src = `function strLength(s: ''): 0 { return s.length }
function map(arr: [''], counter = strLength): [0] { return arr.map(counter) }`
        const r = tjs(src)
        const counterType = r.types?.map?.params?.counter?.type
        expect(counterType?.kind).toBe('function')
        expect(counterType?.params).toEqual([
          { name: 's', type: { kind: 'string' } },
        ])
        expect(counterType?.returns).toEqual({ kind: 'integer' })

        // checkFnShape should be emitted (signature is non-trivial)
        expect(r.code).toContain('__tjs.checkFnShape')
      })
    })
  })

  describe('error vs valid value distinction', () => {
    it('valid values pass through normally', () => {
      const tjsSource = `
function double(x: 0):! 0 {
  return x * 2
}
`
      const { code } = tjs(tjsSource)
      const double = new Function(code + '; return double')()

      expect(double(5)).toBe(10)
      expect(double(0)).toBe(0)
      expect(double(-3)).toBe(-6)
    })

    it('distinguishes Error from error-like objects', () => {
      const tjsSource = `
function process(data: { error: false }):! { error: false } {
  return data
}
`
      const { code } = tjs(tjsSource)
      const process = new Function(code + '; return process')()

      // An object with an 'error' property should NOT be treated as an Error
      // Only actual Error instances trigger pass-through
      const errorLikeObj = { error: true, message: 'not a real error' }
      const result = process(errorLikeObj)

      // It's processed (not passed through) - returns the same object
      // because it's not an Error instance
      expect(result).toBe(errorLikeObj)

      // A MonadicError IS passed through…
      const ours = new MonadicError('ours', '<test>', 'object', 'string')
      expect(process(ours)).toBe(ours)
      // …and a plain Error that does not match the shape is a type error, not passed on
      const realError = new Error('real error')
      const errorResult = process(realError)
      expect(errorResult).toBeInstanceOf(MonadicError)
      expect(errorResult).not.toBe(realError)
    })
  })

  describe('unsafe functions skip validation entirely', () => {
    it('unsafe function skips all validation including error pass-through', () => {
      const tjsSource = `
function fastDouble(! x: 0):! 0 {
  return x * 2
}
`
      const { code } = tjs(tjsSource)
      const fastDouble = new Function(code + '; return fastDouble')()

      // Unsafe function has no validation code at all
      // JS coerces '5' to 5 for multiplication
      const result = fastDouble('5')
      expect(result).toBe(10) // '5' * 2 = 10 (JS coercion)

      // Also doesn't check for error pass-through
      const err = new Error('test')
      const errResult = fastDouble(err)
      expect(errResult).toBeNaN() // Error * 2 = NaN
    })
  })

  describe('source location tracking', () => {
    it('error includes source file and line (no debug mode)', () => {
      const tjsSource = `
function greet(name: ''):! '' {
  return 'Hello, ' + name
}
`
      const { code } = tjs(tjsSource)
      const greet = new Function(code + '; return greet')()

      const err = greet(42)
      expect(err).toBeInstanceOf(MonadicError)
      // Path includes source location
      expect(err.path).toContain('greet.name')
      // Has the standard Error stack trace (from V8/JSC)
      expect(err.stack).toBeDefined()
      expect(err.stack).toContain('MonadicError')
    })

    it('includes original TS file and line in error path (full pipeline)', () => {
      // Simulate a multi-function TS file
      const ts = `
function validate(input: string): boolean {
  return input.length > 0
}

function process(data: number): number {
  return data * 2
}

function transform(value: string): string {
  return value.toUpperCase()
}
`
      // TS → TJS with filename
      const { code: tjsCode } = fromTS(ts, {
        emitTJS: true,
        filename: 'src/processors/data.ts',
      })

      // TJS → JS — inject safety directive after the tjs annotation line
      const { code: jsCode } = tjs(
        tjsCode.replace(/(\/\* tjs <- [^*]+ \*\/)/, '$1\nsafety inputs')
      )

      // Execute and trigger errors
      const fns = new Function(
        jsCode + '; return { validate, process, transform }'
      )()

      // Each function should report its correct source line
      const validateErr = fns.validate(123) // wrong type
      expect(validateErr).toBeInstanceOf(MonadicError)
      expect(validateErr.path).toContain('src/processors/data.ts:2')
      expect(validateErr.path).toContain('validate.input')

      const processErr = fns.process('not a number')
      expect(processErr).toBeInstanceOf(MonadicError)
      expect(processErr.path).toContain('src/processors/data.ts:6')
      expect(processErr.path).toContain('process.data')

      const transformErr = fns.transform(42)
      expect(transformErr).toBeInstanceOf(MonadicError)
      expect(transformErr.path).toContain('src/processors/data.ts:10')
      expect(transformErr.path).toContain('transform.value')
    })

    it('preserves line annotations through TJS intermediate', () => {
      // TJS with explicit line annotations (as if from TS transpilation)
      const tjsSource = `/* tjs <- lib/utils.ts */
safety inputs

/* line 15 */
function helper(x: 0):! 0 {
  return x + 1
}
`
      const { code } = tjs(tjsSource)

      // Metadata should reference the original file and line
      expect(code).toContain('"source": "lib/utils.ts:15"')

      // Error paths should include the source
      const helper = new Function(code + '; return helper')()
      const err = helper('wrong')
      expect(err.path).toBe('lib/utils.ts:15:helper.x')
    })

    it('captures TJS call stack with callStacks enabled', () => {
      const { configure } = require('./runtime')

      // Enable call stack tracking
      configure({ callStacks: true })

      try {
        const tjsSource = `/* tjs <- src/chain.ts */
safety inputs

/* line 10 */
function outer(x: 0):! 0 {
  return middle(x * 2)
}

/* line 20 */
function middle(x: 0):! 0 {
  return inner(x + 10)
}

/* line 30 */
function inner(x: ''):! '' {
  return x.toUpperCase()
}
`
        const { code } = tjs(tjsSource)
        const fns = new Function(code + '; return { outer, middle, inner }')()

        // outer(5): middle(10): inner(20) fails (20 is not a string)
        const err = fns.outer(5)

        expect(err).toBeInstanceOf(MonadicError)
        expect(err.path).toBe('src/chain.ts:30:inner.x')

        // Call stack should show the chain with source locations
        expect(err.callStack).toBeDefined()
        expect(err.callStack).toContain('src/chain.ts:10:outer')
        expect(err.callStack).toContain('src/chain.ts:20:middle')
        expect(err.callStack).toContain('src/chain.ts:30:inner')
      } finally {
        configure({ debug: false, callStacks: false })
      }
    })

    it('does not capture call stack when debug mode is off', () => {
      const { configure } = require('./runtime')

      // Ensure debug mode is off
      configure({ debug: false })

      const tjsSource = `
function test(x: 0):! 0 {
  return x * 2
}
`
      const { code } = tjs(tjsSource)
      const test = new Function(code + '; return test')()

      const err = test('wrong')
      expect(err).toBeInstanceOf(MonadicError)
      // No call stack when debug is off
      expect(err.callStack).toBeUndefined()
    })
  })

  describe('stack management', () => {
    it('stack is empty after successful calls', () => {
      const { configure, resetRuntime } = require('./runtime')
      resetRuntime()
      configure({ debug: true })

      try {
        const { code } = tjs(`
function add(a: 0, b: 0):! 0 {
  return a + b
}
`)
        const add = new Function(code + '; return add')()

        add(1, 2)
        add(3, 4)
        add(5, 6)

        // Stack must be empty — no stale entries from successful calls
        expect(globalThis.__tjs.getStack()).toEqual([])
      } finally {
        resetRuntime()
      }
    })

    it('stack is clean after error propagates back up', () => {
      const { configure, resetRuntime } = require('./runtime')
      resetRuntime()
      configure({ debug: true })

      try {
        const { code } = tjs(`/* tjs <- src/app.ts */
safety inputs
/* line 1 */
function outer(x: 0):! 0 {
  return inner(x)
}
/* line 5 */
function inner(x: ''):! '' {
  return x.toUpperCase()
}
`)
        const fns = new Function(code + '; return { outer, inner }')()
        const err = fns.outer(42)

        expect(err).toBeInstanceOf(MonadicError)
        // Stack must be empty after error has propagated back
        expect(globalThis.__tjs.getStack()).toEqual([])
      } finally {
        resetRuntime()
      }
    })

    it('no stale entries after mixed success and error calls', () => {
      const { configure, resetRuntime } = require('./runtime')
      resetRuntime()
      configure({ debug: true })

      try {
        const { code } = tjs(`
function greet(name: ''):! '' {
  return 'Hello, ' + name
}
`)
        const greet = new Function(code + '; return greet')()

        // Successful calls
        greet('Alice')
        greet('Bob')

        // Error call
        const err = greet(42)
        expect(err).toBeInstanceOf(MonadicError)

        // More successful calls
        greet('Charlie')

        // Stack must be empty throughout
        expect(globalThis.__tjs.getStack()).toEqual([])
      } finally {
        resetRuntime()
      }
    })

    it('call stack reflects chain when error occurs at depth', () => {
      const { configure, resetRuntime } = require('./runtime')
      resetRuntime()
      configure({ debug: true })

      try {
        const { code } = tjs(`/* tjs <- src/pipeline.ts */
safety inputs
/* line 1 */
function a(x: 0):! 0 { return b(x) }
/* line 3 */
function b(x: 0):! 0 { return c(x) }
/* line 5 */
function c(x: 0):! 0 { return d(x) }
/* line 7 */
function d(x: ''):! '' { return x.toUpperCase() }
`)
        const fns = new Function(code + '; return { a, b, c, d }')()
        const err = fns.a(99)

        expect(err).toBeInstanceOf(MonadicError)
        expect(err.path).toBe('src/pipeline.ts:7:d.x')

        // Call stack includes all functions in the chain
        expect(err.callStack).toEqual([
          'src/pipeline.ts:1:a',
          'src/pipeline.ts:3:b',
          'src/pipeline.ts:5:c',
          'src/pipeline.ts:7:d',
        ])
      } finally {
        resetRuntime()
      }
    })
  })

  describe('input-side error propagation', () => {
    it('error from inner function caught by outer input check', () => {
      const { code } = tjs(`
function step1(x: ''):! '' {
  return x.toUpperCase()
}

function step2(x: ''):! '' {
  return x + '!'
}
`)
      const fns = new Function(code + '; return { step1, step2 }')()

      // step1(42) returns MonadicError, step2 receives it as input
      const err = fns.step2(fns.step1(42))

      expect(err).toBeInstanceOf(MonadicError)
      // Error originated in step1, not step2
      expect(err.path).toContain('step1.x')
    })

    it('error identity preserved through chain', () => {
      const { code } = tjs(`
function a(x: ''):! '' { return x }
function b(x: ''):! '' { return x }
function c(x: ''):! '' { return x }
`)
      const fns = new Function(code + '; return { a, b, c }')()

      // Create error at a, flow through b and c
      const originalError = fns.a(42)
      expect(originalError).toBeInstanceOf(MonadicError)

      const throughB = fns.b(originalError)
      const throughC = fns.c(throughB)

      // Same object reference all the way through
      expect(throughB).toBe(originalError)
      expect(throughC).toBe(originalError)
    })

    it('multi-level nested call propagation', () => {
      const { code } = tjs(`
function validate(x: ''):! '' { return x }
function transform(x: ''):! '' { return x.toUpperCase() }
function format(x: ''):! '' { return x + '!' }
`)
      const fns = new Function(
        code + '; return { validate, transform, format }'
      )()

      // format(transform(validate(42)))
      // validate(42) → error, transform(error) → pass-through, format(error) → pass-through
      const result = fns.format(fns.transform(fns.validate(42)))

      expect(result).toBeInstanceOf(MonadicError)
      expect(result.path).toContain('validate.x')
    })

    it('error short-circuits function body', () => {
      const { code } = tjs(`
function process(x: ''):! '' {
  globalThis.__test_body_ran = true
  return x.toUpperCase()
}
`)
      globalThis.__test_body_ran = false
      const process = new Function(code + '; return process')()

      // Pass an error — body should NOT execute
      const inputError = new MonadicError(
        'upstream',
        'upstream.x',
        'string',
        'number'
      )
      const result = process(inputError)

      expect(result).toBe(inputError)
      expect(globalThis.__test_body_ran).toBe(false)

      delete globalThis.__test_body_ran
    })
  })

  describe('return type default keys', () => {
    it('signature test passes when optional key is absent', () => {
      const result = tjs(`
function divide(a: 10, b: 2): { value: 5, error = '' } {
  return { value: a / b }
}
`)
      const sigTests = result.testResults?.filter((t) => t.isSignatureTest)
      expect(sigTests?.length).toBe(1)
      expect(sigTests?.[0].passed).toBe(true)
    })

    it('signature test passes when optional key is present', () => {
      const result = tjs(`
function divide(a: 10, b: 0): { value: 0, error = 'Division by zero' } {
  if (b === 0) return { value: 0, error: 'Division by zero' }
  return { value: a / b }
}
`)
      const sigTests = result.testResults?.filter((t) => t.isSignatureTest)
      expect(sigTests?.length).toBe(1)
      expect(sigTests?.[0].passed).toBe(true)
    })

    it('works with non-string defaults', () => {
      const result = tjs(`
function lookup(key: 'x'): { value: 'found', count = 0 } {
  return { value: 'found' }
}
`)
      const sigTests = result.testResults?.filter((t) => t.isSignatureTest)
      expect(sigTests?.length).toBe(1)
      expect(sigTests?.[0].passed).toBe(true)
    })

    it('required keys still fail when absent', () => {
      // Transpiler throws on signature test failure, so we catch it
      expect(() =>
        tjs(`
function broken(x: 0): { value: 0, error = '' } {
  return { error: 'oops' }
}
`)
      ).toThrow(/Expected.*got/)
    })

    it('inline tests can check default keys', () => {
      const result = tjs(`
function divide(a: 10, b: 2): { value: 5, error = '' } {
  if (b === 0) return { value: NaN, error: 'Division by zero' }
  return { value: a / b }
}

test 'divide by zero returns error' {
  const r = divide(10, 0)
  expect(r.error).toBe('Division by zero')
}

test 'normal division works' {
  const r = divide(10, 2)
  expect(r.value).toBe(5)
}
`)
      const blockTests = result.testResults?.filter((t) => !t.isSignatureTest)
      expect(blockTests?.length).toBe(2)
      expect(blockTests?.every((t) => t.passed)).toBe(true)
    })

    it('type metadata parses return type with defaults', () => {
      const result = tjs(`
function divide(a: 10, b: 2): { value: 5, error = '' } {
  return { value: a / b }
}
`)
      const divideType = result.types?.divide
      expect(divideType).toBeDefined()
      expect(divideType?.returns?.kind).toBe('object')
      expect(divideType?.returns?.shape?.value?.kind).toBe('integer')
      expect(divideType?.returns?.shape?.error?.kind).toBe('string')
    })

    it('-? runtime validation passes when optional key is absent', () => {
      const result = tjs(`
function divide(a: 10, b: 2):? { value: 5, error = '' } {
  return { value: a / b }
}
`)
      // Runtime already installed by parent describe block
      const fn = new Function(result.code + '\nreturn divide')()
      // Should pass — error key defaults to ''
      const r = fn(10, 2)
      expect(r.value).toBe(5)
      expect(r).not.toBeInstanceOf(MonadicError)
    })

    it('-? with simple return type rejects wrong type at runtime', () => {
      // Use a simple return type (string) where checkType works
      const result = tjs(`
function greet(name: 'World'):? 'Hello, World' {
  return 'Hello, ' + name
}
`)
      const fn = new Function(result.code + '\nreturn greet')()
      const good = fn('Bob')
      expect(good).toBe('Hello, Bob')
      // Wrong input type returns MonadicError (input validation)
      const bad = fn(42)
      expect(bad).toBeInstanceOf(MonadicError)
    })

    it('__tjs metadata includes return defaults', () => {
      const result = tjs(`
function divide(a: 10, b: 2):? { value: 5, error = '' } {
  return { value: a / b }
}
`)
      expect(result.code).toContain('"defaults"')
      expect(result.code).toContain('"error"')
    })
  })

  describe('union param JS output', () => {
    it('required union param has no default in JS', () => {
      const result = tjs('function f(x: false | undefined) { return x }')
      expect(result.code).toContain('function f(x)')
      expect(result.code).not.toMatch(/x = false/)
      expect(result.code).not.toMatch(/x = false \| undefined/)
    })

    it('optional union param keeps first value as default', () => {
      const result = tjs('function f(x = false | undefined) { return x }')
      expect(result.code).toContain('x = false')
      expect(result.code).not.toMatch(/x = false \| undefined/)
    })

    it('generates union type check for required union param', () => {
      const result = tjs('function f(x: false | undefined) { return x }')
      expect(result.code).toContain("typeof __cv_x !== 'boolean'")
      expect(result.code).toContain('x !== undefined')
    })

    it('generates nullable integer check for int|null', () => {
      const result = tjs('function f(x: 0 | null) { return x }')
      expect(result.code).toContain('function f(x)')
      // 0 | null is parsed as { kind: 'integer', nullable: true }, not a union
      expect(result.code).toContain("'integer'")
      // Nullable types skip the check when value is null
      expect(result.metadata?.f?.params?.x?.type?.nullable).toBe(true)
    })

    it('preserves | in function body (bitwise OR)', () => {
      const result = tjs('function f(x: 0) { return x | 0xFF }')
      expect(result.code).toContain('x | 0xFF')
    })

    it('preserves union metadata despite stripping from JS', () => {
      const result = tjs('function f(x: false | undefined) { return x }')
      const meta = result.metadata?.f
      expect(meta).toBeDefined()
      expect(meta.params.x.type.kind).toBe('union')
    })
  })
})

describe('TS overloads → TJS → JS full pipeline', () => {
  it('dispatches by arity at runtime', () => {
    const tsSource = `
      function greet(name: string): string;
      function greet(name: string, greeting: string): string;
      function greet(name: any, greeting?: any): string {
        return greeting ? greeting + ', ' + name : 'Hello, ' + name;
      }
    `
    const tjsResult = fromTS(tsSource, { emitTJS: true })
    const jsResult = tjs(tjsResult.code)

    const savedTjs = globalThis.__tjs
    const { createRuntime } = require('./runtime')
    try {
      globalThis.__tjs = createRuntime()
      const code = jsResult.code.replace(/^const __tjs =.*\n/m, '')
      const fn = new Function('__tjs', code + '; return greet')(
        globalThis.__tjs
      )
      expect(fn('World')).toBe('Hello, World')
      expect(fn('World', 'Hi')).toBe('Hi, World')
    } finally {
      globalThis.__tjs = savedTjs
    }
  })

  it('dispatches by type at same arity', () => {
    const tsSource = `
      function process(x: string): string;
      function process(x: number): number;
      function process(x: any): any {
        if (typeof x === 'string') return x.toUpperCase();
        return x * 2;
      }
    `
    const tjsResult = fromTS(tsSource, { emitTJS: true })
    const jsResult = tjs(tjsResult.code)

    const savedTjs = globalThis.__tjs
    const { createRuntime } = require('./runtime')
    try {
      globalThis.__tjs = createRuntime()
      const code = jsResult.code.replace(/^const __tjs =.*\n/m, '')
      const fn = new Function('__tjs', code + '; return process')(
        globalThis.__tjs
      )
      expect(fn('hello')).toBe('HELLO')
      expect(fn(42)).toBe(84)
    } finally {
      globalThis.__tjs = savedTjs
    }
  })
})

describe('rest parameter metadata', () => {
  it('should capture typed rest param in metadata', () => {
    const result = tjs(`function sum(...nums: [0]): 0 { return 0 }`, {
      runTests: false,
    })
    const info = result.types.sum
    expect(info.params.nums).toBeDefined()
    expect(info.params.nums.type.kind).toBe('array')
    expect(info.params.nums.type.items?.kind).toBe('integer')
    expect(info.params.nums.required).toBe(false)
  })

  it('should capture rest param with float array type', () => {
    const result = tjs(
      `function mean(...values: [1.0, 2.0]): 0.0 { return 0 }`,
      { runTests: false }
    )
    const info = result.types.mean
    expect(info.params.values).toBeDefined()
    expect(info.params.values.type.kind).toBe('array')
    expect(info.params.values.type.items?.kind).toBe('number')
  })

  it('should capture heterogeneous rest param as union', () => {
    const result = tjs(
      `function log(...args: ['hello', 42, true]): 0 { return 0 }`,
      { runTests: false }
    )
    const info = result.types.log
    expect(info.params.args.type.kind).toBe('array')
    expect(info.params.args.type.items?.kind).toBe('union')
    expect(info.params.args.type.items?.members).toHaveLength(3)
  })

  it('should capture untyped rest param as bare array', () => {
    const result = tjs(`function collect(...args) { return args }`, {
      runTests: false,
    })
    const info = result.types.collect
    expect(info.params.args).toBeDefined()
    expect(info.params.args.type.kind).toBe('array')
  })

  describe('no `var` (abolished as a mode 2026-08-02 — now unconditional)', () => {
    it('rejects var declarations without any directive', () => {
      expect(() => tjs('var x = 1')).toThrow(/`?var`? is not allowed/)
    })

    // `unsafe var` WAS the deliberate exception. 063371b decided there is none (var and eval
    // are refused outright; the marker is deprecated), and the docs and diagnostics said "no
    // escape" while this still compiled (0.14.0-rc.4 pre-tag review m2).
    it('`unsafe var` is refused too: there is no escape', () => {
      expect(() => tjs('unsafe var x = 1')).toThrow(/`?var`? is not allowed/)
    })

    it('`unsafe eval(s)` is refused: there is no escape', () => {
      expect(() =>
        tjs('function f(s: "") { return unsafe eval(s) }', { runTests: false })
      ).toThrow(/eval/)
    })

    it('plain JS (dialect js) keeps var and eval: TJS stays a superset', () => {
      expect(() =>
        tjs('var x = 1\nfunction f(s) { return eval(s) }', {
          dialect: 'js',
          runTests: false,
        })
      ).not.toThrow()
    })

    it('allows const and let', () => {
      const result = tjs('const x = 1\nlet y = 2')
      expect(result.code).toContain('const x = 1')
      expect(result.code).toContain('let y = 2')
    })

    it('is included in TjsStrict', () => {
      expect(() => tjs('TjsStrict\nvar x = 1')).toThrow(
        /`?var`? is not allowed/
      )
    })
  })

  describe('const!', () => {
    it('emits as plain const', () => {
      // On an OBJECT — `const! x = 42` is now rejected as redundant, since a primitive
      // cannot be mutated and the marker would claim a distinction that does not exist.
      const result = tjs('const! x = { a: 1 }')
      expect(result.code).toContain('const x = { a: 1 }')
      expect(result.code).not.toContain('const!')
    })

    it('rejects `const!` on a primitive as redundant', () => {
      expect(() => tjs('const! x = 42')).toThrow(/redundant/)
    })

    it('allows reads on immutable bindings', () => {
      const result = tjs('const! cfg = { port: 8080 }\nconsole.log(cfg.port)')
      expect(result.code).toContain('cfg.port')
    })

    it('rejects property assignment', () => {
      expect(() => tjs('const! cfg = { x: 1 }\ncfg.x = 2')).toThrow(
        "Cannot mutate immutable binding 'cfg'"
      )
    })

    it('rejects computed property assignment', () => {
      expect(() => tjs("const! cfg = { x: 1 }\ncfg['x'] = 2")).toThrow(
        "Cannot mutate immutable binding 'cfg'"
      )
    })

    it('rejects compound assignment', () => {
      expect(() => tjs('const! cfg = { x: 1 }\ncfg.x += 1')).toThrow(
        "Cannot mutate immutable binding 'cfg'"
      )
    })

    it('rejects increment/decrement', () => {
      expect(() => tjs('const! cfg = { x: 1 }\ncfg.x++')).toThrow(
        "Cannot mutate immutable binding 'cfg'"
      )
      expect(() => tjs('const! cfg = { x: 1 }\n++cfg.x')).toThrow(
        "Cannot mutate immutable binding 'cfg'"
      )
    })

    it('rejects delete', () => {
      expect(() => tjs('const! cfg = { x: 1 }\ndelete cfg.x')).toThrow(
        "Cannot mutate immutable binding 'cfg'"
      )
    })

    it('rejects mutating array methods', () => {
      expect(() => tjs('const! arr = [1, 2]\narr.push(3)')).toThrow(
        "Cannot call mutating method on immutable binding 'arr'"
      )
      expect(() => tjs('const! arr = [1, 2]\narr.splice(0, 1)')).toThrow(
        "Cannot call mutating method on immutable binding 'arr'"
      )
    })

    it('rejects every assignment operator, and what writes to its first argument (#3992)', () => {
      for (const op of '= += -= *= /= %= **= <<= >>= >>>= &= |= ^= &&= ||= ??='.split(
        ' '
      ))
        expect(() => tjs(`const! cfg = { x: 1 }\ncfg.x ${op} 2`), op).toThrow(
          "Cannot mutate immutable binding 'cfg'"
        )
      for (const call of [
        'Object.assign(cfg, { x: 2 })',
        "Object.defineProperty(cfg, 'x', { value: 2 })",
        'Object.setPrototypeOf(cfg, null)',
        "Reflect.set(cfg, 'x', 2)",
        "Reflect.deleteProperty(cfg, 'x')",
      ])
        expect(() => tjs(`const! cfg = { x: 1 }\n${call}`), call).toThrow(
          "Cannot mutate immutable binding 'cfg'"
        )
      // read, and copied from
      for (const fine of [
        'const y = cfg.x ** 2',
        'const y = Object.assign({}, cfg)',
        'const y = Reflect.get(cfg, "x")',
      ])
        expect(tjs(`const! cfg = { x: 1 }\n${fine}`).code, fine).toContain(
          'y ='
        )
    })

    it("rejects a Map's and a Set's own writers, and not another object's method of that name", () => {
      for (const [made, call] of [
        ['new Map([[1, 2]])', 'delete(1)'],
        ['new Map()', 'clear()'],
        ['new Set([1])', 'add(2)'],
        ['new Set([1])', 'delete(1)'],
      ])
        expect(() => tjs(`const! kept = ${made}\nkept.${call}`), call).toThrow(
          "Cannot call mutating method on immutable binding 'kept'"
        )
      expect(
        tjs(
          'const! http = { delete(url) { return url } }\nconst gone = http.delete("/a")'
        ).code
      ).toContain('http.delete')
    })

    it('allows non-mutating methods', () => {
      const result = tjs(
        'const! arr = [1, 2, 3]\nconst mapped = arr.map(x => x * 2)'
      )
      expect(result.code).toContain('arr.map')
    })

    it('tracks multiple const! bindings independently', () => {
      // One mutable, one immutable
      const result = tjs(
        'const! frozen = { x: 1 }\nconst mutable = { y: 2 }\nmutable.y = 3'
      )
      expect(result.code).toContain('mutable.y = 3')

      // Mutating the immutable one should fail
      expect(() =>
        tjs('const! frozen = { x: 1 }\nconst mutable = { y: 2 }\nfrozen.x = 3')
      ).toThrow("Cannot mutate immutable binding 'frozen'")
    })
  })
})

describe('a type annotation on a CLASS METHOD parameter is not a default', () => {
  // The function path and the method path strip annotations independently, and the method
  // one tested the AST SHAPE (`right.type === 'Identifier'`) rather than the recorded offset.
  // A bare `T` matched; `T | undefined` is a BinaryExpression and did not — so the annotation
  // survived as a runtime default and the type name was EVALUATED:
  //
  //     assert(value, message = string | undefined)  ->  ReferenceError: string is not defined
  //
  // That is superstruct's `Struct.assert`, and it made `string().assert(42)` throw a
  // ReferenceError instead of a StructError. Its own suite caught it; nothing here did,
  // because every existing case used a bare type name.
  //
  // Third instance in this area of one shape being covered by two mechanisms: the emitted JS
  // had been correct only because these params were recorded as REQUIRED, and that branch
  // stripped the whole default. Fixing the metadata removed the accidental cover.
  const method = (src: string) =>
    tjs(src, { runTests: false })
      .code.split('\n')
      .find((l) => /\bm\(/.test(l)) ?? ''

  it('strips a union annotation, so the type name is never evaluated', () => {
    const out = method(
      'class C { m(v: 0, msg: string | undefined) { return msg } }'
    )
    expect(out).toContain('m(v,msg)')
    expect(out).not.toContain('string | undefined')
  })

  it('strips a bare type-name annotation (the case that already worked)', () => {
    expect(method('class C { m(msg: string) { return msg } }')).toContain(
      'm(msg)'
    )
  })

  it('keeps a GENUINE default, which is the same AST shape', () => {
    // `m(x = a | b)` is a real JS expression and must survive. Only the parser's recorded
    // offset distinguishes it from an annotation — the nodes are identical.
    expect(
      method('class C { m(msg = false | undefined) { return msg } }')
    ).toContain('msg = false | undefined')
  })

  it('the method is callable with the argument omitted', () => {
    const prev = (globalThis as any).__tjs
    ;(globalThis as any).__tjs = createRuntime()
    try {
      const C: any = new Function(
        tjs(
          'class C { m(v: 0, msg: string | undefined) { return msg ?? "none" } }',
          {
            runTests: false,
          }
        ).code + '\nreturn C'
      )()
      expect(new C().m(1)).toBe('none')
      expect(new C().m(1, 'hi')).toBe('hi')
    } finally {
      ;(globalThis as any).__tjs = prev
    }
  })
})
