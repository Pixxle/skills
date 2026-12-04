import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assess, pendingFeedback, rankCandidates, mergeRecord, parseRef, normalize, reactivated, findClone, originMatches } from './nurture.mjs'

const SCRIPT = fileURLToPath(new URL('./nurture.mjs', import.meta.url))
const ME = 'me'
const AUTHOR = 'alice'
const ADDED = '2026-01-01T09:00:00Z'
const at = (h) => new Date(Date.parse('2026-01-01T10:00:00Z') + h * 3_600_000).toISOString()
const run = (p, e = {}, now = at(1)) => assess(pr(p), entry(e), { me: ME, now })

const pr = (over = {}) => ({
  state: 'OPEN', isDraft: false, author: AUTHOR, headOid: 'h1', mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED',
  ci: 'SUCCESS', canPush: true, readyForReviewAt: at(0), requested: [], latestReviews: [], reviews: [], comments: [], threads: [], ...over,
})
const entry = (over = {}) => ({ addedAt: ADDED, status: 'active', handled: [], escalations: [], ciReruns: [], ...over })
const thread = (comments, over = {}) => ({ id: 'T1', rootId: 100, isResolved: false, path: 'a.ts', line: 4, originalLine: 4, comments, ...over })
const c = (author, body = 'x', databaseId = 1, authorType = 'User') => ({ author, body, databaseId, authorType, createdAt: at(0.5) })
const approvedBy = (...logins) => ({ reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', latestReviews: logins.map((a) => ({ id: `review-${a}`, author: a, state: 'APPROVED' })) })

test('parseRef accepts a reference or a URL', () => {
  assert.equal(parseRef('o/r#12'), 'o/r#12')
  assert.equal(parseRef('https://github.com/o/r/pull/12/files'), 'o/r#12')
  assert.throws(() => parseRef('12'))
})

test('a thread is owed an answer when someone else has the last word, and replies go to its root', () => {
  const f = pendingFeedback(pr({ threads: [
    thread([c(ME, 'old', 100), c('bob', 'why this?', 7), c('bob', 'also', 8)]),
    thread([c('bob'), c(ME, 'done')], { id: 'T2' }),
    thread([c('bob')], { id: 'T3', isResolved: true }),
  ] }), entry(), ME)
  assert.deepEqual(f.map((i) => [i.id, i.replyTo, i.comments.length]), [['T1@8', 100, 2]])
})

test('a handled thread reply stays quiet until someone writes again', () => {
  const t = thread([c(ME, 'x', 100), c('bob', 'ok, fair', 7)])
  assert.equal(pendingFeedback(pr({ threads: [t] }), entry({ handled: ['T1@7'] }), ME).length, 0)
  t.comments.push(c('bob', 'actually, one more thing', 9))
  assert.equal(pendingFeedback(pr({ threads: [t] }), entry({ handled: ['T1@7'] }), ME).length, 1)
})

test('once triaged, review bodies and PR comments count once, after the takeover, and approvals never', () => {
  const p = pr({
    reviews: [
      { id: 'review-1', author: 'bob', state: 'COMMENTED', body: 'see inline', submittedAt: at(1) },
      { id: 'review-2', author: 'bob', state: 'APPROVED', body: 'LGTM, nice', submittedAt: at(2) },
      { id: 'review-3', author: 'bob', state: 'COMMENTED', body: 'old', submittedAt: '2025-12-01T00:00:00Z' },
    ],
    comments: [{ id: 'comment-9', author: 'chatgpt-codex-connector', authorType: 'Bot', body: 'summary', createdAt: at(1) }],
  })
  assert.deepEqual(pendingFeedback(p, entry({ preTriaged: true }), ME).map((i) => [i.id, i.bot]), [['review-1', false], ['comment-9', true]])
  assert.deepEqual(pendingFeedback(p, entry({ preTriaged: true, handled: ['review-1', 'comment-9'] }), ME), [])
})

test('a standing change request from before the takeover is owed an answer', () => {
  const p = pr({
    latestReviews: [{ id: 'review-5', author: 'bob', state: 'CHANGES_REQUESTED' }],
    reviews: [{ id: 'review-5', author: 'bob', state: 'CHANGES_REQUESTED', body: 'split the migration out', submittedAt: '2025-12-01T00:00:00Z' }],
  })
  assert.deepEqual(pendingFeedback(p, entry(), ME).map((i) => i.id), ['review-5'])
})

test('the PR author\'s comments are flagged as collaborator input', () => {
  const f = pendingFeedback(pr({ comments: [{ id: 'comment-1', author: AUTHOR, body: 'pushing a fix', createdAt: at(1) }] }), entry(), ME)
  assert.equal(f[0].fromPrAuthor, true)
})

test('ready needs another person\'s approval, a clean merge state, green CI and no human feedback owed', () => {
  assert.equal(run(approvedBy('bob')).phase, 'ready')
  assert.equal(run({ ...approvedBy('bob'), ci: 'PENDING' }).phase, 'in-review')
  assert.equal(run({ ...approvedBy('bob'), threads: [thread([c('bob')])] }).phase, 'in-review')
  assert.equal(run({ ...approvedBy('bob'), threads: [thread([c('bob'), c(ME, 'fixed')])] }).phase, 'ready')
  assert.equal(run({ ...approvedBy('bob'), threads: [thread([c('github-actions', 'lint', 1, 'Bot')])] }).phase, 'ready')
  assert.equal(run({ ...approvedBy('bob'), isDraft: true }).phase, 'draft')
})

test('your own approval counts only until the nurturer pushed code', () => {
  assert.equal(run(approvedBy(ME)).phase, 'ready')
  const r = run(approvedBy(ME), { lastPushedOid: 'abc' })
  assert.deepEqual([r.phase, r.checks.myReview, r.checks.approvedBy], ['in-review', 'APPROVED', []])
})

test('your own standing change request has to be dismissed first', () => {
  const r = run({ reviewDecision: 'CHANGES_REQUESTED', latestReviews: [{ id: 'review-1', author: ME, state: 'CHANGES_REQUESTED' }] }, {}, at(9))
  assert.deepEqual(r.todo, ['dismiss-own-review'])
})

test('other people\'s comments from before the takeover are triaged once', () => {
  const p = pr({
    reviews: [{ id: 'review-7', author: 'bob', state: 'COMMENTED', body: 'please add tests', submittedAt: '2025-12-01T00:00:00Z' }],
    comments: [{ id: 'comment-7', author: 'bob', body: 'also the docs', createdAt: '2025-12-01T00:00:00Z' }, { id: 'comment-8', author: 'github-actions', authorType: 'Bot', body: 'preview', createdAt: '2025-12-01T00:00:00Z' }],
  })
  assert.deepEqual(pendingFeedback(p, entry(), ME).map((i) => i.id), ['review-7', 'comment-7'])
  assert.deepEqual(pendingFeedback(p, entry({ preTriaged: true }), ME), [])
})

test('an approval blocked after the nurturer pushed re-asks the approvers once, then waits, then needs a human', () => {
  const p = { ...approvedBy('bob'), mergeStateStatus: 'BLOCKED' }
  assert.deepEqual([run(p, { lastPushedOid: 'h1' }).todo, run(p, { lastPushedOid: 'h1' }).reRequest], [['re-request'], ['bob']])
  assert.deepEqual(run(p, { lastPushedOid: 'h1', nudgedHead: 'h1', awaitingSince: at(0.5) }).todo, [])
  assert.deepEqual(run(p, { lastPushedOid: 'h1', nudgedHead: 'h1', awaitingSince: at(0.5) }, at(9)).todo, ['needs-human'])
})

test('machine users and bot accounts count as bots, and the author\'s recent activity is flagged', () => {
  const f = pendingFeedback(pr({ comments: [{ id: 'comment-1', author: 'FishbrainAPIMachineUser', body: 'x', createdAt: at(1) }, { id: 'comment-2', author: 'ci-bot', body: 'y', createdAt: at(1) }] }), entry(), ME)
  assert.deepEqual(f.map((i) => i.bot), [true, true])
  assert.equal(run({ authorActiveAt: at(0.5) }).authorActive, true)
  assert.equal(run({ authorActiveAt: at(-1) }).authorActive, false)
})

test('an approval does not count while someone else still requests changes', () => {
  const p = { ...approvedBy('bob'), reviewDecision: 'CHANGES_REQUESTED', latestReviews: [{ id: 'r1', author: 'bob', state: 'APPROVED' }, { id: 'r2', author: 'eve', state: 'CHANGES_REQUESTED' }] }
  const r = run(p)
  assert.deepEqual([r.phase, r.todo, r.reRequest], ['in-review', ['re-request'], ['eve']])
  const asked = assess(pr({ ...p, requested: ['eve'] }), entry(), { me: ME, now: at(9) })
  assert.deepEqual([asked.todo, asked.blockedBy !== null], [['needs-human'], true])
  assert.deepEqual(assess(pr({ ...p, requested: ['eve'] }), entry(), { me: ME, now: at(2) }).todo, [])
})

test('approved but blocked by something else needs a human, pending checks just wait', () => {
  assert.deepEqual(run({ ...approvedBy('bob'), mergeStateStatus: 'BLOCKED' }).todo, ['needs-human'])
  assert.deepEqual(run({ ...approvedBy('bob'), mergeStateStatus: 'BEHIND' }).todo, ['update-branch'])
  assert.deepEqual(run({ ...approvedBy('bob'), ci: 'EXPECTED' }).todo, ['needs-human'])
  assert.deepEqual(run({ ...approvedBy('bob'), ci: 'PENDING' }).todo, [])
  assert.deepEqual(run({ ...approvedBy('bob'), mergeStateStatus: 'UNKNOWN' }).todo, [])
})

test('merged and closed pull requests leave the loop', () => {
  assert.equal(run({ state: 'MERGED' }).phase, 'merged')
  assert.equal(run({ state: 'CLOSED' }).phase, 'closed')
})

test('after 8 hours without an approval, while the move is the reviewers\', ask someone else', () => {
  assert.deepEqual(run({}, {}, at(8.5)).todo, ['request-approval'])
  assert.deepEqual(run({}, {}, at(7.5)).todo, [])
  assert.deepEqual(run({}, { awaitingSince: at(4) }, at(8.5)).todo, [])
  assert.deepEqual(run({ threads: [thread([c('bob')])] }, {}, at(9)).todo, ['answer-feedback'])
  assert.deepEqual(run({ ci: 'FAILURE' }, {}, at(9)).todo, ['fix-ci'])
})

test('the wait clock compares times, not strings, and starts no earlier than the takeover', () => {
  assert.deepEqual(run({ readyForReviewAt: '2025-11-01T00:00:00Z' }, { addedAt: at(0) }, at(3)).todo, [])
  assert.deepEqual(run({}, { awaitingSince: '2026-01-01T19:30:00+01:00' }, at(9)).todo, [])
})

test('after two approval requests the pull request needs a human, and reactivation resets the budget', () => {
  const spent = { escalations: [{ login: 'a', at: at(1) }, { login: 'b', at: at(2) }] }
  assert.deepEqual(run({}, spent, at(9)).todo, ['needs-human'])
  const again = reactivated(entry({ ...spent, ciReruns: [{ headOid: 'h1', at: at(1) }] }), at(9))
  assert.equal(assess(pr({ ci: 'FAILURE' }), again, { me: ME, now: at(9.1) }).rerunUsed, false)
  assert.deepEqual(assess(pr(), again, { me: ME, now: at(9.1) }).todo, [])
  assert.deepEqual(assess(pr(), again, { me: ME, now: at(17.5) }).todo, ['request-approval'])
})

test('conflicts, a stale branch, feedback and failing CI are listed in order', () => {
  assert.deepEqual(run({ mergeable: 'CONFLICTING', ci: 'FAILURE', threads: [thread([c('bob')])] }).todo, ['resolve-conflicts', 'answer-feedback', 'fix-ci'])
  assert.deepEqual(run({ mergeStateStatus: 'BEHIND' }).todo, ['update-branch'])
})

test('a failing head that was already rerun says so', () => {
  assert.equal(run({ ci: 'FAILURE' }, { ciReruns: [{ headOid: 'h1', at: at(0) }] }).rerunUsed, true)
  assert.equal(run({ ci: 'FAILURE' }, { ciReruns: [{ headOid: 'h0', at: at(0) }] }).rerunUsed, false)
})

test('candidates are recent approvers, minus you, bots, the author and anyone already asked', () => {
  const merged = [
    { author: 'x', approvers: ['bob', 'eve'] }, { author: 'bob', approvers: ['eve', 'bob'] },
    { author: 'y', approvers: ['renovate[bot]', 'me', 'zed'] }, { author: 'z', approvers: ['zed'] },
  ]
  assert.deepEqual(rankCandidates(merged, { me: ME, exclude: ['bob'] }), [{ login: 'eve', approvals: 2 }, { login: 'zed', approvals: 2 }])
})

test('record merges fields, appends lists, normalizes times and refuses bad input', () => {
  const e = mergeRecord(entry({ handled: ['a'] }), { handled: ['a', 'b'], escalations: [{ login: 'eve', at: '2026-01-01T20:00:00+01:00' }], status: 'ready', awaitingSince: '2026-01-01T20:00:00+01:00' })
  assert.deepEqual([e.handled, e.escalations[0].at, e.status, e.awaitingSince], [['a', 'b'], '2026-01-01T19:00:00.000Z', 'ready', '2026-01-01T19:00:00.000Z'])
  assert.throws(() => mergeRecord(entry(), { addedAt: 'x' }))
  assert.throws(() => mergeRecord(entry(), { awaitingSince: 'yesterday' }))
  assert.throws(() => mergeRecord(entry(), { handled: 'a' }))
})

test('normalize reads push rights for same-repo and fork branches', () => {
  const raw = (perm, headRepo, maintainerCanModify) => ({ viewer: { login: ME }, repository: { viewerPermission: perm, pullRequest: {
    number: 1, title: 't', url: 'https://github.com/o/r/pull/1', state: 'OPEN', createdAt: at(0), isDraft: false, headRefName: 'b', headRefOid: 'h', baseRefName: 'main',
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, maintainerCanModify, author: null, headRepository: { nameWithOwner: headRepo },
    latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] }, reviewRequests: { nodes: [] }, commits: { nodes: [] }, timelineItems: { nodes: [] },
    reviewThreads: { nodes: [{ id: 'T', isResolved: false, path: 'a', line: null, originalLine: 2, root: { nodes: [{ databaseId: 5 }] }, comments: { nodes: [] } }] },
  } } })
  assert.deepEqual([normalize(raw('WRITE', 'o/r', false)).canPush, normalize(raw('READ', 'o/r', true)).canPush], [true, false])
  const fork = normalize(raw('WRITE', 'f/r', true))
  assert.deepEqual([fork.fork, fork.canPush, fork.author, fork.readyForReviewAt, fork.threads[0].rootId], [true, true, 'ghost', at(0), 5])
})

test('a clone is found by its origin remote up to two levels below the root', () => {
  assert.equal(originMatches('git@github.com:Fishbrain/mykiss-web.git', 'fishbrain', 'mykiss-web'), true)
  assert.equal(originMatches('https://github.com/fishbrain/mykiss-web-old', 'fishbrain', 'mykiss-web'), false)
  const root = mkdtempSync(join(tmpdir(), 'repos-'))
  for (const d of ['web', 'org/api', 'node_modules/x', '.hidden']) { mkdirSync(join(root, d, '.git'), { recursive: true }) }
  const origins = { web: 'https://github.com/o/web.git', 'org/api': 'git@github.com:o/api.git' }
  const originOf = (d) => origins[d.slice(root.length + 1)] ?? ''
  assert.equal(findClone(root, 'o', 'web', originOf), join(root, 'web'))
  assert.equal(findClone(root, 'o', 'api', originOf), join(root, 'org', 'api'))
  assert.equal(findClone(root, 'o', 'nope', originOf), null)
})

test('the iteration lock admits one holder, even when two runs start together', async () => {
  const env = { ...process.env, NURTURE_PR_HOME: mkdtempSync(join(tmpdir(), 'nurture-')) }
  const codes = await Promise.all([0, 1, 2, 3].map(() => new Promise((res) => spawn('node', [SCRIPT, 'lock'], { env }).on('exit', res))))
  assert.deepEqual(codes.sort(), [0, 3, 3, 3])
})

test('six runs racing for a stale lock leave exactly one holder', async () => {
  for (let trial = 0; trial < 5; trial++) {
    const home = mkdtempSync(join(tmpdir(), 'nurture-'))
    writeFileSync(join(home, 'lock'), JSON.stringify({ token: 'old', at: '2020-01-01T00:00:00Z' }))
    const env = { ...process.env, NURTURE_PR_HOME: home }
    const codes = await Promise.all([0, 1, 2, 3, 4, 5].map(() => new Promise((res) => spawn('node', [SCRIPT, 'lock'], { env }).on('exit', res))))
    assert.equal(codes.filter((c) => c === 0).length, 1, `trial ${trial}: ${codes}`)
  }
})

test('parallel records lose no update', async () => {
  const home = mkdtempSync(join(tmpdir(), 'nurture-'))
  writeFileSync(join(home, 'watchlist.json'), JSON.stringify({ prs: { 'o/r#1': { addedAt: ADDED, status: 'active', handled: [] } } }))
  const env = { ...process.env, NURTURE_PR_HOME: home }
  const codes = await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((res) => spawn('node', [SCRIPT, 'record', 'o/r#1', JSON.stringify({ handled: [`id-${i}`] })], { env }).on('exit', res))))
  assert.deepEqual(codes, Array(12).fill(0))
  const { prs } = JSON.parse(execFileSync('node', [SCRIPT, 'list'], { env, encoding: 'utf8' }))
  assert.equal(prs['o/r#1'].handled.length, 12)
})

test('status reports an unreadable pull request and keeps going', () => {
  const home = mkdtempSync(join(tmpdir(), 'nurture-'))
  writeFileSync(join(home, 'watchlist.json'), JSON.stringify({ prs: { 'nobody-xyz/none-xyz#1': { addedAt: ADDED, status: 'active', handled: [] } } }))
  const out = spawnSync('node', [SCRIPT, 'status'], { env: { ...process.env, NURTURE_PR_HOME: home }, encoding: 'utf8' })
  assert.equal(out.status, 0)
  assert.ok(JSON.parse(out.stdout)[0].error)
})

test('only the token holder can unlock or refresh, and a stale lock can be taken over', () => {
  const home = mkdtempSync(join(tmpdir(), 'nurture-'))
  const env = { ...process.env, NURTURE_PR_HOME: home }
  const { token } = JSON.parse(execFileSync('node', [SCRIPT, 'lock'], { env, encoding: 'utf8' }))
  assert.equal(spawnSync('node', [SCRIPT, 'unlock', 'wrong'], { env }).status, 3)
  assert.equal(spawnSync('node', [SCRIPT, 'lock', '--refresh', 'wrong'], { env }).status, 3)
  assert.equal(spawnSync('node', [SCRIPT, 'lock', '--refresh', token], { env }).status, 0)
  execFileSync('node', [SCRIPT, 'unlock', token], { env })
  writeFileSync(join(home, 'lock'), JSON.stringify({ token: 'old', at: '2020-01-01T00:00:00Z' }))
  assert.equal(spawnSync('node', [SCRIPT, 'lock'], { env }).status, 0)
  assert.equal(spawnSync('node', [SCRIPT, 'record', 'o/r#1', '{}'], { env }).status, 1)
})
