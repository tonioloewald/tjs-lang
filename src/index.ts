// `vm.run` takes source as well as a program in this entry. Said here, and not left to `./vm/index` being
// loaded first: which of the two runs first depends on the order of the exports below.
import { setTranspiler } from './vm/transpiler-slot'
import { transpile as __transpile } from './lang/core'
setTranspiler(__transpile as (source: string) => { ast: unknown })

// Primary exports from new structure
export * from './lang'
export * from './vm/runtime'
export * from './vm/vm'
export * from './vm/atoms'
export * from './builder'
export * from './batteries'
export * from './types'
export * from './transpiler'
