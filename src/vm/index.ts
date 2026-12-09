/**
 * TJS VM — sandboxed execution runtime, batteries included.
 *
 * Executes AJS with fuel metering, capability-based security, monadic errors and timeout
 * enforcement — and accepts **source as well as AST**, because this entry wires the
 * transpiler in (see `setTranspiler` in `./vm`).
 *
 * That convenience is what makes this bundle large: the transpiler and acorn are most of it
 * (the README's bundle-size table has both bundles, and src/bundle-size.test.ts keeps it
 * current). If you only ever hand the VM an AST — which is the shape "code travels to data"
 * actually implies — import **`tjs-lang/vm-ast`** instead: same `AgentVM`, no parser, a
 * fraction of the size, and no parser defect reachable from guest input.
 */
import { setTranspiler } from './transpiler-slot'
import { transpile } from '../lang/core'

// The one line that separates this entry from `tjs-lang/vm-ast`. Everything else about the
// two builds is identical; this is what pulls the transpiler into the bundle.
setTranspiler(transpile as (source: string) => { ast: unknown })

// The VM's public surface is a written list (./public); the battery atoms ride along until
// they move to `tjs-lang/batteries` (docs/vm-package.md).
export * from './public'
export * from './atoms'
