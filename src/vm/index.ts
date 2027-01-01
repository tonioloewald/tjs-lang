/**
 * `tjs-lang/vm`: the VM of `tosijs-vm`, with the defaults of tjs-lang 0.14, and with the AJS compiler, so
 * that it takes source as well as a program.
 *
 * @deprecated Use `tosijs-vm`. tjs-lang 0.15 has no VM.
 */
import { setTranspiler } from './transpiler-slot'
import { transpile } from '../lang/core'

// what separates this entry from `tjs-lang/vm-ast`: it brings the compiler
setTranspiler(transpile as (source: string) => { ast: unknown })

export * from './runtime'
export * from './vm'
export * from './atoms'
