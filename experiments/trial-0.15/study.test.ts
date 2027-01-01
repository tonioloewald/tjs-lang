/** What the study holds readers to is so, in both versions. */
import { expect, it } from 'bun:test'
import { STORED, VERSIONS, WHY } from '../grok/settings-0.15'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { write } from '../../core/src/write'

const ROOT = join(import.meta.dir, '../..')

const FILES = { ...VERSIONS, ...WHY }
it.each(Object.keys(FILES))(
  'what is stored is valid, or not, in %s',
  async (version) => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
    const { text, fence } = (FILES as typeof WHY)[version]
    const js =
      fence === 'tjs'
        ? write(text, { run: join(ROOT, 'core/src/run.ts') })
        : text
    writeFileSync(join(dir, 'settings.mjs'), js)
    const { settingValue } = await import(join(dir, 'settings.mjs'))
    rmSync(dir, { recursive: true })
    const value = (text: string) => new Function(`return ${text}`)()
    for (const [field, raw, valid] of STORED)
      expect([raw, settingValue(value(field), value(raw)).valid]).toEqual([
        raw,
        valid,
      ])
  }
)
