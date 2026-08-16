/**
 * Tests for electron/update-remote.ts — the remote-detection helpers that
 * keep passive update checks off the SSH origin for official installs.
 *
 * Run with: node --test electron/update-remote.test.ts
 * (Wired into npm test:desktop:platforms in package.json.)
 *
 * Why this matters: a public install can carry
 * origin=git@github.com:NousResearch/hermes-agent.git. A background
 * `git fetch origin` then authenticates over SSH and, with a FIDO2/passkey
 * key, triggers an unexplained hardware-touch prompt. isOfficialSshRemote
 * must reliably recognize the official SSH remote (in every URL form,
 * case-insensitively) so the caller can swap in the anonymous HTTPS path —
 * while NOT misclassifying forks, other hosts, or the HTTPS remote (which
 * never prompts and should keep the normal fetch path).
 */

import assert from 'node:assert/strict'

import { test } from 'vitest'

import {
  buildFetchArgs,
  buildUpdateCheckPlan,
  canonicalGitHubRemote,
  isForkRemote,
  isOfficialSshRemote,
  isSshRemote,
  OFFICIAL_REPO_CANONICAL,
  OFFICIAL_REPO_HTTPS_URL,
  resolveUpdateSource
} from './update-remote'

test('canonicalGitHubRemote normalizes SSH and HTTPS forms to the same value', () => {
  assert.equal(canonicalGitHubRemote('git@github.com:NousResearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  assert.equal(canonicalGitHubRemote('git@github.com:NousResearch/hermes-agent'), OFFICIAL_REPO_CANONICAL)
  assert.equal(canonicalGitHubRemote('ssh://git@github.com/NousResearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  assert.equal(canonicalGitHubRemote('https://github.com/NousResearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  // Case-insensitive: an uppercased owner still canonicalizes to the same repo.
  assert.equal(canonicalGitHubRemote('git@github.com:nousresearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  // Trailing slashes are stripped.
  assert.equal(canonicalGitHubRemote('https://github.com/NousResearch/hermes-agent/'), OFFICIAL_REPO_CANONICAL)
  // Uppercased host in the ssh:// scheme form still canonicalizes (URL.hostname
  // lowercases the host and drops any userinfo).
  assert.equal(canonicalGitHubRemote('ssh://git@GITHUB.COM/NousResearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  // Uppercased host in the scp-style form — the prefix match must be
  // case-insensitive (regression: a case-sensitive `git@github.com:` check let
  // `git@GITHUB.COM:...` fall through to `new URL()`, which throws on scp-style,
  // leaving it misclassified as a fork).
  assert.equal(canonicalGitHubRemote('git@GITHUB.COM:NousResearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  // HTTPS carrying userinfo canonicalizes to the same repo (userinfo dropped).
  assert.equal(canonicalGitHubRemote('https://user@github.com/NousResearch/hermes-agent.git'), OFFICIAL_REPO_CANONICAL)
  // Uppercased `.GIT` suffix is stripped case-insensitively (regression: a
  // case-sensitive `.git` check left a trailing `.git` after lowercasing and
  // misread a valid official remote as a fork).
  assert.equal(canonicalGitHubRemote('git@github.com:NousResearch/hermes-agent.GIT'), OFFICIAL_REPO_CANONICAL)
  assert.equal(canonicalGitHubRemote('https://github.com/NousResearch/hermes-agent.GIT'), OFFICIAL_REPO_CANONICAL)
})

test('canonicalGitHubRemote is empty for falsy input', () => {
  assert.equal(canonicalGitHubRemote(''), '')
  assert.equal(canonicalGitHubRemote(null), '')
  assert.equal(canonicalGitHubRemote(undefined), '')
})

test('isSshRemote detects scp-like and ssh:// forms only', () => {
  assert.equal(isSshRemote('git@github.com:NousResearch/hermes-agent.git'), true)
  assert.equal(isSshRemote('ssh://git@github.com/NousResearch/hermes-agent.git'), true)
  assert.equal(isSshRemote('https://github.com/NousResearch/hermes-agent.git'), false)
  assert.equal(isSshRemote(''), false)
  assert.equal(isSshRemote(null), false)
})

test('isOfficialSshRemote is true only for the official repo over SSH', () => {
  assert.equal(isOfficialSshRemote('git@github.com:NousResearch/hermes-agent.git'), true)
  assert.equal(isOfficialSshRemote('git@github.com:NousResearch/hermes-agent'), true)
  assert.equal(isOfficialSshRemote('ssh://git@github.com/NousResearch/hermes-agent.git'), true)
  // Case-insensitive owner/repo match.
  assert.equal(isOfficialSshRemote('git@github.com:nousresearch/hermes-agent.git'), true)
})

test('isOfficialSshRemote does NOT match forks, other hosts, or HTTPS', () => {
  // A fork over SSH belongs to the user — fetching it is their own remote,
  // not the official upstream, so the SSH-avoidance swap must not apply.
  assert.equal(isOfficialSshRemote('git@github.com:someuser/hermes-agent.git'), false)
  // Same repo name on a different host is not the official repo.
  assert.equal(isOfficialSshRemote('git@gitlab.com:NousResearch/hermes-agent.git'), false)
  // HTTPS to the official repo never prompts for SSH/FIDO2, so it keeps the
  // normal fetch path — must not be flagged as an official SSH remote.
  assert.equal(isOfficialSshRemote('https://github.com/NousResearch/hermes-agent.git'), false)
  assert.equal(isOfficialSshRemote(''), false)
  assert.equal(isOfficialSshRemote(null), false)
})

test('OFFICIAL_REPO_HTTPS_URL canonicalizes to OFFICIAL_REPO_CANONICAL', () => {
  // Invariant: the URL we substitute in must be the same repo we detect.
  assert.equal(canonicalGitHubRemote(OFFICIAL_REPO_HTTPS_URL), OFFICIAL_REPO_CANONICAL)
})

test('isForkRemote is true for a GitHub remote that is not the official repo', () => {
  assert.equal(isForkRemote('git@github.com:someuser/hermes-agent.git'), true)
  assert.equal(isForkRemote('https://github.com/someuser/hermes-agent.git'), true)
})

test('isForkRemote is false for the official repo (SSH or HTTPS)', () => {
  assert.equal(isForkRemote('git@github.com:NousResearch/hermes-agent.git'), false)
  assert.equal(isForkRemote('https://github.com/NousResearch/hermes-agent.git'), false)
  // Case-insensitive.
  assert.equal(isForkRemote('git@github.com:nousresearch/hermes-agent.git'), false)
  // Uppercased host in the scp-style form is still the official repo (regression:
  // case-sensitive prefix match misread it as a fork → would reroute to the
  // fork/main FETCH_HEAD policy instead of keeping origin/main).
  assert.equal(isForkRemote('git@GITHUB.COM:NousResearch/hermes-agent.git'), false)
  // Uppercased `.GIT` suffix is still the official repo (regression: a
  // case-sensitive `.git` strip left a trailing `.git` and misread it as a fork).
  assert.equal(isForkRemote('git@github.com:NousResearch/hermes-agent.GIT'), false)
  assert.equal(isForkRemote('https://github.com/NousResearch/hermes-agent.GIT'), false)
})

test('resolveUpdateSource: official scp-style origin with uppercased host keeps origin/main', () => {
  // End-to-end policy regression for the case-insensitive scp-style prefix: a
  // valid official remote must NOT be rerouted to official-HTTPS/FETCH_HEAD.
  const source = resolveUpdateSource({
    originUrl: 'git@GITHUB.COM:NousResearch/hermes-agent.git',
    branch: 'main'
  })

  assert.equal(source.fetchOfficial, false)
  assert.equal(source.remote, 'origin')
  assert.equal(source.compareRef, 'origin/main')
})

test('resolveUpdateSource: official origin with uppercased .GIT suffix keeps origin/main', () => {
  // End-to-end policy regression for the case-insensitive `.git` strip.
  const source = resolveUpdateSource({
    originUrl: 'git@github.com:NousResearch/hermes-agent.GIT',
    branch: 'main'
  })

  assert.equal(source.fetchOfficial, false)
  assert.equal(source.remote, 'origin')
  assert.equal(source.compareRef, 'origin/main')
})

test('isForkRemote is false for empty / unrecognizable remotes (keep origin)', () => {
  assert.equal(isForkRemote(''), false)
  assert.equal(isForkRemote(null), false)
  assert.equal(isForkRemote(undefined), false)
})

test('resolveUpdateSource: fork on main → official HTTPS + FETCH_HEAD', () => {
  const source = resolveUpdateSource({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'main'
  })

  assert.equal(source.fetchOfficial, true)
  assert.equal(source.remote, OFFICIAL_REPO_HTTPS_URL)
  assert.equal(source.compareRef, 'FETCH_HEAD')
})

test('resolveUpdateSource: fork on a non-main branch → origin/<branch>', () => {
  const source = resolveUpdateSource({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'bb/gui'
  })

  assert.equal(source.fetchOfficial, false)
  assert.equal(source.remote, 'origin')
  assert.equal(source.compareRef, 'origin/bb/gui')
})

test('resolveUpdateSource: official origin on main → origin/main (no FETCH_HEAD)', () => {
  const source = resolveUpdateSource({
    originUrl: 'https://github.com/NousResearch/hermes-agent.git',
    branch: 'main'
  })

  assert.equal(source.fetchOfficial, false)
  assert.equal(source.remote, 'origin')
  assert.equal(source.compareRef, 'origin/main')
})

test('resolveUpdateSource: unknown/empty origin on main → origin/main', () => {
  // An unclassifiable remote keeps the normal origin behavior rather than
  // silently rerouting to the official repo.
  const source = resolveUpdateSource({ originUrl: '', branch: 'main' })

  assert.equal(source.fetchOfficial, false)
  assert.equal(source.remote, 'origin')
  assert.equal(source.compareRef, 'origin/main')
})

// --- Fork-on-main check refs (contract consumed by checkUpdates in main.ts) ---
//
// main.ts can't be imported here (it does `from 'electron'` at load, which is
// only available inside a running Electron process), so these tests pin the
// exact refs/ranges checkUpdates builds from `buildUpdateCheckPlan` rather than
// driving checkUpdates itself. checkUpdates (main.ts:~2489) consumes the plan
// four ways, all covered below:
//   1. early SSH-avoidance return is guarded by `!plan.fetchOfficial && isOfficialSshRemote(originUrl)`
//   2. fetch args: buildFetchArgs({ plan, isShallow }) — plain fetch, or
//      --deepen 500 on the shallow fork/main cross-remote path
//   3. compare (rev-parse / merge-base) uses plan.compareRef; behind count uses plan.behindRange
//   4. changelog uses plan.commitLogRange (readCommitLog(updateRoot, plan.commitLogRange))
// checkUpdates must not re-derive any ref inline — the plan is the single
// source of truth. If checkUpdates' own wiring regresses, that specific
// regression isn't caught here; there is no extracted seam for the full async
// flow and adding one purely for a test would be speculative infrastructure.
// The plan contract below is the strongest test available without Electron.
test('fork on main: SSH-avoidance early-return is bypassed so the rich FETCH_HEAD path runs', () => {
  // A fork origin over SSH: isOfficialSshRemote is false (not the official
  // repo), and fetchOfficial is true — so main.ts's guard
  // `!plan.fetchOfficial && isOfficialSshRemote(originUrl)` is false and the
  // presence-only ls-remote path is skipped in favor of the rich behind-count.
  const originUrl = 'git@github.com:someuser/hermes-agent.git'
  const plan = buildUpdateCheckPlan({ originUrl, branch: 'main' })

  assert.equal(plan.fetchOfficial, true)
  assert.equal(isOfficialSshRemote(originUrl), false)
  // The exact guard expression from checkUpdates (main.ts:~2494).
  assert.equal(!plan.fetchOfficial && isOfficialSshRemote(originUrl), false)
})

test('buildUpdateCheckPlan: fork on main uses official HTTPS + FETCH_HEAD consistently', () => {
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'main'
  })

  // Fetch command checkUpdates builds: ['fetch', '--quiet', plan.remote, plan.fetchBranch].
  assert.deepEqual(
    ['fetch', '--quiet', plan.remote, plan.fetchBranch],
    ['fetch', '--quiet', OFFICIAL_REPO_HTTPS_URL, 'main']
  )
  // Fetches a URL, not the named `origin` remote, so origin is never touched.
  assert.notEqual(plan.remote, 'origin')
  assert.equal(plan.fetchOfficial, true)
  // Compare, behind range and commit-log range are all FETCH_HEAD-based and
  // mutually consistent.
  assert.equal(plan.compareRef, 'FETCH_HEAD')
  assert.equal(plan.behindRange, 'HEAD..FETCH_HEAD')
  assert.equal(plan.commitLogRange, 'HEAD..FETCH_HEAD')
  assert.equal(plan.behindRange, plan.commitLogRange)
})

test('buildUpdateCheckPlan: official origin on main uses origin refs (no FETCH_HEAD)', () => {
  const plan = buildUpdateCheckPlan({
    originUrl: 'https://github.com/NousResearch/hermes-agent.git',
    branch: 'main'
  })

  assert.equal(plan.fetchOfficial, false)
  assert.deepEqual(
    ['fetch', '--quiet', plan.remote, plan.fetchBranch],
    ['fetch', '--quiet', 'origin', 'main']
  )
  assert.equal(plan.compareRef, 'origin/main')
  assert.equal(plan.behindRange, 'HEAD..origin/main')
  assert.equal(plan.commitLogRange, 'HEAD..origin/main')
})

test('buildUpdateCheckPlan: fork on a non-main branch uses origin/<branch> refs', () => {
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'bb/gui'
  })

  assert.equal(plan.fetchOfficial, false)
  assert.deepEqual(
    ['fetch', '--quiet', plan.remote, plan.fetchBranch],
    ['fetch', '--quiet', 'origin', 'bb/gui']
  )
  assert.equal(plan.compareRef, 'origin/bb/gui')
  assert.equal(plan.behindRange, 'HEAD..origin/bb/gui')
  assert.equal(plan.commitLogRange, 'HEAD..origin/bb/gui')
})

// --- Fetch args: shallow fork/main deepens instead of --depth 1 ---
//
// On a shallow install, the fork/main path fetches the official repo over
// HTTPS into FETCH_HEAD. With no shared ancestry, merge-base fails and the
// behind count collapses to a presence-only +1. --deepen 500 brings enough
// history for merge-base to find HEAD while keeping the repo shallow. Only the
// cross-remote fork/main + shallow combination needs it.
test('buildFetchArgs: shallow fork/main deepens instead of a shallow --depth 1', () => {
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'main'
  })

  // First check: no prior FETCH_HEAD → no merge-base → deepen.
  const args = buildFetchArgs({ plan, isShallow: true, hasMergeBase: false })

  assert.deepEqual(args, ['fetch', '--quiet', '--deepen', '500', OFFICIAL_REPO_HTTPS_URL, 'main'])
  assert.ok(args.includes('--deepen'))
  assert.ok(!args.includes('--depth'))
})

test('buildFetchArgs: hasMergeBase defaults to false (deepen when shallow fork/main)', () => {
  // Omitting hasMergeBase preserves the original always-deepen-when-shallow
  // behavior, so a caller that can't cheaply probe merge-base still recovers
  // the real count.
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'main'
  })

  const args = buildFetchArgs({ plan, isShallow: true })

  assert.deepEqual(args, ['fetch', '--quiet', '--deepen', '500', OFFICIAL_REPO_HTTPS_URL, 'main'])
})

test('buildFetchArgs: shallow fork/main does NOT deepen once merge-base exists (bounded history)', () => {
  // Second and later checks: an earlier deepen already made the boundary deep
  // enough for merge-base, so a plain fetch keeps the count real without
  // stacking another 500 layers each check. --deepen is relative to the current
  // boundary, so repeating it unconditionally would grow history unbounded.
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'main'
  })

  const args = buildFetchArgs({ plan, isShallow: true, hasMergeBase: true })

  assert.deepEqual(args, ['fetch', '--quiet', OFFICIAL_REPO_HTTPS_URL, 'main'])
  assert.ok(!args.includes('--deepen'))
})

test('buildFetchArgs: non-shallow fork/main does a plain fetch (no --deepen)', () => {
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'main'
  })

  const args = buildFetchArgs({ plan, isShallow: false })

  assert.deepEqual(args, ['fetch', '--quiet', OFFICIAL_REPO_HTTPS_URL, 'main'])
  assert.ok(!args.includes('--deepen'))
})

test('buildFetchArgs: non-fork origin never deepens, even when shallow', () => {
  // A non-fork (official origin) shallow install compares against origin/main,
  // which shares HEAD's ancestry, so no --deepen is needed and none is added.
  const plan = buildUpdateCheckPlan({
    originUrl: 'https://github.com/NousResearch/hermes-agent.git',
    branch: 'main'
  })

  const args = buildFetchArgs({ plan, isShallow: true })

  assert.deepEqual(args, ['fetch', '--quiet', 'origin', 'main'])
  assert.ok(!args.includes('--deepen'))
})

test('buildFetchArgs: fork on a non-main branch never deepens (same-remote origin path)', () => {
  const plan = buildUpdateCheckPlan({
    originUrl: 'git@github.com:someuser/hermes-agent.git',
    branch: 'bb/gui'
  })

  const args = buildFetchArgs({ plan, isShallow: true })

  assert.deepEqual(args, ['fetch', '--quiet', 'origin', 'bb/gui'])
  assert.ok(!args.includes('--deepen'))
})
