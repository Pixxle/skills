#!/usr/bin/env node
// Lists the open pull requests that tag the viewer and decides what full-send-review does with each.
// Read-only: it runs `gh` queries and never writes to GitHub.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const USAGE = `usage: pr-state.mjs [--repo owner/name]... [--org name] [--pr owner/name#N]... [--include-teams] [--max-rereviews N]

Prints {"me": login, "prs": [...]}, one entry per pull request, each with an "action":
  first-review        a review is requested from you and you never reviewed it
  re-review           you reviewed before and the author acted on every comment of your latest round
  check-replies       the author replied in text; judge the replies, then do "onHandled" or wait
  finish              re-review rounds are used up and the author acted again: light pass, then approve if safe
  waiting             you reviewed before and nothing new to act on
  done                your latest verdict is an approval, or the loop finished, and nobody asked again
  needs-human         the loop finished without an approval because the approval gate failed
  skip-dependency     dependency update (renovate or dependabot)
  skip-own            you opened it
  skip-draft          draft pull request
  skip-not-requested  you are tagged, but no review is requested from you
  skip-closed         merged or closed
--include-teams counts review requests sent to your teams as requests from you.`

export const MARKER = /<!--\s*full-send-review\s+round=(\d+)(\s+final)?\s*-->/
export const RISK_MARKER = '<!-- full-send-review risk -->'
export const markerFor = (round, final = false) => `<!-- full-send-review round=${round}${final ? ' final' : ''} -->`

const DEPENDENCY = /^(renovate|dependabot)/i
const byTime = (a, b) => a.submittedAt.localeCompare(b.submittedAt)

export function isDependencyPr(pr) {
  return DEPENDENCY.test(pr.author.login) || DEPENDENCY.test(pr.headRefName ?? '')
}

// A reply in someone's thread is stored as its own COMMENTED review. It is not a review of the PR.
export function isRealReview(r) {
  if (MARKER.test(r.body ?? '')) return true
  if (r.state !== 'COMMENTED' || (r.body ?? '').trim()) return true
  return r.comments.some((c) => !c.isReply)
}

// Rounds come from the marker this skill writes into its review bodies. Reviews you left
// without a marker before the first marked one count together as round 1. Unmarked reviews
// after the latest marked one belong to that latest round.
export function parseRounds(realReviews) {
  const reviews = [...realReviews].sort(byTime).map((r) => {
    const m = r.body?.match(MARKER)
    return { ...r, round: Number(m?.[1] ?? 0), final: Boolean(m?.[2]) }
  })
  const maxMarker = Math.max(0, ...reviews.map((r) => r.round))
  const firstMarked = reviews.find((r) => r.round > 0)
  const legacy = reviews.filter((r) => r.round === 0 && (!firstMarked || r.submittedAt < firstMarked.submittedAt))
  const done = Math.max(maxMarker, legacy.length ? 1 : 0)
  let latest
  if (maxMarker > 0) {
    const start = reviews.find((r) => r.round === maxMarker).submittedAt
    latest = reviews.filter((r) => r.round === maxMarker || (r.round === 0 && r.submittedAt > start))
  } else latest = legacy
  return { done, latestIds: new Set(latest.map((r) => r.id)), final: latest.some((r) => r.final) }
}

export function threadStatus(thread, author) {
  if (thread.isResolved) return 'resolved'
  if (thread.comments.slice(1).some((c) => c.author === author)) return 'answered'
  if (thread.isOutdated) return 'outdated'
  return 'open'
}

const latestVerdict = (reviews) =>
  [...reviews].filter((r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)).sort(byTime).at(-1)?.state ?? null

export function classify(pr, { me, maxReReviews = 3, includeTeams = false }) {
  const out = (action, reason, extra = {}) => ({ action, reason, ...extra })
  if (isDependencyPr(pr)) return out('skip-dependency', `dependency update by ${pr.author.login}`)
  if (pr.author.login === me) return out('skip-own', 'you opened it')
  if (pr.isDraft) return out('skip-draft', 'draft')

  const requested = pr.requestedDirectly || (includeTeams && pr.requestedViaTeam)
  const real = pr.myReviews.filter((r) => r.state !== 'PENDING' && isRealReview(r))
  if (!real.length) {
    if (requested) return out('first-review', 'review requested from you', { round: { done: 0, next: 1, final: false } })
    return out('skip-not-requested', pr.requestedViaTeam ? 'requested from your team only; pass --include-teams to count it' : 'tagged, but no review requested from you')
  }

  const { done, latestIds, final: finished } = parseRounds(real)
  const last = [...real].sort(byTime).at(-1)
  const since = last.submittedAt
  const author = pr.author.login
  const activity = {
    newCommits: last.commit !== pr.headOid,
    reRequested: pr.events.some((e) => e.type === 'ReviewRequested' && e.createdAt > since && (e.reviewer === me || (includeTeams && e.team))),
    dismissed: last.state === 'DISMISSED' || pr.events.some((e) => e.type === 'ReviewDismissed' && e.reviewAuthor === me && e.createdAt > since),
    authorThreadReplies: pr.threads.reduce((n, t) => n + t.comments.filter((c) => c.author === author && c.createdAt > since).length, 0),
    authorPrComments: pr.comments.filter((c) => c.author === author && c.createdAt > since).length,
  }
  const myThreads = pr.threads.filter((t) => t.comments[0]?.author === me)
  const priorFindings = myThreads.map((t) => ({
    path: t.path, line: t.line ?? t.originalLine, url: t.url,
    status: threadStatus(t, author),
    latestRound: latestIds.has(t.comments[0].reviewId),
    risk: t.comments[0].body.includes(RISK_MARKER),
    comment: t.comments[0].body.replace(RISK_MARKER, '').trim(),
    authorReplies: t.comments.slice(1).filter((c) => c.author === author).map((c) => c.body),
  }))
  const latest = priorFindings.filter((f) => f.latestRound)
  const open = latest.filter((f) => f.status === 'open')
  const answered = latest.filter((f) => f.status === 'answered')
  const usedUp = done >= 1 + maxReReviews
  const round = { done, next: done + 1, final: done + 1 >= 1 + maxReReviews }
  const base = { round, lastReviewedOid: last.commit, activity, priorFindings, openThreads: open.length, answeredThreads: answered.length }
  const verdict = latestVerdict(real)

  if (finished && !activity.reRequested) {
    return verdict === 'APPROVED' ? out('done', 'the review loop finished with an approval', base)
      : out('needs-human', 'the review loop finished, but the approval gate failed', base)
  }
  if (verdict === 'APPROVED' && !activity.reRequested && !activity.dismissed) return out('done', 'your latest verdict is an approval', base)

  const next = usedUp ? 'finish' : 're-review'
  if (!(activity.reRequested || activity.dismissed)) {
    if (latest.length) {
      if (open.length) {
        if (activity.authorPrComments) return out('check-replies', 'threads still open, but the author commented on the PR since your review', { ...base, onHandled: next })
        return out('waiting', `${open.length} of your latest threads are still open`, base)
      }
      if (answered.length) return out('check-replies', `the author replied in ${answered.length} of your threads`, { ...base, onHandled: next })
    } else if (!activity.newCommits) return out('waiting', 'nothing new since your last review', base)
  }
  if (usedUp) return out('finish', 're-review rounds are used up and the author acted again', base)
  return out('re-review', round.final ? 'the author acted on your review; this is the final round' : 'the author acted on your review', base)
}

const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!,$me:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  number title url isDraft state headRefName headRefOid mergeable baseRefName
  author{login}
  reviewRequests(first:50){nodes{requestedReviewer{__typename ... on User{login} ... on Team{slug}}}}
  reviews(first:100,author:$me){nodes{databaseId state submittedAt body commit{oid} comments(first:50){nodes{replyTo{id}}}}}
  comments(last:100){nodes{author{login} createdAt}}
  commits(last:1){nodes{commit{statusCheckRollup{state}}}}
  timelineItems(last:100,itemTypes:[REVIEW_REQUESTED_EVENT,REVIEW_DISMISSED_EVENT]){nodes{__typename
    ... on ReviewRequestedEvent{createdAt requestedReviewer{__typename ... on User{login} ... on Team{slug}}}
    ... on ReviewDismissedEvent{createdAt review{author{login}}}}}
}}}`

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
  reviewThreads(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{isResolved isOutdated path line originalLine
    comments(first:50){nodes{url author{login} createdAt body pullRequestReview{databaseId}}}}}
}}}`

const SEARCH_QUERY = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:50,after:$after){
  pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number repository{nameWithOwner}}}}}`

export function normalize(raw, threadNodes, { me, requestedViaSearch }) {
  const login = (a) => a?.login ?? 'ghost'
  const requestedDirectly = raw.reviewRequests.nodes.some((n) => n.requestedReviewer?.login === me)
  return {
    repo: raw.url.split('/').slice(3, 5).join('/'),
    number: raw.number, title: raw.title, url: raw.url, isDraft: raw.isDraft, state: raw.state,
    headRefName: raw.headRefName, headOid: raw.headRefOid, baseRefName: raw.baseRefName, mergeable: raw.mergeable,
    author: { login: login(raw.author) },
    ci: raw.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
    requestedDirectly,
    requestedViaTeam: requestedViaSearch && !requestedDirectly,
    myReviews: raw.reviews.nodes.map((r) => ({
      id: r.databaseId, state: r.state, submittedAt: r.submittedAt ?? '', body: r.body, commit: r.commit?.oid,
      comments: r.comments.nodes.map((c) => ({ isReply: Boolean(c.replyTo) })),
    })),
    threads: threadNodes.map((t) => ({
      isResolved: t.isResolved, isOutdated: t.isOutdated, path: t.path, line: t.line, originalLine: t.originalLine,
      url: t.comments.nodes[0]?.url,
      comments: t.comments.nodes.map((c) => ({ author: login(c.author), createdAt: c.createdAt, body: c.body, reviewId: c.pullRequestReview?.databaseId ?? null })),
    })),
    comments: raw.comments.nodes.map((c) => ({ author: login(c.author), createdAt: c.createdAt })),
    events: raw.timelineItems.nodes.map((e) => e.__typename === 'ReviewRequestedEvent'
      ? { type: 'ReviewRequested', createdAt: e.createdAt, reviewer: e.requestedReviewer?.login ?? null, team: e.requestedReviewer?.slug ?? null }
      : { type: 'ReviewDismissed', createdAt: e.createdAt, reviewAuthor: login(e.review?.author) }),
  }
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function graphql(query, vars) {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`)
  return JSON.parse(gh(args)).data
}

function search(q) {
  const found = []
  let after = null
  do {
    const page = graphql(SEARCH_QUERY, { q, after }).search
    for (const n of page.nodes) if (n.repository) found.push(`${n.repository.nameWithOwner}#${n.number}`)
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (after)
  return found
}

function threads(owner, name, number) {
  const nodes = []
  let before = null
  do {
    const page = graphql(THREADS_QUERY, { owner, name, number, before }).repository.pullRequest.reviewThreads
    nodes.unshift(...page.nodes)
    before = page.pageInfo.hasPreviousPage ? page.pageInfo.startCursor : null
  } while (before)
  return nodes
}

function parseArgs(argv) {
  const opts = { repos: [], org: null, prs: [], maxReReviews: 3, includeTeams: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const v = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value\n${USAGE}`); return argv[++i] }
    if (a === '--repo') opts.repos.push(v())
    else if (a === '--org') opts.org = v()
    else if (a === '--pr') opts.prs.push(v())
    else if (a === '--include-teams') opts.includeTeams = true
    else if (a === '--max-rereviews') opts.maxReReviews = Number(v())
    else if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0) }
    else throw new Error(`unknown argument ${a}\n${USAGE}`)
  }
  return opts
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const me = gh(['api', 'user', '-q', '.login']).trim()
  const scope = [...opts.repos.map((r) => `repo:${r}`), ...(opts.org ? [`org:${opts.org}`] : [])].join(' ')
  const open = `is:pr is:open archived:false ${scope}`
  const requested = new Set(search(`${open} review-requested:${me}`))
  const targets = new Set(opts.prs.length ? opts.prs : [
    ...requested, ...search(`${open} reviewed-by:${me}`), ...search(`${open} mentions:${me}`),
  ])
  const prs = []
  for (const ref of targets) {
    const [, owner, name, number] = ref.match(/^([^/]+)\/([^#]+)#(\d+)$/) ?? []
    if (!owner) throw new Error(`bad pull request reference ${ref}, expected owner/name#N`)
    const raw = graphql(PR_QUERY, { owner, name, number: Number(number), me }).repository.pullRequest
    if (raw.state !== 'OPEN') { prs.push({ repo: `${owner}/${name}`, number: Number(number), url: raw.url, action: 'skip-closed', reason: raw.state.toLowerCase() }); continue }
    const pr = normalize(raw, threads(owner, name, Number(number)), { me, requestedViaSearch: requested.has(ref) })
    const { repo, url, title, headOid, baseRefName, author, ci, mergeable, isDraft } = pr
    prs.push({ repo, number: pr.number, url, title, author: author.login, headOid, baseRefName, ci, mergeable, isDraft, ...classify(pr, { me, ...opts }) })
  }
  console.log(JSON.stringify({ me, prs }, null, 2))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main() } catch (e) { console.error(e.message); process.exit(1) }
}
