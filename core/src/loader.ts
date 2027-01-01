/**
 * Lets Node or Bun import `.tjs` files, as they import JavaScript.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Refused } from './read'
import { write } from './write'

type Compile = (source: string, file: string) => string

/** The JavaScript of a file. Where it is refused, the message says in which file, and where. */
function made(file: string, compile: Compile): string {
  try {
    return compile(readFileSync(file, 'utf8'), file)
  } catch (error) {
    if (error instanceof Refused)
      error.message = `${file}:${error.line}:${error.column + 1} ${
        error.message
      }`
    throw error
  }
}

/** A plugin for `Bun.build`, and for esbuild, whose plugins are made the same way. */
export const plugin = (compile: Compile = (source) => write(source)) => ({
  name: 'tjs',
  setup(build: any): void {
    build.onLoad({ filter: /\.tjs$/ }, ({ path }: { path: string }) => ({
      contents: made(path, compile),
      loader: 'js' as const,
    }))
  },
})

/** From now on, a `.tjs` file is compiled when it is imported. */
export async function loadTJS(compile?: Compile): Promise<void> {
  const { Bun } = globalThis as any
  if (Bun) return Bun.plugin(plugin(compile))
  const { registerHooks } = (await import('node:module')) as any
  if (!registerHooks)
    throw new Error(
      'Importing a `.tjs` file takes Node 22.15 or newer, or Bun.'
    )
  registerHooks({
    load(url: string, context: unknown, next: (...all: unknown[]) => unknown) {
      if (!/^file:.*\.tjs(\?|$)/.test(url)) return next(url, context)
      return {
        format: 'module',
        source: made(
          fileURLToPath(url),
          compile ?? ((source) => write(source))
        ),
        shortCircuit: true,
      }
    },
  })
}
