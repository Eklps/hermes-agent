/**
 * Pure helpers for choosing a remote URL during passive update checks.
 *
 * A public install can end up with `origin=git@github.com:NousResearch/hermes-agent.git`.
 * If the user's GitHub SSH key is FIDO2/passkey-backed, a background `git fetch
 * origin` triggers an unexplained hardware-touch prompt. For passive checks
 * against the official repo we substitute the public HTTPS `ls-remote` path,
 * which needs no auth and cannot prompt. Active update/apply flows are left
 * unchanged.
 *
 * Extracted from main.ts so the security-critical remote detection is unit
 * testable without booting Electron (main.ts requires('electron') at load).
 */

const OFFICIAL_REPO_HTTPS_URL = 'https://github.com/NousResearch/hermes-agent.git'
const OFFICIAL_REPO_CANONICAL = 'github.com/nousresearch/hermes-agent'

// Normalize common GitHub remote URL forms to `host/owner/repo` (lowercased,
// no trailing slash, no .git suffix) so SSH and HTTPS forms of the same repo
// compare equal.
function canonicalGitHubRemote(url) {
  if (!url) {
    return ''
  }

  let value = String(url).trim()

  // Match the scp-style / ssh:// GitHub prefixes case-insensitively — the
  // scp-style form has no scheme, so `new URL()` can't lowercase its host for
  // us, and `git@GITHUB.COM:owner/repo` is a valid official remote that must
  // not be misread as a fork. Prefix lengths are case-independent, so slice the
  // original `value` by the known prefix length.
  const lower = value.toLowerCase()

  if (lower.startsWith('git@github.com:')) {
    value = `github.com/${value.slice('git@github.com:'.length)}`
  } else if (lower.startsWith('ssh://git@github.com/')) {
    value = `github.com/${value.slice('ssh://git@github.com/'.length)}`
  } else {
    try {
      const parsed = new URL(value)

      if (parsed.hostname && parsed.pathname) {
        value = `${parsed.hostname}${parsed.pathname}`
      }
    } catch {
      // Leave non-URL forms unchanged.
    }
  }

  value = value.trim().replace(/\/+$/, '')

  // Strip the `.git` suffix case-insensitively — git accepts `repo.GIT` and it
  // must canonicalize the same as `repo` so a valid official remote isn't
  // misread as a fork. (The trailing 4 chars are `.git` in some case.)
  if (value.toLowerCase().endsWith('.git')) {
    value = value.slice(0, -4)
  }

  return value.toLowerCase()
}

function isSshRemote(url) {
  const value = String(url || '')
    .trim()
    .toLowerCase()

  return value.startsWith('git@') || value.startsWith('ssh://')
}

function isOfficialSshRemote(url) {
  return isSshRemote(url) && canonicalGitHubRemote(url) === OFFICIAL_REPO_CANONICAL
}

// A personal fork/mirror: a recognizable GitHub remote that is NOT the
// official repo. Empty / unrecognizable remotes canonicalize to '' and are
// treated as non-fork so we keep the normal `origin` behavior (better to fetch
// origin than to silently reroute a checkout we can't classify).
function isForkRemote(url) {
  const canonical = canonicalGitHubRemote(url)

  return canonical !== '' && canonical !== OFFICIAL_REPO_CANONICAL
}

/**
 * Shared source/ref policy for a passive update check, mirroring the CLI's
 * `_resolve_fork_main_source`. The one special case is a fork tracking `main`:
 * the authoritative source is the official repo over anonymous HTTPS, fetched
 * directly into FETCH_HEAD (never the fork's own `origin`, whose SSH URL the
 * user often can't fetch and which may lag official `main`). Every other case —
 * an explicit non-main branch on a fork, or an official-origin checkout —
 * keeps `origin/<branch>`.
 *
 * Returns `{ remote, compareRef, fetchOfficial }`:
 *  - fork + main:  { remote: OFFICIAL_REPO_HTTPS_URL, compareRef: 'FETCH_HEAD', fetchOfficial: true }
 *  - otherwise:    { remote: 'origin', compareRef: `origin/${branch}`, fetchOfficial: false }
 */
function resolveUpdateSource({ originUrl, branch }) {
  if (branch === 'main' && isForkRemote(originUrl)) {
    return { remote: OFFICIAL_REPO_HTTPS_URL, compareRef: 'FETCH_HEAD', fetchOfficial: true }
  }

  return { remote: 'origin', compareRef: `origin/${branch}`, fetchOfficial: false }
}

/**
 * The full set of refs/ranges a passive update check runs, derived purely from
 * the origin URL + branch. `checkUpdates()` in main.ts consumes exactly these
 * fields, so pinning them here makes the fork/main vs origin ref decisions
 * unit-testable without booting Electron (main.ts `require('electron')`s at
 * load). This is the single source of truth for the fetch target and every
 * compare/enumeration ref; main.ts must not re-derive any of them.
 *
 * Fields:
 *  - remote / fetchBranch: `git fetch <remote> <fetchBranch>` (fork/main fetches
 *    the official HTTPS URL; otherwise the named `origin` remote).
 *  - fetchOfficial: true only on the fork/main direct-HTTPS path.
 *  - compareRef: rev-parse / merge-base target (FETCH_HEAD or `origin/<branch>`).
 *  - behindRange: `HEAD..<compareRef>` for `rev-list --count`.
 *  - commitLogRange: `HEAD..<compareRef>` for the changelog `git log`.
 */
function buildUpdateCheckPlan({ originUrl, branch }) {
  const source = resolveUpdateSource({ originUrl, branch })
  const range = `HEAD..${source.compareRef}`

  return {
    remote: source.remote,
    fetchBranch: branch,
    fetchOfficial: source.fetchOfficial,
    compareRef: source.compareRef,
    behindRange: range,
    commitLogRange: range
  }
}

/**
 * Build the `git fetch` argument list for a passive update check.
 *
 * On a shallow install (`git clone --depth 1`) the fork/main path fetches the
 * OFFICIAL repo over HTTPS into FETCH_HEAD, but that FETCH_HEAD shares no
 * ancestry with the fork's HEAD, so `merge-base HEAD FETCH_HEAD` fails and the
 * behind count collapses to a presence-only +1. `--deepen 500` brings enough
 * history for merge-base to succeed while keeping the repo shallow (the
 * boundary deepens, it is not removed). On non-shallow repos `--deepen` is a
 * no-op, and the non-fork origin path never needs it, so it is only added on
 * the cross-remote fork/main + shallow combination.
 *
 * `--deepen` is relative to the CURRENT boundary, so applying it on every
 * check would stack another 500 layers each time. `hasMergeBase` (computed
 * pre-fetch against the prior FETCH_HEAD) gates it: once an earlier deepen made
 * the boundary deep enough for a merge-base, subsequent checks do a plain fetch
 * that keeps the count real without growing history further. Callers that
 * can't cheaply compute merge-base may omit it (defaults to false → deepen when
 * shallow), preserving the original always-deepen behavior.
 */
function buildFetchArgs({ plan, isShallow, hasMergeBase = false }) {
  const args = ['fetch', '--quiet']

  if (plan.fetchOfficial && isShallow && !hasMergeBase) {
    args.push('--deepen', '500')
  }

  args.push(plan.remote, plan.fetchBranch)

  return args
}

export {
  buildFetchArgs,
  buildUpdateCheckPlan,
  canonicalGitHubRemote,
  isForkRemote,
  isOfficialSshRemote,
  isSshRemote,
  OFFICIAL_REPO_CANONICAL,
  OFFICIAL_REPO_HTTPS_URL,
  resolveUpdateSource
}
