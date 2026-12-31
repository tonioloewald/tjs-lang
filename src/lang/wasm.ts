/**
 * TJS to WebAssembly Compiler
 *
 * Compiles a subset of TJS to WebAssembly for performance-critical code.
 *
 * Supported features:
 * - Numeric operations (+, -, *, /, %)
 * - Typed arrays (Float32Array, Float64Array, Int32Array, Uint8Array)
 * - For loops with numeric bounds
 * - Math functions (sin, cos, sqrt, abs, floor, ceil, min, max)
 * - Basic conditionals (if/else)
 * - Variable declarations (let)
 *
 * The goal is to enable real-world WASM acceleration for hot paths like
 * audio processing, image manipulation, and physics simulations.
 */

import * as acorn from 'acorn'
import type { WasmBlock } from './parser'

// ============================================================================
// WASM Binary Encoding Constants
// ============================================================================

/** WASM value type codes */
const Type = {
  i32: 0x7f,
  i64: 0x7e,
  f32: 0x7d,
  f64: 0x7c,
  v128: 0x7b,
  funcref: 0x70,
  externref: 0x6f,
  void: 0x40, // empty block type
} as const

/** WASM section codes */
const Section = {
  custom: 0,
  type: 1,
  import: 2,
  function: 3,
  table: 4,
  memory: 5,
  global: 6,
  export: 7,
  start: 8,
  element: 9,
  code: 10,
  data: 11,
} as const

/** WASM opcodes */
const Op = {
  // Control flow
  unreachable: 0x00,
  nop: 0x01,
  block: 0x02,
  loop: 0x03,
  if: 0x04,
  else: 0x05,
  end: 0x0b,
  br: 0x0c,
  br_if: 0x0d,
  br_table: 0x0e,
  return: 0x0f,
  call: 0x10,
  call_indirect: 0x11,

  // Parametric
  drop: 0x1a,
  select: 0x1b,

  // Variable access
  local_get: 0x20,
  local_set: 0x21,
  local_tee: 0x22,
  global_get: 0x23,
  global_set: 0x24,

  // Memory operations
  i32_load: 0x28,
  i64_load: 0x29,
  f32_load: 0x2a,
  f64_load: 0x2b,
  i32_load8_s: 0x2c,
  i32_load8_u: 0x2d,
  i32_load16_s: 0x2e,
  i32_load16_u: 0x2f,
  i32_store: 0x36,
  i64_store: 0x37,
  f32_store: 0x38,
  f64_store: 0x39,
  i32_store8: 0x3a,
  i32_store16: 0x3b,
  memory_size: 0x3f,
  memory_grow: 0x40,

  // Constants
  i32_const: 0x41,
  i64_const: 0x42,
  f32_const: 0x43,
  f64_const: 0x44,

  // i32 comparison
  i32_eqz: 0x45,
  i32_eq: 0x46,
  i32_ne: 0x47,
  i32_lt_s: 0x48,
  i32_lt_u: 0x49,
  i32_gt_s: 0x4a,
  i32_gt_u: 0x4b,
  i32_le_s: 0x4c,
  i32_le_u: 0x4d,
  i32_ge_s: 0x4e,
  i32_ge_u: 0x4f,

  // i64 comparison
  i64_eqz: 0x50,
  i64_eq: 0x51,
  i64_ne: 0x52,
  i64_lt_s: 0x53,
  i64_lt_u: 0x54,
  i64_gt_s: 0x55,
  i64_gt_u: 0x56,
  i64_le_s: 0x57,
  i64_le_u: 0x58,
  i64_ge_s: 0x59,
  i64_ge_u: 0x5a,

  // f32 comparison
  f32_eq: 0x5b,
  f32_ne: 0x5c,
  f32_lt: 0x5d,
  f32_gt: 0x5e,
  f32_le: 0x5f,
  f32_ge: 0x60,

  // f64 comparison
  f64_eq: 0x61,
  f64_ne: 0x62,
  f64_lt: 0x63,
  f64_gt: 0x64,
  f64_le: 0x65,
  f64_ge: 0x66,

  // i32 arithmetic
  i32_clz: 0x67,
  i32_ctz: 0x68,
  i32_popcnt: 0x69,
  i32_add: 0x6a,
  i32_sub: 0x6b,
  i32_mul: 0x6c,
  i32_div_s: 0x6d,
  i32_div_u: 0x6e,
  i32_rem_s: 0x6f,
  i32_rem_u: 0x70,
  i32_and: 0x71,
  i32_or: 0x72,
  i32_xor: 0x73,
  i32_shl: 0x74,
  i32_shr_s: 0x75,
  i32_shr_u: 0x76,
  i32_rotl: 0x77,
  i32_rotr: 0x78,

  // i64 arithmetic
  i64_add: 0x7c,
  i64_sub: 0x7d,
  i64_mul: 0x7e,
  i64_div_s: 0x7f,
  i64_rem_s: 0x81,

  // f32 arithmetic
  f32_abs: 0x8b,
  f32_neg: 0x8c,
  f32_ceil: 0x8d,
  f32_floor: 0x8e,
  f32_trunc: 0x8f,
  f32_nearest: 0x90,
  f32_sqrt: 0x91,
  f32_add: 0x92,
  f32_sub: 0x93,
  f32_mul: 0x94,
  f32_div: 0x95,
  f32_min: 0x96,
  f32_max: 0x97,
  f32_copysign: 0x98,

  // f64 arithmetic
  f64_abs: 0x99,
  f64_neg: 0x9a,
  f64_ceil: 0x9b,
  f64_floor: 0x9c,
  f64_trunc: 0x9d,
  f64_nearest: 0x9e,
  f64_sqrt: 0x9f,
  f64_add: 0xa0,
  f64_sub: 0xa1,
  f64_mul: 0xa2,
  f64_div: 0xa3,
  f64_min: 0xa4,
  f64_max: 0xa5,
  f64_copysign: 0xa6,

  // Conversions
  i32_wrap_i64: 0xa7,
  i32_trunc_f32_s: 0xa8,
  i32_trunc_f32_u: 0xa9,
  i32_trunc_f64_s: 0xaa,
  i32_trunc_f64_u: 0xab,
  i64_extend_i32_s: 0xac,
  i64_extend_i32_u: 0xad,
  i64_trunc_f32_s: 0xae,
  i64_trunc_f64_s: 0xb0,
  i64_trunc_f64_u: 0xb1,
  f32_convert_i32_s: 0xb2,
  f32_convert_i32_u: 0xb3,
  f32_convert_i64_s: 0xb4,
  f32_demote_f64: 0xb6,
  f64_convert_i32_s: 0xb7,
  f64_convert_i32_u: 0xb8,
  f64_convert_i64_s: 0xb9,
  f64_promote_f32: 0xbb,
  i32_reinterpret_f32: 0xbc,
  f32_reinterpret_i32: 0xbe,
  f64_reinterpret_i64: 0xbf,

  // Sign extension
  i32_extend8_s: 0xc0,
  i32_extend16_s: 0xc1,
} as const

/** Reverse lookup: opcode byte -> instruction name */
const OpName: Record<number, string> = Object.fromEntries(
  Object.entries(Op).map(([name, code]) => [code, name.replace(/_/g, '.')])
)

// ============================================================================
// SIMD (v128/f32x4) Constants
// ============================================================================

/** WASM SIMD prefix byte — all SIMD instructions start with this */
const SIMD_PREFIX = 0xfd

/** SIMD sub-opcodes (follow the 0xfd prefix, LEB128-encoded) */
const SimdOp = {
  // Memory
  v128_load: 0x00,
  v128_store: 0x0b,

  // Constants
  v128_const: 0x0c,

  // Splat (scalar → all 4 lanes)
  f32x4_splat: 0x13,

  // Lane access
  f32x4_extract_lane: 0x1f,
  f32x4_replace_lane: 0x20,

  // f32x4 arithmetic
  f32x4_neg: 0xe1,
  f32x4_sqrt: 0xe3,
  f32x4_add: 0xe4,
  f32x4_sub: 0xe5,
  f32x4_mul: 0xe6,
  f32x4_div: 0xe7,
  f32x4_min: 0xe8,
  f32x4_max: 0xe9,

  // f32x4 comparisons → v128 lane mask (all-1s / all-0s per lane)
  f32x4_eq: 0x41,
  f32x4_ne: 0x42,
  f32x4_lt: 0x43,
  f32x4_gt: 0x44,
  f32x4_le: 0x45,
  f32x4_ge: 0x46,

  // Lane-wise blend: bitselect(a, b, mask) — bits of a where mask=1, else b.
  v128_bitselect: 0x52,
} as const

/** Reverse lookup for SIMD opcodes */
const SimdOpName: Record<number, string> = Object.fromEntries(
  Object.entries(SimdOp).map(([name, code]) => [code, name.replace(/_/g, '.')])
)

/** Encode a SIMD instruction (0xfd prefix + LEB128 sub-opcode) */
function encodeSIMD(subOp: number): number[] {
  return [SIMD_PREFIX, ...encodeULEB128(subOp)]
}

/** Encode a SIMD instruction with memarg (align + offset) */
function encodeSIMDMemarg(
  subOp: number,
  align: number,
  offset: number
): number[] {
  return [
    SIMD_PREFIX,
    ...encodeULEB128(subOp),
    ...encodeULEB128(align),
    ...encodeULEB128(offset),
  ]
}

// ============================================================================
// LEB128 Encoding
// ============================================================================

function encodeULEB128(value: number): number[] {
  const result: number[] = []
  do {
    let byte = value & 0x7f
    value >>>= 7
    if (value !== 0) byte |= 0x80
    result.push(byte)
  } while (value !== 0)
  return result
}

function encodeSLEB128(value: number): number[] {
  const result: number[] = []
  let more = true
  while (more) {
    let byte = value & 0x7f
    value >>= 7
    if (
      (value === 0 && (byte & 0x40) === 0) ||
      (value === -1 && (byte & 0x40) !== 0)
    ) {
      more = false
    } else {
      byte |= 0x80
    }
    result.push(byte)
  }
  return result
}

function encodeF32(value: number): number[] {
  const buffer = new ArrayBuffer(4)
  new Float32Array(buffer)[0] = value
  return [...new Uint8Array(buffer)]
}

function encodeF64(value: number): number[] {
  const buffer = new ArrayBuffer(8)
  new Float64Array(buffer)[0] = value
  return [...new Uint8Array(buffer)]
}

function encodeString(s: string): number[] {
  const bytes = new TextEncoder().encode(s)
  return [...encodeULEB128(bytes.length), ...bytes]
}

function encodeSection(id: number, contents: number[]): number[] {
  return [id, ...encodeULEB128(contents.length), ...contents]
}

// ============================================================================
// Disassembly (for debugging)
// ============================================================================

/** Decode ULEB128 from bytes, return [value, bytesConsumed] */
function decodeULEB128(bytes: number[], offset: number): [number, number] {
  let result = 0
  let shift = 0
  let i = offset
  while (i < bytes.length) {
    const byte = bytes[i]
    result |= (byte & 0x7f) << shift
    i++
    if ((byte & 0x80) === 0) break
    shift += 7
  }
  return [result, i - offset]
}

/** Decode f64 from 8 bytes */
function decodeF64(bytes: number[], offset: number): number {
  const buffer = new ArrayBuffer(8)
  const view = new Uint8Array(buffer)
  for (let i = 0; i < 8; i++) view[i] = bytes[offset + i]
  return new Float64Array(buffer)[0]
}

/** Disassemble function body bytes to WAT-like text */
function disassemble(
  code: number[],
  params: TypedParam[],
  localTypes: WasmValueType[],
  /** Whether the function returns a value. The comment used to claim `(result f64)` always. */
  hasReturn = true
): string {
  const lines: string[] = []
  let indent = 1
  const ind = () => '  '.repeat(indent)

  // Function signature
  const paramStr = params
    .map((p, _i) => `(param $${p.name} ${p.type})`)
    .join(' ')
  const localStr = localTypes
    .map((t, i) => `(local $L${params.length + i} ${t})`)
    .join(' ')
  lines.push(
    `(func (export "compute") ${paramStr}${hasReturn ? ' (result f64)' : ''}`
  )
  if (localStr) lines.push(`  ${localStr}`)

  let i = 0
  while (i < code.length) {
    const op = code[i]
    const name = OpName[op] || `unknown(0x${op.toString(16)})`
    i++

    // Handle instructions with immediates
    if (op === Op.local_get || op === Op.local_set || op === Op.local_tee) {
      const [idx, len] = decodeULEB128(code, i)
      i += len
      const paramName =
        idx < params.length ? `$${params[idx].name}` : `$L${idx}`
      lines.push(`${ind()}${name} ${paramName}`)
    } else if (op === Op.br || op === Op.br_if || op === Op.call) {
      const [depth, len] = decodeULEB128(code, i)
      i += len
      lines.push(`${ind()}${name} ${depth}`)
    } else if (op === Op.i32_const) {
      const [val, len] = decodeULEB128(code, i)
      i += len
      lines.push(`${ind()}i32.const ${val}`)
    } else if (op === Op.f32_const) {
      const buffer = new ArrayBuffer(4)
      const view = new Uint8Array(buffer)
      for (let j = 0; j < 4; j++) view[j] = code[i + j]
      const val = new Float32Array(buffer)[0]
      i += 4
      lines.push(`${ind()}f32.const ${val}`)
    } else if (op === Op.f64_const) {
      const val = decodeF64(code, i)
      i += 8
      lines.push(`${ind()}f64.const ${val}`)
    } else if (op === Op.block || op === Op.loop) {
      const blockType = code[i]
      i++
      lines.push(
        `${ind()}${name}${
          blockType === Type.void
            ? ''
            : ` (result ${blockType === Type.f64 ? 'f64' : 'i32'})`
        }`
      )
      indent++
    } else if (op === Op.if) {
      const blockType = code[i]
      i++
      lines.push(
        `${ind()}if${
          blockType === Type.void
            ? ''
            : ` (result ${blockType === Type.f64 ? 'f64' : 'i32'})`
        }`
      )
      indent++
    } else if (op === Op.else) {
      indent--
      lines.push(`${ind()}else`)
      indent++
    } else if (op === Op.end) {
      indent = Math.max(1, indent - 1)
      lines.push(`${ind()}end`)
    } else if (
      op >= Op.i32_load &&
      op <= Op.i32_store16 // every load and store
    ) {
      const [_align, len1] = decodeULEB128(code, i)
      i += len1
      const [offset, len2] = decodeULEB128(code, i)
      i += len2
      lines.push(`${ind()}${name}${offset ? ` offset=${offset}` : ''}`)
    } else if (op === SIMD_PREFIX) {
      // SIMD instruction: 0xfd + LEB128 sub-opcode
      const [subOp, subLen] = decodeULEB128(code, i)
      i += subLen
      const simdName =
        SimdOpName[subOp] || `simd.unknown(0x${subOp.toString(16)})`
      if (subOp === SimdOp.v128_load || subOp === SimdOp.v128_store) {
        const [_align, len1] = decodeULEB128(code, i)
        i += len1
        const [offset, len2] = decodeULEB128(code, i)
        i += len2
        lines.push(`${ind()}${simdName}${offset ? ` offset=${offset}` : ''}`)
      } else if (subOp === SimdOp.v128_const) {
        const bytes = code.slice(i, i + 16)
        i += 16
        lines.push(
          `${ind()}v128.const ${bytes
            .map((b) => '0x' + b.toString(16).padStart(2, '0'))
            .join(' ')}`
        )
      } else if (
        subOp === SimdOp.f32x4_extract_lane ||
        subOp === SimdOp.f32x4_replace_lane
      ) {
        const lane = code[i]
        i++
        lines.push(`${ind()}${simdName} ${lane}`)
      } else {
        lines.push(`${ind()}${simdName}`)
      }
    } else {
      lines.push(`${ind()}${name}`)
    }
  }

  lines.push(')')
  return lines.join('\n')
}

// ============================================================================
// Type System
// ============================================================================

/** TJS type that maps to WASM */
type WasmValueType = 'i32' | 'i64' | 'f32' | 'f64' | 'v128'

/** Typed array info */
interface TypedArrayInfo {
  elementType: WasmValueType
  bytesPerElement: number
  loadOp: number
  storeOp: number
}

export const TYPED_ARRAYS: Record<string, TypedArrayInfo> = {
  Int8Array: {
    elementType: 'i32',
    bytesPerElement: 1,
    loadOp: Op.i32_load8_s,
    storeOp: Op.i32_store8,
  },
  Uint8Array: {
    elementType: 'i32',
    bytesPerElement: 1,
    loadOp: Op.i32_load8_u,
    storeOp: Op.i32_store8,
  },
  Uint8ClampedArray: {
    elementType: 'i32',
    bytesPerElement: 1,
    loadOp: Op.i32_load8_u,
    storeOp: Op.i32_store8,
  },
  Int16Array: {
    elementType: 'i32',
    bytesPerElement: 2,
    loadOp: Op.i32_load16_s,
    storeOp: Op.i32_store16,
  },
  Uint16Array: {
    elementType: 'i32',
    bytesPerElement: 2,
    loadOp: Op.i32_load16_u,
    storeOp: Op.i32_store16,
  },
  Int32Array: {
    elementType: 'i32',
    bytesPerElement: 4,
    loadOp: Op.i32_load,
    storeOp: Op.i32_store,
  },
  Uint32Array: {
    elementType: 'i32',
    bytesPerElement: 4,
    loadOp: Op.i32_load,
    storeOp: Op.i32_store,
  },
  Float32Array: {
    elementType: 'f32',
    bytesPerElement: 4,
    loadOp: Op.f32_load,
    storeOp: Op.f32_store,
  },
  Float64Array: {
    elementType: 'f64',
    bytesPerElement: 8,
    loadOp: Op.f64_load,
    storeOp: Op.f64_store,
  },
}

/** Parameter with type annotation */
interface TypedParam {
  name: string
  type: WasmValueType
  isArray?: boolean
  arrayType?: string // e.g., "Float32Array"
}

// ============================================================================
// Compilation Context
// ============================================================================

/**
 * Signature of a wasm function in the current module. Used to resolve
 * cross-function calls (wasm-to-wasm `call <index>` instructions) without
 * routing through JS. Populated by compileBlocksToModule before compiling
 * any individual body, so forward references and mutual recursion work.
 */
export interface ModuleFunctionSig {
  /** Function index in the composed module */
  index: number
  /** Parameter types (used for arg-type checking + auto-conversion) */
  params: TypedParam[]
  /** Whether this function returns a value (f64) or is void */
  hasReturn: boolean
}

/** A variable, or a parameter. */
interface Local {
  index: number
  type: WasmValueType
  /** It is a `const`. */
  fixed?: boolean
  /** The declarator, or the parameter, it comes from: see `widened`. */
  from: object
}

interface CompileContext {
  /** Parameter definitions */
  params: TypedParam[]
  /** The names that mean something here, in this scope and those around it */
  locals: Map<string, Local>
  /** The names this scope, or one around it, declares with a `let` or `const` it hasn't reached */
  coming: Set<string>
  /** Every `var` reached so far, and every parameter: a `var` belongs to the whole function */
  vars: Map<string, Local>
  /**
   * What declares an f32 that is given more than a single can hold. The body is then compiled again,
   * with an f64 in its place: `let m = f32s[0]` held a single, and `m = m / 3.0` was rounded (#6110).
   */
  widened: Set<object>
  /**
   * How much each f64 variable is known to hold, by its declarator: see `Holds`. Each starts as the best there
   * is, and the body is compiled again for as long as one turns out to be given more.
   */
  holds: Map<object, Holds>
  /** What `rangeOf` said of each expression: worked out again at every level, a long sum took for ever */
  ranges: Map<acorn.Expression, Range | undefined>
  /** Expressions whose value is thrown away, so one that gives nothing may stand there */
  unused: Set<acorn.Expression>
  /** Next available local index */
  nextLocalIndex: number
  /** Local types for the locals section */
  localTypes: WasmValueType[]
  /** Code that comes before the body */
  prologue: number[]
  /** Warnings collected during compilation */
  warnings: string[]
  /** Errors collected during compilation */
  errors: string[]
  /** Current loop depth (for break/continue) */
  loopDepth: number
  /** Whether we need to import Math functions */
  needsMathImports: Set<string>
  /** Whether we need memory */
  needsMemory: boolean
  /** Whether the function gives a value */
  hasReturn: boolean
  /** WAT text representation lines (for debugging) */
  wat: string[]
  /** Current indentation level for WAT */
  watIndent: number
  /**
   * Other wasm functions in the same composed module that this body can
   * call directly via `call <index>` instructions (no JS↔wasm boundary).
   * Populated when compiling via compileBlocksToModule; empty for the
   * single-block compileToWasm path.
   */
  moduleFunctions: Map<string, ModuleFunctionSig>
}

function createContext(
  params: TypedParam[],
  hasReturn: boolean,
  widened: Set<object>,
  holds: Map<object, Holds>,
  moduleFunctions: Map<string, ModuleFunctionSig>
): CompileContext {
  const ctx: CompileContext = {
    params,
    locals: new Map(),
    coming: new Set(),
    vars: new Map(),
    widened,
    holds,
    ranges: new Map(),
    unused: new Set(),
    nextLocalIndex: params.length,
    localTypes: [],
    prologue: [],
    warnings: [],
    errors: [],
    loopDepth: 0,
    needsMathImports: new Set(),
    needsMemory: false,
    hasReturn,
    wat: [],
    watIndent: 1,
    moduleFunctions,
  }

  params.forEach((p, i) => {
    let local: Local = { index: i, type: p.type, from: p }
    if (widened.has(p)) {
      local = { index: newLocal(ctx, 'f64'), type: 'f64', from: p }
      ctx.prologue.push(Op.local_get, ...encodeULEB128(i), Op.f64_promote_f32)
      ctx.prologue.push(Op.local_set, ...encodeULEB128(local.index))
    }
    ctx.locals.set(p.name, local)
    ctx.vars.set(p.name, local)
  })

  return ctx
}

/** A local of the compiler's own. It has no name, so no kernel can use its name. */
function newLocal(ctx: CompileContext, type: WasmValueType): number {
  ctx.localTypes.push(type)
  return ctx.nextLocalIndex++
}

/** From here on, `name` is this variable. */
function declareLocal(
  ctx: CompileContext,
  name: string,
  given: WasmValueType,
  from: object,
  fixed = false
): Local {
  const type = given === 'f32' && ctx.widened.has(from) ? 'f64' : given
  const local = { index: newLocal(ctx, type), type, fixed, from }
  ctx.locals.set(name, local)
  ctx.coming.delete(name)
  return local
}

/** The names the `let`s and `const`s among these statements declare. */
const blockNames = (
  statements: (acorn.Statement | acorn.ModuleDeclaration)[]
): string[] =>
  statements.flatMap((s) =>
    s.type === 'VariableDeclaration' && s.kind !== 'var'
      ? s.declarations.flatMap(({ id }) =>
          id.type === 'Identifier' ? [id.name] : []
        )
      : []
  )

/**
 * Run `body` in a new block scope, as in JavaScript: the `names` it declares mean nothing until they are
 * declared, not even what they mean outside it, and vanish at the end. WASM locals are function-wide, so
 * each declaration gets a fresh index; only the NAME is scoped. Two sibling `for (let i …)` loops used
 * to collide ("Duplicate local declaration: i") and the block silently ran its JS fallback.
 */
function inScope<T>(ctx: CompileContext, names: string[], body: () => T): T {
  const { locals, coming } = ctx
  ctx.locals = new Map(locals)
  ctx.coming = new Set([...coming, ...names])
  for (const name of names) ctx.locals.delete(name)
  try {
    return body()
  } finally {
    ctx.locals = locals
    ctx.coming = coming
  }
}

/** Why there is no `name` here. */
const unknownName = (ctx: CompileContext, name: string, what: string): string =>
  ctx.coming.has(name)
    ? `'${name}' is used before its own \`let\` or \`const\``
    : ctx.vars.has(name)
    ? `'${name}' is a \`var\` set inside a block, so it may have no value here: declare it before the block`
    : `Unknown ${what}: ${name}`

function getLocal(ctx: CompileContext, name: string): Local | undefined {
  return ctx.locals.get(name)
}

// ============================================================================
// AST Compilation
// ============================================================================

/** Compile a statement, return WASM instructions */
function compileStatement(
  node: acorn.Statement,
  ctx: CompileContext
): number[] {
  switch (node.type) {
    case 'ExpressionStatement':
      return compileUnused(node.expression, ctx)

    case 'ReturnStatement': {
      // `return` alone gives undefined, which is NaN to arithmetic, where the function gives a number
      if (!node.argument) return [...(ctx.hasReturn ? NOTHING : []), Op.return]
      // The function always returns an f64 if it returns a value
      return [...compileAs(node.argument, 'f64', ctx), Op.return]
    }

    case 'VariableDeclaration': {
      const code: number[] = []
      for (const { id, init } of node.declarations) {
        if (id.type !== 'Identifier') {
          ctx.errors.push('Destructuring not supported in WASM blocks')
          continue
        }
        if (node.kind === 'var') {
          code.push(...compileVar(id.name, init, id, ctx))
          continue
        }
        // With no value it is undefined, which is NaN to arithmetic, each time it is reached: a WASM
        // local starts at 0, and in a loop kept what the last turn left in it (#6033).
        // The value comes before the name means anything: `{ let a = a }` is an error in JavaScript.
        const type = init ? inferExprType(init, ctx) : 'f64'
        const value = init ? compileExpression(init, ctx) : [...NOTHING]
        const fixed = node.kind === 'const'
        const local = declareLocal(ctx, id.name, type, id, fixed)
        convertTo(value, type, local.type, ctx)
        noteHeld(local, init ? rangeOf(init, ctx) : undefined, ctx)
        code.push(...value, Op.local_set, ...encodeULEB128(local.index))
      }
      return code
    }

    case 'ForStatement': {
      // The init's `let` is scoped to the loop, as in JavaScript. Its `var` is not.
      const { init } = node
      if (init?.type === 'VariableDeclaration')
        return init.kind === 'var'
          ? [...compileStatement(init, ctx), ...compileForLoop(node, [], ctx)]
          : inScope(ctx, blockNames([init]), () =>
              compileForLoop(node, compileStatement(init, ctx), ctx)
            )
      return compileForLoop(node, init ? compileUnused(init, ctx) : [], ctx)
    }

    case 'IfStatement': {
      const ifStmt = node as acorn.IfStatement
      return compileIf(ifStmt, ctx)
    }

    case 'BlockStatement':
      return compileBody(node.body, ctx)

    // A stray `;` is a statement that does nothing; it was refused as "EmptyStatement" (#4121).
    case 'EmptyStatement':
      return []

    default:
      ctx.errors.push(`Unsupported statement type: ${node.type}`)
      return []
  }
}

/** What `undefined` is to arithmetic. */
const NOTHING = [Op.f64_const, ...encodeF64(NaN)]

/** Statements in a scope of their own. */
const compileBody = (
  statements: acorn.Statement[],
  ctx: CompileContext
): number[] =>
  inScope(ctx, blockNames(statements), () =>
    statements.flatMap((s) => compileStatement(s, ctx))
  )

/** An expression whose value is thrown away. */
function compileUnused(node: acorn.Expression, ctx: CompileContext): number[] {
  ctx.unused.add(node)
  return [...compileExpression(node, ctx), Op.drop]
}

/** An expression's value, as a `type`. */
function compileAs(
  node: acorn.Expression,
  type: WasmValueType,
  ctx: CompileContext
): number[] {
  const code = compileExpression(node, ctx)
  convertTo(code, inferExprType(node, ctx), type, ctx)
  return code
}

/**
 * `var name = init`. It belongs to the whole function, so a second one, or one with a parameter's name, is
 * the same variable (it was a new one, which vanished with its block: #6110). In JavaScript its name also
 * means something where it may not have been set, before it and after its block: there it is refused.
 */
function compileVar(
  name: string,
  init: acorn.Expression | null | undefined,
  id: acorn.Identifier,
  ctx: CompileContext
): number[] {
  const known = ctx.vars.get(name)
  if (known) {
    if (init && ctx.params[known.index]?.isArray) {
      ctx.errors.push(arrayIsFixed(name))
      return []
    }
    const code = init
      ? [...compilePut(name, known, '=', init, ctx), Op.drop]
      : []
    ctx.locals.set(name, known)
    return code
  }
  const type = init ? inferExprType(init, ctx) : 'f64'
  const value = init ? compileExpression(init, ctx) : []
  const local = declareLocal(ctx, name, type, id)
  ctx.vars.set(name, local)
  const set = [Op.local_set, ...encodeULEB128(local.index)]
  noteHeld(local, init ? rangeOf(init, ctx) : undefined, ctx)
  // With no value it keeps the one it has, and starts with none: in a loop too
  if (!init) {
    ctx.prologue.push(...NOTHING, ...set)
    return []
  }
  convertTo(value, type, local.type, ctx)
  return [...value, ...set]
}

/** The typed-array parameter `node` names, if it names one (and no variable hides it). */
function arrayParamNamed(
  node: acorn.Expression | undefined,
  ctx: CompileContext
): TypedParam | undefined {
  if (node?.type !== 'Identifier') return undefined
  const at = ctx.params.findIndex((p) => p.name === node.name)
  if (at < 0 || getLocal(ctx, node.name)?.index !== at) return undefined
  return ctx.params[at].isArray ? ctx.params[at] : undefined
}

/** The address an array is held at, for the few places that take one; anything else as a value. */
function compilePointer(node: acorn.Expression, ctx: CompileContext): number[] {
  if (!arrayParamNamed(node, ctx)) return compileExpression(node, ctx)
  const { index } = getLocal(ctx, (node as acorn.Identifier).name)!
  return [Op.local_get, ...encodeULEB128(index)]
}

/** Is `node` a typed-array parameter? Records the same error `arr[i]` gives when not. */
function isTypedArrayParam(
  node: acorn.Expression | undefined,
  ctx: CompileContext
): boolean {
  if (arrayParamNamed(node, ctx)) return true
  const name = node?.type === 'Identifier' ? node.name : 'the pointer'
  ctx.errors.push(`${name} is not a typed array parameter`)
  return false
}

/** Compile a for loop, whose init is compiled already: it has the loop's scope. */
function compileForLoop(
  node: acorn.ForStatement,
  init: number[],
  ctx: CompileContext
): number[] {
  const code = [...init]

  // block $break
  //   loop $continue
  //     br_if $break (condition is false)
  //     body
  //     update
  //     br $continue
  //   end
  // end

  code.push(Op.block, Type.void) // $break block
  code.push(Op.loop, Type.void) // $continue loop

  // Test condition - break if false
  if (node.test) {
    code.push(...compileCondition(node.test, ctx))
    code.push(Op.i32_eqz) // invert: break if condition is false
    code.push(Op.br_if, 1) // br to $break (depth 1)
  }

  // Body
  ctx.loopDepth++
  if (node.body) {
    code.push(...compileStatement(node.body, ctx))
  }
  ctx.loopDepth--

  // Update
  if (node.update) {
    code.push(...compileUnused(node.update, ctx))
  }

  // Continue loop
  code.push(Op.br, 0) // br to $continue (depth 0)

  code.push(Op.end) // end loop
  code.push(Op.end) // end block

  return code
}

/** Compile an if statement */
function compileIf(node: acorn.IfStatement, ctx: CompileContext): number[] {
  const code: number[] = []

  // Compile condition
  code.push(...compileCondition(node.test, ctx))

  // if (result type void since we're not returning a value from if)
  code.push(Op.if, Type.void)

  // Consequent
  code.push(...compileStatement(node.consequent, ctx))

  // Alternate
  if (node.alternate) {
    code.push(Op.else)
    code.push(...compileStatement(node.alternate, ctx))
  }

  code.push(Op.end)

  return code
}

/**
 * An expression as true or false, an i32. A number is false when it is 0, -0 or NaN; a double used to be
 * handed to WASM's `if` as it was, which made the module invalid.
 */
function compileCondition(
  node: acorn.Expression,
  ctx: CompileContext
): number[] {
  if (inferExprType(node, ctx) === 'i32') return compileExpression(node, ctx)
  const zero = [Op.f64_const, ...encodeF64(0)]
  return [...compileAs(node, 'f64', ctx), Op.f64_abs, ...zero, Op.f64_gt]
}

const COMPARISONS = ['<', '>', '<=', '>=', '==', '!=', '===', '!==']
const BITWISE = ['|', '&', '^', '<<', '>>', '>>>']

/**
 * The type `a op b` is worked out in: their own, when it is the same and holds the answer, and otherwise
 * f64, as in JavaScript. An f32 with an i32 was worked out in f32, which can't hold every i32: 16777216
 * was equal to 16777217 (#6110). And `/` is JavaScript's, so two i32s divide as f64s: `i32.div_s`
 * TRUNCATED, and `x / w - 0.5` was silently `0 - 0.5` for x < w.
 */
function operandType(
  op: string,
  a: WasmValueType,
  b: WasmValueType
): WasmValueType {
  if (a === 'v128' || b === 'v128') return 'v128'
  return a === b && !(op === '/' && a === 'i32') ? a : 'f64'
}

/** Whether a number is written as a whole one: `4` and `0xfe`, but not `4.0`, `1e3` or `1E3`. */
const writtenWhole = (raw: string): boolean =>
  /^0[xob]/i.test(raw) || !/[.e]/i.test(raw)

/** The number written here, if one is. */
const written = (node: acorn.Expression): number | undefined =>
  node.type === 'Literal' && typeof node.value === 'number'
    ? node.value
    : node.type === 'UnaryExpression' && node.operator === '-'
    ? -(written(node.argument) ?? NaN)
    : undefined

/** Whether `x >>> by` always fits an i32: when it moves at least one place. */
const fitsShifted = (by: acorn.Expression): boolean =>
  ((written(by) ?? 0) & 31) !== 0

/** Whether this is 32 bits read as a number from 0 to 2 ** 32 - 1, which an i32 can't hold. */
const isUnsigned = (node: acorn.Expression, ctx: CompileContext): boolean =>
  node.type === 'BinaryExpression'
    ? node.operator === '>>>' && !fitsShifted(node.right)
    : node.type === 'MemberExpression' &&
      arrayParamNamed(node.object as acorn.Expression, ctx)?.arrayType ===
        'Uint32Array'

/** From the least to the most a whole number can be. */
type Range = readonly [least: number, most: number]
const I32: Range = [-(2 ** 31), 2 ** 31 - 1]
const U32: Range = [0, 2 ** 32 - 1]

/**
 * What an f64 variable is known to hold: 0 is what `>>>` gives, 1 is some whole number, and 2 anything.
 *
 * `%` and the bitwise operators have no instruction for an f64, but a whole number can go through an i64
 * and come out exact. `let h = x >>> 0` is an f64 since #6110, and `h & 255`, right until then, was refused.
 */
type Holds = 0 | 1 | 2
const HELD: Record<Holds, Range | undefined> = {
  0: U32,
  // As far as a double counts by ones. One that goes up by an i32 each turn needs two thousand million
  // turns to pass an i64, and then WebAssembly throws.
  1: [-(2 ** 53), 2 ** 53],
  2: undefined,
}

const isWithin = (range: Range | undefined, [least, most]: Range): boolean =>
  range !== undefined && range[0] >= least && range[1] <= most

/** Whether an i64 holds it: a product of an i32 and what `>>>` gives, at the most. */
const fitsI64 = (range: Range | undefined): range is Range =>
  isWithin(range, [2 ** 31 - 2 ** 63, 2 ** 63 - 2 ** 31])

/** Whether 64 bits do, without a sign where it is never below zero: the product of two that `>>>` gives. */
const fits64Bits = (range: Range | undefined): range is Range =>
  fitsI64(range) || isWithin(range, [0, 2 ** 64 - 2 ** 32])

/** The range of `a op b` where it is a whole number whenever they are, worked out as JavaScript does. */
function rangeAfter(
  op: string,
  a: Range | undefined,
  b: Range | undefined
): Range | undefined {
  if (!a || !b) return undefined
  if (op === '+') return [a[0] + b[0], a[1] + b[1]]
  if (op === '-') return [a[0] - b[1], a[1] - b[0]]
  if (op === '*') {
    const ends = a.flatMap((x) => b.map((y) => x * y))
    const least = Math.min(...ends)
    // 0 times something below it is -0
    return [Object.is(least, -0) ? -1 : least, Math.max(...ends)]
  }
  if (op === '%') {
    const most = Math.max(Math.abs(b[0]), Math.abs(b[1]))
    return [
      Math.max(Math.min(a[0], 0), -most),
      Math.min(Math.max(a[1], 0), most),
    ]
  }
  return undefined
}

/** The range of an expression that is always a whole number, or nothing where it may not be. */
function rangeOf(
  node: acorn.Expression,
  ctx: CompileContext
): Range | undefined {
  if (!ctx.ranges.has(node)) ctx.ranges.set(node, findRange(node, ctx))
  return ctx.ranges.get(node)
}

function findRange(
  node: acorn.Expression,
  ctx: CompileContext
): Range | undefined {
  const number = written(node)
  // (no whole number is -0: `-0 % 5` is -0; and `-x` is written, but not as a number)
  if (number !== undefined && !Number.isNaN(number))
    return Number.isInteger(number) && !Object.is(number, -0)
      ? [number, number]
      : undefined
  if (isUnsigned(node, ctx)) return U32
  const type = inferExprType(node, ctx)
  if (type !== 'f64') return type === 'i32' ? I32 : undefined
  if (node.type === 'Identifier') {
    const local = getLocal(ctx, node.name)
    // anything may be passed for a parameter
    return local && !(ctx.params as object[]).includes(local.from)
      ? HELD[ctx.holds.get(local.from) ?? 0]
      : undefined
  }
  if (node.type === 'UnaryExpression' && node.operator === '-') {
    const range = rangeOf(node.argument, ctx)
    // (0 - x, and not -x, which is -0 for 0)
    return range && [0 - range[1], 0 - range[0]]
  }
  return node.type === 'BinaryExpression'
    ? rangeAfter(
        node.operator,
        rangeOf(node.left as acorn.Expression, ctx),
        rangeOf(node.right, ctx)
      )
    : undefined
}

/** `local` is given a value of this range; `drifts`, where that is its own, a little more or less. */
function noteHeld(
  local: Local,
  range: Range | undefined,
  ctx: CompileContext,
  drifts = false
): void {
  if (local.type !== 'f64') return
  const holds: Holds = isWithin(range, U32)
    ? 0
    : range && (drifts || isWithin(range, HELD[1]!))
    ? 1
    : 2
  if (holds > (ctx.holds.get(local.from) ?? 0)) ctx.holds.set(local.from, holds)
}

/** Whether a variable's new value, `x op value` or `value`, is its own and as much more or less as 32 bits hold. */
function driftsBy(
  op: string,
  local: Local,
  value: acorn.Expression,
  ctx: CompileContext
): boolean {
  const isIt = (node: acorn.Expression) =>
    node.type === 'Identifier' && getLocal(ctx, node.name) === local
  const isStep = (node: acorn.Expression) =>
    isWithin(rangeOf(node, ctx), [I32[0], U32[1]])
  if (op) return (op === '+' || op === '-') && isStep(value)
  if (value.type !== 'BinaryExpression' || !/^[-+]$/.test(value.operator))
    return false
  const [left, right] = [value.left as acorn.Expression, value.right]
  return (isIt(left) && isStep(right)) || (isStep(left) && isIt(right))
}

/** A whole number of 64 bits or fewer, already on the stack as an f64, as the 32 bits JavaScript takes of it. */
const takeBits = (range: Range): number[] => [
  range[0] < 0 ? Op.i64_trunc_f64_s : Op.i64_trunc_f64_u,
  Op.i32_wrap_i64,
]

/**
 * An operand of which only the 32 bits count (a bitwise operator's, an index), and its type. What
 * `isUnsigned` is then as good before it is made a number: `h ^ (h >>> n)`.
 */
function compileBits(
  node: acorn.Expression,
  ctx: CompileContext
): { code: number[]; type: WasmValueType } {
  const code = compileExpression(node, ctx)
  if (isUnsigned(node, ctx) && code.at(-1) === Op.f64_convert_i32_u)
    return { code: code.slice(0, -1), type: 'i32' }
  const type = inferExprType(node, ctx)
  const range = type === 'f64' ? rangeOf(node, ctx) : undefined
  return fits64Bits(range)
    ? { code: [...code, ...takeBits(range)], type: 'i32' }
    : { code, type }
}

/**
 * An expression as an i32: a place in memory, or an i32 parameter. One held in an f64 that is more than an i32
 * holds throws: its 32 bits would be another place.
 */
function compileI32(node: acorn.Expression, ctx: CompileContext): number[] {
  const { code, type } = isUnsigned(node, ctx)
    ? compileBits(node, ctx)
    : { code: compileExpression(node, ctx), type: inferExprType(node, ctx) }
  convertTo(code, type, 'i32', ctx)
  return code
}

/** Infer the WASM type of an expression */
function inferExprType(
  node: acorn.Expression,
  ctx: CompileContext
): WasmValueType {
  switch (node.type) {
    case 'Literal': {
      const lit = node as acorn.Literal
      if (typeof lit.value === 'number') {
        // `0.0` is an f64 though its value is whole
        if (!writtenWhole(lit.raw!)) return 'f64'
        // Check if it's an integer that fits in i32
        if (
          Number.isInteger(lit.value) &&
          lit.value >= -2147483648 &&
          lit.value <= 2147483647
        ) {
          return 'i32'
        }
        return 'f64'
      }
      return 'f64'
    }

    case 'Identifier': {
      const local = getLocal(ctx, (node as acorn.Identifier).name)
      return local?.type ?? 'f64'
    }

    // What the code below leaves on the stack: a variable's own type, or the value's before it is
    // converted to be stored in an array. It was taken for a sum of its two sides.
    case 'AssignmentExpression': {
      const assign = node as acorn.AssignmentExpression
      if (assign.left.type === 'MemberExpression')
        return storedType(
          assign.left as acorn.MemberExpression,
          assign.right as acorn.Expression,
          assign.operator,
          ctx
        )
      return inferExprType(assign.left as acorn.Expression, ctx)
    }

    case 'UpdateExpression':
      return inferExprType(
        (node as acorn.UpdateExpression).argument as acorn.Expression,
        ctx
      )

    case 'SequenceExpression':
      return inferExprType(
        (node as acorn.SequenceExpression).expressions.at(-1)!,
        ctx
      )

    case 'BinaryExpression': {
      const { operator, left, right } = node
      if (isUnsigned(node, ctx)) return 'f64'
      if (COMPARISONS.includes(operator) || BITWISE.includes(operator))
        return 'i32'
      return operationType(
        operator,
        {
          type: inferExprType(left as acorn.Expression, ctx),
          range:
            operator === '%'
              ? rangeOf(left as acorn.Expression, ctx)
              : undefined,
        },
        right,
        ctx
      )
    }

    case 'UnaryExpression': {
      const unary = node as acorn.UnaryExpression
      // true or false, or 32 bits
      if (unary.operator === '!' || unary.operator === '~') return 'i32'
      // No i32 is -0: `a / -0` was Infinity (#6110)
      if (unary.operator === '-' && written(unary.argument) === 0) return 'f64'
      // For negation, the result type matches the argument type
      return inferExprType(unary.argument as acorn.Expression, ctx)
    }

    case 'MemberExpression': {
      // An element: its array's type says what it is
      const param = arrayParamNamed(node.object as acorn.Expression, ctx)
      return param && !isUnsigned(node, ctx)
        ? TYPED_ARRAYS[param.arrayType!].elementType
        : 'f64'
    }

    case 'CallExpression': {
      const call = node as acorn.CallExpression
      if (call.callee.type === 'MemberExpression') {
        const callee = call.callee as acorn.MemberExpression
        if (
          callee.object.type === 'Identifier' &&
          (callee.object as acorn.Identifier).name === 'Math'
        ) {
          // Math functions return f64
          return 'f64'
        }
      }
      // SIMD intrinsics
      if (call.callee.type === 'Identifier') {
        const name = (call.callee as acorn.Identifier).name
        if (name === 'f32x4_extract_lane') return 'f32'
        if (name.startsWith('f32x4_') || name === 'v128_load') return 'v128'
        // Wasm-to-wasm call: returns f64 if the called function has a return,
        // or i32 (the dummy 0 pushed for void calls — see compileWasmFunctionCall)
        const fn = ctx.moduleFunctions.get(name)
        if (fn) return fn.hasReturn ? 'f64' : 'i32'
      }
      return 'f64'
    }

    default:
      return 'f64'
  }
}

/** Compile an expression, return WASM instructions */
function compileExpression(
  node: acorn.Expression,
  ctx: CompileContext
): number[] {
  switch (node.type) {
    case 'Literal': {
      const lit = node as acorn.Literal
      if (typeof lit.value === 'number') {
        const type = inferExprType(node, ctx)
        if (type === 'i32') {
          return [Op.i32_const, ...encodeSLEB128(lit.value | 0)]
        } else if (type === 'f32') {
          return [Op.f32_const, ...encodeF32(lit.value)]
        } else {
          return [Op.f64_const, ...encodeF64(lit.value)]
        }
      }
      ctx.errors.push(`Unsupported literal type: ${typeof lit.value}`)
      return [Op.f64_const, ...encodeF64(0)]
    }

    case 'Identifier': {
      const name = (node as acorn.Identifier).name
      const local = getLocal(ctx, name)
      if (local) {
        // An array is held as its address, and a sum with one was a sum with that (#6033).
        if (arrayParamNamed(node, ctx))
          ctx.errors.push(
            `'${name}' is an array, not a number: read an element, \`${name}[i]\``
          )
        return [Op.local_get, ...encodeULEB128(local.index)]
      }
      ctx.errors.push(unknownName(ctx, name, 'identifier'))
      return [Op.f64_const, ...encodeF64(0)]
    }

    case 'BinaryExpression': {
      const bin = node as acorn.BinaryExpression
      return compileBinaryExpr(bin, ctx)
    }

    case 'UnaryExpression': {
      const unary = node as acorn.UnaryExpression
      return compileUnaryExpr(unary, ctx)
    }

    case 'AssignmentExpression': {
      const assign = node as acorn.AssignmentExpression
      return compileAssignment(assign, ctx)
    }

    case 'UpdateExpression': {
      const update = node as acorn.UpdateExpression
      return compileUpdate(update, ctx)
    }

    case 'MemberExpression': {
      const member = node as acorn.MemberExpression
      return compileArrayAccess(member, ctx)
    }

    case 'CallExpression': {
      const call = node as acorn.CallExpression
      return compileCall(call, ctx)
    }

    case 'SequenceExpression': {
      const seq = node as acorn.SequenceExpression
      // Only the last one's value is kept, if the whole is
      const last = seq.expressions.at(-1)!
      if (ctx.unused.has(node)) ctx.unused.add(last)
      return [
        ...seq.expressions.slice(0, -1).flatMap((e) => compileUnused(e, ctx)),
        ...compileExpression(last, ctx),
      ]
    }

    default:
      ctx.errors.push(`Unsupported expression type: ${node.type}`)
      return [Op.f64_const, ...encodeF64(0)]
  }
}

/** The instruction of each operator, for each type that has one. The ONE table: `a + b`, `x += b`
 * and `xs[i] += b` read it. There was a copy for each, and the one for arrays had no `/` and added
 * for whatever it did not know (#6033). */
const OPCODES: Record<string, Partial<Record<WasmValueType, number>>> = {
  '+': { i32: Op.i32_add, f32: Op.f32_add, f64: Op.f64_add },
  '-': { i32: Op.i32_sub, f32: Op.f32_sub, f64: Op.f64_sub },
  '*': { i32: Op.i32_mul, f32: Op.f32_mul, f64: Op.f64_mul },
  '/': { i32: Op.i32_div_s, f32: Op.f32_div, f64: Op.f64_div },
  '%': { i32: Op.i32_rem_s },
  '<': { i32: Op.i32_lt_s, f32: Op.f32_lt, f64: Op.f64_lt },
  '>': { i32: Op.i32_gt_s, f32: Op.f32_gt, f64: Op.f64_gt },
  '<=': { i32: Op.i32_le_s, f32: Op.f32_le, f64: Op.f64_le },
  '>=': { i32: Op.i32_ge_s, f32: Op.f32_ge, f64: Op.f64_ge },
  '==': { i32: Op.i32_eq, f32: Op.f32_eq, f64: Op.f64_eq },
  '===': { i32: Op.i32_eq, f32: Op.f32_eq, f64: Op.f64_eq },
  '!=': { i32: Op.i32_ne, f32: Op.f32_ne, f64: Op.f64_ne },
  '!==': { i32: Op.i32_ne, f32: Op.f32_ne, f64: Op.f64_ne },
  '|': { i32: Op.i32_or },
  '&': { i32: Op.i32_and },
  '^': { i32: Op.i32_xor },
  '<<': { i32: Op.i32_shl },
  '>>': { i32: Op.i32_shr_s },
  '>>>': { i32: Op.i32_shr_u },
}

/**
 * The instruction for `op` on THESE operand types, or none, with the reason recorded.
 *
 * Substituting another type's opcode emitted `i32.rem_s` / `i32.or` on f64 values: an invalid
 * module that took every block in the file down with it. WASM has no float remainder or bitwise
 * instructions, and JavaScript's ToInt32 is not one instruction either.
 */
function opcodeFor(
  op: string,
  type: WasmValueType,
  ctx: CompileContext
): number | undefined {
  const ops = OPCODES[op]
  if (!ops) {
    ctx.errors.push(`Unsupported operator: ${op}`)
    return undefined
  }
  const opcode = ops[type]
  if (opcode === undefined)
    ctx.errors.push(
      `\`${op}\` needs integer (i32) operands in WASM, and these are ${type}` +
        (type === 'f64'
          ? ', which may not be whole numbers, or take more than 64 bits. After a `>>>`, `| 0` makes an i32'
          : '')
    )
  return opcode
}

/** Leaves a value of type `from`, already on the stack, as a `to`. */
function convertTo(
  code: number[],
  from: WasmValueType,
  to: WasmValueType,
  ctx: CompileContext
): void {
  const conversion = convertOp(from, to)
  if (conversion === undefined)
    ctx.errors.push(`a ${from} cannot be stored as a ${to}`)
  else if (conversion !== null) code.push(conversion)
}

/** The left side of an operator: its type, and its range where it is a whole number. */
interface Side {
  type: WasmValueType
  range: Range | undefined
}

/**
 * The type of `left % value` where one of them is an f64 and both are whole numbers, which an i64 can work out.
 * It is no larger than either, so an i32 where one of them is. A remainder of something below zero may be
 * -0, which only an f64 can be, so with two f64s there is an answer only for a left side that is never below it.
 */
function remainderType(
  op: string,
  left: Side,
  value: acorn.Expression,
  ctx: CompileContext
): 'i32' | 'f64' | undefined {
  if (op !== '%') return undefined
  const right = inferExprType(value, ctx)
  if (left.type === 'i32' && right === 'i32') return undefined
  if (!fitsI64(left.range) || !fitsI64(rangeOf(value, ctx))) return undefined
  if (left.type === 'i32' || right === 'i32') return 'i32'
  return left.range[0] >= 0 ? 'f64' : undefined
}

/** Leaves a whole number, already on the stack, as an i64. */
const toI64 = (from: WasmValueType): number =>
  from === 'i32' ? Op.i64_extend_i32_s : Op.i64_trunc_f64_s

/** `left op right`, whose left side is compiled already. */
function compileOperation(
  op: string,
  left: Side & { code: number[] },
  value: acorn.Expression,
  ctx: CompileContext
): number[] {
  const remainder = remainderType(op, left, value, ctx)
  if (remainder) {
    const right = inferExprType(value, ctx)
    return [
      ...left.code,
      toI64(left.type),
      ...compileExpression(value, ctx),
      toI64(right),
      Op.i64_rem_s,
      remainder === 'i32' ? Op.i32_wrap_i64 : Op.f64_convert_i64_s,
    ]
  }
  if (BITWISE.includes(op) && left.type === 'f64' && fits64Bits(left.range))
    left = {
      ...left,
      code: [...left.code, ...takeBits(left.range)],
      type: 'i32',
    }
  const right = BITWISE.includes(op)
    ? compileBits(value, ctx)
    : { code: compileExpression(value, ctx), type: inferExprType(value, ctx) }
  const type = operandType(op, left.type, right.type)
  const opcode = opcodeFor(op, type, ctx)
  if (opcode === undefined) return [Op.f64_const, ...encodeF64(0)]
  convertTo(left.code, left.type, type, ctx)
  convertTo(right.code, right.type, type, ctx)
  const code = [...left.code, ...right.code, opcode]
  if (op === '>>>' && !fitsShifted(value)) code.push(Op.f64_convert_i32_u)
  return code
}

/** The type of what `compileOperation` leaves. */
function operationType(
  op: string,
  left: Side,
  value: acorn.Expression,
  ctx: CompileContext
): WasmValueType {
  if (op === '>>>') return fitsShifted(value) ? 'i32' : 'f64'
  if (BITWISE.includes(op)) return 'i32'
  return (
    remainderType(op, left, value, ctx) ??
    operandType(op, left.type, inferExprType(value, ctx))
  )
}

/** Compile a binary expression */
function compileBinaryExpr(
  node: acorn.BinaryExpression,
  ctx: CompileContext
): number[] {
  const left = node.left as acorn.Expression
  const { code, type } = BITWISE.includes(node.operator)
    ? compileBits(left, ctx)
    : { code: compileExpression(left, ctx), type: inferExprType(left, ctx) }
  return compileOperation(
    node.operator,
    { code, type, range: rangeOf(left, ctx) },
    node.right,
    ctx
  )
}

/** Compile a unary expression */
function compileUnaryExpr(
  node: acorn.UnaryExpression,
  ctx: CompileContext
): number[] {
  switch (node.operator) {
    case '!':
      // Boolean not: x == 0
      return [...compileCondition(node.argument, ctx), Op.i32_eqz]

    case '~': {
      // Bitwise not: x ^ -1
      const { code, type } = compileBits(node.argument, ctx)
      if (type !== 'i32')
        ctx.errors.push(
          `\`~\` needs an integer (i32) operand in WASM, and this is ${type}`
        )
      return [...code, Op.i32_const, ...encodeSLEB128(-1), Op.i32_xor]
    }

    case '-': {
      if (written(node.argument) === 0)
        return [Op.f64_const, ...encodeF64(-written(node.argument)!)]
      const arg = compileExpression(node.argument, ctx)
      const type = inferExprType(node.argument, ctx)
      if (type === 'i32') return [Op.i32_const, 0, ...arg, Op.i32_sub]
      if (type === 'v128')
        ctx.errors.push('`-` works on one number: use f32x4_neg on a vector')
      return [...arg, type === 'f32' ? Op.f32_neg : Op.f64_neg]
    }

    default:
      ctx.errors.push(`Unsupported unary operator: ${node.operator}`)
      return [Op.f64_const, ...encodeF64(0)]
  }
}

/** Compile an assignment expression */
function compileAssignment(
  node: acorn.AssignmentExpression,
  ctx: CompileContext
): number[] {
  // Handle array element assignment: arr[i] = value
  if (node.left.type === 'MemberExpression') {
    return compileArrayStore(
      node.left as acorn.MemberExpression,
      node.right as acorn.Expression,
      node.operator,
      ctx
    )
  }

  // Handle simple variable assignment
  if (node.left.type !== 'Identifier') {
    ctx.errors.push('Assignment target must be identifier or array element')
    return []
  }

  const { name } = node.left
  const local = changeable(node.left, ctx)
  return local ? compilePut(name, local, node.operator, node.right, ctx) : []
}

const arrayIsFixed = (name: string) =>
  `'${name}' is an array: only its elements can be changed`

/** The variable this names, if it can be given a value. */
function changeable(
  id: acorn.Identifier,
  ctx: CompileContext
): Local | undefined {
  const local = getLocal(ctx, id.name)
  const why = !local
    ? unknownName(ctx, id.name, 'variable')
    : local.fixed
    ? `'${id.name}' is a \`const\`, so it can't be changed: write \`let\``
    : arrayParamNamed(id, ctx)
    ? arrayIsFixed(id.name)
    : undefined
  if (why) ctx.errors.push(why)
  return why ? undefined : local
}

/** `name operator value`, leaving the variable's new value. */
function compilePut(
  name: string,
  local: Local,
  operator: string,
  value: acorn.Expression,
  ctx: CompileContext
): number[] {
  const op = operator.slice(0, -1)
  const now: Side & { code: number[] } = {
    code: [Op.local_get, ...encodeULEB128(local.index)],
    type: local.type,
    range: rangeOf({ type: 'Identifier', name } as acorn.Identifier, ctx),
  }
  const type = op
    ? operationType(op, now, value, ctx)
    : inferExprType(value, ctx)
  noteHeld(
    local,
    !op
      ? rangeOf(value, ctx)
      : op === '>>>' && type === 'f64'
      ? U32
      : type === 'i32'
      ? I32
      : rangeAfter(op, now.range, rangeOf(value, ctx)),
    ctx,
    driftsBy(op, local, value, ctx)
  )
  const code = op
    ? compileOperation(op, now, value, ctx)
    : compileExpression(value, ctx)
  if (local.type === 'f32' && type !== 'f32') {
    const number = op ? undefined : written(value)
    if (number === undefined || Math.fround(number) !== number)
      ctx.widened.add(local.from)
  }
  // An i32 takes a fraction's whole part, which is what a counter or an offset wants, but half of what
  // `>>> 0` gives doesn't fit in one, and read back it was negative (#6110).
  if (
    local.type === 'i32' &&
    (op === '>>>' ? type === 'f64' : !op && isUnsignedShift(value, ctx))
  )
    ctx.errors.push(
      `'${name}' is an i32, and \`>>>\` can give more than one holds: start it at \`0.0\` to have the ` +
        `number, or write \`| 0\` after the shift to have its 32 bits`
    )
  convertTo(code, type, local.type, ctx)
  code.push(Op.local_tee, ...encodeULEB128(local.index)) // tee returns the value
  return code
}

const isUnsignedShift = (node: acorn.Expression, ctx: CompileContext) =>
  node.type === 'BinaryExpression' && isUnsigned(node, ctx)

/** Compile an update expression (++, --) */
function compileUpdate(
  node: acorn.UpdateExpression,
  ctx: CompileContext
): number[] {
  if (node.argument.type !== 'Identifier') {
    ctx.errors.push('Update expression argument must be identifier')
    return []
  }
  const { name } = node.argument
  const local = changeable(node.argument, ctx)
  if (!local) return []
  const { type } = local
  if (type === 'v128') {
    ctx.errors.push(
      `${node.operator} needs a number, and '${name}' is a vector`
    )
    return []
  }
  if (type === 'f32') ctx.widened.add(local.from)
  const range = rangeOf(node.argument, ctx)
  noteHeld(local, range && [range[0] - 1, range[1] + 1], ctx, true)

  const index = encodeULEB128(local.index)
  const get = [Op.local_get, ...index]
  const one =
    type === 'i32' ? [Op.i32_const, 1] : [Op.f64_const, ...encodeF64(1)]
  // an f32 is compiled again, as an f64
  if (type === 'f32') one.push(Op.f32_demote_f64)
  const changed = [...get, ...one, OPCODES[node.operator[0]][type]!]
  return node.prefix
    ? [...changed, Op.local_tee, ...index]
    : [...get, ...changed, Op.local_set, ...index]
}

/** The address of `arr[i]`, and what kind of array it is in; nothing, with the error recorded, if none. */
function compilePlace(
  node: acorn.MemberExpression,
  ctx: CompileContext
): { code: number[]; info: TypedArrayInfo; kind: string } | undefined {
  const object = node.object as acorn.Expression
  if (object.type !== 'Identifier') {
    ctx.errors.push('Array access requires identifier')
    return undefined
  }
  if (!isTypedArrayParam(object, ctx)) return undefined
  if (!node.computed) {
    ctx.errors.push('Array access requires computed index')
    return undefined
  }
  ctx.needsMemory = true
  const kind = arrayParamNamed(object, ctx)!.arrayType!
  const info = TYPED_ARRAYS[kind]
  // base address + index * bytesPerElement
  const code = compilePointer(object, ctx)
  code.push(...compileI32(node.property as acorn.Expression, ctx))
  if (info.bytesPerElement > 1) {
    code.push(Op.i32_const, ...encodeSLEB128(info.bytesPerElement))
    code.push(Op.i32_mul)
  }
  code.push(Op.i32_add)
  return { code, info, kind }
}

/** Compile array element access: arr[i] */
function compileArrayAccess(
  node: acorn.MemberExpression,
  ctx: CompileContext
): number[] {
  const place = compilePlace(node, ctx)
  if (!place) return []
  const code = [...place.code, place.info.loadOp, 0, 0] // align=0, offset=0
  if (isUnsigned(node, ctx)) code.push(Op.f64_convert_i32_u)
  return code
}

/** Makes a value of type `from`, already on the stack, what JavaScript stores in this kind of array. */
function convertToStore(
  code: number[],
  from: WasmValueType,
  { elementType }: TypedArrayInfo,
  kind: string,
  ctx: CompileContext
): void {
  if (kind === 'Uint8ClampedArray') {
    // no less than 0, no more than 255, and to the nearest, where the others keep the low bits
    convertTo(code, from, 'f64', ctx)
    code.push(Op.f64_const, ...encodeF64(0), Op.f64_max)
    code.push(Op.f64_const, ...encodeF64(255), Op.f64_min)
    code.push(Op.f64_nearest, Op.i32_trunc_f64_s)
  } else if (elementType === 'i32' && (from === 'f32' || from === 'f64'))
    // the low 32 bits of the whole part. `i32.trunc_f64_s` alone trapped from 2 ** 31 up.
    code.push(
      from === 'f32' ? Op.i64_trunc_f32_s : Op.i64_trunc_f64_s,
      Op.i32_wrap_i64
    )
  else convertTo(code, from, elementType, ctx)
}

/** Compile array element store: arr[i] = value */
function compileArrayStore(
  target: acorn.MemberExpression,
  value: acorn.Expression,
  operator: string,
  ctx: CompileContext
): number[] {
  // As JavaScript does it: the place, then the value, then the store. The value used to come first, so
  // `xs[i] = (i = 1)` wrote element 1. The place is worked out once, whatever the operator.
  const place = compilePlace(target, ctx)
  if (!place) return []
  const { info, kind } = place
  const code = [...place.code]

  // The value, in the type it is worked out in: that is what the expression is worth, as in
  // JavaScript (`y = (f32s[i] = 1.1)` leaves y 1.1). What is stored is converted.
  const type = storedType(target, value, operator, ctx)
  if (operator === '=') code.push(...compileExpression(value, ctx))
  else {
    const address = encodeULEB128(newLocal(ctx, 'i32'))
    code.push(Op.local_tee, ...address)
    const op = operator.slice(0, -1)
    const current = [Op.local_get, ...address, info.loadOp, 0, 0]
    // as in `compileBits`: a bitwise operator takes the 32 bits
    const signed = BITWISE.includes(op) || !isUnsigned(target, ctx)
    if (!signed) current.push(Op.f64_convert_i32_u)
    const type: WasmValueType = signed ? info.elementType : 'f64'
    const left = { code: current, type, range: rangeOf(target, ctx) }
    code.push(...compileOperation(op, left, value, ctx))
  }
  const kept = encodeULEB128(newLocal(ctx, type))
  code.push(Op.local_tee, ...kept)
  convertToStore(code, type, info, kind, ctx)
  code.push(info.storeOp, 0, 0)
  code.push(Op.local_get, ...kept)
  return code
}

/** The type `target op value` is worth, for an array element: see compileArrayStore. */
function storedType(
  target: acorn.MemberExpression,
  value: acorn.Expression,
  operator: string,
  ctx: CompileContext
): WasmValueType {
  return operator === '='
    ? inferExprType(value, ctx)
    : operationType(
        operator.slice(0, -1),
        { type: inferExprType(target, ctx), range: rangeOf(target, ctx) },
        value,
        ctx
      )
}

/** Compile a function call */
function compileCall(
  node: acorn.CallExpression,
  ctx: CompileContext
): number[] {
  // Handle Math.xxx calls
  if (node.callee.type === 'MemberExpression') {
    const callee = node.callee as acorn.MemberExpression
    if (
      callee.object.type === 'Identifier' &&
      (callee.object as acorn.Identifier).name === 'Math' &&
      callee.property.type === 'Identifier' &&
      !callee.computed
    ) {
      const method = (callee.property as acorn.Identifier).name
      return compileMathCall(method, node.arguments as acorn.Expression[], ctx)
    }
  }

  // Handle SIMD intrinsics: f32x4_xxx(...), v128_load(...)
  if (node.callee.type === 'Identifier') {
    const calleeName = (node.callee as acorn.Identifier).name
    if (calleeName.startsWith('f32x4_') || calleeName.startsWith('v128_')) {
      if (calleeName.endsWith('_store')) mustBeUnused(node, calleeName, ctx)
      return compileSIMDCall(
        calleeName,
        node.arguments as acorn.Expression[],
        ctx
      )
    }

    // Wasm-to-wasm call: the callee is another `wasm function` in the same
    // composed module. This is the cross-function `call <index>` path —
    // the consumer's wasm body calls a library kernel directly, with no
    // JS↔wasm boundary crossing.
    const fn = ctx.moduleFunctions.get(calleeName)
    if (fn) {
      return compileWasmFunctionCall(fn, calleeName, node, ctx)
    }
  }

  // Name the callee (#4121): "Unsupported function call: Identifier" named the node type.
  // A name that is not a WASM intrinsic or another `wasm function` in this module (imported
  // ones only through composition) cannot be called from WASM.
  const computed = (node.callee as acorn.MemberExpression).computed
  const calleeText =
    node.callee.type === 'Identifier'
      ? (node.callee as acorn.Identifier).name
      : node.callee.type === 'MemberExpression' &&
        (node.callee as any).object?.type === 'Identifier' &&
        (node.callee as any).property?.type === 'Identifier'
      ? `${(node.callee as any).object.name}${computed ? '[' : '.'}${
          (node.callee as any).property.name
        }${computed ? ']' : ''}`
      : node.callee.type
  ctx.errors.push(
    node.callee.type === 'Identifier'
      ? `'${calleeText}' cannot be called from WASM: it is not a WASM intrinsic or another ` +
          `\`wasm function\` in this module (an imported one is reached by composition: ` +
          `DOCS-WASM, "Libraries and composition")`
      : `Unsupported function call: ${calleeText}`
  )
  return [Op.f64_const, ...encodeF64(0)]
}

/** What gives nothing can't be used as a number: it was 0, and JavaScript's undefined is NaN. */
function mustBeUnused(
  node: acorn.CallExpression,
  name: string,
  ctx: CompileContext
): void {
  if (!ctx.unused.has(node))
    ctx.errors.push(`'${name}' gives nothing, so its value can't be used`)
}

/**
 * Emit a `call <index>` to another wasm function in the same module.
 * Each argument is compiled and, if its inferred type doesn't match the
 * called function's parameter type, an explicit conversion instruction is
 * inserted (truncate for f→i, promote/demote for f32↔f64, etc.).
 * Void-returning calls push a dummy `i32.const 0` so an enclosing
 * ExpressionStatement's automatic drop has something to discard.
 */
function compileWasmFunctionCall(
  fn: ModuleFunctionSig,
  name: string,
  node: acorn.CallExpression,
  ctx: CompileContext
): number[] {
  const args = node.arguments as acorn.Expression[]
  if (!fn.hasReturn) mustBeUnused(node, name, ctx)
  if (args.length !== fn.params.length) {
    ctx.errors.push(
      `wasm function ${name} expects ${fn.params.length} arguments, got ${args.length}`
    )
    return [Op.f64_const, ...encodeF64(0)]
  }

  const code: number[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const paramType = fn.params[i].type
    const wanted = fn.params[i].arrayType
    if (wanted) {
      const given = arrayParamNamed(arg, ctx)?.arrayType
      if (given !== wanted) {
        ctx.errors.push(
          `wasm function ${name} takes a ${wanted} for '${
            fn.params[i].name
          }', and is given ${given ? `a ${given}` : 'a number'}`
        )
        return [Op.f64_const, ...encodeF64(0)]
      }
      code.push(...compilePointer(arg, ctx))
      continue
    }
    code.push(
      ...(paramType === 'i32'
        ? compileI32(arg, ctx)
        : compileAs(arg, paramType, ctx))
    )
  }

  code.push(Op.call, ...encodeULEB128(fn.index))

  // Void calls don't leave a value on the stack — push a dummy i32 0 so
  // ExpressionStatement's drop has something to remove. Same pattern used
  // by f32x4_store (line ~1632) for stores that have no return value.
  if (!fn.hasReturn) {
    code.push(Op.i32_const, 0)
  }

  return code
}

/**
 * Return the wasm opcode that converts `from` to `to`, or:
 *   - `null` when no conversion is needed (types match — but caller should
 *     have already checked this; included for safety)
 *   - `undefined` when no conversion is available (e.g. anything ↔ v128)
 */
function convertOp(
  from: WasmValueType,
  to: WasmValueType
): number | null | undefined {
  if (from === to) return null
  // v128 isn't convertible to/from scalar types
  if (from === 'v128' || to === 'v128') return undefined
  // i64 conversions aren't in the current opcode table — skip for now
  if (from === 'i64' || to === 'i64') return undefined
  switch (`${from}->${to}`) {
    case 'f64->i32':
      return Op.i32_trunc_f64_s
    case 'f32->i32':
      return Op.i32_trunc_f32_s
    case 'i32->f64':
      return Op.f64_convert_i32_s
    case 'i32->f32':
      return Op.f32_convert_i32_s
    case 'f32->f64':
      return Op.f64_promote_f32
    case 'f64->f32':
      return Op.f32_demote_f64
    default:
      return undefined
  }
}

/** Where a vector is loaded or stored: a pointer, and an offset in bytes. */
const compileAddress = (
  [pointer, offset]: acorn.Expression[],
  ctx: CompileContext
): number[] => [
  ...(arrayParamNamed(pointer, ctx)
    ? compilePointer(pointer, ctx)
    : compileI32(pointer, ctx)),
  ...compileI32(offset, ctx),
  Op.i32_add,
]

/** Compile SIMD intrinsic calls */
function compileSIMDCall(
  name: string,
  args: acorn.Expression[],
  ctx: CompileContext
): number[] {
  ctx.needsMemory = true
  const code: number[] = []

  switch (name) {
    case 'v128_load':
    case 'f32x4_load': {
      // The pointer must name a typed-array PARAMETER, as for `arr[i]`. A plain JS array
      // compiled and then trapped on the first call (the wrapper cannot pass it as a pointer).
      if (name === 'f32x4_load' && !isTypedArrayParam(args[0], ctx)) return []
      // f32x4_load(arrayPtr, byteOffset) → v128
      code.push(...compileAddress(args, ctx))
      // v128.load align=2 (2^2=4, f32 natural alignment), offset=0
      code.push(...encodeSIMDMemarg(SimdOp.v128_load, 2, 0))
      return code
    }

    case 'v128_store':
    case 'f32x4_store': {
      // The pointer must name a typed-array PARAMETER, as for `arr[i]`. A plain JS array
      // compiled and then trapped on the first call (the wrapper cannot pass it as a pointer).
      if (name === 'f32x4_store' && !isTypedArrayParam(args[0], ctx)) return []
      // f32x4_store(arrayPtr, byteOffset, v128value) → void (push dummy for drop)
      code.push(...compileAddress(args, ctx))
      code.push(...compileExpression(args[2], ctx))
      code.push(...encodeSIMDMemarg(SimdOp.v128_store, 2, 0))
      // v128.store doesn't push a value; push dummy i32 0 so ExpressionStatement's drop works
      code.push(Op.i32_const, 0)
      return code
    }

    case 'f32x4_splat': {
      // f32x4_splat(scalar) → v128
      code.push(...compileAs(args[0], 'f32', ctx))
      code.push(...encodeSIMD(SimdOp.f32x4_splat))
      return code
    }

    case 'f32x4_extract_lane': {
      // f32x4_extract_lane(vec, laneIndex) → f32
      code.push(...compileExpression(args[0], ctx))
      const lane = (args[1] as acorn.Literal).value as number
      if (!Number.isInteger(lane) || lane < 0 || lane > 3) {
        ctx.errors.push(`f32x4_extract_lane: lane must be 0-3, got ${lane}`)
        return [Op.f32_const, ...encodeF32(0)]
      }
      code.push(SIMD_PREFIX, ...encodeULEB128(SimdOp.f32x4_extract_lane), lane)
      return code
    }

    case 'f32x4_replace_lane': {
      // f32x4_replace_lane(vec, laneIndex, scalar) → v128
      code.push(...compileExpression(args[0], ctx))
      const lane = (args[1] as acorn.Literal).value as number
      if (!Number.isInteger(lane) || lane < 0 || lane > 3) {
        ctx.errors.push(`f32x4_replace_lane: lane must be 0-3, got ${lane}`)
        return [Op.f32_const, ...encodeF32(0)]
      }
      code.push(...compileAs(args[2], 'f32', ctx))
      code.push(SIMD_PREFIX, ...encodeULEB128(SimdOp.f32x4_replace_lane), lane)
      return code
    }

    case 'f32x4_add':
    case 'f32x4_sub':
    case 'f32x4_mul':
    case 'f32x4_div':
    case 'f32x4_min':
    case 'f32x4_max':
    case 'f32x4_eq':
    case 'f32x4_ne':
    case 'f32x4_lt':
    case 'f32x4_gt':
    case 'f32x4_le':
    case 'f32x4_ge': {
      // Binary v128 op: f(a, b) → v128. The comparisons (eq/ne/lt/gt/le/ge)
      // return a v128 lane mask (all-1s where true, all-0s else).
      code.push(...compileExpression(args[0], ctx))
      code.push(...compileExpression(args[1], ctx))
      const opMap: Record<string, number> = {
        f32x4_add: SimdOp.f32x4_add,
        f32x4_sub: SimdOp.f32x4_sub,
        f32x4_mul: SimdOp.f32x4_mul,
        f32x4_div: SimdOp.f32x4_div,
        f32x4_min: SimdOp.f32x4_min,
        f32x4_max: SimdOp.f32x4_max,
        f32x4_eq: SimdOp.f32x4_eq,
        f32x4_ne: SimdOp.f32x4_ne,
        f32x4_lt: SimdOp.f32x4_lt,
        f32x4_gt: SimdOp.f32x4_gt,
        f32x4_le: SimdOp.f32x4_le,
        f32x4_ge: SimdOp.f32x4_ge,
      }
      code.push(...encodeSIMD(opMap[name]))
      return code
    }

    case 'f32x4_select': {
      // Branch-free lane blend: f32x4_select(mask, a, b) → a where the mask lane
      // is true (all-1s, e.g. from a compare), b where false. Maps to
      // v128.bitselect(a, b, mask) — bits of a where mask=1, of b where mask=0.
      if (args.length !== 3) {
        ctx.errors.push(
          `f32x4_select expects (mask, a, b) — 3 args, got ${args.length}`
        )
        return [Op.f64_const, ...encodeF64(0)]
      }
      // The instruction takes the mask last, and JavaScript works it out first: an assignment in the
      // other two changed it (#6110).
      const mask = encodeULEB128(newLocal(ctx, 'v128'))
      code.push(...compileExpression(args[0], ctx), Op.local_set, ...mask)
      code.push(...compileExpression(args[1], ctx)) // a (bitselect v1)
      code.push(...compileExpression(args[2], ctx)) // b (bitselect v2)
      code.push(Op.local_get, ...mask)
      code.push(...encodeSIMD(SimdOp.v128_bitselect))
      return code
    }

    case 'f32x4_neg':
    case 'f32x4_sqrt': {
      // Unary v128 op: f32x4_neg(a) → v128
      code.push(...compileExpression(args[0], ctx))
      const unaryMap: Record<string, number> = {
        f32x4_neg: SimdOp.f32x4_neg,
        f32x4_sqrt: SimdOp.f32x4_sqrt,
      }
      code.push(...encodeSIMD(unaryMap[name]))
      return code
    }

    default:
      ctx.errors.push(`Unknown SIMD intrinsic: ${name}`)
      return [Op.f64_const, ...encodeF64(0)]
  }
}

/** Compile Math.xxx calls */
function compileMathCall(
  method: string,
  args: acorn.Expression[],
  ctx: CompileContext
): number[] {
  // Each argument, as an f64
  const values = args.map((arg) => compileAs(arg, 'f64', ctx))

  // Map to WASM ops or imports
  const builtins: Record<string, number> = {
    abs: Op.f64_abs,
    ceil: Op.f64_ceil,
    floor: Op.f64_floor,
    trunc: Op.f64_trunc,
    sqrt: Op.f64_sqrt,
    min: Op.f64_min,
    max: Op.f64_max,
  }

  // `Object.hasOwn`: every object has a `constructor`, and it is no instruction
  if (Object.hasOwn(builtins, method)) {
    const opcode = builtins[method]
    // `min` and `max` take any number, two at a time: with three, the instruction took the last two
    // and the first was lost (#6033). With one it is that one; with none, as JavaScript has it.
    if (method === 'min' || method === 'max') {
      if (!values.length)
        return [
          Op.f64_const,
          ...encodeF64(method === 'min' ? Infinity : -Infinity),
        ]
      return values.reduce((sofar, next) => [...sofar, ...next, opcode])
    }
    if (values.length === 1) return [...values[0], opcode]
    ctx.errors.push(
      `Math.${method} takes one number, and is given ${values.length}`
    )
    return [Op.f64_const, ...encodeF64(0)]
  }

  // Functions that need imports (sin, cos, etc.)
  const needsImport = [
    'sin',
    'cos',
    'tan',
    'asin',
    'acos',
    'atan',
    'atan2',
    'exp',
    'log',
    'pow',
  ]
  if (needsImport.includes(method)) {
    ctx.needsMathImports.add(method)
    // Will be handled by import section
    // For now, error
    ctx.errors.push(`Math.${method} requires JS import (not yet implemented)`)
    return [Op.f64_const, ...encodeF64(0)]
  }

  ctx.errors.push(`Unknown Math method: ${method}`)
  return [Op.f64_const, ...encodeF64(0)]
}

// ============================================================================
// Module Building
// ============================================================================

const VALUE_TYPES: Record<string, WasmValueType> = {
  i32: 'i32',
  i64: 'i64',
  f32: 'f32',
  f64: 'f64',
  number: 'f64',
  int: 'i32',
}

/**
 * What a declared kernel calls a type and isn't one: `n: I32` was an f64, silently, so 5 halved was 2.5
 * (#3994). An example (`0.0`) is still an f64, and an inline block's captures are f64 whatever they say.
 */
function unknownType(block: WasmBlock): string | undefined {
  if (!block.name) return undefined
  for (const capture of block.captures) {
    const [name, type] = capture.split(':').map((s) => s.trim())
    if (!type || !/^[A-Za-z_$]/.test(type)) continue
    if (Object.hasOwn(VALUE_TYPES, type) || Object.hasOwn(TYPED_ARRAYS, type))
      continue
    const known = [
      // an i64 is refused in its own words: a JavaScript number can't be passed as one
      ...Object.keys(VALUE_TYPES).filter((t) => t !== 'i64'),
      ...Object.keys(TYPED_ARRAYS),
    ]
    return `\`${name}: ${type}\` isn't a type a kernel knows. It knows ${known.join(
      ', '
    )}`
  }
  return undefined
}

/** Parse type annotation from capture string like "arr: Float32Array" */
function parseTypeAnnotation(capture: string): TypedParam {
  const parts = capture.split(':').map((s) => s.trim())
  const name = parts[0]

  if (parts.length === 1) {
    // No annotation - default to f64
    return { name, type: 'f64' }
  }

  const typeStr = parts[1]

  // Check for typed arrays
  if (Object.hasOwn(TYPED_ARRAYS, typeStr)) {
    return { name, type: 'i32', isArray: true, arrayType: typeStr }
  }

  return {
    name,
    type: Object.hasOwn(VALUE_TYPES, typeStr) ? VALUE_TYPES[typeStr] : 'f64',
  }
}

/**
 * Per-function intermediate: everything needed to embed one function inside
 * a (single- or multi-function) WASM module.
 */
interface CompiledFunction {
  params: TypedParam[]
  bodyCode: number[]
  localTypes: WasmValueType[]
  needsMemory: boolean
  hasReturn: boolean
}

/** Encode a single function signature as a Type-section entry body */
function encodeFuncType(params: TypedParam[], hasReturn: boolean): number[] {
  const paramWasmTypes = params.map((p) => Type[p.type])
  const returnSpec = hasReturn ? [0x01, Type.f64] : [0x00] // one f64 return OR void
  return [
    0x60, // func type
    ...encodeULEB128(params.length),
    ...paramWasmTypes,
    ...returnSpec,
  ]
}

/** Encode the locals + body bytes for one function as a Code-section entry */
function encodeFuncBody(
  bodyCode: number[],
  localTypes: WasmValueType[]
): number[] {
  // Encode locals: group by type
  const localGroups: number[][] = []
  if (localTypes.length > 0) {
    let currentType = localTypes[0]
    let count = 1
    for (let i = 1; i < localTypes.length; i++) {
      if (localTypes[i] === currentType) {
        count++
      } else {
        localGroups.push([...encodeULEB128(count), Type[currentType]])
        currentType = localTypes[i]
        count = 1
      }
    }
    localGroups.push([...encodeULEB128(count), Type[currentType]])
  }

  const localsEncoded = [
    ...encodeULEB128(localGroups.length),
    ...localGroups.flat(),
  ]

  const funcBody = [...localsEncoded, ...bodyCode, Op.end]

  // The Code-section entry is a length-prefixed sequence of (locals + body)
  return [...encodeULEB128(funcBody.length), ...funcBody]
}

/** Encode the memory-import section (used when any function needs memory) */
function encodeMemoryImport(): number[] {
  return encodeSection(Section.import, [
    0x01, // one import
    ...encodeString('env'),
    ...encodeString('memory'),
    0x02, // memory
    0x00, // flags: no max
    0x01, // initial: 1 page (64KB)
  ])
}

/** Build a complete WASM module containing N functions. */
function buildMultiFunctionModule(
  functions: CompiledFunction[],
  exportNames: string[]
): number[] {
  if (functions.length !== exportNames.length) {
    throw new Error('functions and exportNames length mismatch')
  }

  // Magic number and version
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]

  // Type section: one entry per function (no dedup; modules are tiny)
  const typeEntries = functions.map((f) =>
    encodeFuncType(f.params, f.hasReturn)
  )
  const typeSection = encodeSection(Section.type, [
    ...encodeULEB128(typeEntries.length),
    ...typeEntries.flat(),
  ])

  // Import section: shared memory if any function needs it
  const anyNeedsMemory = functions.some((f) => f.needsMemory)
  const importSection = anyNeedsMemory ? encodeMemoryImport() : []

  // Function section: each function references its own type by index
  const funcSection = encodeSection(Section.function, [
    ...encodeULEB128(functions.length),
    ...functions.map((_, i) => encodeULEB128(i)).flat(),
  ])

  // Export section: each function exported under its given name
  const exportSection = encodeSection(Section.export, [
    ...encodeULEB128(functions.length),
    ...exportNames
      .map((name, i) => [
        ...encodeString(name),
        0x00, // export kind: function
        ...encodeULEB128(i), // function index
      ])
      .flat(),
  ])

  // Code section: one body per function
  const codeBodies = functions.map((f) =>
    encodeFuncBody(f.bodyCode, f.localTypes)
  )
  const codeSection = encodeSection(Section.code, [
    ...encodeULEB128(codeBodies.length),
    ...codeBodies.flat(),
  ])

  // Assemble module
  const sections = [...header, ...typeSection]
  if (importSection.length > 0) sections.push(...importSection)
  sections.push(...funcSection, ...exportSection, ...codeSection)
  return sections
}

/**
 * Build a single-function module. Kept for the per-block path (legacy
 * `compileToWasm`, `createWasmFunction`). Always exports `compute`.
 */
function buildModule(
  params: TypedParam[],
  bodyCode: number[],
  localTypes: WasmValueType[],
  needsMemory: boolean,
  hasReturn: boolean
): number[] {
  return buildMultiFunctionModule(
    [{ params, bodyCode, localTypes, needsMemory, hasReturn }],
    ['compute']
  )
}

// ============================================================================
// Public API
// ============================================================================

/** Compile result */
export interface WasmCompileResult {
  /** The compiled WebAssembly module bytes */
  bytes: Uint8Array
  /** Any warnings during compilation */
  warnings: string[]
  /** Whether compilation succeeded */
  success: boolean
  /** Error message if compilation failed */
  error?: string
  /** Whether the module needs imported memory */
  needsMemory?: boolean
  /** WAT text representation (for debugging) */
  wat?: string
}

/**
 * Per-block compile result: the intermediate before module wrapping.
 * Used to compose multiple blocks into a single multi-function module.
 */
interface BlockCompileResult {
  success: boolean
  /** Compiled function pieces (when success === true) */
  fn?: CompiledFunction
  /** WAT disassembly (when success === true) */
  wat?: string
  /** Warnings (always present) */
  warnings: string[]
  /** Error message (when success === false) */
  error?: string
}

/** A block read: its parameters, its statements, and whether it gives a value. */
interface ParsedBlock {
  params: TypedParam[]
  body: acorn.Statement[]
  hasReturn: boolean
  error?: string
}

/** Whether there is a `return` with a value here. */
const givesValue = (node?: acorn.Statement | null): boolean =>
  node?.type === 'ReturnStatement'
    ? !!node.argument
    : node?.type === 'BlockStatement'
    ? node.body.some(givesValue)
    : node?.type === 'IfStatement'
    ? givesValue(node.consequent) || givesValue(node.alternate)
    : node?.type === 'ForStatement' && givesValue(node.body)

function parseBlock(block: WasmBlock): ParsedBlock {
  const params = block.captures.map(parseTypeAnnotation)
  const declared = block.returnType !== undefined
  const unknown = unknownType(block)
  if (unknown) return { params, body: [], hasReturn: declared, error: unknown }
  try {
    // Wrap in function to allow return statements
    const wrapped = `function __wasm__(${params
      .map((p) => p.name)
      .join(', ')}) { ${block.body} }`
    const ast = acorn.parse(wrapped, { ecmaVersion: 2022 })
    const { body } = (ast.body[0] as acorn.FunctionDeclaration).body
    return { params, body, hasReturn: declared || body.some(givesValue) }
  } catch (e: any) {
    const error = `Parse error: ${e.message}`
    return { params, body: [], hasReturn: declared, error }
  }
}

/**
 * Compile a WASM block to its function-level intermediate (params, bytecode,
 * locals, etc.) WITHOUT wrapping in a module. Used by both the single-block
 * path (`compileToWasm`) and the multi-block path (`compileBlocksToModule`).
 *
 * @param moduleFunctions Map of other wasm functions in the same composed
 *   module. When the body calls one of these by name, the compiler emits a
 *   `call <index>` instruction instead of treating it as an unknown
 *   identifier. Empty by default (single-block compilation has nothing to
 *   call into).
 */
function compileBlockToFunction(
  { params, body, hasReturn, error }: ParsedBlock,
  moduleFunctions: Map<string, ModuleFunctionSig> = new Map()
): BlockCompileResult {
  if (error) return { success: false, warnings: [], error }
  try {
    // Again for as long as another f32 is found to need an f64's room (`widened`), or a variable to be
    // given more than was thought (`holds`): the last time through, what was thought was so
    const widened = new Set<object>()
    const holds = new Map<object, Holds>()
    const known = () =>
      [...holds.values()].reduce<number>((all, one) => all + one, widened.size)
    let ctx: CompileContext
    let code: number[]
    let found: number
    do {
      found = known()
      ctx = createContext(params, hasReturn, widened, holds, moduleFunctions)
      code = compileBody(body, ctx)
    } while (known() > found)
    code.unshift(...ctx.prologue)
    // Where it can end with no `return`, it gives undefined: without a number there, the module was
    // invalid for a kernel whose only `return`s are in an `if`
    if (hasReturn && body.at(-1)?.type !== 'ReturnStatement')
      code.push(...NOTHING)

    if (ctx.errors.length > 0) {
      return {
        success: false,
        warnings: ctx.warnings,
        error: ctx.errors.join('; '),
      }
    }

    return {
      success: true,
      fn: {
        params,
        bodyCode: code,
        localTypes: ctx.localTypes,
        needsMemory: ctx.needsMemory,
        hasReturn,
      },
      wat: disassemble(code, params, ctx.localTypes, hasReturn),
      warnings: ctx.warnings,
    }
  } catch (e: any) {
    return {
      success: false,
      warnings: [],
      error: e.message,
    }
  }
}

/**
 * Compile a single WASM block to a complete WebAssembly module.
 * The module exports a single function named `compute`.
 */
export function compileToWasm(block: WasmBlock): WasmCompileResult {
  const r = compileBlockToFunction(parseBlock(block))
  if (!r.success || !r.fn) {
    return {
      bytes: new Uint8Array(),
      warnings: r.warnings,
      success: false,
      error: r.error,
    }
  }
  const moduleBytes = buildModule(
    r.fn.params,
    r.fn.bodyCode,
    r.fn.localTypes,
    r.fn.needsMemory,
    r.fn.hasReturn
  )
  return {
    bytes: new Uint8Array(moduleBytes),
    warnings: r.warnings,
    success: true,
    needsMemory: r.fn.needsMemory,
    wat: r.wat,
  }
}

// ============================================================================
// Multi-block module composition (one module, N exports)
// ============================================================================

/** Per-export metadata produced by compileBlocksToModule */
export interface BlockExport {
  /** Original block ID (assigned by the parser) */
  id: string
  /** Export name in the composed module (e.g. 'compute_0') */
  exportName: string
  /** The declared name of a `wasm function` (undefined for an inline block) */
  name?: string
  /** Capture annotations (preserved for runtime wrapper) */
  captures: string[]
  /** Whether this function reads/writes memory */
  needsMemory: boolean
  /** WAT disassembly */
  wat: string
  /**
   * This block FAILED to compile and is only present as a stub, to keep the
   * module's function indices stable for other blocks' `call <i>` instructions.
   * It must never be bound to `globalThis[id]`: the emitted JS guards the wasm
   * path on `globalThis.__tjs_wasm_N` being a function, so binding a stub makes
   * a failed block look available and takes the wasm path into a body that was
   * never compiled. Callers must filter these out when emitting exports.
   */
  failed?: boolean
}

/** Result of composing multiple blocks into one module */
export interface MultiBlockCompileResult {
  /** The composed module bytes, or empty if all blocks failed */
  bytes: Uint8Array
  /** Per-block compile status (preserves input order) */
  results: {
    id: string
    success: boolean
    error?: string
    /** Index into `exports` (only when success === true) */
    exportIndex?: number
  }[]
  /** Successfully-compiled exports (in module-index order) */
  exports: BlockExport[]
  /** True if any included function needs memory */
  needsMemory: boolean
  /** Aggregated warnings from all blocks */
  warnings: string[]
}

/**
 * Compile N WASM blocks into a single WebAssembly module with N exports.
 * Failed blocks are skipped (their slot in `results` records the error)
 * but do not abort compilation of the rest.
 *
 * Exports are named `compute_0`, `compute_1`, ... in input order, skipping
 * indices that correspond to failed blocks.
 */
export function compileBlocksToModule(
  blocks: WasmBlock[]
): MultiBlockCompileResult {
  // Pre-pass: assign a function index to every block and build the
  // moduleFunctions map for NAMED wasm functions. Done before compiling
  // any body, so wasm-to-wasm `call <index>` instructions resolve
  // regardless of declaration order (forward references and mutual
  // recursion both work).
  //
  // To keep call-instruction indices valid even when individual blocks
  // fail compilation, indices are assigned densely from the input list
  // and any failed block is replaced by a stub function with the same
  // signature (returns 0 for value-returning, no-op for void). Callers
  // never observe failed indices being skipped or renumbered.
  const moduleFunctions = new Map<string, ModuleFunctionSig>()
  // A signature is what the body says, not only the annotation, which may be left out.
  const parsed = blocks.map(parseBlock)
  blocks.forEach(({ name }, index) => {
    const { params, hasReturn } = parsed[index]
    if (name) moduleFunctions.set(name, { index, params, hasReturn })
  })

  // Pass 2: compile each block with the full map in scope. Failed
  // blocks are replaced by stubs (same signature, trivial body).
  const results: MultiBlockCompileResult['results'] = []
  const compiledFns: CompiledFunction[] = []
  const exports: BlockExport[] = []
  const warnings: string[] = []

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    const r = compileBlockToFunction(parsed[i], moduleFunctions)
    warnings.push(...r.warnings)
    if (!r.success || !r.fn) {
      // Emit a stub so the function index stays valid (callers' encoded
      // `call <i>` instructions still target a real wasm function — it
      // just returns a default value or does nothing).
      results.push({ id: block.id, success: false, error: r.error })
      compiledFns.push(stubFunction(parsed[i]))
      exports.push({
        id: block.id,
        name: block.name,
        exportName: `compute_${i}`,
        captures: block.captures,
        needsMemory: false,
        wat: `(failed: ${r.error ?? 'unknown error'})`,
        failed: true,
      })
      continue
    }
    compiledFns.push(r.fn)
    exports.push({
      id: block.id,
      name: block.name,
      exportName: `compute_${i}`,
      captures: block.captures,
      needsMemory: r.fn.needsMemory,
      wat: r.wat ?? '',
    })
    results.push({ id: block.id, success: true, exportIndex: i })
  }

  if (compiledFns.length === 0) {
    return {
      bytes: new Uint8Array(),
      results,
      exports: [],
      needsMemory: false,
      warnings,
    }
  }

  let moduleBytes = buildMultiFunctionModule(
    compiledFns,
    exports.map((e) => e.exportName)
  )

  // "Compiled" must mean "valid WebAssembly". One block emitting an invalid instruction made
  // the WHOLE module fail to instantiate, so every block in the file silently ran its fallback
  // while each reported success (`%` on f64 did this). Validate, and if the module is invalid,
  // find the blocks that make it so — each checked with every other slot stubbed, so function
  // indices hold — fail just those, and rebuild. Skipped where WebAssembly is unavailable.
  const validate = (globalThis as any).WebAssembly?.validate as
    | ((b: Uint8Array) => boolean)
    | undefined
  if (validate && !validate(new Uint8Array(moduleBytes))) {
    const names = exports.map((e) => e.exportName)
    for (let i = 0; i < compiledFns.length; i++) {
      if (exports[i].failed) continue
      const alone = compiledFns.map((fn, j) =>
        j === i ? fn : stubFunction(parsed[j])
      )
      if (validate(new Uint8Array(buildMultiFunctionModule(alone, names))))
        continue
      const error =
        'emitted invalid WebAssembly (a compiler bug — please report it)'
      compiledFns[i] = stubFunction(parsed[i])
      exports[i] = { ...exports[i], wat: `(failed: ${error})`, failed: true }
      const at = results.findIndex((r) => r.id === exports[i].id)
      results[at] = { id: exports[i].id, success: false, error }
    }
    moduleBytes = buildMultiFunctionModule(compiledFns, names)
    // Invalid only as a WHOLE (no block is invalid on its own): fail them all, so the
    // transpile stops. Returning the rebuilt module would hand back invalid bytes as success.
    if (!validate(new Uint8Array(moduleBytes))) {
      const error =
        'emitted invalid WebAssembly with no single block responsible (a compiler bug — please report it)'
      for (let i = 0; i < compiledFns.length; i++) {
        if (exports[i].failed) continue
        compiledFns[i] = stubFunction(parsed[i])
        exports[i] = { ...exports[i], wat: `(failed: ${error})`, failed: true }
        const at = results.findIndex((r) => r.id === exports[i].id)
        results[at] = { id: exports[i].id, success: false, error }
      }
      moduleBytes = buildMultiFunctionModule(compiledFns, names)
    }
  }

  return {
    bytes: new Uint8Array(moduleBytes),
    results,
    exports,
    needsMemory: exports.some((e) => e.needsMemory),
    warnings,
  }
}

/**
 * Build a stub `CompiledFunction` matching the given signature. Used in
 * place of failed-compilation results so function indices remain valid
 * for any wasm-to-wasm calls that target this slot. The stub's behavior
 * is intentionally bland: return 0.0 for f64-returning, do nothing for
 * void. (Callers shouldn't end up here if their own compilation
 * succeeded — failed targets should be reported via the results array.)
 */
function stubFunction(sig: {
  params: TypedParam[]
  hasReturn: boolean
}): CompiledFunction {
  const bodyCode: number[] = sig.hasReturn
    ? [Op.f64_const, ...encodeF64(0)]
    : []
  return {
    params: sig.params,
    bodyCode,
    localTypes: [],
    needsMemory: false,
    hasReturn: sig.hasReturn,
  }
}

/**
 * Instantiate a compiled WASM module
 */
export async function instantiateWasm(
  bytes: Uint8Array,
  memory?: WebAssembly.Memory
): Promise<WebAssembly.Instance> {
  const imports: WebAssembly.Imports = {}

  if (memory) {
    imports.env = { memory }
  }

  const module = await WebAssembly.compile(bytes)
  return WebAssembly.instantiate(module, imports)
}

/**
 * Create a callable function from a WASM block with typed array support
 */
export async function createWasmFunction(block: WasmBlock): Promise<{
  fn: (...args: any[]) => any
  memory?: WebAssembly.Memory
  success: boolean
  error?: string
}> {
  const result = compileToWasm(block)

  if (!result.success) {
    return { fn: () => 0, success: false, error: result.error }
  }

  try {
    let memory: WebAssembly.Memory | undefined

    if (result.needsMemory) {
      // Create shared memory for typed arrays (256 pages = 16MB)
      memory = new WebAssembly.Memory({ initial: 256 })
    }

    const instance = await instantiateWasm(result.bytes, memory)
    const compute = instance.exports.compute as (...args: number[]) => number

    // Wrap to handle typed array arguments
    const params = block.captures.map(parseTypeAnnotation)
    const hasArrays = params.some((p) => p.isArray)

    if (!hasArrays) {
      return { fn: compute, memory, success: true }
    }

    // Create wrapper that copies typed arrays to/from WASM memory
    const wrappedFn = (...args: any[]) => {
      if (!memory) throw new Error('Memory not initialized')

      const memoryView = new Uint8Array(memory.buffer)
      let offset = 0
      const pointers: number[] = []

      // Copy input arrays to memory
      for (let i = 0; i < params.length; i++) {
        const param = params[i]
        const arg = args[i]

        if (param.isArray && arg instanceof Object && 'buffer' in arg) {
          const typedArray = arg as
            | Float32Array
            | Float64Array
            | Int32Array
            | Uint8Array
          const bytes = new Uint8Array(
            typedArray.buffer,
            typedArray.byteOffset,
            typedArray.byteLength
          )
          memoryView.set(bytes, offset)
          pointers.push(offset)
          offset += bytes.length
          // Align to 8 bytes
          offset = (offset + 15) & ~15
        } else {
          pointers.push(arg as number)
        }
      }

      // Call WASM function
      const resultVal = compute(...pointers)

      // Copy output arrays back (they're modified in place)
      offset = 0
      for (let i = 0; i < params.length; i++) {
        const param = params[i]
        const arg = args[i]

        if (param.isArray && arg instanceof Object && 'buffer' in arg) {
          const typedArray = arg as
            | Float32Array
            | Float64Array
            | Int32Array
            | Uint8Array
          const bytes = new Uint8Array(
            typedArray.buffer,
            typedArray.byteOffset,
            typedArray.byteLength
          )
          bytes.set(memoryView.slice(offset, offset + bytes.length))
          offset += bytes.length
          offset = (offset + 15) & ~15
        }
      }

      return resultVal
    }

    return { fn: wrappedFn, memory, success: true }
  } catch (e: any) {
    return { fn: () => 0, success: false, error: e.message }
  }
}

/**
 * Compile and register a WASM block globally
 */
export async function registerWasmBlock(block: WasmBlock): Promise<boolean> {
  const result = await createWasmFunction(block)

  if (!result.success) {
    console.warn(`WASM compilation failed for ${block.id}:`, result.error)
    return false
  }

  // Register globally
  ;(globalThis as any)[block.id] = result.fn

  return true
}

/**
 * Compile all WASM blocks from a preprocessed source
 */
export async function compileWasmBlocks(blocks: WasmBlock[]): Promise<{
  compiled: number
  failed: number
  errors: string[]
}> {
  let compiled = 0
  let failed = 0
  const errors: string[] = []

  for (const block of blocks) {
    const success = await registerWasmBlock(block)
    if (success) {
      compiled++
    } else {
      failed++
      errors.push(`Failed to compile ${block.id}`)
    }
  }

  return { compiled, failed, errors }
}

/**
 * Compiled WASM data that can be serialized and passed to an iframe
 */
export interface CompiledWasmData {
  id: string
  bytes: number[] // Uint8Array as plain array for JSON serialization
  captures: string[]
  needsMemory: boolean
}

/**
 * Compile WASM blocks and return serializable data for iframe instantiation
 */
export async function compileWasmBlocksForIframe(blocks: WasmBlock[]): Promise<{
  compiled: CompiledWasmData[]
  failed: number
  errors: string[]
}> {
  const compiled: CompiledWasmData[] = []
  let failed = 0
  const errors: string[] = []

  for (const block of blocks) {
    const result = compileToWasm(block)
    if (result.success) {
      compiled.push({
        id: block.id,
        bytes: Array.from(result.bytes),
        captures: block.captures,
        needsMemory: result.needsMemory ?? false,
      })
    } else {
      failed++
      errors.push(`Failed to compile ${block.id}: ${result.error}`)
    }
  }

  return { compiled, failed, errors }
}

/**
 * Generate JavaScript code that instantiates compiled WASM in an iframe
 * This code should be injected into the iframe's script
 */
export function generateWasmInstantiationCode(
  compiledBlocks: CompiledWasmData[]
): string {
  if (compiledBlocks.length === 0) return ''

  // Helper function to parse type annotations (same as parseTypeAnnotation)
  const parseTypeCode = `
function __parseWasmType(capture) {
  const match = capture.match(/^(\\w+)\\s*:\\s*(\\w+)$/);
  if (!match) return { name: capture, type: 'f64', isArray: false };
  const [, name, typeStr] = match;
  if (${JSON.stringify(Object.keys(TYPED_ARRAYS))}.includes(typeStr)) {
    return { name, type: 'i32', isArray: true, arrayType: typeStr };
  }
  const typeMap = { i32: 'i32', i64: 'i64', f32: 'f32', f64: 'f64', number: 'f64', int: 'i32' };
  return { name, type: typeMap[typeStr] || 'f64', isArray: false };
}
`

  // Helper to create wrapped function
  const wrapperCode = `
async function __instantiateWasm(id, bytes, captures, needsMemory) {
  const params = captures.map(__parseWasmType);
  const hasArrays = params.some(p => p.isArray);

  let memory;
  if (needsMemory) {
    memory = new WebAssembly.Memory({ initial: 256 });
  }

  const importObject = memory ? { env: { memory } } : {};
  const module = await WebAssembly.compile(new Uint8Array(bytes));
  const instance = await WebAssembly.instantiate(module, importObject);
  const compute = instance.exports.compute;

  if (!hasArrays) {
    globalThis[id] = compute;
    return;
  }

  // Create wrapper that copies typed arrays to/from WASM memory
  globalThis[id] = function(...args) {
    const memoryView = new Uint8Array(memory.buffer);
    let offset = 0;
    const pointers = [];

    // Copy input arrays to memory
    for (let i = 0; i < params.length; i++) {
      const param = params[i];
      const arg = args[i];

      if (param.isArray && arg && arg.buffer) {
        const bytes = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
        memoryView.set(bytes, offset);
        pointers.push(offset);
        offset += bytes.length;
        offset = (offset + 15) & ~15; // Align to 16 bytes (SIMD)
      } else {
        pointers.push(arg);
      }
    }

    // Call WASM function
    const result = compute(...pointers);

    // Copy output arrays back
    offset = 0;
    for (let i = 0; i < params.length; i++) {
      const param = params[i];
      const arg = args[i];

      if (param.isArray && arg && arg.buffer) {
        const bytes = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
        bytes.set(memoryView.slice(offset, offset + bytes.length));
        offset += bytes.length;
        offset = (offset + 15) & ~15;
      }
    }

    return result;
  };
}
`

  // Generate instantiation calls for each block
  const instantiationCalls = compiledBlocks
    .map(
      (block) =>
        `__instantiateWasm(${JSON.stringify(block.id)}, ${JSON.stringify(
          block.bytes
        )}, ${JSON.stringify(block.captures)}, ${block.needsMemory})`
    )
    .join(',\n      ')

  return `
    // WASM instantiation helpers
    ${parseTypeCode}
    ${wrapperCode}

    // Instantiate all WASM blocks
    await Promise.all([
      ${instantiationCalls}
    ]);
  `
}
