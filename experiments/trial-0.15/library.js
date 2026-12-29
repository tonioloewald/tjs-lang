/**
 * What can be played, by name: a page tells the shell what it has, and a spoken name is matched to it.
 * This is tosijs-native's `src/library.tjs` (Apache-2.0) in plain JavaScript: version 1 of the trial.
 */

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

const isText = (value) => typeof value === 'string' && value.trim() !== ''

/**
 * What is wrong with a library, as the page gives it: a sentence each, none when it is fine.
 * @param {unknown} library  whatever the page passed
 * @param {((href: string) => boolean) | null} artwork  whether an image may be fetched
 * @returns {string[]}
 */
export function libraryProblems(library, artwork = null) {
  if (library == null || typeof library !== 'object' || Array.isArray(library)) return ['a library is { tabs, names }']
  const problems = []
  const lists = { tabs: library.tabs ?? [], names: library.names ?? [] }
  for (const [name, list] of Object.entries(lists)) if (!Array.isArray(list)) problems.push(`${name} is a list`)
  if (problems.length > 0) return problems
  const entry = (at, item) => {
    if (item == null || typeof item !== 'object' || !isText(item.id) || !isText(item.title)) {
      problems.push(`${at} has an id and a title`)
      return false
    }
    return true
  }
  const seen = new Set()
  lists.tabs.forEach((tab, index) => {
    if (!entry(`tabs[${index}]`, tab)) return
    if (seen.has(tab.id)) problems.push(`tabs[${index}]: "${tab.id}" is another tab's id`)
    seen.add(tab.id)
    if (tab.icon != null && !LIBRARY_ICONS.includes(tab.icon)) problems.push(`tabs[${index}].icon is one of: ${LIBRARY_ICONS.join(', ')}`)
    if (!Array.isArray(tab.items)) return problems.push(`tabs[${index}].items is a list`)
    tab.items.forEach((item, place) => {
      const at = `tabs[${index}].items[${place}]`
      if (!entry(at, item)) return
      if (item.subtitle != null && typeof item.subtitle !== 'string') problems.push(`${at}.subtitle is a string`)
      if (item.playing != null && typeof item.playing !== 'boolean') problems.push(`${at}.playing is true or false`)
      if (item.progress != null && !(typeof item.progress === 'number' && item.progress >= 0 && item.progress <= 1)) problems.push(`${at}.progress is from 0 to 1`)
      if (item.artwork != null && !(artwork?.(item.artwork) ?? true)) problems.push(`${at}.artwork is an https image the config's network allows`)
    })
  })
  lists.names.forEach((name, index) => {
    if (!entry(`names[${index}]`, name)) return
    // Anything else would be taught, which is what it was marked to prevent.
    if (name.untaught != null && typeof name.untaught !== 'boolean') problems.push(`names[${index}].untaught is true or false`)
  })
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
