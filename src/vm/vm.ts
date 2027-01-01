/**
 * `AgentVM` as 0.14 has always had it, over the VM of `tosijs-vm`.
 *
 * The VM itself left this package in 0.14.17. What is here is what 0.14 promised and tosijs-vm does
 * otherwise: every core atom unless you choose, AJS source as well as a program, 64 MB, and a failed run
 * noted in TJS's flight recorder.
 */
import {
  AgentVM as VM,
  AgentError,
  isProcedureToken,
  type AgentVMOptions,
  type Atom,
  type RunOptions,
  type RunResult,
} from 'tosijs-vm/ast'
import { DEFAULT_MAX_SOURCE_BYTES, sourceBytesOver } from './admission'
import { record } from './record'
import { getTranspiler } from './transpiler-slot'

export type { AgentVMOptions, RunOptions }

/** What a run may hold at once unless the host says otherwise. tosijs-vm's own default is 24 MB. */
const MAX_HEAP_BYTES = 64 * 1024 * 1024

type Program = Parameters<VM<any>['run']>[0]

let sourceNoted = false

/**
 * @deprecated Use `AgentVM` from `tosijs-vm` (or `tosijs-vm/ast`, which contains no parser). This is that
 * VM with the defaults of tjs-lang 0.14, and tjs-lang 0.15 has no VM. Pass `{ coreAtoms: 'all' }` there
 * for the atoms you get here.
 */
export class AgentVM<
  M extends Record<string, Atom<any, any>> = Record<never, never>
> extends VM<M> {
  constructor(customAtoms: M = {} as M, options?: AgentVMOptions) {
    super(
      customAtoms,
      options === undefined
        ? { coreAtoms: 'all' }
        : options !== null &&
          typeof options === 'object' &&
          options.coreAtoms === undefined
        ? { ...options, coreAtoms: 'all' }
        : options
    )
  }

  /**
   * Run a program: an AST, or the token of a stored procedure.
   *
   * AJS SOURCE is taken too, which has been deprecated since 0.14.0: reading source is the one step whose
   * worst case its author controls and that no budget covers. Use `transpile` from `tjs-lang/lang` where
   * the source is, and run what it gives with `tosijs-vm/ast`.
   */
  override async run(
    program: Program,
    args: Record<string, any> = {},
    options: RunOptions = {}
  ): Promise<RunResult> {
    let ast = program
    if (typeof program === 'string' && !isProcedureToken(program)) {
      const problem = sourceProblem(program, options?.maxSourceBytes)
      if (problem) {
        const error = new AgentError(problem, 'vm.run')
        return noted({ result: error, error, fuelUsed: 0 })
      }
      ast = compile(program, this.atoms)
    }
    return noted(await super.run(ast, args, withHeap(options)))
  }
}

/**
 * The options, with 0.14's memory limit where the host names none. Laid over the host's own object, which
 * is not copied: it may inherit from a table of defaults, and a getter in it must reach the VM, which
 * refuses one.
 */
function withHeap(options: RunOptions): RunOptions {
  if (
    options === null ||
    typeof options !== 'object' ||
    options.maxHeapBytes !== undefined
  )
    return options
  return Object.create(options, {
    maxHeapBytes: { value: MAX_HEAP_BYTES, enumerable: true },
  })
}

function sourceProblem(source: string, max = DEFAULT_MAX_SOURCE_BYTES) {
  try {
    const bytes = sourceBytesOver(source, max)
    if (bytes === null) return undefined
    return (
      `Source is ${bytes} bytes, over the ${max}-byte limit. Transpilation runs BEFORE fuel and ` +
      `timeout apply, so oversized source is refused rather than metered. Raise maxSourceBytes if the ` +
      `source is trusted.`
    )
  } catch (e) {
    return (e as Error).message // the limit itself is not one
  }
}

function compile(source: string, atoms: Record<string, unknown>): Program {
  const transpile = getTranspiler()
  if (!transpile)
    throw new Error(
      `This VM accepts an AST, not source: 'tjs-lang/vm-ast' contains no parser, so no defect of a ` +
        `parser can be reached through it. Transpile where the source is, and send the AST:\n\n` +
        `    import { transpile } from 'tjs-lang/lang'\n` +
        `    const { ast } = transpile(source)\n` +
        `    await vm.run(ast, args)`
    )
  // once in a process, and counted only when somebody recorded it
  if (!sourceNoted)
    sourceNoted = record(
      'notice',
      "vm.run(source) is deprecated. Compile outside the VM host, on the caller's machine, or in a " +
        'worker or separate process, and run the AST. To compile untrusted source in ' +
        'this process, cap it: transpile(source, { maxSourceBytes: 8192 }) from tjs-lang/lang.'
    )
  try {
    return transpile(source, { atoms }).ast as Program
  } catch (e) {
    throw new Error(`AJS transpilation failed: ${(e as Error).message}`, {
      cause: e,
    })
  }
}

function noted(result: RunResult): RunResult {
  const { error } = result
  if (error) record('error', error.message, error.op)
  return result
}
