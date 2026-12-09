import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, parseRounds, threadStatus, markerFor, normalize, isRealReview, RISK_MARKER } from './pr-state.mjs'

const ME = 'me'
const AUTHOR = 'alice'
const T0 = '2026-01-01T10:00:00Z'
const T1 = '2026-01-01T11:00:00Z'
const T2 = '2026-01-01T12:00:00Z'
const T3 = '2026-01-01T13:00:00Z'

const pr = (over = {}) => ({
  repo: 'o/r', number: 1, isDraft: false, headRefName: 'FIB-1-x', headOid: 'head1',
  author: { login: AUTHOR }, requestedDirectly: false, requestedViaTeam: false,
  myReviews: [], threads: [], comments: [], events: [], ...over,
})
let nextId = 1
const review = (state, submittedAt, { round, final, commit = 'head1', id = nextId++, body = '', comments = [{ isReply: false }] } = {}) =>
  ({ id, state, submittedAt, commit, body: round ? markerFor(round, final) : body, comments })
const thread = (comments, over = {}) => ({ isResolved: false, isOutdated: false, path: 'a.ts', line: 3, originalLine: 3, url: 'u', comments, ...over })
const c = (author, createdAt, { body = 'x', reviewId = null } = {}) => ({ author, createdAt, body, reviewId })
const act = (p, opts = {}) => classify(pr(p), { me: ME, ...opts }).action

test('only renovate and dependabot are dependency updates, other bots get reviewed', () => {
  assert.equal(act({ author: { login: 'renovate' }, requestedDirectly: true }), 'skip-dependency')
  assert.equal(act({ headRefName: 'dependabot/npm/x', requestedDirectly: true }), 'skip-dependency')
  assert.equal(act({ author: { login: 'copilot-swe-agent' }, requestedDirectly: true }), 'first-review')
  assert.equal(act({ author: { login: ME } }), 'skip-own')
  assert.equal(act({ isDraft: true, requestedDirectly: true }), 'skip-draft')
})

test('a team request counts only with includeTeams, a mention never does', () => {
  assert.equal(act({ requestedDirectly: true }), 'first-review')
  assert.equal(act({ requestedViaTeam: true }), 'skip-not-requested')
  assert.equal(act({ requestedViaTeam: true }, { includeTeams: true }), 'first-review')
  assert.equal(act({}), 'skip-not-requested')
})

test('a reply in someone else\'s thread is not a review of the pull request', () => {
  const reply = review('COMMENTED', T0, { comments: [{ isReply: true }] })
  assert.equal(isRealReview(reply), false)
  assert.equal(act({ requestedDirectly: true, myReviews: [reply] }), 'first-review')
  assert.equal(isRealReview(review('COMMENTED', T0, { body: 'thoughts' })), true)
})

test('unmarked reviews count together as round 1, marked reviews count by their marker', () => {
  const a = review('COMMENTED', T0, { id: 11 }), b = review('CHANGES_REQUESTED', T1, { id: 12, body: 'see inline' })
  assert.deepEqual(parseRounds([a, b]), { done: 1, latestIds: new Set([11, 12]), final: false })
  const r2 = review('CHANGES_REQUESTED', T2, { round: 2, id: 13 }), manual = review('COMMENTED', T3, { id: 14, body: 'also' })
  assert.deepEqual(parseRounds([a, b, r2, manual]), { done: 2, latestIds: new Set([13, 14]), final: false })
  assert.equal(parseRounds([review('COMMENTED', T0, { round: 4, final: true })]).final, true)
})

test('only the pull request author answers a thread', () => {
  assert.equal(threadStatus(thread([c(ME, T0)], { isResolved: true }), AUTHOR), 'resolved')
  assert.equal(threadStatus(thread([c(ME, T0), c(AUTHOR, T1)]), AUTHOR), 'answered')
  assert.equal(threadStatus(thread([c(ME, T0), c(AUTHOR, T1), c(ME, T2, { body: 'fair enough' })]), AUTHOR), 'answered')
  assert.equal(threadStatus(thread([c(ME, T0), c('bob', T1, { body: '+1' }), c('coderabbit', T1)]), AUTHOR), 'open')
  assert.equal(threadStatus(thread([c(ME, T0)], { isOutdated: true }), AUTHOR), 'outdated')
})

test('open threads from the latest round keep the pull request waiting, even with new commits', () => {
  const r1 = review('CHANGES_REQUESTED', T0, { round: 1 })
  const r = classify(pr({ headOid: 'head2', myReviews: [r1], threads: [thread([c(ME, T0, { reviewId: r1.id })])] }), { me: ME })
  assert.equal(r.action, 'waiting')
  assert.equal(r.openThreads, 1)
})

test('a thread drafted before its review was submitted still belongs to that round', () => {
  const r1 = review('CHANGES_REQUESTED', T2)
  assert.equal(act({ headOid: 'head2', myReviews: [r1], threads: [thread([c(ME, T0, { reviewId: r1.id })])] }), 'waiting')
})

test('every latest thread resolved or outdated starts a re-review', () => {
  const r1 = review('CHANGES_REQUESTED', T0, { round: 1 })
  const r = classify(pr({
    headOid: 'head2', myReviews: [r1],
    threads: [thread([c(ME, T0, { body: 'flag split', reviewId: r1.id })], { isResolved: true }), thread([c(ME, T0, { body: 'dead default', reviewId: r1.id })], { isOutdated: true, line: null, originalLine: 18 })],
  }), { me: ME })
  assert.equal(r.action, 're-review')
  assert.equal(r.lastReviewedOid, 'head1')
  assert.deepEqual(r.round, { done: 1, next: 2, final: false })
  assert.deepEqual(r.priorFindings.map((f) => [f.comment, f.status, f.line]), [['flag split', 'resolved', 3], ['dead default', 'outdated', 18]])
})

test('author replies in threads, or a PR comment with threads open, ask for a judgment', () => {
  const r1 = review('CHANGES_REQUESTED', T0, { round: 1 })
  const replied = classify(pr({ myReviews: [r1], threads: [thread([c(ME, T0, { reviewId: r1.id }), c(AUTHOR, T1, { body: 'intentional' })])] }), { me: ME })
  assert.equal(replied.action, 'check-replies')
  assert.equal(replied.onHandled, 're-review')
  assert.deepEqual(replied.priorFindings[0].authorReplies, ['intentional'])
  assert.equal(act({ myReviews: [r1], threads: [thread([c(ME, T0, { reviewId: r1.id })])], comments: [c(AUTHOR, T1)] }), 'check-replies')
  assert.equal(act({ myReviews: [r1], threads: [thread([c(ME, T0, { reviewId: r1.id })])], comments: [c('bob', T1)] }), 'waiting')
})

test('threads from an earlier round do not count as new activity', () => {
  const r1 = review('CHANGES_REQUESTED', T0, { round: 1 }), r2 = review('CHANGES_REQUESTED', T2, { round: 2, comments: [] })
  assert.equal(act({ myReviews: [r1, r2], threads: [thread([c(ME, T0, { reviewId: r1.id })], { isResolved: true })] }), 'waiting')
})

test('a review with no inline comments re-reviews on new commits only', () => {
  const base = { myReviews: [review('CHANGES_REQUESTED', T0, { round: 1, comments: [] })] }
  assert.equal(act(base), 'waiting')
  assert.equal(act({ ...base, headOid: 'head2' }), 're-review')
})

test('a re-request or a fresh dismissal re-reviews even with open threads, a stale dismissal does not', () => {
  const r1 = review('CHANGES_REQUESTED', T0, { round: 1 })
  const base = { myReviews: [r1], threads: [thread([c(ME, T0, { reviewId: r1.id })])] }
  assert.equal(act({ ...base, events: [{ type: 'ReviewRequested', reviewer: ME, createdAt: T1 }] }), 're-review')
  assert.equal(act({ ...base, events: [{ type: 'ReviewRequested', reviewer: null, team: 'web', createdAt: T1 }] }), 'waiting')
  assert.equal(act({ ...base, events: [{ type: 'ReviewRequested', reviewer: null, team: 'web', createdAt: T1 }] }, { includeTeams: true }), 're-review')
  assert.equal(act({ ...base, events: [{ type: 'ReviewDismissed', reviewAuthor: ME, createdAt: T1 }] }), 're-review')
  const dismissedThenReviewed = [review('DISMISSED', T0, { round: 1, comments: [] }), review('COMMENTED', T2, { round: 2, comments: [] })]
  assert.equal(act({ myReviews: dismissedThenReviewed }), 'waiting')
})

test('an approval is done unless someone asks again', () => {
  const base = { headOid: 'head2', myReviews: [review('APPROVED', T0, { round: 2, comments: [] })] }
  assert.equal(act(base), 'done')
  assert.equal(act({ ...base, events: [{ type: 'ReviewRequested', reviewer: ME, createdAt: T1 }] }), 're-review')
})

test('the third re-review is the final round, and activity after it finishes with a light pass', () => {
  const rounds = (n) => Array.from({ length: n }, (_, i) => review('CHANGES_REQUESTED', `2026-01-0${i + 1}T10:00:00Z`, { round: i + 1, comments: [] }))
  const final = classify(pr({ headOid: 'head2', myReviews: rounds(3) }), { me: ME })
  assert.equal(final.action, 're-review')
  assert.deepEqual(final.round, { done: 3, next: 4, final: true })
  assert.equal(act({ headOid: 'head2', myReviews: rounds(4) }), 'finish')
  assert.equal(act({ headOid: 'head2', myReviews: rounds(2) }, { maxReReviews: 1 }), 'finish')
})

test('a final marker ends the loop: done after an approval, needs-human after a gated comment', () => {
  const approved = [review('APPROVED', T0, { round: 4, final: true, comments: [] })]
  const gated = [review('COMMENTED', T0, { round: 4, final: true, comments: [] })]
  assert.equal(act({ headOid: 'head2', myReviews: approved }), 'done')
  assert.equal(act({ headOid: 'head2', myReviews: gated }), 'needs-human')
  assert.equal(act({ headOid: 'head2', myReviews: gated, events: [{ type: 'ReviewRequested', reviewer: ME, createdAt: T1 }] }), 'finish')
})

test('a risk marker on your comment marks the prior finding as risk', () => {
  const r1 = review('CHANGES_REQUESTED', T0, { round: 1 })
  const r = classify(pr({ myReviews: [r1], threads: [thread([c(ME, T0, { body: `missing auth check\n\n${RISK_MARKER}`, reviewId: r1.id })], { isResolved: true })] }), { me: ME })
  assert.deepEqual([r.priorFindings[0].risk, r.priorFindings[0].comment], [true, 'missing auth check'])
})

test('normalize maps the GraphQL shape and separates direct from team requests', () => {
  const raw = {
    number: 7, title: 't', url: 'https://github.com/o/r/pull/7', isDraft: false, state: 'OPEN', headRefName: 'b', headRefOid: 'h', baseRefName: 'main', mergeable: 'MERGEABLE',
    author: { login: AUTHOR },
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', slug: 'web' } }] },
    reviews: { nodes: [{ databaseId: 9, state: 'COMMENTED', submittedAt: T0, body: '', commit: { oid: 'h' }, comments: { nodes: [{ replyTo: { id: 'x' } }] } }] },
    comments: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    timelineItems: { nodes: [{ __typename: 'ReviewRequestedEvent', createdAt: T1, requestedReviewer: { __typename: 'Team', slug: 'web' } }] },
  }
  const threadNodes = [{ isResolved: false, isOutdated: true, path: 'a', line: null, originalLine: 4, comments: { nodes: [{ url: 'u1', author: null, createdAt: T0, body: 'x', pullRequestReview: { databaseId: 9 } }] } }]
  const n = normalize(raw, threadNodes, { me: ME, requestedViaSearch: true })
  assert.deepEqual([n.repo, n.requestedDirectly, n.requestedViaTeam, n.ci], ['o/r', false, true, 'SUCCESS'])
  assert.deepEqual(n.myReviews[0].comments, [{ isReply: true }])
  assert.deepEqual([n.threads[0].url, n.threads[0].originalLine, n.threads[0].comments[0].author, n.threads[0].comments[0].reviewId], ['u1', 4, 'ghost', 9])
  assert.deepEqual(n.events, [{ type: 'ReviewRequested', createdAt: T1, reviewer: null, team: 'web' }])
})
