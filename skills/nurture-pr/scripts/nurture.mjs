#!/usr/bin/env node
// Keeps the nurture-pr watch-list and reads each pull request's state from GitHub.
// Only add, remove, reactivate, record, lock and unlock write, and only to the local state directory.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ESCALATE_AFTER_HOURS = 8
export const MAX_ESCALATIONS = 2
const LOCK_STALE_MS = 3 * 60 * 60 * 1000
const LIST_LOCK_STALE_MS = 30 * 1000
const BOT = /(\[bot\]$|[-_]bot$|machineuser$|^(renovate|dependabot|github-actions|codecov|sonarcloud|vercel|chatgpt-codex-connector|coderabbitai|copilot)$)/i
const TIME_FIELDS = ['awaitingSince', 'notifiedAt']
const SET_FIELDS = ['status', 'note', 'polishRounds', 'worktree', 'clone', 'lastPushedOid', 'nudgedHead', 'preTriaged', ...TIME_FIELDS]
const LIST_FIELDS = ['handled', 'escalations', 'ciReruns', 'declined']

export const stateDir = () => process.env.NURTURE_PR_HOME
  ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'nurture-pr')

const USAGE = () => `usage: nurture.mjs <command> [args]

  add <owner/name#N | PR URL>   put a pull request on the watch-list (prints canPush and myReview)
  reactivate <ref>              set a ready or needs-human entry active again, with a fresh 8h clock and escalation budget
  remove <ref>                  take it off (prints its clone and worktree for cleanup)
  list | where                  print the watch-list, or the state directory
  lock                          take the iteration lock; prints a token; exits 3 when another live run holds it
  lock --refresh <token>        keep the lock alive during a long run (it goes stale 3h after the last refresh)
  unlock <token>                release it, only if the token matches
  status [<ref>...]             read GitHub for every active, needs-human and ready entry, or the named ones, and say what to do
  record <ref> <json>           merge fields into an entry. Sets: ${SET_FIELDS.join(', ')}.
                                Appends: ${LIST_FIELDS.join(', ')}. Times must be ISO 8601.
  candidates <ref>              rank people who recently approved in that repository, for an approval request
  clone-for <ref> [--root dir]  find a local clone of the repository in dir (default: cwd) or two levels below it

State directory: ${stateDir()}`

const ms = (t) => Date.parse(t)
const latest = (times) => times.filter((t) => Number.isFinite(ms(t))).sort((a, b) => ms(a) - ms(b)).at(-1) ?? null
const isBot = (login, type) => type === 'Bot' || BOT.test(login ?? '')

export function parseRef(text) {
  const m = String(text).trim().match(/^(?:https:\/\/github\.com\/)?([^/\s]+)\/([^/#\s]+)(?:#|\/pull\/)(\d+)/)
  if (!m) throw new Error(`not a pull request reference: ${text}`)
  return `${m[1]}/${m[2]}#${m[3]}`
}

// What the nurturer still owes an answer. A thread is owed when someone else has the last word,
// keyed by that last comment so a later reply opens it again. A reviewer's standing change request
// counts even when it predates the takeover, and until the first iteration marks the entry preTriaged,
// so do other people's earlier review bodies and comments. Approvals are never owed an answer.
export function pendingFeedback(pr, entry, me) {
  const handled = new Set(entry.handled ?? [])
  const added = ms(entry.addedAt)
  const standing = new Set(pr.latestReviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.id))
  const items = []
  for (const t of pr.threads) {
    const last = t.comments.at(-1)
    if (t.isResolved || !last || last.author === me) continue
    const id = `${t.id}@${last.databaseId}`
    if (handled.has(id)) continue
    const mineIdx = t.comments.map((c) => c.author).lastIndexOf(me)
    items.push({
      kind: 'thread', id, threadId: t.id, replyTo: t.rootId, path: t.path, line: t.line ?? t.originalLine,
      author: last.author, bot: isBot(last.author, last.authorType), fromPrAuthor: last.author === pr.author,
      comments: t.comments.slice(mineIdx + 1).map((c) => ({ author: c.author, body: c.body })),
    })
  }
  for (const r of pr.reviews) {
    if (r.author === me || r.state === 'APPROVED' || !r.body.trim() || handled.has(r.id)) continue
    if (ms(r.submittedAt) < added && !standing.has(r.id) && (entry.preTriaged || isBot(r.author, r.authorType))) continue
    items.push({ kind: 'review', id: r.id, author: r.author, bot: isBot(r.author, r.authorType), fromPrAuthor: r.author === pr.author, state: r.state, body: r.body })
  }
  for (const c of pr.comments) {
    if (c.author === me || handled.has(c.id)) continue
    if (ms(c.createdAt) < added && (entry.preTriaged || isBot(c.author, c.authorType))) continue
    items.push({ kind: 'comment', id: c.id, author: c.author, bot: isBot(c.author, c.authorType), fromPrAuthor: c.author === pr.author, body: c.body })
  }
  return items
}

export function assess(pr, entry, { me, now }) {
  if (pr.state === 'MERGED') return { phase: 'merged' }
  if (pr.state === 'CLOSED') return { phase: 'closed' }
  const feedback = pendingFeedback(pr, entry, me)
  const human = feedback.filter((f) => !f.bot)
  const others = pr.latestReviews.filter((r) => r.author !== me)
  const reviewers = Object.fromEntries(others.map((r) => [r.author, r.state]))
  const myReview = pr.latestReviews.find((r) => r.author === me)?.state ?? null
  const approvedBy = others.filter((r) => r.state === 'APPROVED').map((r) => r.author)
  if (myReview === 'APPROVED' && !entry.lastPushedOid) approvedBy.push(me)
  const changesBy = others.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.author)
  const approved = approvedBy.length > 0 && changesBy.length === 0 && pr.reviewDecision !== 'REVIEW_REQUIRED' && pr.reviewDecision !== 'CHANGES_REQUESTED'
  const authorActive = pr.author !== me && Boolean(pr.authorActiveAt) && ms(now) - ms(pr.authorActiveAt) < 3_600_000
  const checks = { draft: pr.isDraft, approvedBy, changesBy, myReview, mergeable: pr.mergeable, mergeState: pr.mergeStateStatus, ci: pr.ci }
  const ready = !pr.isDraft && approved && pr.mergeable === 'MERGEABLE' && ['CLEAN', 'HAS_HOOKS'].includes(pr.mergeStateStatus)
    && pr.ci === 'SUCCESS' && human.length === 0
  const base = { checks, reviewers, feedback, canPush: pr.canPush, authorActiveAt: pr.authorActiveAt ?? null, authorActive }
  if (ready) return { phase: 'ready', ...base }
  if (pr.isDraft) return { phase: 'draft', ...base }

  const since = latest([pr.readyForReviewAt, entry.addedAt, entry.awaitingSince])
  const waited = since ? (ms(now) - ms(since)) / 3_600_000 : 0
  const overdue = waited >= ESCALATE_AFTER_HOURS
  const escalations = (entry.escalations ?? []).filter((e) => !entry.escalationsResetAt || ms(e.at) >= ms(entry.escalationsResetAt))
  const failing = ['FAILURE', 'ERROR'].includes(pr.ci)
  const todo = []
  const reruns = (entry.ciReruns ?? []).filter((r) => !entry.ciRerunsResetAt || ms(r.at) >= ms(entry.ciRerunsResetAt))
  const out = { reRequest: [], blockedBy: null, rerunUsed: failing && reruns.some((r) => r.headOid === pr.headOid) }
  if (myReview === 'CHANGES_REQUESTED') todo.push('dismiss-own-review')
  if (pr.mergeable === 'CONFLICTING') todo.push('resolve-conflicts')
  else if (pr.mergeStateStatus === 'BEHIND') todo.push('update-branch')
  if (feedback.length) todo.push('answer-feedback')
  if (failing) todo.push('fix-ci')
  if (!todo.length) {
    const notAsked = changesBy.filter((l) => !pr.requested.includes(l))
    if (notAsked.length) { todo.push('re-request'); out.reRequest = notAsked }
    else if (changesBy.length) { if (overdue) { todo.push('needs-human'); out.blockedBy = `change request from ${changesBy.join(', ')} unanswered for ${ESCALATE_AFTER_HOURS}h` } }
    else if (!approved) {
      if (overdue && escalations.length < MAX_ESCALATIONS) todo.push('request-approval')
      else if (overdue) { todo.push('needs-human'); out.blockedBy = `no approval after ${MAX_ESCALATIONS} extra approval requests` }
    } else if (pr.ci !== 'PENDING' && pr.mergeStateStatus !== 'UNKNOWN') {
      const reAsk = approvedBy.filter((l) => l !== me && !pr.requested.includes(l))
      if (pr.mergeStateStatus === 'BLOCKED' && entry.lastPushedOid && entry.nudgedHead !== pr.headOid && reAsk.length) { todo.push('re-request'); out.reRequest = reAsk }
      else if (overdue || pr.mergeStateStatus !== 'BLOCKED' || !entry.lastPushedOid) {
        todo.push('needs-human'); out.blockedBy = `approved, but merge state is ${pr.mergeStateStatus} and checks are ${pr.ci ?? 'missing'}`
      }
    }
  }
  const awaiting = { since, hours: Math.round(waited * 10) / 10, escalations: escalations.length }
  return { phase: 'in-review', todo, ...out, awaiting, ...base }
}

export function rankCandidates(mergedPrs, { me, exclude }) {
  const skip = new Set([me, ...exclude])
  const counts = new Map()
  for (const p of mergedPrs) {
    for (const r of p.approvers) if (!skip.has(r) && !isBot(r) && r !== p.author) counts.set(r, (counts.get(r) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([login, approvals]) => ({ login, approvals }))
}

const isoOrThrow = (k, v) => {
  if (!Number.isFinite(ms(v))) throw new Error(`record: ${k} must be an ISO 8601 time, got ${v}`)
  return new Date(v).toISOString()
}

export function mergeRecord(entry, patch) {
  const next = { ...entry }
  for (const [k, v] of Object.entries(patch)) {
    if (LIST_FIELDS.includes(k)) {
      if (!Array.isArray(v)) throw new Error(`record: ${k} must be a list`)
      const items = k === 'escalations' ? v.map((e) => ({ ...e, at: isoOrThrow('escalations[].at', e.at) })) : v
      next[k] = k === 'handled' || k === 'declined' ? [...new Set([...(entry[k] ?? []), ...items])] : [...(entry[k] ?? []), ...items]
    } else if (SET_FIELDS.includes(k)) next[k] = TIME_FIELDS.includes(k) && v != null ? isoOrThrow(k, v) : v
    else throw new Error(`record: unknown field ${k}`)
  }
  return next
}

export function reactivated(entry, now) {
  return { ...entry, status: 'active', note: null, awaitingSince: now, escalationsResetAt: now, ciRerunsResetAt: now }
}

export function originMatches(url, owner, name) {
  const m = String(url).trim().match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/i)
  return Boolean(m) && m[1].toLowerCase() === owner.toLowerCase() && m[2].toLowerCase() === name.toLowerCase()
}

export function findClone(root, owner, name, originOf) {
  const dirs = [root]
  const children = (d) => {
    try { return readdirSync(d).filter((n) => !n.startsWith('.') && n !== 'node_modules').map((n) => join(d, n)).filter((p) => statSync(p).isDirectory()) } catch { return [] }
  }
  for (const c of children(root)) { dirs.push(c); dirs.push(...children(c)) }
  for (const d of dirs) if (existsSync(join(d, '.git')) && originMatches(originOf(d), owner, name)) return resolve(d)
  return null
}

const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){viewerPermission pullRequest(number:$number){
  number title url state createdAt isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision maintainerCanModify
  author{login __typename} headRepository{nameWithOwner}
  latestOpinionatedReviews(first:50){nodes{databaseId author{login} state}}
  reviews(last:100){nodes{databaseId author{login __typename} state body submittedAt}}
  comments(last:100){nodes{databaseId author{login __typename} body createdAt}}
  reviewThreads(last:100){nodes{id isResolved path line originalLine root:comments(first:1){nodes{databaseId}} comments(last:50){nodes{databaseId author{login __typename} body createdAt}}}}
  reviewRequests(first:50){nodes{requestedReviewer{... on User{login} ... on Team{slug}}}}
  commits(last:1){nodes{commit{committedDate author{user{login}} statusCheckRollup{state}}}}
  timelineItems(last:20,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}
}}}`

const MERGED_QUERY = `query($q:String!){search(query:$q,type:ISSUE,first:50){nodes{... on PullRequest{author{login} latestOpinionatedReviews(first:20){nodes{author{login} state}}}}}}`

export function normalize(raw) {
  const login = (a) => a?.login ?? 'ghost'
  const p = raw.repository.pullRequest
  const [owner, name] = p.url.split('/').slice(3, 5)
  const sameRepo = p.headRepository?.nameWithOwner === `${owner}/${name}`
  const author = login(p.author)
  const head = p.commits.nodes[0]?.commit
  const authorTimes = [
    ...p.comments.nodes.filter((c) => login(c.author) === author).map((c) => c.createdAt),
    ...p.reviews.nodes.filter((r) => login(r.author) === author).map((r) => r.submittedAt),
    ...p.reviewThreads.nodes.flatMap((t) => t.comments.nodes.filter((c) => login(c.author) === author).map((c) => c.createdAt)),
    ...(head?.author?.user?.login === author ? [head.committedDate] : []),
  ]
  return {
    me: raw.viewer.login, repo: `${owner}/${name}`, number: p.number, title: p.title, url: p.url, state: p.state,
    isDraft: p.isDraft, headRefName: p.headRefName, headOid: p.headRefOid, baseRefName: p.baseRefName,
    mergeable: p.mergeable, mergeStateStatus: p.mergeStateStatus, reviewDecision: p.reviewDecision,
    author, authorIsBot: isBot(author, p.author?.__typename), authorActiveAt: latest(authorTimes), fork: !sameRepo,
    canPush: sameRepo ? ['WRITE', 'MAINTAIN', 'ADMIN'].includes(raw.repository.viewerPermission) : Boolean(p.maintainerCanModify),
    ci: head?.statusCheckRollup?.state ?? null,
    readyForReviewAt: p.timelineItems.nodes.at(-1)?.createdAt ?? p.createdAt,
    latestReviews: p.latestOpinionatedReviews.nodes.map((r) => ({ id: `review-${r.databaseId}`, author: login(r.author), state: r.state })),
    requested: p.reviewRequests.nodes.map((n) => n.requestedReviewer?.login ?? `team:${n.requestedReviewer?.slug}`),
    reviews: p.reviews.nodes.map((r) => ({ id: `review-${r.databaseId}`, author: login(r.author), authorType: r.author?.__typename, state: r.state, body: r.body ?? '', submittedAt: r.submittedAt ?? '' })),
    comments: p.comments.nodes.map((c) => ({ id: `comment-${c.databaseId}`, author: login(c.author), authorType: c.author?.__typename, body: c.body, createdAt: c.createdAt })),
    threads: p.reviewThreads.nodes.map((t) => ({
      id: t.id, isResolved: t.isResolved, path: t.path, line: t.line, originalLine: t.originalLine, rootId: t.root.nodes[0]?.databaseId ?? null,
      comments: t.comments.nodes.map((c) => ({ databaseId: c.databaseId, author: login(c.author), authorType: c.author?.__typename, body: c.body, createdAt: c.createdAt })),
    })),
  }
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function graphql(query, vars) {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`)
  return JSON.parse(gh(args)).data
}

function fetchPr(ref) {
  const [, owner, name, number] = ref.match(/^([^/]+)\/([^#]+)#(\d+)$/)
  return normalize(graphql(PR_QUERY, { owner, name, number: Number(number) }))
}

const listPath = () => join(stateDir(), 'watchlist.json')
const listLockPath = () => join(stateDir(), 'watchlist.lock')
const lockPath = () => join(stateDir(), 'lock')
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const sleep = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n)

function load() {
  return readJson(listPath()) ?? { prs: {} }
}

// Every read-modify-write of the watch-list holds this short lock, so parallel writers never lose updates.
function withList(fn) {
  mkdirSync(stateDir(), { recursive: true })
  for (let i = 0; ; i++) {
    try { writeFileSync(listLockPath(), '', { flag: 'wx' }); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let age = 0
      try { age = Date.now() - statSync(listLockPath()).mtimeMs } catch (err) { if (err.code === 'ENOENT') continue; throw err }
      if (age > LIST_LOCK_STALE_MS) rmSync(listLockPath(), { force: true })
      else if (i > 400) throw new Error('watch-list is busy')
      else sleep(25)
    }
  }
  try {
    const list = load()
    const result = fn(list)
    writeAtomic(listPath(), `${JSON.stringify(list, null, 2)}\n`)
    return result
  } finally { rmSync(listLockPath(), { force: true }) }
}

export function acquireLock(now = Date.now()) {
  mkdirSync(stateDir(), { recursive: true })
  const mine = { token: randomUUID(), at: new Date(now).toISOString() }
  try { writeFileSync(lockPath(), JSON.stringify(mine), { flag: 'wx' }); return { ok: true, ...mine } } catch (e) { if (e.code !== 'EEXIST') throw e }
  const held = readJson(lockPath())
  if (held === null || now - ms(held.at) < LOCK_STALE_MS) return { ok: false, held }
  // Taking over a stale lock needs its own exclusive marker, and the lock must still be the stale one we read.
  const takeover = `${lockPath()}.takeover`
  try { writeFileSync(takeover, '', { flag: 'wx' }) } catch (e) {
    if (e.code !== 'EEXIST') throw e
    try { if (Date.now() - statSync(takeover).mtimeMs > LIST_LOCK_STALE_MS) rmSync(takeover, { force: true }) } catch { /* gone already */ }
    return { ok: false, held }
  }
  try {
    const again = readJson(lockPath())
    if (again && (again.token !== held.token || now - ms(again.at) < LOCK_STALE_MS)) return { ok: false, held: again }
    rmSync(lockPath(), { force: true })
    writeFileSync(lockPath(), JSON.stringify(mine), { flag: 'wx' })
    return { ok: true, ...mine }
  } catch (e) {
    if (e.code === 'EEXIST') return { ok: false, held: readJson(lockPath()) }
    throw e
  } finally { rmSync(takeover, { force: true }) }
}

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const print = (v) => console.log(JSON.stringify(v, null, 2))
  const known = (list, text) => {
    const ref = parseRef(text)
    if (!list.prs[ref]) throw new Error(`${ref} is not on the watch-list`)
    return ref
  }
  const now = new Date().toISOString()
  switch (cmd) {
    case 'add': {
      const ref = parseRef(rest[0] ?? '')
      const pr = fetchPr(ref)
      if (pr.state !== 'OPEN') throw new Error(`${ref} is ${pr.state.toLowerCase()}, not open`)
      const added = withList((list) => {
        if (list.prs[ref]) return false
        list.prs[ref] = { addedAt: now, status: 'active', handled: [], escalations: [], ciReruns: [], declined: [], polishRounds: 0 }
        return true
      })
      const myReview = pr.latestReviews.find((r) => r.author === pr.me)
      return print({ ref, added, status: load().prs[ref].status, author: pr.author, authorIsBot: pr.authorIsBot, takeover: pr.author !== pr.me, draft: pr.isDraft, canPush: pr.canPush, myReview: myReview ? { id: myReview.id, state: myReview.state } : null })
    }
    case 'reactivate': return print(withList((list) => { const ref = known(list, rest[0] ?? ''); list.prs[ref] = reactivated(list.prs[ref], now); return { ref, entry: list.prs[ref] } }))
    case 'remove': return print(withList((list) => { const ref = known(list, rest[0] ?? ''); const { clone, worktree } = list.prs[ref]; delete list.prs[ref]; return { ref, removed: true, clone: clone ?? null, worktree: worktree ?? null, branch: `nurture-${ref.split('#')[1]}` } }))
    case 'list': return print({ stateDir: stateDir(), prs: load().prs })
    case 'where': return console.log(stateDir())
    case 'lock': {
      if (rest[0] === '--refresh') {
        const held = readJson(lockPath())
        if (held?.token !== rest[1]) { print({ ok: false, held }); process.exit(3) }
        writeAtomic(lockPath(), JSON.stringify({ token: rest[1], at: now }))
        return print({ ok: true, token: rest[1], at: now })
      }
      const r = acquireLock()
      print(r)
      return process.exit(r.ok ? 0 : 3)
    }
    case 'unlock': {
      const held = readJson(lockPath())
      if (held && held.token !== rest[0]) { print({ unlocked: false, held }); process.exit(3) }
      rmSync(lockPath(), { force: true })
      return print({ unlocked: true })
    }
    case 'record': {
      const patch = JSON.parse(rest[1] ?? '{}')
      return print(withList((list) => { const ref = known(list, rest[0] ?? ''); list.prs[ref] = mergeRecord(list.prs[ref], patch); return { ref, entry: list.prs[ref] } }))
    }
    case 'status': {
      const list = load()
      const refs = rest.length ? rest.map((r) => known(list, r)) : Object.keys(list.prs).filter((r) => ['active', 'needs-human', 'ready'].includes(list.prs[r].status))
      return print(refs.map((ref) => {
        const entry = list.prs[ref]
        let pr
        try { pr = fetchPr(ref) } catch (e) { return { ref, status: entry.status, error: String(e.message).split('\n')[0] } }
        const { me, title, url, author, isDraft, headRefName, headOid, baseRefName, fork, requested } = pr
        const a = assess(pr, entry, { me, now })
        return { ref, title, url, author, me, takeover: author !== me, isDraft, headRefName, headOid, baseRefName, fork, requested, status: entry.status, watchOnly: entry.status !== 'active', entry, ...a }
      }))
    }
    case 'candidates': {
      const ref = parseRef(rest[0] ?? '')
      const pr = fetchPr(ref)
      const merged = graphql(MERGED_QUERY, { q: `repo:${pr.repo} is:pr is:merged sort:updated-desc` }).search.nodes.map((n) => ({
        author: n.author?.login, approvers: n.latestOpinionatedReviews.nodes.filter((r) => r.state === 'APPROVED').map((r) => r.author?.login).filter(Boolean),
      }))
      const exclude = [pr.author, ...pr.requested, ...pr.latestReviews.map((r) => r.author), ...(load().prs[ref]?.escalations ?? []).map((e) => e.login)]
      return print(rankCandidates(merged, { me: pr.me, exclude }).slice(0, 5))
    }
    case 'clone-for': {
      const [, owner, name] = parseRef(rest[0] ?? '').match(/^([^/]+)\/([^#]+)#/)
      const root = rest[1] === '--root' ? rest[2] : process.cwd()
      const originOf = (d) => { try { return execFileSync('git', ['-C', d, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return '' } }
      const n = parseRef(rest[0]).split('#')[1]
      return print({ clone: findClone(resolve(root), owner, name, originOf), fallback: join(stateDir(), 'repos', owner, name), worktree: join(stateDir(), 'worktrees', owner, name, n), branch: `nurture-${n}` })
    }
    default:
      console.log(USAGE())
      process.exit(cmd === '-h' || cmd === '--help' ? 0 : 64)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main() } catch (e) { console.error(e.message); process.exit(1) }
}
