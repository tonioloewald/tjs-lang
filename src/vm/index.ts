/**
 * `tjs-lang/vm`: the AJS VM. The same surface as `tjs-lang/vm-ast`, kept under this name for
 * the hosts that import it.
 *
 * Until 0.15 this entry wired a transpiler into the VM, so `vm.run(source)` worked here and
 * the bundle was mostly parser. That path is gone (deprecated in 0.14.0): the VM runs an AST,
 * whichever entry it is imported through. Transpile with `tjs-lang/lang`, or use
 * `tjs-lang/eval`, which does it for you.
 */
// The VM's public surface is a written list (./public), and nothing else: the battery atoms
// are `tjs-lang/batteries` (0.15; docs/vm-package.md).
export * from './public'
