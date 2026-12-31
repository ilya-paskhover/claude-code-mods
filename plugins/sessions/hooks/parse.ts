import type { SessionRow } from '../types'

// A busy session whose file has not changed for this long may have died
// without cleaning up; it is drawn dimmed with a question mark.
export const STALE_MS = 30 * 60_000

export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

// Claude Code's own session file, not part of the mod API: read defensively.
export const parseSession = (text: string): SessionRow | undefined => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const o = raw as Record<string, unknown>

  const id = str(o.sessionId)
  const pid = num(o.pid)
  if (id === undefined || pid === undefined) return undefined
  const cwd = str(o.cwd) ?? ''
  return {
    id,
    pid,
    cwd,
    name: str(o.name) ?? (cwd !== '' ? folderName(cwd) : id.slice(0, 8)),
    status: str(o.status) ?? 'unknown',
    updatedAt: num(o.updatedAt) ?? num(o.statusUpdatedAt) ?? num(o.startedAt) ?? 0,
    hostSessionId: str(o.hostSessionId),
  }
}

// status_bucket, SESSION_STATUS_BUCKET_WORKING and so on, in look's words.
const BUCKETS: Record<string, string> = {
  working: 'busy',
  blocked: 'blocked',
  review_ready: 'idle',
  completed: 'idle',
  failed: 'failed',
}

// needs_action sits in external_metadata.post_turn_summary; the top-level
// post_turn_summary has been seen without it.
const needsAction = (holder: unknown) => {
  const summary = (holder as { post_turn_summary?: unknown } | null | undefined)?.post_turn_summary
  return str((summary as { needs_action?: unknown } | null | undefined)?.needs_action)
}

const cloudRow = (item: unknown): SessionRow | undefined => {
  if (typeof item !== 'object' || item === null) return undefined
  const o = item as Record<string, unknown>
  const id = str(o.id)
  if (id === undefined) return undefined
  const bucket = str(o.status_bucket)?.replace(/^SESSION_STATUS_BUCKET_/, '').toLowerCase() ?? 'unknown'
  return {
    id,
    cwd: '',
    name: str(o.title) ?? id,
    status: BUCKETS[bucket] ?? bucket,
    updatedAt: num(Date.parse(str(o.updated_at) ?? '')) ?? 0,
    url: `https://claude.ai/code/${encodeURIComponent(id)}`,
    needs: needsAction(o.external_metadata) ?? needsAction(o),
  }
}

// The claude-code-remote server's list_sessions result, not part of the mod
// API: read defensively. Its JSON can come wrapped in an untrusted-data
// envelope, so only the span from the first { to the last } is parsed.
export const parseCloudSessions = (text: string): SessionRow[] | undefined => {
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  } catch {
    return undefined
  }
  const o = raw as { ccr?: { data?: unknown }; data?: unknown } | null
  const list = o?.ccr?.data ?? o?.data
  if (!Array.isArray(list)) return undefined
  return list.map(cloudRow).filter((row): row is SessionRow => row !== undefined)
}

// CLAUDE_CODE_REMOTE_SESSION_ID reads cse_<id> where list_sessions says
// session_<id>.
export const cloudSessionId = (remoteId: string) => `session_${remoteId.replace(/^[a-z]+_/, '')}`

// The desktop app opens a session it started from this link: the one its own
// session tools hand out to open a session from outside the app. Not public API.
export const switchLink = (row: SessionRow) =>
  row.hostSessionId === undefined ? undefined : `claude://claude.ai/epitaxy/${encodeURIComponent(row.hostSessionId)}`

// A session no longer running: 'ended' when it exited, 'closed' when the
// desktop app started it, so the app can reopen it (quitting the app stops
// every session it runs, and their files go just as when one exits).
export const isGone = (row: Pick<SessionRow, 'status'>) => row.status === 'ended' || row.status === 'closed'
const goneStatus = (row: SessionRow) => (row.hostSessionId === undefined ? 'ended' : 'closed')

// What a row and every session under it add up to, so a family sorts as one:
// live when any of them is, working when any of them is, and as recent as its
// newest. A parent link that loops back is followed once.
const families = (rows: readonly SessionRow[]) => {
  const byId = new Map(rows.map(row => [row.id, row]))
  const children = new Map<string, SessionRow[]>()
  for (const row of rows) {
    if (typeof row.parent === 'string' && row.parent !== row.id && byId.has(row.parent)) {
      children.set(row.parent, [...(children.get(row.parent) ?? []), row])
    }
  }
  const family = new Map<string, { isGone: boolean; isBusy: boolean; updatedAt: number }>()
  for (const top of rows) {
    const sum = { isGone: true, isBusy: false, updatedAt: 0 }
    const seen = new Set<string>()
    const walk = (row: SessionRow) => {
      if (seen.has(row.id)) return
      seen.add(row.id)
      sum.isGone &&= isGone(row)
      sum.isBusy ||= row.status === 'busy'
      sum.updatedAt = Math.max(sum.updatedAt, row.updatedAt)
      for (const child of children.get(row.id) ?? []) walk(child)
    }
    walk(top)
    family.set(top.id, sum)
  }
  return family
}

// Working sessions first, then the most recently active, gone ones last; one
// row per session. A row sorts by its whole family, itself and every session
// under it, so a parent with a working child rises with it, and among
// siblings the branch holding the working session comes first. Ties go by
// the row's own status and time.
export const sortRows = (rows: readonly SessionRow[]): SessionRow[] => {
  const newest = new Map<string, SessionRow>()
  for (const row of rows) {
    const seen = newest.get(row.id)
    if (seen === undefined || row.updatedAt > seen.updatedAt) newest.set(row.id, row)
  }
  const unique = [...newest.values()]
  const family = families(unique)
  const key = (row: SessionRow) => family.get(row.id)!
  return unique.sort((a, b) => {
    const [fa, fb] = [key(a), key(b)]
    const ended = Number(fa.isGone) - Number(fb.isGone)
    if (ended !== 0) return ended
    const busy = Number(fb.isBusy) - Number(fa.isBusy)
    if (busy !== 0) return busy
    if (fb.updatedAt !== fa.updatedAt) return fb.updatedAt - fa.updatedAt
    const ownEnded = Number(isGone(a)) - Number(isGone(b))
    if (ownEnded !== 0) return ownEnded
    const ownBusy = Number(b.status === 'busy') - Number(a.status === 'busy')
    return ownBusy !== 0 ? ownBusy : b.updatedAt - a.updatedAt
  })
}

// The desktop app's own file for a session it started, not part of the mod API:
// read defensively, and only these two fields.
export const parseDesktopSession = (text: string) => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const o = raw as { model?: unknown; spawnedFrom?: { sessionId?: unknown } | null }
  return { model: str(o.model), parentHost: str(o.spawnedFrom?.sessionId) }
}

// Claude Code's transcript folder for a working directory.
export const projectFolder = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-')

// The model of the latest main-thread reply. Whole lines are parsed since a
// tool result can quote a "model" of its own.
export const transcriptModel = (text: string) => {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (!line.includes('"assistant"')) continue
    try {
      const o = JSON.parse(line) as { isSidechain?: unknown; message?: { role?: unknown; model?: unknown } }
      const model = str(o.message?.model)
      if (o.isSidechain !== true && o.message?.role === 'assistant' && model !== undefined && model !== '<synthetic>') return model
    } catch {
      // A line still being written.
    }
  }
  return undefined
}

// When the person last wrote, from a stretch of transcript. A prompt counts by
// its own fields, never its text: origin says who sent it, so a parent session's
// message, a task notification or a schedule doesn't count, and textNotTyped
// marks one that came from elsewhere under the person's name. A prompt sent
// while Claude was working is stored as a queued_command attachment. Neither
// format is mod API: read defensively.
export const lastWritten = (text: string) => {
  let newest: number | undefined
  for (const line of text.split('\n')) {
    if (!line.includes('"human"')) continue
    let o: Record<string, unknown> | null
    try {
      o = JSON.parse(line) as Record<string, unknown> | null
    } catch {
      // A line cut by the read's edge, or still being written.
      continue
    }
    if (typeof o !== 'object' || o === null || o.isSidechain === true) continue
    const attachment = o.attachment as Record<string, unknown> | null | undefined
    const isQueued = o.type === 'attachment' && attachment?.type === 'queued_command'
    if (o.type !== 'user' && !isQueued) continue
    const prompt = isQueued ? { ...o, ...attachment } : o
    if ((prompt.origin as { kind?: unknown } | null | undefined)?.kind !== 'human') continue
    if (prompt.isMeta === true || prompt.textNotTyped === true) continue
    const at = num(Date.parse(str(o.timestamp) ?? ''))
    if (at !== undefined && (newest === undefined || at > newest)) newest = at
  }
  return newest
}

// The recently used order: the session the person last wrote in first, whatever
// any session is doing. Ones they never wrote in follow, latest activity first.
export const recentRows = (rows: readonly SessionRow[]) =>
  [...rows].sort((a, b) => {
    if (a.usedAt !== undefined && b.usedAt !== undefined) return b.usedAt - a.usedAt
    if (a.usedAt === undefined && b.usedAt === undefined) return b.updatedAt - a.updatedAt
    return a.usedAt === undefined ? 1 : -1
  })

// One "pid ppid" per line, as the commands in register.tsx print the process table.
export const parseProcessTable = (text: string) => {
  const table = new Map<number, number>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (match !== null) table.set(Number(match[1]), Number(match[2]))
  }
  return table
}

// The nearest ancestor that is a session: a child usually runs under shells.
export const sessionAncestor = (pid: number, table: ReadonlyMap<number, number>, sessionPids: ReadonlySet<number>) => {
  const seen = new Set([pid])
  for (let at = table.get(pid); at !== undefined && !seen.has(at); at = table.get(at)) {
    if (sessionPids.has(at)) return at
    seen.add(at)
  }
  return undefined
}

// Keeps the given order among siblings. A session whose parent is gone is a
// top-level row.
export const nestRows = (rows: readonly SessionRow[]) => {
  const ids = new Set(rows.map(row => row.id))
  const hasParent = (row: SessionRow): row is SessionRow & { parent: string } => typeof row.parent === 'string' && ids.has(row.parent)
  const children = new Map<string, SessionRow[]>()
  for (const row of rows) {
    if (hasParent(row)) children.set(row.parent, [...(children.get(row.parent) ?? []), row])
  }
  const nested: { row: SessionRow; depth: number }[] = []
  const placed = new Set<string>()
  const place = (row: SessionRow, depth: number) => {
    if (placed.has(row.id)) return
    placed.add(row.id)
    nested.push({ row, depth })
    for (const child of children.get(row.id) ?? []) place(child, depth + 1)
  }
  for (const row of rows) if (!hasParent(row)) place(row, 0)
  // Desktop and process-table links that disagree can close a loop with no
  // top: those rows must still show.
  for (const row of rows) place(row, 0)
  return nested
}

// How long a session stays listed after it was last seen.
export const HISTORY_MS = 3 * 24 * 60 * 60_000

// What the store keeps between sessions: every session seen in the last
// HISTORY_MS, as last seen.
export type History = Record<string, SessionRow & { seenAt: number }>

// The store's value, not trusted to be the shape this version wrote.
export const readHistory = (raw: unknown): History => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const kept: History = {}
  for (const [id, row] of Object.entries(raw as Record<string, unknown>)) {
    const o = row as Partial<SessionRow & { seenAt: number }> | null
    if (typeof o !== 'object' || o === null || o.id !== id || typeof o.name !== 'string') continue
    if (typeof o.seenAt !== 'number' || typeof o.updatedAt !== 'number' || typeof o.status !== 'string') continue
    const used = { usedAt: num(o.usedAt), usedTo: num(o.usedTo) }
    const seen = { ...(o as SessionRow & { seenAt: number }), ...used, cwd: typeof o.cwd === 'string' ? o.cwd : '' }
    // An earlier version stored every gone session as ended.
    kept[id] = isGone(seen) ? { ...seen, status: goneStatus(seen) } : seen
  }
  return kept
}

// What becomes of a session in the history but missing from this listing:
// 'ended' (a local session's file goes when it exits), 'keep' its last status
// (its file was unreadable this time, or it only left a cloud page), or 'drop'.
export type Missing = 'ended' | 'keep' | 'drop'

// found is every session listed now. Sessions not seen for HISTORY_MS go.
export const mergeHistory = (kept: History, found: readonly SessionRow[], at: number, missing: (row: SessionRow) => Missing) => {
  const history: History = {}
  const listed = new Set(found.map(row => row.id))
  for (const [id, row] of Object.entries(kept)) {
    if (at - row.seenAt > HISTORY_MS || listed.has(id)) continue
    if (isGone(row)) {
      history[id] = row
      continue
    }
    const fate = missing(row)
    if (fate === 'drop') continue
    const { pid: _pid, ...rest } = row
    history[id] = fate === 'keep' ? row : { ...rest, status: goneStatus(row), endedAt: at }
  }
  // A link or model learned earlier stays when this listing could not learn it
  // again: after a restart, a parent that has since exited is no process.
  for (const row of found) {
    const was = kept[row.id]
    // parent undefined: not looked up yet; null: looked up, none. The same
    // process seen before keeps its stored link while no lookup finds one: it
    // has outlived the session that started it. A new process under that id
    // (a resumed session; ended rows keep no pid) goes by its own lookup.
    const isSameProcess = was?.pid !== undefined && was.pid === row.pid
    const parent = row.parent == null && isSameProcess ? (was.parent ?? row.parent) : row.parent
    const used = { usedAt: row.usedAt ?? was?.usedAt, usedTo: row.usedTo ?? was?.usedTo }
    history[row.id] = { ...row, ...used, parent, model: row.model ?? was?.model, seenAt: at }
  }
  const rows = Object.values(history).map(({ seenAt: _seenAt, ...row }) => row as SessionRow)
  return { history, rows }
}

// The history without its ended sessions: what Clear ended keeps. Closed ones
// stay, since the desktop app can still reopen them.
export const dropEnded = <T extends Pick<SessionRow, 'status'>>(history: Readonly<Record<string, T>>) =>
  Object.fromEntries(Object.entries(history).filter(([, row]) => row.status !== 'ended'))

// nestRows' order with each row's count of sessions under it, leaving out the
// rows under a folded one. folded holds what the person chose; a row they
// haven't toggled starts folded when it and every session under it has ended,
// so a live session is never hidden by default.
export const foldRows = (nested: readonly { row: SessionRow; depth: number }[], folded: Readonly<Record<string, boolean>>) => {
  const shown: { row: SessionRow; depth: number; under: number; isFolded: boolean }[] = []
  let hideBelow: number | undefined
  nested.forEach(({ row, depth }, i) => {
    if (hideBelow !== undefined && depth > hideBelow) return
    hideBelow = undefined
    let under = 0
    while (i + under + 1 < nested.length && nested[i + under + 1]!.depth > depth) under++
    const isAllEnded = isGone(row) && nested.slice(i + 1, i + 1 + under).every(n => isGone(n.row))
    const isFolded = under > 0 && (folded[row.id] ?? isAllEnded)
    if (isFolded) hideBelow = depth
    shown.push({ row, depth, under, isFolded })
  })
  return shown
}

export const ago = (ms: number) => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

export const agoText = (ms: number) => (ago(ms) === 'now' ? 'just now' : `${ago(ms)} ago`)

export type Look = { dot: string; label: string; color?: string; isDim: boolean }

export const look = (row: SessionRow, now: number): Look => {
  if (row.status === 'busy') {
    const isStale = now - row.updatedAt > STALE_MS
    return { dot: '●', label: isStale ? 'working?' : 'working', color: 'warning', isDim: isStale }
  }
  if (row.status === 'idle') return { dot: '○', label: 'idle', color: 'success', isDim: false }
  if (row.status === 'blocked') return { dot: '◐', label: 'needs input', color: 'warning', isDim: false }
  if (row.status === 'ended') return { dot: '·', label: 'ended', isDim: true }
  if (row.status === 'closed') return { dot: '·', label: 'closed', isDim: true }
  if (row.status === 'failed') return { dot: '✗', label: 'failed', color: 'error', isDim: false }
  return { dot: '·', label: row.status, isDim: true }
}

// The pane header: one count per status, drawn with the same dot and color as
// its rows, so each color means one thing. Closed and ended go last.
export const legend = (rows: readonly SessionRow[], now: number): (Look & { count: number })[] => {
  const order = ['busy', 'blocked', 'idle', 'failed']
  const statuses = [...new Set(rows.map(row => row.status))].sort((a, b) => {
    const rank = (s: string) =>
      s === 'ended' ? order.length + 2 : s === 'closed' ? order.length + 1 : order.includes(s) ? order.indexOf(s) : order.length
    return rank(a) - rank(b)
  })
  return statuses.map(status => ({
    // updatedAt now: a stale working row still counts as working.
    ...look({ ...rows.find(row => row.status === status)!, updatedAt: now }, now),
    count: rows.filter(row => row.status === status).length,
  }))
}
