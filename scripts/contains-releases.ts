/**
 * A release contains every release before it (#5544).
 *
 * A version cut from a branch that lacks an earlier fix publishes the hole again, under a higher
 * number that everybody upgrades to. 0.14.7's fixes reached the 0.15 branch because somebody
 * remembered to merge them, and nothing would have failed if they hadn't.
 *
 * So the newest published version of our own minor, and of every minor before it, must be in this
 * history. Not of a LATER one: 0.14.17 after 0.15.0 is a fix to the old line, and 0.15.1 is then
 * held to having 0.14.17.
 */

/** Nothing before this was tagged, so there is no commit to look for. */
const FIRST_TAGGED = '0.7.0'

const minorOf = (version: string) => version.split('.').slice(0, 2).join('.')

/** What is wrong, one line each, for `version` at `root`'s HEAD, given what is on npm. */
export function releasesNotContained(
  root: string,
  version: string,
  published: string[]
): string[] {
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', '-C', root, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    }).exitCode
  const newest = new Map<string, string>()
  const earlier = published.filter(
    (v) =>
      !v.includes('-') &&
      Bun.semver.order(v, version) < 0 &&
      Bun.semver.order(v, FIRST_TAGGED) >= 0
  )
  for (const v of earlier.sort(Bun.semver.order)) newest.set(minorOf(v), v)

  return [...newest.values()].flatMap((v) => {
    if (git('rev-parse', '--verify', '--quiet', `v${v}^{commit}`) !== 0)
      return `${v} is on npm and there is no tag v${v} here, so whether this release contains it can't be told. Fetch the tags, or tag it.`
    const answer = git('merge-base', '--is-ancestor', `v${v}`, 'HEAD')
    if (answer === 0) return []
    return answer === 1
      ? `${v} is on npm and is NOT in this history: ${version} would undo what it fixed. Merge v${v} first.`
      : `git could not say whether ${v} is in this history (exit ${answer}).`
  })
}
