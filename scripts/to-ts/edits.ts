/** Text edits by offset, and where each offset of the old text lands in the new one. */

export interface Edit {
  start: number
  end: number
  text: string
}

export interface Edited {
  text: string
  /** Where an offset of the old text is in the new text (the start of its edit, inside one). */
  at: (offset: number) => number
}

/** Edits at one place apply in the order they were made. Two that overlap are a bug here. */
export function applyEdits(source: string, edits: Edit[]): Edited {
  const sorted = [...edits].sort((a, b) => a.start - b.start)
  let text = ''
  let from = 0
  const moves: Array<{ start: number; end: number; to: number }> = []
  for (const edit of sorted) {
    if (edit.start < from)
      throw new Error(
        `to-ts: two edits overlap at offset ${edit.start}: ${JSON.stringify(
          edit.text
        )}`
      )
    text += source.slice(from, edit.start)
    moves.push({ start: edit.start, end: edit.end, to: text.length })
    text += edit.text
    from = edit.end
    moves[moves.length - 1].to = text.length
  }
  text += source.slice(from)
  return {
    text,
    at(offset) {
      let shift = 0
      for (const move of moves) {
        if (move.end > offset || (move.start === offset && move.end === offset))
          break
        shift = move.to - move.end
      }
      return offset + shift
    },
  }
}

/** The 1-based line an offset is on. */
export const lineAt = (text: string, offset: number): number =>
  text.slice(0, offset).split('\n').length
