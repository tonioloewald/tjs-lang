/**
 * The VM's entries in TJS's flight recorder (`__tjs.records({ source: 'vm' })`).
 *
 * tosijs-vm knows nothing of TJS, so `AgentVM` here notes how a run failed. Through `globalThis`, because
 * the VM has a bundle of its own and no copy of the recorder in it.
 */
const TEXT_MAX = 500

/**
 * Characters of its own, however few: on V8 a slice keeps the text it was cut from, and a short message
 * (`'HTTP 500: ' + body.slice(0, 200)`) kept the body, in a ring that lives as long as the process.
 */
const own = (text: string): string => JSON.parse(JSON.stringify(text))

const capped = (text: string): string =>
  text.length <= TEXT_MAX
    ? own(text)
    : `${own(text.slice(0, TEXT_MAX))}… (${text.length} characters)`

/** Says whether somebody recorded it. Never throws: the recorder may not take a run down with it. */
export function record(
  severity: 'error' | 'notice',
  message: string,
  op?: string
): boolean {
  const recorder = (globalThis as any).__tjs
  if (typeof recorder?.record !== 'function') return false
  try {
    recorder.record({
      source: 'vm',
      severity,
      message: capped(message),
      ...(op === undefined ? {} : { data: { op: capped(op) } }),
    })
    return true
  } catch {
    return false
  }
}
