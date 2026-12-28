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
    } else if (op === Op.br || op === Op.br_if) {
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
      op === Op.f64_load ||
      op === Op.f64_store ||
      op === Op.f32_load ||
      op === Op.f32_store ||
      op === Op.i32_load ||
      op === Op.i32_store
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

const TYPED_ARRAYS: Record<string, TypedArrayInfo> = {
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

interface CompileContext {
  /** Parameter definitions */
  params: TypedParam[]
  /** Local variable definitions (name -> local index, type) */
  locals: Map<string, { index: number; type: WasmValueType }>
  /** Next available local index */
  nextLocalIndex: number
  /** Local types for the locals section */
  localTypes: WasmValueType[]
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
  /** Whether the function has a return statement */
  hasReturn: boolean
  /** Names declared in the CURRENT block scope (a duplicate is an error only here). */
  scopeNames: Set<string>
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
  moduleFunctions: Map<string, ModuleFunctionSig> = new Map()
): CompileContext {
  const ctx: CompileContext = {
    params,
    locals: new Map(),
    nextLocalIndex: params.length,
    localTypes: [],
    warnings: [],
    errors: [],
    loopDepth: 0,
    needsMathImports: new Set(),
    needsMemory: false,
    hasReturn: false,
    scopeNames: new Set(params.map((p) => p.name)),
    wat: [],
    watIndent: 1,
    moduleFunctions,
  }

  // Add params to locals map
  params.forEach((p, i) => {
    ctx.locals.set(p.name, { index: i, type: p.type })
  })

  return ctx
}

function declareLocal(
  ctx: CompileContext,
  name: string,
  type: WasmValueType
): number {
  if (ctx.scopeNames.has(name)) {
    ctx.errors.push(`Duplicate local declaration: ${name}`)
    return ctx.locals.get(name)!.index
  }
  const index = ctx.nextLocalIndex++
  ctx.locals.set(name, { index, type })
  ctx.scopeNames.add(name)
  ctx.localTypes.push(type)
  return index
}

/**
 * Run `body` in a new block scope, as `let`/`const` in JavaScript: names declared inside get
 * their own locals and vanish at the end. WASM locals are function-wide, so each declaration
 * still gets a fresh index; only the NAME is scoped. Two sibling `for (let i …)` loops used to
 * collide ("Duplicate local declaration: i") and the block silently ran its JS fallback.
 */
function inScope<T>(ctx: CompileContext, body: () => T): T {
  const savedLocals = ctx.locals
  const savedNames = ctx.scopeNames
  ctx.locals = new Map(ctx.locals)
  ctx.scopeNames = new Set()
  try {
    return body()
  } finally {
    ctx.locals = savedLocals
    ctx.scopeNames = savedNames
  }
}

function getLocal(
  ctx: CompileContext,
  name: string
): { index: number; type: WasmValueType } | undefined {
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
    case 'ExpressionStatement': {
      // Expression statement - compile and drop result
      const expr = (node as acorn.ExpressionStatement).expression
      const exprCode = compileExpression(expr, ctx)
      // Drop the result since this is a statement (value not used)
      return [...exprCode, Op.drop]
    }

    case 'ReturnStatement': {
      const ret = node as acorn.ReturnStatement
      ctx.hasReturn = true
      if (!ret.argument) {
        // Void return - just return without a value
        return [Op.return]
      }
      const code = compileExpression(ret.argument as acorn.Expression, ctx)
      // Ensure return value is f64 (function always returns f64 if it returns a value)
      const retType = inferExprType(ret.argument as acorn.Expression, ctx)
      if (retType === 'i32') {
        code.push(Op.f64_convert_i32_s)
      } else if (retType === 'f32') {
        code.push(Op.f64_promote_f32)
      }
      code.push(Op.return)
      return code
    }

    case 'VariableDeclaration': {
      const decl = node as acorn.VariableDeclaration
      const code: number[] = []
      for (const declarator of decl.declarations) {
        if (declarator.id.type !== 'Identifier') {
          ctx.errors.push('Destructuring not supported in WASM blocks')
          continue
        }
        const name = (declarator.id as acorn.Identifier).name
        // Infer type from initializer or default to f64
        let type: WasmValueType = 'f64'
        if (declarator.init) {
          type = inferExprType(declarator.init as acorn.Expression, ctx)
        }
        const index = declareLocal(ctx, name, type)
        if (declarator.init) {
          code.push(
            ...compileExpression(declarator.init as acorn.Expression, ctx)
          )
          code.push(Op.local_set, ...encodeULEB128(index))
        } else {
          // With no value it is undefined, which is NaN to arithmetic, each time it is reached: a
          // WASM local starts at 0, and in a loop kept what the last turn left in it (#6033).
          code.push(Op.f64_const, ...encodeF64(NaN))
          code.push(Op.local_set, ...encodeULEB128(index))
        }
      }
      return code
    }

    case 'ForStatement': {
      const forStmt = node as acorn.ForStatement
      // The init's `let` is scoped to the loop, as in JavaScript.
      return inScope(ctx, () => compileForLoop(forStmt, ctx))
    }

    case 'IfStatement': {
      const ifStmt = node as acorn.IfStatement
      return compileIf(ifStmt, ctx)
    }

    case 'BlockStatement': {
      const block = node as acorn.BlockStatement
      return inScope(ctx, () => {
        const code: number[] = []
        for (const stmt of block.body) {
          code.push(...compileStatement(stmt, ctx))
        }
        return code
      })
    }

    // A stray `;` is a statement that does nothing; it was refused as "EmptyStatement" (#4121).
    case 'EmptyStatement':
      return []

    default:
      ctx.errors.push(`Unsupported statement type: ${node.type}`)
      return []
  }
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
  const name = node?.type === 'Identifier' ? node.name : undefined
  const param = name ? ctx.params.find((p) => p.name === name) : undefined
  if (param?.isArray && param.arrayType) return true
  ctx.errors.push(`${name ?? 'the pointer'} is not a typed array parameter`)
  return false
}

/** Compile a for loop */
function compileForLoop(
  node: acorn.ForStatement,
  ctx: CompileContext
): number[] {
  const code: number[] = []

  // Compile init
  if (node.init) {
    if (node.init.type === 'VariableDeclaration') {
      code.push(...compileStatement(node.init, ctx))
    } else {
      code.push(...compileExpression(node.init as acorn.Expression, ctx))
    }
  }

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
    code.push(...compileExpression(node.test, ctx))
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
    code.push(...compileExpression(node.update, ctx))
    code.push(Op.drop) // discard update expression result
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
  code.push(...compileExpression(node.test, ctx))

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

/** Infer the WASM type of an expression */
function inferExprType(
  node: acorn.Expression,
  ctx: CompileContext
): WasmValueType {
  switch (node.type) {
    case 'Literal': {
      const lit = node as acorn.Literal
      if (typeof lit.value === 'number') {
        // Check if the raw source contains a decimal point (e.g., "0.0")
        // This indicates the user wants a float even if the value is an integer
        if (lit.raw && (lit.raw.includes('.') || lit.raw.includes('e'))) {
          return 'f64'
        }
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
      const binExpr = node as acorn.BinaryExpression
      // Comparison operators return i32
      if (
        ['<', '>', '<=', '>=', '==', '!=', '===', '!=='].includes(
          binExpr.operator
        )
      ) {
        return 'i32'
      }
      // Bitwise operators are i32
      if (['|', '&', '^', '<<', '>>', '>>>'].includes(binExpr.operator)) {
        return 'i32'
      }
      // Otherwise infer from operands
      const leftType = inferExprType(binExpr.left as acorn.Expression, ctx)
      const rightType = inferExprType(binExpr.right as acorn.Expression, ctx)
      // v128 operations stay v128
      if (leftType === 'v128' || rightType === 'v128') return 'v128'
      // `/` is JavaScript's division, so the WASM path and the fallback agree: two integers
      // divide as f64 (the wider result type then sets the operation). `i32.div_s` TRUNCATED:
      // 7 / 2 was 3, and `x / w - 0.5` silently `0 - 0.5` for x < w; a warning only reported it.
      if (
        binExpr.type === 'BinaryExpression' &&
        binExpr.operator === '/' &&
        leftType === 'i32' &&
        rightType === 'i32'
      )
        return 'f64'
      // If either is f64 or f32, result is floating point
      if (leftType === 'f64' || rightType === 'f64') return 'f64'
      if (leftType === 'f32' || rightType === 'f32') return 'f32'
      return 'i32'
    }

    case 'UnaryExpression': {
      const unary = node as acorn.UnaryExpression
      if (unary.operator === '!') {
        return 'i32' // boolean result
      }
      // For negation and bitwise not, result type matches argument type
      return inferExprType(unary.argument as acorn.Expression, ctx)
    }

    case 'MemberExpression': {
      // Array access - check array type
      const member = node as acorn.MemberExpression
      if (member.object.type === 'Identifier') {
        const local = getLocal(ctx, (member.object as acorn.Identifier).name)
        if (local) {
          const param = ctx.params.find(
            (p) => p.name === (member.object as acorn.Identifier).name
          )
          if (param?.arrayType) {
            const arrayInfo = TYPED_ARRAYS[param.arrayType]
            if (arrayInfo) return arrayInfo.elementType
          }
        }
      }
      return 'f64'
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
      ctx.errors.push(`Unknown identifier: ${name}`)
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
      const code: number[] = []
      for (let i = 0; i < seq.expressions.length; i++) {
        code.push(...compileExpression(seq.expressions[i], ctx))
        // Drop all but last value
        if (i < seq.expressions.length - 1) {
          code.push(Op.drop)
        }
      }
      return code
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
      `\`${op}\` needs integer (i32) operands in WASM, and these are ${type}`
    )
  return opcode
}

/**
 * The type `target op= value` is worked out in, so that what is stored is what JavaScript stores: it
 * works in f64 and converts once, at the end. Two i32s, or two f32s, give the same answer in their
 * own type, but for i32 division, whose fraction may matter to the next step.
 */
function compoundType(
  op: string,
  target: WasmValueType,
  value: WasmValueType
): WasmValueType {
  if (target === 'v128' || value === 'v128') return 'v128'
  if (target === value && !(op === '/' && target === 'i32')) return target
  return 'f64'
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

/** `current op value`, in `type`; `current` is code that leaves a `target` on the stack. */
function compileCompound(
  op: string,
  current: number[],
  target: WasmValueType,
  value: acorn.Expression,
  type: WasmValueType,
  ctx: CompileContext
): number[] {
  const code = [...current]
  convertTo(code, target, type, ctx)
  code.push(...compileExpression(value, ctx))
  convertTo(code, inferExprType(value, ctx), type, ctx)
  const opcode = opcodeFor(op, type, ctx)
  if (opcode !== undefined) code.push(opcode)
  return code
}

/** Compile a binary expression */
function compileBinaryExpr(
  node: acorn.BinaryExpression,
  ctx: CompileContext
): number[] {
  const left = compileExpression(node.left as acorn.Expression, ctx)
  const right = compileExpression(node.right as acorn.Expression, ctx)
  const resultType = inferExprType(node, ctx)

  // Type coercion if needed
  const leftType = inferExprType(node.left as acorn.Expression, ctx)
  const rightType = inferExprType(node.right as acorn.Expression, ctx)

  // Determine operand type for the operation
  const isComparison = [
    '<',
    '>',
    '<=',
    '>=',
    '==',
    '===',
    '!=',
    '!==',
  ].includes(node.operator)

  // For comparisons and arithmetic, we need operands to match
  // Promote to the "wider" type
  let opType: WasmValueType
  if (leftType === 'f64' || rightType === 'f64') {
    opType = 'f64'
  } else if (leftType === 'f32' || rightType === 'f32') {
    opType = 'f32'
  } else {
    opType = 'i32'
  }

  // For non-comparison ops, use result type if it's wider
  if (!isComparison && resultType === 'f64') {
    opType = 'f64'
  }

  let leftCode = left
  let rightCode = right

  // Coerce operands to opType
  if (opType === 'f64') {
    if (leftType === 'i32') {
      leftCode = [...left, Op.f64_convert_i32_s]
    } else if (leftType === 'f32') {
      leftCode = [...left, Op.f64_promote_f32]
    }
    if (rightType === 'i32') {
      rightCode = [...right, Op.f64_convert_i32_s]
    } else if (rightType === 'f32') {
      rightCode = [...right, Op.f64_promote_f32]
    }
  } else if (opType === 'f32') {
    if (leftType === 'i32') {
      leftCode = [...left, Op.f32_convert_i32_s]
    }
    if (rightType === 'i32') {
      rightCode = [...right, Op.f32_convert_i32_s]
    }
  }

  const opcode = opcodeFor(node.operator, opType, ctx)
  if (opcode === undefined) return [Op.f64_const, ...encodeF64(0)]

  return [...leftCode, ...rightCode, opcode]
}

/** Compile a unary expression */
function compileUnaryExpr(
  node: acorn.UnaryExpression,
  ctx: CompileContext
): number[] {
  const arg = compileExpression(node.argument as acorn.Expression, ctx)
  const type = inferExprType(node.argument as acorn.Expression, ctx)

  switch (node.operator) {
    case '-':
      if (type === 'i32') {
        // 0 - x
        return [Op.i32_const, 0, ...arg, Op.i32_sub]
      } else if (type === 'f32') {
        return [...arg, Op.f32_neg]
      } else {
        return [...arg, Op.f64_neg]
      }

    case '!':
      // Boolean not: x == 0
      return [...arg, Op.i32_eqz]

    case '~':
      // Bitwise not: x ^ -1
      return [...arg, Op.i32_const, ...encodeSLEB128(-1), Op.i32_xor]

    default:
      ctx.errors.push(`Unsupported unary operator: ${node.operator}`)
      return arg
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

  const name = (node.left as acorn.Identifier).name
  const local = getLocal(ctx, name)
  if (!local) {
    ctx.errors.push(`Unknown variable: ${name}`)
    return []
  }

  const value = node.right as acorn.Expression
  const valType = inferExprType(value, ctx)
  let code: number[]
  if (node.operator === '=') {
    code = compileExpression(value, ctx)
    convertTo(code, valType, local.type, ctx)
  } else {
    const op = node.operator.slice(0, -1)
    const type = compoundType(op, local.type, valType)
    const get = [Op.local_get, ...encodeULEB128(local.index)]
    code = compileCompound(op, get, local.type, value, type, ctx)
    convertTo(code, type, local.type, ctx)
  }

  code.push(Op.local_tee, ...encodeULEB128(local.index)) // tee returns the value

  return code
}

/** Compile an update expression (++, --) */
function compileUpdate(
  node: acorn.UpdateExpression,
  ctx: CompileContext
): number[] {
  if (node.argument.type !== 'Identifier') {
    ctx.errors.push('Update expression argument must be identifier')
    return []
  }

  const name = (node.argument as acorn.Identifier).name
  const local = getLocal(ctx, name)
  if (!local) {
    ctx.errors.push(`Unknown variable: ${name}`)
    return []
  }

  const code: number[] = []
  const isI32 = local.type === 'i32'
  const isF32 = local.type === 'f32'
  if (local.type === 'v128') {
    ctx.errors.push(
      `${node.operator} needs a number, and '${name}' is a vector`
    )
    return []
  }

  if (node.prefix) {
    // ++x or --x: modify then return new value
    code.push(Op.local_get, ...encodeULEB128(local.index))
    if (isI32) {
      code.push(Op.i32_const, 1)
      code.push(node.operator === '++' ? Op.i32_add : Op.i32_sub)
    } else {
      if (isF32) code.push(Op.f32_const, ...encodeF32(1))
      else code.push(Op.f64_const, ...encodeF64(1))
      code.push(OPCODES[node.operator[0]][local.type]!)
    }
    code.push(Op.local_tee, ...encodeULEB128(local.index))
  } else {
    // x++ or x--: return old value, then modify
    code.push(Op.local_get, ...encodeULEB128(local.index))
    // Store incremented value
    code.push(Op.local_get, ...encodeULEB128(local.index))
    if (isI32) {
      code.push(Op.i32_const, 1)
      code.push(node.operator === '++' ? Op.i32_add : Op.i32_sub)
    } else {
      if (isF32) code.push(Op.f32_const, ...encodeF32(1))
      else code.push(Op.f64_const, ...encodeF64(1))
      code.push(OPCODES[node.operator[0]][local.type]!)
    }
    code.push(Op.local_set, ...encodeULEB128(local.index))
  }

  return code
}

/** Compile array element access: arr[i] */
function compileArrayAccess(
  node: acorn.MemberExpression,
  ctx: CompileContext
): number[] {
  if (node.object.type !== 'Identifier') {
    ctx.errors.push('Array access requires identifier')
    return []
  }

  const name = (node.object as acorn.Identifier).name
  const param = ctx.params.find((p) => p.name === name)

  if (!param?.isArray || !param.arrayType) {
    ctx.errors.push(`${name} is not a typed array parameter`)
    return []
  }

  const arrayInfo = TYPED_ARRAYS[param.arrayType]
  if (!arrayInfo) {
    ctx.errors.push(`Unknown array type: ${param.arrayType}`)
    return []
  }

  ctx.needsMemory = true

  const code: number[] = []

  // Get base address (array pointer param)
  const local = getLocal(ctx, name)
  if (!local) {
    ctx.errors.push(`Unknown array: ${name}`)
    return []
  }
  code.push(Op.local_get, ...encodeULEB128(local.index))

  // Compute offset: index * bytesPerElement
  if (!node.computed || !node.property) {
    ctx.errors.push('Array access requires computed index')
    return []
  }

  const indexCode = compileExpression(node.property as acorn.Expression, ctx)
  const indexType = inferExprType(node.property as acorn.Expression, ctx)

  code.push(...indexCode)

  // Convert index to i32 if needed
  if (indexType === 'f64') {
    code.push(Op.i32_trunc_f64_s)
  }

  // Multiply by bytes per element
  if (arrayInfo.bytesPerElement > 1) {
    code.push(Op.i32_const, ...encodeSLEB128(arrayInfo.bytesPerElement))
    code.push(Op.i32_mul)
  }

  // Add base address
  code.push(Op.i32_add)

  // Load value (align=0, offset=0)
  code.push(arrayInfo.loadOp, 0, 0)

  return code
}

/** Compile array element store: arr[i] = value */
function compileArrayStore(
  target: acorn.MemberExpression,
  value: acorn.Expression,
  operator: string,
  ctx: CompileContext
): number[] {
  if (target.object.type !== 'Identifier') {
    ctx.errors.push('Array store requires identifier')
    return []
  }

  const name = (target.object as acorn.Identifier).name
  const param = ctx.params.find((p) => p.name === name)

  if (!param?.isArray || !param.arrayType) {
    ctx.errors.push(`${name} is not a typed array parameter`)
    return []
  }

  const arrayInfo = TYPED_ARRAYS[param.arrayType]
  if (!arrayInfo) {
    ctx.errors.push(`Unknown array type: ${param.arrayType}`)
    return []
  }

  ctx.needsMemory = true

  const code: number[] = []

  // Get local for array pointer
  const local = getLocal(ctx, name)
  if (!local) return []

  if (!target.computed || !target.property) {
    ctx.errors.push('Array store requires computed index')
    return []
  }

  // As JavaScript does it: the place, then the value, then the store. The value used to come first, so
  // `xs[i] = (i = 1)` wrote element 1. The place is worked out once, whatever the operator.
  const element = arrayInfo.elementType
  code.push(Op.local_get, ...encodeULEB128(local.index))
  code.push(...compileExpression(target.property as acorn.Expression, ctx))
  convertTo(
    code,
    inferExprType(target.property as acorn.Expression, ctx),
    'i32',
    ctx
  )
  if (arrayInfo.bytesPerElement > 1) {
    code.push(Op.i32_const, ...encodeSLEB128(arrayInfo.bytesPerElement))
    code.push(Op.i32_mul)
  }
  code.push(Op.i32_add)

  // The value, in the type it is worked out in: that is what the expression is worth, as in
  // JavaScript (`y = (f32s[i] = 1.1)` leaves y 1.1). What is stored is converted.
  const type = storedType(target, value, operator, ctx)
  if (operator === '=') code.push(...compileExpression(value, ctx))
  else {
    const place = declareLocal(ctx, `__addr_${ctx.nextLocalIndex}`, 'i32')
    code.push(Op.local_tee, ...encodeULEB128(place))
    const load = [Op.local_get, ...encodeULEB128(place), arrayInfo.loadOp, 0, 0]
    const op = operator.slice(0, -1)
    code.push(...compileCompound(op, load, element, value, type, ctx))
  }
  const kept = declareLocal(ctx, `__val_${ctx.nextLocalIndex}`, type)
  code.push(Op.local_tee, ...encodeULEB128(kept))
  convertTo(code, type, element, ctx)
  code.push(arrayInfo.storeOp, 0, 0)
  code.push(Op.local_get, ...encodeULEB128(kept))
  return code
}

/** The type `target op value` is worth, for an array element: see compileArrayStore. */
function storedType(
  target: acorn.MemberExpression,
  value: acorn.Expression,
  operator: string,
  ctx: CompileContext
): WasmValueType {
  const valType = inferExprType(value, ctx)
  return operator === '='
    ? valType
    : compoundType(
        operator.slice(0, -1),
        inferExprType(target as acorn.Expression, ctx),
        valType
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
      callee.property.type === 'Identifier'
    ) {
      const method = (callee.property as acorn.Identifier).name
      return compileMathCall(method, node.arguments as acorn.Expression[], ctx)
    }
  }

  // Handle SIMD intrinsics: f32x4_xxx(...), v128_load(...)
  if (node.callee.type === 'Identifier') {
    const calleeName = (node.callee as acorn.Identifier).name
    if (calleeName.startsWith('f32x4_') || calleeName.startsWith('v128_')) {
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
      return compileWasmFunctionCall(
        fn,
        calleeName,
        node.arguments as acorn.Expression[],
        ctx
      )
    }
  }

  // Name the callee (#4121): "Unsupported function call: Identifier" named the node type.
  // A name that is not a WASM intrinsic or another `wasm function` in this module (imported
  // ones only through composition) cannot be called from WASM.
  const calleeText =
    node.callee.type === 'Identifier'
      ? (node.callee as acorn.Identifier).name
      : node.callee.type === 'MemberExpression' &&
        (node.callee as any).object?.type === 'Identifier' &&
        (node.callee as any).property?.type === 'Identifier'
      ? `${(node.callee as any).object.name}.${
          (node.callee as any).property.name
        }`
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
  args: acorn.Expression[],
  ctx: CompileContext
): number[] {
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
    const argType = inferExprType(arg, ctx)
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
    code.push(...compileExpression(arg, ctx))
    // Insert conversion when arg type doesn't match param type.
    // Source target: argType → paramType.
    if (argType !== paramType) {
      const conv = convertOp(argType, paramType)
      if (conv === undefined) {
        ctx.errors.push(
          `wasm function ${name} param ${i} expects ${paramType}, got ${argType} (no conversion available)`
        )
      } else if (conv !== null) {
        code.push(conv)
      }
    }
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
      code.push(...compilePointer(args[0], ctx))
      const ptrType = inferExprType(args[0], ctx)
      if (ptrType === 'f64') code.push(Op.i32_trunc_f64_s)
      code.push(...compileExpression(args[1], ctx))
      const offType = inferExprType(args[1], ctx)
      if (offType === 'f64') code.push(Op.i32_trunc_f64_s)
      else if (offType === 'f32') code.push(Op.i32_trunc_f32_s)
      code.push(Op.i32_add)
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
      code.push(...compilePointer(args[0], ctx))
      const ptrType = inferExprType(args[0], ctx)
      if (ptrType === 'f64') code.push(Op.i32_trunc_f64_s)
      code.push(...compileExpression(args[1], ctx))
      const offType = inferExprType(args[1], ctx)
      if (offType === 'f64') code.push(Op.i32_trunc_f64_s)
      else if (offType === 'f32') code.push(Op.i32_trunc_f32_s)
      code.push(Op.i32_add)
      code.push(...compileExpression(args[2], ctx))
      code.push(...encodeSIMDMemarg(SimdOp.v128_store, 2, 0))
      // v128.store doesn't push a value; push dummy i32 0 so ExpressionStatement's drop works
      code.push(Op.i32_const, 0)
      return code
    }

    case 'f32x4_splat': {
      // f32x4_splat(scalar) → v128
      code.push(...compileExpression(args[0], ctx))
      const argType = inferExprType(args[0], ctx)
      if (argType === 'i32') code.push(Op.f32_convert_i32_s)
      else if (argType === 'f64') code.push(Op.f32_demote_f64)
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
      code.push(...compileExpression(args[2], ctx))
      const valType = inferExprType(args[2], ctx)
      if (valType === 'i32') code.push(Op.f32_convert_i32_s)
      else if (valType === 'f64') code.push(Op.f32_demote_f64)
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
      code.push(...compileExpression(args[1], ctx)) // a (bitselect v1)
      code.push(...compileExpression(args[2], ctx)) // b (bitselect v2)
      code.push(...compileExpression(args[0], ctx)) // mask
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
  const values = args.map((arg) => {
    const code = compileExpression(arg, ctx)
    convertTo(code, inferExprType(arg, ctx), 'f64', ctx)
    return code
  })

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

  const opcode = builtins[method]
  if (opcode !== undefined) {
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
  if (TYPED_ARRAYS[typeStr]) {
    return { name, type: 'i32', isArray: true, arrayType: typeStr }
  }

  // Check for primitives
  const typeMap: Record<string, WasmValueType> = {
    i32: 'i32',
    i64: 'i64',
    f32: 'f32',
    f64: 'f64',
    number: 'f64',
    int: 'i32',
  }

  return { name, type: typeMap[typeStr] ?? 'f64' }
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
  block: WasmBlock,
  moduleFunctions: Map<string, ModuleFunctionSig> = new Map()
): BlockCompileResult {
  try {
    // Parse type annotations from captures
    const params = block.captures.map(parseTypeAnnotation)

    // Parse the body as JavaScript
    let ast: acorn.Program
    try {
      // Wrap in function to allow return statements
      const wrapped = `function __wasm__(${params
        .map((p) => p.name)
        .join(', ')}) { ${block.body} }`
      ast = acorn.parse(wrapped, { ecmaVersion: 2022 }) as acorn.Program
    } catch (e: any) {
      return {
        success: false,
        warnings: [],
        error: `Parse error: ${e.message}`,
      }
    }

    // Get the function body
    const funcDecl = ast.body[0] as acorn.FunctionDeclaration
    const body = funcDecl.body.body

    // Create compilation context
    const ctx = createContext(params, moduleFunctions)

    // Compile statements
    const code: number[] = []
    for (const stmt of body) {
      code.push(...compileStatement(stmt, ctx))
    }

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
        hasReturn: ctx.hasReturn,
      },
      wat: disassemble(code, params, ctx.localTypes, ctx.hasReturn),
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
  const r = compileBlockToFunction(block)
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
  const preSignatures: { params: TypedParam[]; hasReturn: boolean }[] = []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const params = b.captures.map(parseTypeAnnotation)
    const hasReturn = b.returnType !== undefined
    preSignatures.push({ params, hasReturn })
    if (b.name) {
      moduleFunctions.set(b.name, { index: i, params, hasReturn })
    }
  }

  // Pass 2: compile each block with the full map in scope. Failed
  // blocks are replaced by stubs (same signature, trivial body).
  const results: MultiBlockCompileResult['results'] = []
  const compiledFns: CompiledFunction[] = []
  const exports: BlockExport[] = []
  const warnings: string[] = []

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    const r = compileBlockToFunction(block, moduleFunctions)
    warnings.push(...r.warnings)
    if (!r.success || !r.fn) {
      // Emit a stub so the function index stays valid (callers' encoded
      // `call <i>` instructions still target a real wasm function — it
      // just returns a default value or does nothing).
      results.push({ id: block.id, success: false, error: r.error })
      compiledFns.push(stubFunction(preSignatures[i]))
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
        j === i ? fn : stubFunction(preSignatures[j])
      )
      if (validate(new Uint8Array(buildMultiFunctionModule(alone, names))))
        continue
      const error =
        'emitted invalid WebAssembly (a compiler bug — please report it)'
      compiledFns[i] = stubFunction(preSignatures[i])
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
        compiledFns[i] = stubFunction(preSignatures[i])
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
  const arrayTypes = { Float32Array: 'f32', Float64Array: 'f64', Int32Array: 'i32', Uint8Array: 'i32' };
  if (arrayTypes[typeStr]) {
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
