/**
 * The version of the AST format an AJS program is written in, which every producer stamps on its root
 * (`$ajs`): the compiler (`lang/emitters/ast.ts`) and the builder (`TypedBuilder.toJSON()`).
 * `ast-version-producers.test.ts` scans for a third. Programs are kept, in stores and on disk, so what
 * reads one later has to know which format it is in. tosijs-vm reads it, and refuses a version it doesn't
 * know.
 */

/**
 * The newest AJS AST format this build understands, and the one the TRANSPILER writes.
 *
 * **Version 2** (0.14.0) changed what a bare string means. In v1 a string in value position was
 * a variable reference if a variable by that name was in scope, and a literal otherwise — so
 * `const s = 'x'` read the VARIABLE `x` when one existed, and input that chose a variable name
 * could redirect a literal (board #1860). In v2 a bare string is ALWAYS a literal; a reference
 * is always explicit (`{ $expr: 'ident' }` / `'member'`). v2 also introduced `varAssign`
 * (assignment writes the scope that owns the binding, tjs-lang#59) and a per-iteration scope for
 * a `while` body. A v1 AST keeps v1 meaning, read by the same VM.
 */
export const AST_VERSION = 2

/**
 * The version the fluent BUILDER writes: still 1. Its users write strings that MEAN references
 * (`storeGet({ key: 'item' })`), so moving it to v2 would silently change every builder program.
 * It moves when it has an explicit `ref()`.
 */
export const BUILDER_AST_VERSION = 1

/** The root field carrying the format version. */
export const AST_VERSION_KEY = '$ajs'
