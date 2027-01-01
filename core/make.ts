/**
 * Makes the package: `dist/`, or the folder it is given.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = import.meta.dir
const ENTRIES = ['run', 'compile', 'load', 'tjs', 'calls-child']
const TYPED = ['run', 'compile', 'load']

const dist = resolve(process.argv[2] ?? join(ROOT, 'dist'))
rmSync(dist, { recursive: true, force: true })
const files = (names: string[]) =>
  names.map((one) => join(ROOT, 'src', `${one}.ts`))

const [{ success, logs }, types] = await Promise.all([
  Bun.build({
    entrypoints: files(ENTRIES),
    outdir: dist,
    target: 'node',
    external: ['acorn'],
    // Read by people too: whoever wants it smaller has a bundler.
    minify: false,
  }),
  Bun.spawn(
    [
      ...['bunx', 'tsc', ...files(TYPED), '--outDir', dist],
      ...['--declaration', '--emitDeclarationOnly', '--strict'],
      ...['--target', 'esnext', '--module', 'esnext'],
      ...['--moduleResolution', 'bundler', '--types', 'bun', '--skipLibCheck'],
    ],
    { cwd: join(ROOT, '..'), stdout: 'inherit', stderr: 'inherit' }
  ).exited,
])
if (!success || types) {
  for (const one of logs) console.error(one)
  process.exit(1)
}
// Node's way of finding a file wants its whole name, in types as well.
for (const name of readdirSync(dist))
  if (name.endsWith('.d.ts')) {
    const path = join(dist, name)
    const text = readFileSync(path, 'utf8')
    writeFileSync(path, text.replace(/(from '\.\/[\w-]+)'/g, "$1.js'"))
  }
