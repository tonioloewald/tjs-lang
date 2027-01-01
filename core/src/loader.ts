/**
 * Lets Node or Bun import `.tjs` files, as they import JavaScript.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { write } from './write'

/** From now on, a `.tjs` file is compiled when it is imported. */
export async function loadTJS(
  compile = (source: string, _file: string) => write(source)
): Promise<void> {
  const made = (file: string) => compile(readFileSync(file, 'utf8'), file)
  const { Bun } = globalThis as any
  if (Bun) {
    Bun.plugin({
      name: 'tjs',
      setup(build: any) {
        build.onLoad({ filter: /\.tjs$/ }, ({ path }: { path: string }) => ({
          contents: made(path),
          loader: 'js',
        }))
      },
    })
    return
  }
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
        source: made(fileURLToPath(url)),
        shortCircuit: true,
      }
    },
  })
}
