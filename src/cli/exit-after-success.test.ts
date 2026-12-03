/**
 * A command that FINISHED exits, whatever the code it loaded left running (0.14.1 review M1).
 *
 * `check`, `test`, `emit` and `convert` run a file's signature examples and test blocks, and to
 * do that they load the modules it imports (#40, #4583). A module that opens a timer, a server,
 * a socket or a pool at load keeps the event loop alive, so a GREEN run printed its result and
 * then hung until killed: a `tjs check src` CI gate or a `tjs emit` build step stalled whenever a
 * tested file transitively imported such a module. A failing run called `process.exit(1)` and
 * exited, so only green runs hung, which is the worst way round for a gate. A file whose OWN top
 * level holds a handle hung the same way, before imports were loaded at all.
 *
 * The CLI now exits once its output is flushed, for every command but `run` (whose program may
 * be a server meant to keep running). Every row spawns the real CLI with a kill timer: with the
 * exit removed, these rows are killed rather than exiting, and fail.
 *
 * The last rows are about the exit itself: it must not cut off output a slow consumer has not
 * read yet. A `--json` run of several thousand records goes through a reader that sleeps, and
 * every line must arrive and parse. Bun's stdout writes block, so under Bun that row cannot be
 * made to truncate; `exitWhenFlushed`'s drain is pinned in-process against a stream that has
 * not flushed.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { exitWhenFlushed } from './exit'

const CLI = join(import.meta.dir, 'tjs.ts')
/** Longer than any of these commands takes; a run still alive then is hung. */
const KILL_AFTER_MS = 15_000

const roots: string[] = []
const live = new Set<ReturnType<typeof Bun.spawn>>()
afterAll(() => {
  // Anything still running is a hang this file caused: kill it, by handle.
  for (const p of live) p.kill('SIGKILL')
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

const project = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'tjs-exit-'))
  roots.push(root)
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(root, name), body)
  return root
}

interface Outcome {
  code: number | null
  killed: boolean
  ms: number
  out: string
  err: string
}

/** Spawn the CLI in `cwd`; kill it if it is still running after `KILL_AFTER_MS`. */
async function tjs(
  cwd: string,
  args: string[],
  readStdout?: (s: ReadableStream<Uint8Array>) => Promise<string>
): Promise<Outcome> {
  const t0 = Date.now()
  const p = Bun.spawn(['bun', CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  live.add(p)
  let killed = false
  const timer = setTimeout(() => {
    killed = true
    p.kill('SIGKILL')
  }, KILL_AFTER_MS)
  const [out, err] = await Promise.all([
    (readStdout ?? ((s) => new Response(s).text()))(p.stdout),
    new Response(p.stderr).text(),
  ])
  const code = await p.exited
  clearTimeout(timer)
  live.delete(p)
  return { code: killed ? null : code, killed, ms: Date.now() - t0, out, err }
}

/** A module that does real work at load and keeps the process alive. */
const HOLDERS: Record<string, { file: string; body: string }> = {
  'an imported .tjs module calls setInterval': {
    file: 'timer.tjs',
    body: `setInterval(() => {}, 1000)
export function tick(n: 0): 1 { return n + 1 }
`,
  },
  'an imported .js module calls setInterval': {
    file: 'timer.js',
    body: `setInterval(() => {}, 1000)
export function tick(n) { return n + 1 }
`,
  },
  'an imported .tjs module calls Bun.serve on port 0': {
    file: 'timer.tjs',
    body: `const server = Bun.serve({ port: 0, fetch: () => new Response('ok') })
export function tick(n: 0): 1 { return n + 1 }
`,
  },
}

/** Imports `tick`; `wrong` makes its test fail. */
const user = (from: string, wrong = false) => `import { tick } from './${from}'
export function twice(n: 0): 2 { return tick(tick(n)) }
test 'twice' { expect(twice(1)).toBe(${wrong ? 4 : 3}) }
`

describe('a green run exits when an imported module holds the event loop open', () => {
  for (const [what, holder] of Object.entries(HOLDERS)) {
    describe(what, () => {
      const commands: Array<[string, string[], (root: string) => void]> = [
        ['check', ['check', 'user.tjs'], () => {}],
        ['test', ['test', 'user.tjs'], () => {}],
        [
          'emit -o',
          ['emit', '-o', 'out.js', 'user.tjs'],
          (root) => expect(existsSync(join(root, 'out.js'))).toBe(true),
        ],
      ]
      for (const [name, args, also] of commands)
        it(
          `tjs ${name} exits 0`,
          async () => {
            const root = project({
              [holder.file]: holder.body,
              'user.tjs': user(holder.file),
            })
            const r = await tjs(root, args)
            expect(r.killed, `still running after ${KILL_AFTER_MS}ms`).toBe(
              false
            )
            expect(r.code, r.err).toBe(0)
            also(root)
          },
          KILL_AFTER_MS + 5_000
        )
    })
  }

  it(
    'tjs convert exits 0 when the TypeScript it converts imports a module that calls setInterval',
    async () => {
      const root = project({
        'timer.ts': `setInterval(() => {}, 1000)
export function tick(n: number): number { return n + 1 }
`,
        'user.ts': `import { tick } from './timer'
export function twice(n: number): number { return tick(tick(n)) }
/*test 'twice' {
  expect(twice(1)).toBe(3)
}*/
`,
      })
      const r = await tjs(root, ['convert', 'user.ts', '-o', 'out.js'])
      expect(r.killed, `still running after ${KILL_AFTER_MS}ms`).toBe(false)
      expect(r.code, r.err).toBe(0)
      expect(existsSync(join(root, 'out.js'))).toBe(true)
    },
    KILL_AFTER_MS + 5_000
  )

  it(
    'a failing run still exits 1 (the path that always exited)',
    async () => {
      const root = project({
        'timer.tjs': HOLDERS['an imported .tjs module calls setInterval'].body,
        'user.tjs': user('timer.tjs', true),
      })
      for (const args of [
        ['check', 'user.tjs'],
        ['test', 'user.tjs'],
      ]) {
        const r = await tjs(root, args)
        expect(r.killed).toBe(false)
        expect(r.code).toBe(1)
      }
    },
    2 * KILL_AFTER_MS + 5_000
  )

  it(
    'a file whose OWN top level holds a handle: check exits 0 (the 0.14.0 hang)',
    async () => {
      const root = project({
        'self.tjs': `setInterval(() => {}, 1000)
export function double(n: 2): 4 { return n * 2 }
`,
      })
      const r = await tjs(root, ['check', 'self.tjs'])
      expect(r.killed).toBe(false)
      expect(r.code, r.err).toBe(0)
    },
    KILL_AFTER_MS + 5_000
  )

  it(
    '--max-warnings over budget exits 1, not hung and not 0',
    async () => {
      const root = project({
        'timer.tjs': HOLDERS['an imported .tjs module calls setInterval'].body,
        'user.tjs':
          user('timer.tjs') + 'function w(x: NotAType): 0 { return 0 }\n',
      })
      const r = await tjs(root, ['check', 'user.tjs', '--max-warnings', '0'])
      expect(r.killed).toBe(false)
      expect(r.code).toBe(1)
    },
    KILL_AFTER_MS + 5_000
  )
})

describe('tjs run is the exception', () => {
  it(
    'a program that keeps running (a server) is left running',
    async () => {
      // The other direction: the exit must not reach `run`, whose program may be meant to stay up.
      const root = project({
        'server.tjs': `setInterval(() => {}, 1000)
console.log('up')
`,
      })
      const p = Bun.spawn(['bun', CLI, 'run', 'server.tjs'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      live.add(p)
      try {
        const reader = p.stdout.getReader()
        const first = await Promise.race([
          reader.read().then((r) => new TextDecoder().decode(r.value)),
          Bun.sleep(KILL_AFTER_MS).then(() => ''),
        ])
        expect(first).toContain('up')
        await Bun.sleep(1_000)
        expect(
          p.exitCode,
          'run exited while its program was still running'
        ).toBe(null)
      } finally {
        p.kill('SIGKILL')
        await p.exited
        live.delete(p)
      }
      expect(p.killed).toBe(true)
    },
    KILL_AFTER_MS + 5_000
  )
})

describe('the exit does not cut off output a slow reader has not read', () => {
  // Several thousand records, each a few hundred bytes: far more than a pipe buffer holds, so
  // the writer is ahead of the reader when the run ends. The import keeps the process alive
  // (it is loaded because `next` has a signature example to run), so the run ends by the
  // CLI's own exit, not by draining naturally.
  const N = 2000
  const body =
    `import { tick } from './timer.tjs'\n` +
    `export function next(n: 0): 1 { return tick(n) }\n` +
    `export function f() {\n` +
    Array.from({ length: N }, (_, i) => `  const unused${i} = ${i}\n`).join(
      ''
    ) +
    `  return tick(0)\n}\n`

  it(
    `--json delivers all ${N} records and the summary through a reader that sleeps`,
    async () => {
      const root = project({
        'timer.tjs': HOLDERS['an imported .tjs module calls setInterval'].body,
        'many.tjs': body,
      })
      const slow = async (s: ReadableStream<Uint8Array>) => {
        const reader = s.getReader()
        const decoder = new TextDecoder()
        let text = ''
        for (let chunk = 0; ; chunk++) {
          const { done, value } = await reader.read()
          if (done) break
          text += decoder.decode(value, { stream: true })
          if (chunk % 4 === 0) await Bun.sleep(20)
        }
        return text + decoder.decode()
      }
      const r = await tjs(root, ['check', 'many.tjs', '--json'], slow)
      expect(r.killed).toBe(false)
      expect(r.code, r.err).toBe(0)
      const lines = r.out.split('\n').filter((l) => l.trim())
      const records = lines.map((l) => JSON.parse(l))
      const diagnostics = records.filter((x) => x.type === 'diagnostic')
      expect(diagnostics.length).toBe(N)
      expect(records[records.length - 1].type).toBe('summary')
      expect(records[records.length - 1].counts.bySeverity.warning).toBe(N)
    },
    KILL_AFTER_MS + 15_000
  )
})

describe('exitWhenFlushed', () => {
  /** A stream whose writes complete only once `release()` has been called. */
  const stalled = () => {
    const pending: Array<() => void> = []
    let open = false
    const stream = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, done) {
        if (open) done()
        else pending.push(done)
      },
    })
    return {
      stream,
      release: () => {
        open = true
        while (pending.length) pending.shift()!()
      },
    }
  }

  it('exits at once, synchronously, when nothing is pending', () => {
    const codes: number[] = []
    const ret = exitWhenFlushed(3, {
      streams: [new Writable({ write: (_c, _e, done) => done() })],
      exit: (code) => void codes.push(code),
    })
    expect(ret).toBeUndefined()
    expect(codes).toEqual([3])
  })

  it('waits for a stream that has not flushed, then exits with the code', async () => {
    const s = stalled()
    s.stream.write('a record that has not reached the reader\n')
    expect(s.stream.writableLength).toBeGreaterThan(0)
    const codes: number[] = []
    const done = exitWhenFlushed(0, {
      streams: [s.stream],
      exit: (code) => void codes.push(code),
    })
    await Bun.sleep(20)
    expect(codes, 'exited before the output was flushed').toEqual([])
    s.release()
    await done
    expect(codes).toEqual([0])
  })

  it('a destroyed stream (the reader went away) does not hold the exit', async () => {
    const s = stalled()
    s.stream.write('x\n')
    s.stream.destroy()
    const codes: number[] = []
    await exitWhenFlushed(1, {
      streams: [s.stream],
      exit: (code) => void codes.push(code),
    })
    expect(codes).toEqual([1])
  })
})
