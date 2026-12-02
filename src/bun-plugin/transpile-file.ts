/**
 * The ONE function that turns a `.tjs` file into the module Bun runs (#4567).
 *
 * `tjsPlugin`'s `onLoad` calls it for every `.tjs` file Bun loads (`bun run`, `bun test`,
 * `Bun.build`), and `tjs run` calls it for its entry file before registering that same plugin
 * for the entry's imports. Two copies of these options are how the CLI and the plugin came to
 * give one file two meanings before (#3842: the dialect of a converted file), so there is one.
 *
 * Not a public entry point: it is reached through `tjs-lang/bun-build-plugin`,
 * `tjs-lang/bun-plugin` and the CLI. No module-scope side effects, so importing it is free; the
 * plugin still imports it lazily, so a run that never loads a `.tjs` file never loads the
 * transpiler.
 */
import { basename } from 'path'
import { transpileToJS, type TJSTranspileResult } from '../lang/emitters/js'
import { dialectForSource } from '../lang/dialect'
import { moduleLoaderFor } from '../lang/module-loader'

export interface TranspileFileOptions {
  /** Run signature examples and `test` blocks while transpiling (#3599). */
  runTests?: boolean
  /** Import the inline runtime from `tjs-lang/prelude` instead of inlining it (#3594). */
  prelude?: 'import'
}

/**
 * Transpile the file at `path` (whose text is `source`) to the JavaScript module Bun loads.
 *
 * - The dialect comes from the file: `.js`/`.mjs`/`.cjs` keep JavaScript semantics, a file with
 *   the `fromTS` conversion marker gets none so the marker decides, everything else is native
 *   TJS (`dialectForSource`).
 * - The `filename` is the basename, a label for diagnostics (`point.tjs:3:0`).
 * - A module loader (`moduleLoaderFor`), so the file's tests can call what it imports (#40,
 *   #4583: `.tjs` through the transpiler, the rest as the host loads it) and cross-file
 *   `wasm function` composition works for a file that mentions `wasm` (#4125).
 */
export function transpileTjsFile(
  path: string,
  source: string,
  options: TranspileFileOptions = {}
): TJSTranspileResult {
  const filename = basename(path)
  return transpileToJS(source, {
    dialect: dialectForSource(path, source),
    filename,
    moduleLoader: moduleLoaderFor(path, source, filename),
    runTests: options.runTests ?? false,
    ...(options.prelude ? { prelude: options.prelude } : {}),
  })
}
