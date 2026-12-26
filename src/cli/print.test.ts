/**
 * What the CLI prints, arrives (board #5945, and the 0.14.9 review's B1 and M1).
 *
 * Bun drops what is still queued when the process exits, and `console.log` queues as soon as
 * anything in the process has read `process.stdout` (that makes the pipe non-blocking). The
 * diversion reads it, and so may the code being checked. `tjs types` printed that way: always
 * exactly 65,536 bytes through a pipe, exit 0, on macOS too, while the first fix for #5945 mended
 * the three commands it had seen fail. So the rule is for the class: every command prints through
 * `print`/`printError` (synchronous), the last describe holds that by parsing, and each command
 * is run through a real shell pipe with a reader that starts late. `Bun.spawn`'s own pipes do not
 * show the loss: with those, all of this passed.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ts from 'typescript'
import { writeAll, print, printError } from './print'
import { divertStdoutToStderr } from './divert-output'

const HERE = import.meta.dir
const root = mkdtempSync(join(tmpdir(), 'tjs-print-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Run in a shell, `cmd | (a reader that starts late)`: what arrived, and `cmd`'s exit code. */
async function piped(cmd: string, from: 1 | 2 = 1) {
  const code = join(root, `code-${Math.random().toString(36).slice(2)}`)
  const swap = from === 2 ? '2>&1 >/dev/null' : '2>/dev/null'
  const p = Bun.spawn(
    ['sh', '-c', `{ ${cmd} ${swap}; echo $? >${code}; } | { sleep 1; cat; }`],
    { cwd: root, stdout: 'pipe', stderr: 'inherit' }
  )
  const out = await new Response(p.stdout).text()
  await p.exited
  return { out, code: Number(readFileSync(code, 'utf8')) }
}

/** The same command with its output in a file, where nothing is ever dropped. */
async function whole(cmd: string, from: 1 | 2 = 1) {
  const file = join(root, `whole-${Math.random().toString(36).slice(2)}`)
  const to = from === 1 ? `>${file} 2>/dev/null` : `2>${file} >/dev/null`
  await Bun.spawn(['sh', '-c', `${cmd} ${to}`], { cwd: root }).exited
  return readFileSync(file, 'utf8')
}

const PIPE = 65_536
const N = 2500
const TJS = `bun ${join(HERE, 'tjs.ts')}`

// Every output below is well over a pipe's buffer. The file reads `process.stdout` at its top
// level, as a program that asks how wide the terminal is does: the case where Bun's own console
// starts to queue.
const functions = Array.from(
  { length: N },
  (_, i) => `/** Adds ${i} to a number that is given to it. */
export function plus${i}(n: 1): ${1 + i} { return n + ${i} }`
).join('\n')
writeFileSync(
  join(root, 'many.tjs'),
  `const wide = process.stdout.columns ?? 80\n${functions}\n`
)
writeFileSync(
  join(root, 'warns.tjs'),
  `const wide = process.stderr.columns ?? 80
export function f() {
${Array.from({ length: N }, (_, i) => `  const unused${i} = ${i}`).join('\n')}
  return wide
}
`
)
writeFileSync(
  join(root, 'many.ts'),
  Array.from(
    { length: N },
    (_, i) =>
      `export function plus${i}(n: number): number { return n + ${i} } // a line of its own`
  ).join('\n') + '\n'
)

writeFileSync(
  join(root, 'big.tjs'),
  `function big() {
  const wide = process.stdout.columns ?? 80
  return Array.from({ length: 20000 }, (_, i) => i + wide)
}
`
)

describe('through a pipe whose reader starts late, all of it arrives', () => {
  const rows: Array<[string, string, 1 | 2]> = [
    ['types', `${TJS} types many.tjs`, 1],
    ['emit', `${TJS} emit many.tjs`, 1],
    ['convert', `${TJS} convert many.ts`, 1],
    ['check --json', `${TJS} check --json warns.tjs`, 1],
    ['check, its narration', `${TJS} check many.tjs`, 1],
    ['check, its warnings (stderr)', `${TJS} check warns.tjs`, 2],
    ['test', `${TJS} test many.tjs`, 1],
    ['x (its result)', `bun ${join(HERE, 'tjsx.ts')} big.tjs`, 1],
  ]
  for (const [name, cmd, from] of rows)
    it(`tjs ${name}`, async () => {
      const expected = await whole(cmd, from)
      expect(expected.length).toBeGreaterThan(PIPE) // apparatus: more than the pipe holds
      const got = await piped(cmd, from)
      expect(got.out.length).toBe(expected.length)
      expect(got.out).toBe(expected)
      expect(got.code).toBe(0)
    }, 60_000)

  it('apparatus: printed with console.log, it does not arrive', async () => {
    writeFileSync(
      join(root, 'console.ts'),
      `void process.stdout
for (let i = 0; i < 20000; i++) console.log('line ' + i)
process.exit(0)
`
    )
    const { out } = await piped('bun console.ts')
    // Fixed in Bun one day, and then this file's reason is gone: say so rather than pass quietly.
    expect(out.length).toBeLessThan(168_890)
  }, 30_000)
})

describe('print, printError and the diversion', () => {
  it('the diversion delivers whatever happens to process.stdout.write', () => {
    // The 0.14.9 review put the old `process.stdout.write` back and every CLI test still passed.
    const { write } = process.stdout
    process.stdout.write = (() => {
      throw new Error('process.stdout.write was called')
    }) as typeof write
    try {
      const d = divertStdoutToStderr()
      try {
        expect(() => d.write('')).not.toThrow()
        d.writeLine('  (print.test.ts: one line, past the diversion)')
      } finally {
        d.restore()
      }
    } finally {
      process.stdout.write = write
    }
  })

  it('print goes to stderr while stdout is diverted, and printError always does', async () => {
    writeFileSync(
      join(root, 'diverted.ts'),
      `import { print, printError } from ${JSON.stringify(
        join(HERE, 'print.ts')
      )}
import { divertStdoutToStderr } from ${JSON.stringify(
        join(HERE, 'divert-output.ts')
      )}
print('before')
const d = divertStdoutToStderr()
print('during')
d.writeLine('artifact')
d.restore()
d.restore()
print('after')
print()
printError('error')
`
    )
    const p = Bun.spawnSync(['bun', join(root, 'diverted.ts')])
    expect(p.stdout.toString()).toBe('before\nartifact\nafter\n\n')
    expect(p.stderr.toString()).toBe('during\nerror\n')
    expect([typeof print, typeof printError]).toEqual(['function', 'function'])
  })
})

describe('writeAll: everything is out before it returns', () => {
  const error = (code: string) => Object.assign(new Error(code), { code })
  /** A pipe that takes `room` bytes at a time and is full (`EAGAIN`) until it is waited for. */
  const slowPipe = (room: number) => {
    let free = room
    const taken: number[] = []
    let waits = 0
    return {
      write: (bytes: Uint8Array) => {
        if (free === 0) throw error('EAGAIN')
        const n = Math.min(free, bytes.length)
        taken.push(...bytes.subarray(0, n))
        free -= n
        return n
      },
      wait: () => {
        waits++
        free = room
      },
      text: () => Buffer.from(taken).toString(),
      waits: () => waits,
    }
  }

  it('through a pipe that takes a little at a time and is often full', () => {
    // characters of two and four bytes, so that a write ends inside one
    const text = 'réc😀rd\n'.repeat(500)
    const pipe = slowPipe(7)
    writeAll(1, text, pipe.write, pipe.wait)
    expect(pipe.text()).toBe(text)
    expect(pipe.waits()).toBeGreaterThan(100) // apparatus: the pipe was full
  })

  it('a reader that went away ends it, and any other failure is thrown', () => {
    let calls = 0
    const gone = () => {
      calls++
      throw error('EPIPE')
    }
    expect(() => writeAll(1, 'x', gone, () => {})).not.toThrow()
    expect(calls).toBe(1)
    const broken = () => {
      throw error('EIO')
    }
    expect(() => writeAll(1, 'x', broken, () => {})).toThrow('EIO')
  })

  it('nothing to write is not written', () => {
    writeAll(1, '', () => {
      throw new Error('called')
    })
  })
})

describe('no command prints any other way', () => {
  /** Files that may use `console` or the streams themselves, and why. */
  const ALLOWED: Record<string, string> = {
    'print.ts': 'the one place that writes',
    'divert-output.ts': "it replaces the checked code's console",
    'exit.ts':
      'it waits for what the checked code left queued; it prints nothing',
    'create-app.ts': 'loads nobody’s code and prints a few short lines',
    'playground.ts': 'a server: it stays up, and prints a few short lines',
    'local-server.ts': 'the same server',
    'port.ts': 'the same server',
  }
  const files = [
    ...readdirSync(HERE).map((f) => f),
    ...readdirSync(join(HERE, 'commands')).map((f) => `commands/${f}`),
  ].filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))

  /** `console` in any use, and the two streams however they are taken from `process`. */
  const uses = (name: string, text: string) => {
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
    const found: string[] = []
    const isProcess = (n: ts.Node | undefined) =>
      n !== undefined && ts.isIdentifier(n) && n.text === 'process'
    const visit = (node: ts.Node) => {
      const isName =
        ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
      if (
        (ts.isIdentifier(node) && /^console$/i.test(node.text) && !isName) ||
        (ts.isPropertyAccessExpression(node) &&
          isProcess(node.expression) &&
          /^std(out|err)$/.test(node.name.text)) ||
        (ts.isVariableDeclaration(node) &&
          ts.isObjectBindingPattern(node.name) &&
          isProcess(node.initializer) &&
          /std(out|err)/.test(node.name.getText()))
      )
        found.push(
          `${name}:${
            file.getLineAndCharacterOfPosition(node.getStart()).line + 1
          } ${node.parent.getText().slice(0, 40)}`
        )
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(file, visit)
    return found
  }

  it('apparatus: the scan sees each form', () => {
    expect(
      uses(
        'x.ts',
        `console.log(1); const c = console; process.stdout.write("console.log")
const { stdout } = process; process.stderr; a.console; process.exitCode = 1`
      ).length
    ).toBe(5)
  })

  it('every file but the ones listed prints through print.ts', () => {
    expect(files.length).toBeGreaterThan(15)
    const found = files
      .filter((f) => !(f in ALLOWED))
      .flatMap((f) => uses(f, readFileSync(join(HERE, f), 'utf8')))
    expect(found).toEqual([])
  })

  it('every file listed is still there and still needs to be', () => {
    for (const f of Object.keys(ALLOWED)) expect(files).toContain(f)
    const idle = Object.keys(ALLOWED).filter(
      (f) =>
        f !== 'print.ts' &&
        uses(f, readFileSync(join(HERE, f), 'utf8')).length === 0
    )
    expect(idle).toEqual([])
  })
})
