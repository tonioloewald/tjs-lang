/**
 * What can be played, by name: a page tells the shell what it has, and a spoken name is matched to it.
 * This is tosijs-native's `src/library.tjs` (Apache-2.0) in JavaScript with tosijs-schema: version 2 of
 * the trial.
 */
import { s, validate } from 'tosijs-schema'

export const LIBRARY_ICONS = ['queue', 'shows', 'recent', 'downloads', 'favorites', 'search']

export const LIBRARY_TABS = 4
export const LIBRARY_ITEMS = 100
export const LIBRARY_NAMES = 1000
// Of a title, what is compared and what Siri is taught: no name is said for longer than this.
export const LIBRARY_TITLE = 200

/** @param {string} text  Never half of a character that takes two. */
const cut = (text) => text.slice(0, LIBRARY_TITLE).replace(/[\uD800-\uDBFF]$/, '')

/**
 * A title as it is compared: lower case, no accents, words of letters and digits with one space
 * between them, no leading article, and no more than its first 200 characters.
 * @param {string} text  such as 'The Daily: Élan!'
 * @returns {string} such as 'daily elan'
 */
export function plainName(text) {
  const words = cut(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '')
  if (words.length > 1 && ['the', 'a', 'an'].includes(words[0])) words.shift()
  return words.join(' ')
}

// Words said around a title that are no part of it ("play the Daily podcast").
const FILLER = ['podcast', 'show', 'radio', 'episode', 'please']

/**
 * How well a title answers what was asked for: 0 for not at all.
 * @param {string} asked
 * @param {string} title
 * @returns {number}
 */
function nameScore(asked, title) {
  if (asked === '' || title === '') return 0
  if (asked === title) return 100
  if (title.startsWith(`${asked} `)) return 80
  // The title and only words around it: a show called Up is not "up first".
  if (asked.startsWith(`${title} `) && asked.slice(title.length + 1).split(' ').every((word) => FILLER.includes(word))) return 70
  const wanted = asked.split(' ')
  const has = new Set(title.split(' '))
  if (wanted.every((word) => has.has(word))) return 60
  // Said as one word and written as two, or the other way round ("Radio Lab").
  if (asked.replaceAll(' ', '') === title.replaceAll(' ', '')) return 90
  return 0
}

/**
 * The id of the entry a spoken name means, or `null`. The best match wins, and the first given
 * between equals, so the page puts the likeliest first.
 * @param {{ id: string, title: string }[]} names  checked as they are given (libraryProblems)
 * @param {string} asked
 * @returns {string | null}
 */
export function matchName(names, asked) {
  const wanted = plainName(asked)
  let best = null
  let score = 0
  for (const entry of names) {
    const here = nameScore(wanted, plainName(entry.title))
    if (here > score) {
      best = entry.id
      score = here
    }
  }
  return best
}

const text = s.string.pattern(/\S/)

const ITEM = s.object({
  id: text,
  title: text,
  subtitle: s.string.optional,
  playing: s.boolean.optional,
  progress: s.number.min(0).max(1).optional,
  artwork: s.string.optional,
}).open

const TAB = s.object({
  id: text,
  title: text,
  icon: s.enum(LIBRARY_ICONS).optional,
  items: s.array(ITEM),
}).open

export const LIBRARY = s.object({
  tabs: s.array(TAB).optional,
  // Anything but true or false in `untaught` would be taught, which is what it was marked to prevent.
  names: s.array(s.object({ id: text, title: text, untaught: s.boolean.optional }).open).optional,
}).open

/**
 * What is wrong with a library, as the page gives it: a sentence each, none when it is fine.
 * @param {unknown} library  whatever the page passed
 * @param {((href: string) => boolean) | null} artwork  whether an image may be fetched
 * @returns {string[]}
 */
export function libraryProblems(library, artwork = null) {
  const problems = []
  if (!validate(library, LIBRARY, { onError: (at, message) => problems.push(`${at}: ${message}`) })) return problems
  // What a schema can't say: no two tabs with one id, and what this app's config allows.
  const seen = new Set()
  for (const [index, tab] of (library.tabs ?? []).entries()) {
    if (seen.has(tab.id)) problems.push(`tabs.${index}: "${tab.id}" is another tab's id`)
    seen.add(tab.id)
    for (const [place, item] of tab.items.entries())
      if (item.artwork != null && !(artwork?.(item.artwork) ?? true)) problems.push(`tabs.${index}.items.${place}.artwork is an https image the config's network allows`)
  }
  return problems
}

const pick = (from, keys) => Object.fromEntries(keys.filter((key) => from[key] != null).map((key) => [key, from[key]]))

/**
 * A checked library as the shell is given it: only the fields it has, no more tabs, rows or names
 * than a car or Siri takes, and each picture as the address that was checked (`checked`).
 * @param {object} library  checked by libraryProblems first
 * @param {((href: string) => string) | null} checked
 */
export function libraryArgs(library, checked = null) {
  return {
    tabs: (library.tabs ?? []).slice(0, LIBRARY_TABS).map((tab) => ({
      ...pick(tab, ['id', 'title', 'icon']),
      items: tab.items.slice(0, LIBRARY_ITEMS).map((item) => {
        const row = pick(item, ['id', 'title', 'subtitle', 'artwork', 'playing', 'progress'])
        if (row.artwork != null && checked != null) row.artwork = checked(row.artwork)
        return row
      }),
    })),
    // Titles only: what Siri is taught to hear. Which one was meant is worked out here.
    names: [...new Set((library.names ?? []).filter((name) => name.untaught !== true).slice(0, LIBRARY_NAMES).map((name) => cut(name.title.trim())))],
  }
}
