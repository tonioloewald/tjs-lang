/**
 * `tjs-lang/vm-ast`: the VM of `tosijs-vm`, with the defaults of tjs-lang 0.14 and NO PARSER in the bundle.
 *
 * It takes a program, not source. Compile where the source is:
 *
 * ```ts
 * import { transpile } from 'tjs-lang/lang' // on the caller's side
 * import { AgentVM } from 'tjs-lang/vm-ast' // where the guest's code runs
 *
 * const { ast } = transpile(source)
 * await new AgentVM().run(ast, args)
 * ```
 *
 * A sandbox that also reads source has its parser reachable from what it confines, before fuel, timeouts,
 * capabilities and the membrane. `ast-entry.test.ts` reads this module's imports and finds nothing of
 * `lang/` among them. The claim is about the bundle: an application that loads `tjs-lang/vm` too has the
 * compiler, and this VM then takes source.
 *
 * @deprecated Use `tosijs-vm/ast`. tjs-lang 0.15 has no VM.
 */
export * from './runtime'
export * from './vm'
export * from './atoms'
