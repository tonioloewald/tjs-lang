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

/**
 * Runs git in `root`, and nowhere else. Where git has started us, as a hook does, `GIT_DIR` and its like name ITS
 * repo, and they win over `-C`: on 2027-01-01 the test of this file, run by our pre-commit hook, made its scratch
 * repo's commit, name and settings in the real one.
 */
export const git = (root: string, ...args: string[]) => {
  const env = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_')
  )
  return Bun.spawnSync(['git', '-C', root, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...Object.fromEntries(env),
      // Whoever runs it may sign commits, or have hooks of their own.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
}

/** What is wrong, one line each, for `version` at `root`'s HEAD, given what is on npm. */
export function releasesNotContained(
  root: string,
  version: string,
  published: string[]
): string[] {
  const newest = new Map<string, string>()
  const earlier = published.filter(
    (v) =>
      !v.includes('-') &&
      Bun.semver.order(v, version) < 0 &&
      Bun.semver.order(v, FIRST_TAGGED) >= 0
  )
  for (const v of earlier.sort(Bun.semver.order)) newest.set(minorOf(v), v)

  return [...newest.values()].flatMap((v) => {
    const tag = `v${v}^{commit}`
    if (git(root, 'rev-parse', '--verify', '--quiet', tag).exitCode !== 0)
      return `${v} is on npm and there is no tag v${v} here, so whether this release contains it can't be told. Fetch the tags, or tag it.`
    const has = ['merge-base', '--is-ancestor', `v${v}`, 'HEAD']
    const answer = git(root, ...has).exitCode
    if (answer === 0) return []
    return answer === 1
      ? `${v} is on npm and is NOT in this history: ${version} would undo what it fixed. Merge v${v} first.`
      : `git could not say whether ${v} is in this history (exit ${answer}).`
  })
}
