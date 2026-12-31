import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  ago,
  cloudSessionId,
  dropEnded,
  foldRows,
  HISTORY_MS,
  lastWritten,
  legend,
  look,
  mergeHistory,
  nestRows,
  parseCloudSessions,
  parseDesktopSession,
  parseProcessTable,
  parseSession,
  projectFolder,
  readHistory,
  recentRows,
  sessionAncestor,
  sortRows,
  STALE_MS,
  transcriptModel,
} from './parse'

const SURFACES = ['terminal', 'desktop'] as const
const PANE = { component: 'Pane', requestId: 'sessions', props: {} as never } as const
// The engine hands fs hooks the path with the platform's separators. Off Windows,
// C:/ is not absolute, so the engine prefixes the mod folder; drop that prefix.
const DIR = 'C:/Users/dev/.claude/sessions'
const slashed = (e: unknown) => {
  const path = (e as { path: string }).path.replace(/\\/g, '/')
  // On Windows the macOS test's rooted path gets the current drive, so drop that too.
  // That one goes first: with C: as the current drive, C:/ matches it too.
  const mac = path.indexOf('/Users/dev/Library/')
  const at = mac < 0 ? path.search(/C:\//) : mac
  return at < 0 ? path : path.slice(at)
}
const NOW = Date.UTC(2026, 9, 9, 12, 0)

const file = (pid: number, fields: Record<string, unknown>) =>
  JSON.stringify({ pid, sessionId: `s-${pid}`, cwd: `C:\\work\\p${pid}`, status: 'idle', updatedAt: NOW, ...fields })

// tree: other files by full path; listing a folder gives its files and subfolders.
// A tree file starting with BIG is over $.fs.read's limit: only its tail can be read.
// table: the process table's output, read when asked; THROW makes the read fail.
const BIG = 'BIG\n'
// What the mocked $.ui.open answers; a test that changes it puts it back.
let placed: { isPlaced: true } | { isPlaced: false; reason: string } = { isPlaced: true }
const setup = (
  on: On,
  files: Record<string, string>,
  env: Record<string, string> = {},
  table: string | (() => string) = '',
  tree: Record<string, string> = {},
  store: Record<string, unknown> = {},
) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, store)
  mock.env(on, { USERPROFILE: 'C:\\Users\\dev', ...env })
  const panes: { id: string }[] = []
  const opens: { id: string; focus?: boolean }[] = []
  let lists = 0
  on('fs.list', ($, e) => {
    if (slashed(e) !== DIR) {
      const under = Object.keys(tree).filter(path => path.startsWith(`${slashed(e)}/`))
      if (under.length === 0) throw new Error('ENOENT')
      const names = [...new Set(under.map(path => path.slice(slashed(e).length + 1).split('/')[0]!))]
      return {
        value: names.map(name => {
          const text = tree[`${slashed(e)}/${name}`]
          const size = text === undefined ? 1 : text.startsWith(BIG) ? 5 * 1024 * 1024 : text.length
          return { name, kind: text === undefined ? 'dir' : 'file', size, mtimeMs: 0, isLink: false }
        }),
      } as never
    }
    lists++
    return { value: Object.keys(files).map(name => ({ name, kind: 'file', size: 1, mtimeMs: 0, isLink: false })) } as never
  })
  const reads: string[] = []
  const ranges: { path: string; offset: number; length: number }[] = []
  on('fs.read', ($, e) => {
    reads.push(slashed(e))
    if (tree[slashed(e)]?.startsWith(BIG)) throw new Error('over 4 MiB')
    const { offset, length } = e as { offset?: number; length?: number }
    if (slashed(e) in tree && offset !== undefined && length !== undefined) {
      ranges.push({ path: slashed(e), offset, length })
      return { value: tree[slashed(e)]!.slice(offset, offset + length) } as never
    }
    if (slashed(e) in tree) return { value: tree[slashed(e)] } as never
    const name = slashed(e).slice(DIR.length + 1)
    if (!(name in files)) throw new Error('ENOENT')
    return { value: files[name] } as never
  })
  on('ui.open', ($, e) => {
    const { id, focus } = e as { id: string; focus?: boolean }
    opens.push({ id, focus })
    panes.push({ id })
    return { value: placed } as never
  })
  on('ui.panes', () => ({ value: panes.map(p => ({ ...p, title: 'Sessions', isShown: true, isFocused: false })) }) as never)
  on('session.id', () => ({ value: 's-2' }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('session.start', ($, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  on('session.attach', ($, e) => ({ clientId: (e as { clientId: string }).clientId }) as never)
  const runs: string[][] = []
  let tableReads = 0
  const tableCommands: string[] = []
  on('process.run', ($, e) => {
    const { argv } = e as { argv: string[] }
    if (argv[0] === 'ps' || argv.some(arg => arg.includes('Win32_Process'))) {
      tableReads++
      tableCommands.push(argv[0]!)
      const out = typeof table === 'function' ? table() : table
      if (out === 'THROW') throw new Error('not found')
      return { value: { exitCode: 0, stdout: out, stderr: '' } } as never
    }
    if (argv[0] === 'tail' || argv.some(arg => arg.startsWith('Get-Content'))) {
      const path = argv[0] === 'tail' ? argv.at(-1)! : /'(.*)'/.exec(argv.at(-1)!)![1]!
      return { value: { exitCode: 0, stdout: (tree[path.replace(/\\/g, '/')] ?? '').slice(BIG.length), stderr: '' } } as never
    }
    runs.push([...argv])
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  return { clock, panes, opens, runs, reads, ranges, tableCommands, lists: () => lists, tableReads: () => tableReads }
}

const attach = (surface: 'desktop' | 'mobile') => ({ surface, clientId: `${surface}:default` }) as never

test('parse reads the fields it needs and refuses what it cannot use', () => {
  expect(parseSession(file(7, { name: 'Fix login' }))).toEqual({
    id: 's-7', pid: 7, cwd: 'C:\\work\\p7', name: 'Fix login', status: 'idle', updatedAt: NOW, hostSessionId: undefined,
  })
  expect(parseSession(file(7, {}))!.name).toBe('p7')
  expect(parseSession('{not json')).toBeUndefined()
  expect(parseSession(JSON.stringify({ pid: 1 }))).toBeUndefined()
})

test('sort puts working sessions first, then the most recent, one row per session', () => {
  const a = parseSession(file(1, { updatedAt: NOW - 5_000 }))!
  const b = parseSession(file(2, { updatedAt: NOW - 60_000, status: 'busy' }))!
  const c = parseSession(file(3, { updatedAt: NOW }))!
  const older = { ...c, updatedAt: NOW - 1 }
  expect(sortRows([a, older, b, c]).map(r => r.id)).toEqual(['s-2', 's-3', 's-1'])
})

test('a parent sorts by its family: a working child or grandchild lifts it, and that branch leads its siblings', () => {
  const row = (pid: number, ageMs: number, extra: { status?: string; parent?: number } = {}) => ({
    ...parseSession(file(pid, { updatedAt: NOW - ageMs, status: extra.status ?? 'idle' }))!,
    parent: extra.parent === undefined ? undefined : `s-${extra.parent}`,
  })
  const rows = [
    row(1, 5_000), // idle, recent, alone
    row(2, 29 * 60_000), // idle parent ...
    row(3, 29 * 60_000, { parent: 2 }), // ... idle child ...
    row(4, 60_000, { status: 'busy', parent: 3 }), // ... working grandchild
    row(5, 9 * 3_600_000, { parent: 3 }), // an older idle sibling of 4
    row(6, 3_000, { parent: 3 }), // a newer idle sibling of 4
  ]
  const order = (list: ReturnType<typeof row>[]) => nestRows(sortRows(list)).map(n => n.row.pid)
  expect(order(rows)).toEqual([2, 3, 4, 6, 5, 1])
  // With nothing working, a family is as recent as its newest session.
  const idle = rows.map(r => (r.pid === 4 ? { ...r, status: 'idle' } : r))
  expect(order(idle)).toEqual([2, 3, 6, 4, 5, 1])
  // A gone parent with a live child sorts with the live ones, and a wholly
  // gone family still goes last.
  const gone = [row(7, 0, { status: 'ended' }), row(8, 10_000, { parent: 7 }), row(9, 0, { status: 'ended' }), row(1, 5_000)]
  expect(order(gone)).toEqual([7, 8, 1, 9])
  // A parent loop ends the walk; nesting draws its rows after the rest, the
  // working one on top.
  expect(order([row(10, 0, { parent: 11 }), row(11, 1_000, { status: 'busy', parent: 10 }), row(1, 0)])).toEqual([1, 11, 10])
})

test('ago and look', () => {
  expect([ago(10_000), ago(5 * 60_000), ago(3 * 3_600_000), ago(2 * 86_400_000)]).toEqual(['now', '5m', '3h', '2d'])
  const busy = parseSession(file(1, { status: 'busy' }))!
  expect(look(busy, NOW).label).toBe('working')
  expect(look(busy, NOW + STALE_MS + 1)).toMatchObject({ label: 'working?', isDim: true })
  expect(look({ ...busy, status: 'waiting' }, NOW).label).toBe('waiting')
})

test('the process table links a session to its nearest session ancestor', () => {
  const table = parseProcessTable('  10  1\r\n50 10\n60 50\n70 80\n80 70\nnoise\n')
  const sessions = new Set([10, 60])
  expect(sessionAncestor(60, table, sessions)).toBe(10)
  expect(sessionAncestor(10, table, sessions)).toBeUndefined()
  expect(sessionAncestor(70, table, sessions)).toBeUndefined()
  expect(sessionAncestor(99, table, sessions)).toBeUndefined()
})

test('nesting puts children under their parent and never loses a row', () => {
  const row = (pid: number, parent?: number) => ({ ...parseSession(file(pid, {}))!, parent: parent === undefined ? undefined : `s-${parent}` })
  const shape = (rows: ReturnType<typeof row>[]) => nestRows(rows).map(n => [n.row.pid, n.depth])
  expect(shape([row(3, 2), row(1), row(2, 1), row(4)])).toEqual([[1, 0], [2, 1], [3, 2], [4, 0]])
  expect(shape([row(1, 99)])).toEqual([[1, 0]])
  expect(shape([row(1, 2), row(2, 1)])).toEqual([[1, 0], [2, 1]])
})

test('the pane draws a spawned session under its parent and reads the table only for new sessions', async ($, on) => {
  const files: Record<string, string> = {
    '1.json': file(1, { name: 'Parent', updatedAt: NOW - 60_000 }),
    '5.json': file(5, { name: 'Child', status: 'busy' }),
    '3.json': file(3, { name: 'Other' }),
  }
  const { clock, tableReads } = setup(on, files, {}, '1 900\n50 1\n5 50\n3 900\n')
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(tableReads()).toBe(1)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'sessions', surface, ...PANE })
    const names = await ui.findAll({ type: 'Text', text: /^(Parent|Child|Other)$/ })
    expect(names.map(n => (n as { text: string }).text)).toEqual(['Parent', 'Child', 'Other'])
    expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^● 1 working$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^○ 2 idle$/ })).toHaveLength(1)
    await ui.unmount()
  }

  await clock.advance(5_000)
  expect(tableReads()).toBe(1)
  files['6.json'] = file(6, { name: 'New' })
  await clock.advance(5_000)
  expect(tableReads()).toBe(2)
})

test('a lone session reads no process table, and an empty table leaves the list flat', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, { name: 'Alone' }) }
  const { clock, tableReads } = setup(on, files)
  await $.session.start({ source: 'startup', cwd: 'C:/work/p1' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(tableReads()).toBe(0)

  files['5.json'] = file(5, { name: 'Other' })
  await clock.advance(5_000)
  expect(tableReads()).toBe(1)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /^(Alone|Other)$/ })).toHaveLength(2)
  expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(0)
  await ui.unmount()
})

test('parse reads what the desktop file and the transcript say about a session', () => {
  expect(parseDesktopSession(JSON.stringify({ model: 'm', spawnedFrom: { sessionId: 'local_1' } }))).toEqual({ model: 'm', parentHost: 'local_1' })
  expect(parseDesktopSession(JSON.stringify({ spawnedFrom: null }))).toEqual({ model: undefined, parentHost: undefined })
  expect(parseDesktopSession('{broken')).toBeUndefined()
  expect(projectFolder('C:\\work\\my.app')).toBe('C--work-my-app')

  const reply = (model: string, fields: Record<string, unknown> = {}) =>
    JSON.stringify({ message: { role: 'assistant', model }, ...fields })
  expect(transcriptModel([reply('old'), reply('new'), reply('<synthetic>'), reply('sub', { isSidechain: true }), '{"assistant', ''].join('\n'))).toBe('new')
  expect(transcriptModel(JSON.stringify({ type: 'user', toolUseResult: { role: 'assistant', model: 'quoted' } }))).toBeUndefined()
  expect(transcriptModel('')).toBeUndefined()
})

test('the desktop file nests a started session under its parent and names models', async ($, on) => {
  const FOLDER = 'C:/AppData/Claude/claude-code-sessions/org/user'
  const reply = JSON.stringify({ message: { role: 'assistant', model: 'claude-haiku-5-5' } })
  const { clock } = setup(
    on,
    {
      '1.json': file(1, { name: 'Parent', hostSessionId: 'local_1', updatedAt: NOW - 60_000 }),
      '2.json': file(2, { name: 'Started', hostSessionId: 'local_2' }),
      '5.json': file(5, { name: 'Headless' }),
      '6.json': file(6, { name: 'No transcript yet' }),
    },
    { APPDATA: 'C:\\AppData' },
    '1 900\n2 900\n5 1\n6 900\n',
    {
      [`${FOLDER}/local_1.json`]: JSON.stringify({ model: 'claude-opus-5-5' }),
      [`${FOLDER}/local_2.json`]: JSON.stringify({ model: 'claude-sonnet-5-5', spawnedFrom: { sessionId: 'local_1' } }),
      'C:/Users/dev/.claude/projects/C--work-p5/s-5.jsonl': reply,
    },
  )
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)

  const check = async () => {
    const ui = await $.ui.mount({ plugin: 'sessions', surface: 'desktop', ...PANE })
    const names = await ui.findAll({ type: 'Text', text: /^(Parent|Started|Headless|No transcript yet)$/ })
    expect(names.map(n => (n as { text: string }).text)).toEqual(['No transcript yet', 'Parent', 'Started', 'Headless'])
    expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(2)
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      expect(await ui.findAll({ type: 'Text', text: `· ${model}` })).toHaveLength(1)
    }
    await ui.unmount()
  }
  await check()
  await clock.advance(5_000)
  await check()
})

const marks = async ($: { ui: { mount: (o: never) => Promise<{ findAll: (q: never) => Promise<unknown[]>; unmount: () => Promise<void> }> } }) => {
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE } as never)
  const found = (await ui.findAll({ type: 'Text', text: /^└$/ } as never)).length
  await ui.unmount()
  return found
}

test('a session starts and /sessions opens without waiting on the process table', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, { name: 'Parent' }), '5.json': file(5, { name: 'Child' }) }
  const { clock, opens, tableReads } = setup(on, files, {}, '1 900\n5 1\n')
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2', surface: 'terminal' } as never)
  expect(opens).toHaveLength(1)
  expect(tableReads()).toBe(0)
  expect(await marks($)).toBe(0)

  await clock.advance(0)
  expect(tableReads()).toBe(1)
  expect(await marks($)).toBe(1)

  // What the follow-up learned is shown at once by the next /sessions.
  await $.command.run({ command: 'sessions', args: '' } as never)
  expect(await marks($)).toBe(1)
})

test('a failed table read leaves the list flat, then is tried again soon, backing off', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, { name: 'Parent' }), '5.json': file(5, { name: 'Child' }) }
  let table = 'THROW'
  const { clock, tableReads } = setup(on, files, {}, () => table)
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(tableReads()).toBe(1)
  expect(await marks($)).toBe(0)

  // After 5 s, then 10 s, then 20 s.
  await clock.advance(5_000)
  expect(tableReads()).toBe(2)
  await clock.advance(5_000)
  expect(tableReads()).toBe(2)
  await clock.advance(5_000)
  expect(tableReads()).toBe(3)
  expect(await marks($)).toBe(0)

  table = '1 900\n5 1\n'
  await clock.advance(15_000)
  expect(tableReads()).toBe(3)
  await clock.advance(5_000)
  expect(tableReads()).toBe(4)
  expect(await marks($)).toBe(1)

  await clock.advance(60_000)
  expect(tableReads()).toBe(4)
})

test('a table that keeps failing is read at most once a minute', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, { name: 'Parent' }), '5.json': file(5, { name: 'Child' }) }
  const { clock, tableReads } = setup(on, files, {}, () => 'THROW')
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(5_000 + 10_000 + 20_000 + 40_000 + 60_000)
  expect(tableReads()).toBe(6)
  await clock.advance(55_000)
  expect(tableReads()).toBe(6)
  await clock.advance(5_000)
  expect(tableReads()).toBe(7)
})

test('a parent file caught mid-write does not unlink its child for good', async ($, on) => {
  const files: Record<string, string> = { '1.json': '{half written', '5.json': file(5, { name: 'Child' }), '3.json': file(3, { name: 'Other' }) }
  const { clock } = setup(on, files, {}, '1 900\n5 1\n3 900\n')
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  expect(await marks($)).toBe(0)
  // Readable again, the parent shows up as a new session, which looks again.
  files['1.json'] = file(1, { name: 'Parent' })
  await clock.advance(5_000)
  expect(await marks($)).toBe(1)
})

test('a child whose parent exited stays under the ended parent, not a new session on the parent pid', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, { name: 'Parent' }), '5.json': file(5, { name: 'Child' }), '3.json': file(3, { name: 'Other' }) }
  let table = '1 900\n5 1\n3 900\n'
  const { clock } = setup(on, files, {}, () => table)
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(await marks($)).toBe(1)

  delete files['1.json']
  await clock.advance(5_000)
  files['1.json'] = JSON.stringify({ pid: 1, sessionId: 's-new', cwd: 'C:\\work\\q', status: 'idle', updatedAt: NOW, name: 'Q' })
  table = '1 901\n5 900\n3 900\n'
  await clock.advance(5_000)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  const names = await ui.findAll({ type: 'Text', text: /^(Parent|Child|Other|Q)$/ })
  expect(names.map(n => (n as { text: string }).text)).toEqual(['Other', 'Q', 'Parent', 'Child'])
  expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(1)
  expect(await ui.findAll({ type: 'Text', text: /^\s*ended$/ })).toHaveLength(1)
  await ui.unmount()
})

test('on Windows the table comes from PowerShell', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, { name: 'Parent' }), '5.json': file(5, { name: 'Child' }) }
  const { tableCommands, clock } = setup(on, files, { OS: 'Windows_NT' }, '1 900\r\n5 1\r\n')
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(tableCommands).toEqual(['powershell'])
  expect(await marks($)).toBe(1)
})

test('on macOS the desktop files come from Application Support, and a gone desktop parent falls back to the table', async ($, on) => {
  const FOLDER = '/Users/dev/Library/Application Support/Claude/claude-code-sessions/org/user'
  const { clock } = setup(
    on,
    { '1.json': file(1, { name: 'Parent' }), '2.json': file(2, { name: 'Started', hostSessionId: 'local_2' }) },
    { HOME: '/Users/dev', USERPROFILE: 'C:\\Users\\dev' },
    '1 900\n2 1\n',
    { [`${FOLDER}/local_2.json`]: JSON.stringify({ model: 'claude-sonnet-5-5', spawnedFrom: { sessionId: 'local_gone' } }) },
  )
  await $.session.start({ source: 'startup', cwd: 'C:/work/p3' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: '· claude-sonnet-5-5' })).toHaveLength(1)
  expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(1)
  await ui.unmount()
})

test('a transcript is read until it names a model, and a long one from its end', async ($, on) => {
  const PROJECTS = 'C:/Users/dev/.claude/projects'
  const reply = (model: string) => JSON.stringify({ message: { role: 'assistant', model } })
  const { clock, reads, ranges } = setup(on, { '1.json': file(1, { name: 'Short' }), '2.json': file(2, { name: 'Long' }) }, {}, '1 900\n2 900\n', {
    [`${PROJECTS}/C--work-p1/s-1.jsonl`]: reply('claude-haiku-5-5'),
    [`${PROJECTS}/C--work-p2/s-2.jsonl`]: `${BIG}${reply('claude-opus-5-5')}\n`,
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p3' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(5_000)
  // The range reads look for the person's last message, not the model.
  const isShort = (path: string) => path.endsWith('s-1.jsonl')
  expect(reads.filter(isShort).length - ranges.filter(range => isShort(range.path)).length).toBe(1)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  for (const model of ['claude-haiku-5-5', 'claude-opus-5-5']) {
    expect(await ui.findAll({ type: 'Text', text: `· ${model}` })).toHaveLength(1)
  }
  await ui.unmount()
})

test('/sessions lists every running session with status and age, no folder', async ($, on) => {
  setup(on, {
    '1.json': file(1, { name: 'Fix login', updatedAt: NOW - 2 * 60_000 }),
    '2.json': file(2, { name: 'Publish mods', status: 'busy', hostSessionId: 'local_2' }),
    '3.json': '{broken',
    '1.abc.key': 'not a session',
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  const ran = await $.command.run({ command: 'sessions', args: '' } as never)
  expect((ran as { text: string }).text).toBe('Sessions pane opened.')

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'sessions', surface, ...PANE })
    expect(await ui.findAll({ type: 'Text', text: /^● 1 working$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^○ 1 idle$/ })).toHaveLength(1)
    const names = await ui.findAll({ type: 'Text', text: /^(Fix login|Publish mods)$/ })
    expect(names.map(n => (n as { text: string }).text)).toEqual(['Publish mods', 'Fix login'])
    expect(await ui.findAll({ type: 'Text', text: /^\s*working$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· 2m$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· p[12]$/ })).toHaveLength(0)
    expect(await ui.findAll({ type: 'Text', text: /^· this session$/ })).toHaveLength(1)
    await ui.unmount()
  }
})

test('Switch opens a desktop session from its link, never this one or a terminal one', async ($, on) => {
  const { runs } = setup(on, {
    '1.json': file(1, { name: 'Desktop one', hostSessionId: 'local_1' }),
    '2.json': file(2, { name: 'This one', hostSessionId: 'local_2' }),
    '3.json': file(3, { name: 'Terminal one' }),
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'sessions', surface, ...PANE })
    const keys = (await ui.findAll({ type: 'Button' })).map(b => (b as { key: string }).key)
    expect(keys.filter(key => key.startsWith('switch:'))).toEqual(['switch:s-1'])
    await ui.press({ key: 'switch:s-1' })
    await ui.unmount()
  }
  expect(runs).toEqual([
    ['open', 'claude://claude.ai/epitaxy/local_1'],
    ['open', 'claude://claude.ai/epitaxy/local_1'],
  ])
})

test('a gone desktop session is closed, not ended, and an older ended one is read back as closed', () => {
  const desktop = parseSession(file(1, { hostSessionId: 'local_1' }))!
  const terminal = parseSession(file(2, {}))!
  const first = mergeHistory({}, [desktop, terminal], NOW, () => 'ended')
  const { rows } = mergeHistory(readHistory(JSON.parse(JSON.stringify(first.history))), [], NOW + 60_000, () => 'ended')
  expect(Object.fromEntries(rows.map(r => [r.id, r.status]))).toEqual({ 's-1': 'closed', 's-2': 'ended' })
  expect(rows.find(r => r.id === 's-1')).toMatchObject({ hostSessionId: 'local_1', endedAt: NOW + 60_000 })
  // A history an earlier version wrote, every gone session stored as ended.
  const old = readHistory({ 's-1': { ...desktop, pid: undefined, status: 'ended', seenAt: NOW }, 's-2': { ...terminal, pid: undefined, status: 'ended', seenAt: NOW } })
  expect([old['s-1']!.status, old['s-2']!.status]).toEqual(['closed', 'ended'])
  // Reopened by the app: a new file under the same id brings it back.
  const back = mergeHistory(old, [{ ...desktop, pid: 7 }], NOW, () => 'ended').rows.find(r => r.id === 's-1')!
  expect(back.status).toBe('idle')
  expect(sortRows([{ ...desktop, status: 'closed' }, { ...terminal, updatedAt: NOW - 1 }]).map(r => r.id)).toEqual(['s-2', 's-1'])
  expect(look({ ...desktop, status: 'closed' }, NOW)).toEqual({ dot: '·', label: 'closed', isDim: true })
})

test('after the desktop app quits, its sessions show closed with Switch and hide with ended ones', async ($, on) => {
  const gone = (pid: number, fields: Record<string, unknown>) => ({ ...parseSession(file(pid, fields))!, seenAt: NOW - 120_000 })
  const { clock, runs } = setup(on, { '2.json': file(2, { name: 'This one', hostSessionId: 'local_2' }) }, {}, '', {}, {
    history: {
      's-1': gone(1, { name: 'Desktop one', hostSessionId: 'local_1', updatedAt: NOW - 240_000 }),
      's-3': gone(3, { name: 'Terminal one', updatedAt: NOW - 240_000 }),
    },
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)

  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'desktop', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /^\s*closed$/ })).toHaveLength(1)
  expect(await ui.findAll({ type: 'Text', text: /^\s*ended$/ })).toHaveLength(1)
  expect(await ui.findAll({ type: 'Text', text: /^· 1 closed$/ })).toHaveLength(1)
  const keys = async () => (await ui.findAll({ type: 'Button' })).map(b => (b as { key: string }).key)
  expect((await keys()).filter(key => key.startsWith('switch:'))).toEqual(['switch:s-1'])
  await ui.press({ key: 'switch:s-1' })
  expect(runs).toEqual([['open', 'claude://claude.ai/epitaxy/local_1']])

  await ui.press({ key: 'ended' })
  const names = (await ui.findAll({ type: 'Text', text: /^(Desktop|Terminal|This) one$/ })).map(n => (n as { text: string }).text)
  expect(names).toEqual(['This one'])
  await ui.unmount()
})

test('the pane refreshes on a timer while it is open', async ($, on) => {
  const files: Record<string, string> = { '1.json': file(1, {}) }
  const { clock, panes, lists } = setup(on, files)
  await $.session.start({ source: 'startup', cwd: 'C:/work/p1' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)

  files['4.json'] = file(4, { name: 'New one', status: 'busy' })
  await clock.advance(5_000)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /^New one$/ })).toHaveLength(1)
  await ui.unmount()

  panes.length = 0
  await clock.advance(5_000)
  const after = lists()
  await clock.advance(20_000)
  expect(lists()).toBe(after)
})

test('a terminal session opens the pane unfocused, once, and a reload keeps it closed', async ($, on) => {
  const { panes, opens } = setup(on, { '1.json': file(1, { name: 'Fix login' }) })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p1', surface: 'terminal' } as never)
  expect(opens).toEqual([{ id: 'sessions', focus: undefined }])
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /^Fix login$/ })).toHaveLength(1)
  await ui.unmount()

  panes.length = 0
  await $.session.start({ source: 'startup', cwd: 'C:/work/p1', surface: 'terminal' } as never)
  expect(opens).toHaveLength(1)
})

test('the desktop app opens the pane when it attaches, not again on a reconnect', async ($, on) => {
  const { panes, opens } = setup(on, {})
  await $.session.start({ source: 'startup', cwd: 'C:/work/p1', surface: null } as never)
  await $.session.attach(attach('mobile'))
  expect(opens).toHaveLength(0)

  await $.session.attach(attach('desktop'))
  expect(opens).toEqual([{ id: 'sessions', focus: undefined }])
  panes.length = 0
  await $.session.attach(attach('desktop'))
  expect(opens).toHaveLength(1)
})

test('a cloud session never opens the pane unasked', async ($, on) => {
  const { opens } = setup(on, {}, { CLAUDE_CODE_REMOTE: 'true' })
  await $.session.start({ source: 'startup', cwd: '/w', surface: 'terminal' } as never)
  await $.session.attach(attach('desktop'))
  expect(opens).toHaveLength(0)
})

const CLOUD_ENV = { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_A' }

const cloudSession = (id: string, fields: Record<string, unknown>) => ({
  id: `session_${id}`,
  title: `Task ${id}`,
  status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED',
  updated_at: new Date(NOW).toISOString(),
  ...fields,
})

// list_sessions answers with its JSON inside an untrusted-data envelope.
const listing = (sessions: unknown[]) =>
  `<other-session nonce="n" untrusted="true">\nA session's record (JSON):\n${JSON.stringify({ ccr: { data: sessions } })}\n</other-session nonce="n">`

const cloudSetup = (on: On, sessions: unknown[]) => {
  const base = setup(on, {}, CLOUD_ENV)
  const calls: unknown[] = []
  on('mcp.call', ($, e) => {
    calls.push(e)
    return { value: { content: [{ type: 'text', text: listing(sessions) }], isError: false } } as never
  })
  return { ...base, calls }
}

test('parse reads a cloud session list, envelope and all', () => {
  const blocked = { status_bucket: 'SESSION_STATUS_BUCKET_BLOCKED', external_metadata: { post_turn_summary: { needs_action: 'Approve the push' } } }
  expect(parseCloudSessions(listing([
    cloudSession('A', { status_bucket: 'SESSION_STATUS_BUCKET_WORKING' }),
    cloudSession('B', blocked),
    cloudSession('C', { post_turn_summary: { status_category: 'completed' }, external_metadata: { post_turn_summary: { needs_action: '' } } }),
    { title: 'no id' },
  ]))).toEqual([
    { id: 'session_A', cwd: '', name: 'Task A', status: 'busy', updatedAt: NOW, url: 'https://claude.ai/code/session_A', needs: undefined },
    { id: 'session_B', cwd: '', name: 'Task B', status: 'blocked', updatedAt: NOW, url: 'https://claude.ai/code/session_B', needs: 'Approve the push' },
    { id: 'session_C', cwd: '', name: 'Task C', status: 'idle', updatedAt: NOW, url: 'https://claude.ai/code/session_C', needs: undefined },
  ])
  expect(parseCloudSessions('no json here')).toBeUndefined()
  expect(parseCloudSessions('{"ccr":{}}')).toBeUndefined()
  expect(cloudSessionId('cse_A')).toBe('session_A')
})

test('a cloud session lists recent cloud sessions with an Open link and what each needs', async ($, on) => {
  const { calls, lists } = cloudSetup(on, [
    cloudSession('A', { status_bucket: 'SESSION_STATUS_BUCKET_WORKING' }),
    cloudSession('B', { status_bucket: 'SESSION_STATUS_BUCKET_BLOCKED', external_metadata: { post_turn_summary: { needs_action: 'Approve the push' } } }),
    cloudSession('C', { updated_at: new Date(NOW - 3 * 3_600_000).toISOString() }),
  ])
  await $.session.start({ source: 'startup', cwd: '/w' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  expect(calls).toEqual([{ server: 'claude-code-remote', tool: 'list_sessions', args: { mine: true, limit: 50 } }])
  expect(lists()).toBe(0)

  for (const surface of [...SURFACES, 'mobile'] as const) {
    const ui = await $.ui.mount({ plugin: 'sessions', surface, ...PANE })
    expect(await ui.findAll({ type: 'Text', text: /^● 1 working$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^◐ 1 needs input$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^○ 1 idle$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^\s*needs input$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^\s*Approve the push$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· 3h$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· this session$/ })).toHaveLength(1)
    const links = (await ui.findAll({ type: 'Link' })).map(link => link.props.href)
    expect(links).toEqual(['https://claude.ai/code/session_B', 'https://claude.ai/code/session_C'])
    const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
    expect(keys).toEqual(['refresh'])
    await ui.unmount()
  }
})

test('a cloud pane refreshes every 30 seconds, not every 5', async ($, on) => {
  const { clock, calls } = cloudSetup(on, [cloudSession('A', {})])
  await $.session.start({ source: 'startup', cwd: '/w' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  expect(calls).toHaveLength(1)
  await clock.advance(25_000)
  expect(calls).toHaveLength(1)
  await clock.advance(5_000)
  expect(calls).toHaveLength(2)
})

test('a cloud session without the remote server says so', async ($, on) => {
  setup(on, {}, CLOUD_ENV)
  on('mcp.call', () => {
    throw new Error('no such server')
  })
  await $.session.start({ source: 'startup', cwd: '/w' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /Couldn't reach the claude-code-remote MCP server/ })).toHaveLength(1)
  await ui.unmount()
})

test('says so when no file can be read or the folder is missing', async ($, on) => {
  setup(on, { '1.json': '{"renamed": true}' })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p1' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /changed their format/ })).toHaveLength(1)
  await ui.unmount()
})

test('a missing sessions folder is reported, not thrown', async ($, on) => {
  mock.env(on, { HOME: '/home/dev' })
  mock.clock(on, { now: NOW })
  on('fs.list', () => {
    throw new Error('ENOENT')
  })
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  on('ui.panes', () => ({ value: [] }) as never)
  on('session.id', () => ({ value: 's-1' }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('session.start', ($, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  await $.session.start({ source: 'startup', cwd: '/w' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /No session folder found at \/home\/dev\/.claude\/sessions/ })).toHaveLength(1)
  await ui.unmount()
})

test('history marks a gone local session ended, keeps it three days, and keeps a cloud one as last seen', () => {
  const row = (pid: number) => parseSession(file(pid, {}))!
  const first = mergeHistory({}, [row(1), row(2)], NOW, () => 'ended')
  const second = mergeHistory(readHistory(JSON.parse(JSON.stringify(first.history))), [row(2)], NOW + 60_000, () => 'ended')
  expect(second.rows.find(r => r.id === 's-1')).toMatchObject({ status: 'ended', endedAt: NOW + 60_000 })
  expect(second.rows.find(r => r.id === 's-1')!.pid).toBeUndefined()
  expect(second.rows.find(r => r.id === 's-2')!.status).toBe('idle')
  // Seen at NOW, so still kept just under three days on, gone just over.
  expect(mergeHistory(second.history, [], NOW + HISTORY_MS, () => 'ended').rows.map(r => r.id).sort()).toEqual(['s-1', 's-2'])
  expect(mergeHistory(second.history, [row(2)], NOW + HISTORY_MS + 1, () => 'ended').rows.map(r => r.id)).toEqual(['s-2'])
  expect(mergeHistory(first.history, [], NOW, () => 'keep').rows.map(r => r.status)).toEqual(['idle', 'idle'])
  expect(readHistory({ x: { id: 'y', name: 'n' } })).toEqual({})
  expect(readHistory('junk')).toEqual({})
})

test('folding hides the sessions under a row and counts them', () => {
  const row = (pid: number, parent?: number) => ({ ...parseSession(file(pid, {}))!, parent: parent === undefined ? undefined : `s-${parent}` })
  const nested = nestRows([row(1), row(2, 1), row(3, 2), row(4, 1), row(5)])
  const shape = (folded: Record<string, boolean>) => foldRows(nested, folded).map(n => [n.row.pid, n.under, n.isFolded])
  expect(shape({})).toEqual([[1, 3, false], [2, 1, false], [3, 0, false], [4, 0, false], [5, 0, false]])
  expect(shape({ 's-2': true })).toEqual([[1, 3, false], [2, 1, true], [4, 0, false], [5, 0, false]])
  expect(shape({ 's-1': true, 's-2': true })).toEqual([[1, 3, true], [5, 0, false]])
  expect(shape({ 's-5': true })).toEqual(shape({}))
})

test('an ended session starts folded unless a session under it is still live', () => {
  const row = (pid: number, status: string, parent?: number) => ({
    ...parseSession(file(pid, {}))!,
    status,
    parent: parent === undefined ? undefined : `s-${parent}`,
  })
  const shape = (rows: ReturnType<typeof row>[], folded: Record<string, boolean> = {}) =>
    foldRows(nestRows(rows), folded).map(n => [n.row.pid, n.isFolded])
  const allEnded = [row(1, 'ended'), row(2, 'ended', 1), row(3, 'ended', 2)]
  expect(shape(allEnded)).toEqual([[1, true]])
  // Unfolded by the person, the ended child below still starts folded.
  expect(shape(allEnded, { 's-1': false })).toEqual([[1, false], [2, true]])
  expect(shape(allEnded, { 's-1': false, 's-2': false })).toEqual([[1, false], [2, false], [3, false]])
  // A live grandchild keeps the whole branch open.
  expect(shape([row(1, 'ended'), row(2, 'ended', 1), row(3, 'idle', 2)])).toEqual([[1, false], [2, false], [3, false]])
  expect(shape([row(1, 'idle'), row(2, 'ended', 1)])).toEqual([[1, false], [2, false]])
})

test('the header counts each status with its row dot and color, ended last', () => {
  const row = (pid: number, status: string, updatedAt = NOW) => ({ ...parseSession(file(pid, { status, updatedAt }))!, status })
  const rows = [row(1, 'ended'), row(2, 'idle'), row(3, 'busy', NOW - STALE_MS - 1), row(4, 'idle'), row(5, 'paused')]
  expect(legend(rows, NOW).map(({ dot, count, label, color }) => [dot, count, label, color])).toEqual([
    ['●', 1, 'working', 'warning'],
    ['○', 2, 'idle', 'success'],
    ['·', 1, 'paused', undefined],
    ['·', 1, 'ended', undefined],
  ])
  expect(legend([], NOW)).toEqual([])
})

test('an ended session stays listed after a restart, and the pane folds and hides', async ($, on) => {
  const parent = { ...parseSession(file(1, { name: 'Parent', updatedAt: NOW - 3_600_000 }))!, pid: undefined, status: 'ended', seenAt: NOW - 3_600_000 }
  const files: Record<string, string> = {
    '5.json': file(5, { name: 'Child' }),
    '6.json': file(6, { name: 'Grandchild' }),
  }
  const { clock } = setup(on, files, {}, '5 900\n6 5\n', {}, {
    history: { 's-1': parent, 's-5': { ...parseSession(files['5.json']!)!, parent: 's-1', seenAt: NOW } },
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'sessions', surface, ...PANE })
    const names = async () => (await ui.findAll({ type: 'Text', text: /^(Parent|Child|Grandchild)$/ })).map(n => (n as { text: string }).text)
    expect(await names()).toEqual(['Parent', 'Child', 'Grandchild'])
    expect(await ui.findAll({ type: 'Text', text: /^○ 2 idle$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· 1 ended$/ })).toHaveLength(1)

    await ui.press({ key: 'fold:s-5' })
    expect(await names()).toEqual(['Parent', 'Child'])
    expect(await ui.find({ key: 'fold:s-5' })).toMatchObject({ text: '▸ 1' })
    await ui.press({ key: 'fold:s-1' })
    expect(await names()).toEqual(['Parent'])
    expect(await ui.find({ key: 'fold:s-1' })).toMatchObject({ text: '▸ 2' })
    await ui.press({ key: 'fold:s-1' })
    await ui.press({ key: 'fold:s-5' })
    expect(await names()).toEqual(['Parent', 'Child', 'Grandchild'])

    await ui.press({ key: 'ended' })
    expect(await names()).toEqual(['Child', 'Grandchild'])
    await ui.press({ key: 'ended' })
    await ui.unmount()
  }
})

test('Clear ended forgets ended sessions for good, keeps closed and live ones', async ($, on) => {
  const gone = (pid: number, name: string, status: string, extra: Record<string, unknown> = {}) => ({
    ...parseSession(file(pid, { name, updatedAt: NOW - 3_600_000, ...extra }))!,
    pid: undefined,
    status,
    seenAt: NOW - 3_600_000,
  })
  const store: Record<string, unknown> = {
    history: { 's-1': gone(1, 'Old', 'ended'), 's-3': gone(3, 'App', 'closed', { hostSessionId: 'local_3' }) },
  }
  const { clock } = setup(on, { '2.json': file(2, { name: 'Here' }) }, {}, '', {}, store)
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  const names = async () => (await ui.findAll({ type: 'Text', text: /^(Old|App|Here)$/ })).map(n => (n as { text: string }).text)
  expect((await names()).sort()).toEqual(['App', 'Here', 'Old'])

  await ui.press({ key: 'clear' })
  expect(await names()).toEqual(['Here', 'App'])
  expect(await ui.findAll({ key: 'clear' })).toHaveLength(0)
  // The next refresh merges with the store: Old stays gone, so the store forgot it.
  await clock.advance(5_000)
  expect(await names()).toEqual(['Here', 'App'])
  await ui.unmount()
})

test('dropEnded keeps all but ended rows', () => {
  expect(dropEnded({ a: { status: 'ended' }, b: { status: 'closed' }, c: { status: 'idle' } })).toEqual({
    b: { status: 'closed' },
    c: { status: 'idle' },
  })
})

test('a stray unreadable file does not keep a gone session running', async ($, on) => {
  const files: Record<string, string> = { '2.json': file(2, { name: 'Here' }), '9.json': '{' }
  const { clock } = setup(on, files, {}, '', {}, {
    history: { 's-1': { ...parseSession(file(1, { name: 'Gone', status: 'busy' }))!, seenAt: NOW - 60_000 } },
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /^\s*ended$/ })).toHaveLength(1)
  expect(await ui.findAll({ type: 'Text', text: /working$/ })).toHaveLength(0)
  expect(await ui.findAll({ type: 'Text', text: /^· 1 ended$/ })).toHaveLength(1)
  await ui.unmount()
})

test('a session caught mid-write keeps its status, others missing still end', () => {
  const row = (pid: number) => ({ ...parseSession(file(pid, { status: 'busy' }))!, seenAt: NOW })
  const kept = { 's-1': row(1), 's-3': row(3) }
  const { rows } = mergeHistory(kept, [], NOW, r => (r.pid === 3 ? 'keep' : 'ended'))
  expect(Object.fromEntries(rows.map(r => [r.id, r.status]))).toEqual({ 's-1': 'ended', 's-3': 'busy' })
})

test('a confirmed no-parent replaces a parent kept in history', async ($, on) => {
  const files: Record<string, string> = { '3.json': file(3, { name: 'Resumed' }), '2.json': file(2, { name: 'Other' }) }
  const parent = { ...parseSession(file(1, { name: 'Old parent' }))!, pid: undefined, status: 'ended', seenAt: NOW }
  const { clock } = setup(on, files, {}, '3 900\n2 900\n', {}, {
    // Ended rows are stored without a pid: the resumed session is a new process.
    history: { 's-1': parent, 's-3': { ...parseSession(files['3.json']!)!, pid: undefined, parent: 's-1', status: 'ended', seenAt: NOW } },
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(await marks($)).toBe(0)
})

test('a cloud session that left the page goes once it is three days old', () => {
  const row = { id: 'c', cwd: '', name: 'c', status: 'idle', updatedAt: NOW - HISTORY_MS - 1, seenAt: NOW - 60_000 }
  const cloudMissing = (r: { updatedAt: number }): 'drop' | 'keep' => (NOW - r.updatedAt > HISTORY_MS ? 'drop' : 'keep')
  expect(mergeHistory({ c: row }, [], NOW, cloudMissing).rows).toEqual([])
})

test('/sessions says why when no surface draws the pane', async ($, on) => {
  setup(on, { '2.json': file(2, {}) })
  placed = { isPlaced: false, reason: 'the attached surfaces place no panes' }
  try {
    await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
    const ran = await $.command.run({ command: 'sessions', args: '' } as never)
    expect((ran as { text: string }).text).toBe(
      'Sessions pane is open but not drawn: the attached surfaces place no panes',
    )
  } finally {
    placed = { isPlaced: true }
  }
})

// A transcript line for a prompt sent ms before NOW; by default one the person typed.
const prompt = (ms: number, fields: Record<string, unknown> = {}) =>
  `${JSON.stringify({ type: 'user', origin: { kind: 'human' }, timestamp: new Date(NOW - ms).toISOString(), message: { role: 'user', content: 'hi' }, ...fields })}\n`
const MIN = 60_000
const PROJECTS = 'C:/Users/dev/.claude/projects'

test('only what the person wrote counts as their last message', () => {
  const own = prompt(60 * MIN)
  expect(lastWritten(own)).toBe(NOW - 60 * MIN)
  expect(lastWritten(own + prompt(30 * MIN) + prompt(90 * MIN))).toBe(NOW - 30 * MIN)
  // Sent while Claude was working.
  const queued = (origin: string) => prompt(5 * MIN, { type: 'attachment', origin: undefined, attachment: { type: 'queued_command', origin: { kind: origin } } })
  expect(lastWritten(own + queued('human'))).toBe(NOW - 5 * MIN)

  const others = [
    prompt(MIN, { origin: { kind: 'peer', body: '"human"' } }),
    prompt(MIN, { origin: { kind: 'task-notification' }, message: { content: '"human"' } }),
    prompt(MIN, { origin: undefined, promptSource: 'sdk', turnOrigin: 'human' }), // a parent's opening prompt
    prompt(MIN, { isMeta: true }),
    prompt(MIN, { textNotTyped: true }),
    prompt(MIN, { isSidechain: true }),
    prompt(MIN, { type: 'assistant' }),
    prompt(MIN, { timestamp: 'soon' }),
    queued('peer'),
    prompt(MIN).slice(0, -20), // still being written
  ]
  for (const other of others) expect(lastWritten(own + other)).toBe(NOW - 60 * MIN)
  expect(lastWritten(others.join('\n'))).toBeUndefined()
  expect(lastWritten('')).toBeUndefined()
})

test('recently used goes by the last message, not by activity or status', () => {
  const row = (pid: number, usedAgo: number | undefined, activeAgo: number, status = 'idle') => ({
    ...parseSession(file(pid, { updatedAt: NOW - activeAgo, status }))!,
    usedAt: usedAgo === undefined ? undefined : NOW - usedAgo,
  })
  const rows = [row(1, undefined, 0, 'busy'), row(2, 9 * MIN, 0, 'busy'), row(3, 2 * MIN, 9 * MIN, 'closed'), row(4, undefined, 5 * MIN), row(5, 4 * MIN, MIN)]
  expect(recentRows(rows).map(r => r.pid)).toEqual([3, 5, 2, 1, 4])
  expect(rows.map(r => r.pid)).toEqual([1, 2, 3, 4, 5])
})

test('the history keeps when the person last wrote through a refresh that did not look', () => {
  const row = parseSession(file(1, {}))!
  const first = mergeHistory({}, [{ ...row, usedAt: NOW - MIN, usedTo: 10 }], NOW, () => 'ended')
  const kept = readHistory(JSON.parse(JSON.stringify(first.history)))
  expect(mergeHistory(kept, [row], NOW, () => 'ended').rows[0]).toMatchObject({ usedAt: NOW - MIN, usedTo: 10 })
  expect(mergeHistory(kept, [], NOW, () => 'ended').rows[0]).toMatchObject({ status: 'ended', usedAt: NOW - MIN })
  expect(readHistory({ 's-1': { ...first.history['s-1'], usedAt: 'x' } })['s-1']!.usedAt).toBeUndefined()
})

test('Recently used lists every session flat, last written in first, and the pick is kept', async ($, on) => {
  const store: Record<string, unknown> = {
    history: { 's-7': { ...parseSession(file(7, { name: 'Closed', hostSessionId: 'local_7', updatedAt: NOW - 90 * MIN }))!, seenAt: NOW - 80 * MIN } },
  }
  const { clock } = setup(
    on,
    {
      '1.json': file(1, { name: 'Coordinator' }),
      '5.json': file(5, { name: 'Sub', updatedAt: NOW - 50 * MIN }),
      '6.json': file(6, { name: 'Busy sub', status: 'busy' }),
      '8.json': file(8, { name: 'No transcript', updatedAt: NOW - 3 * MIN }),
    },
    {},
    '1 900\n5 1\n6 1\n8 900\n',
    {
      [`${PROJECTS}/C--work-p1/s-1.jsonl`]: prompt(20 * MIN),
      [`${PROJECTS}/C--work-p5/s-5.jsonl`]: prompt(4 * MIN),
      [`${PROJECTS}/C--work-p6/s-6.jsonl`]: prompt(MIN, { origin: { kind: 'peer' } }),
      [`${PROJECTS}/C--work-p7/s-7.jsonl`]: prompt(10 * MIN),
    },
    store,
  )
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'sessions', surface, ...PANE })
    const names = async () =>
      (await ui.findAll({ type: 'Text', text: /^(Coordinator|Sub|Busy sub|Closed|No transcript)$/ })).map(n => (n as { text: string }).text)
    const nested = await names()
    expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(2)

    await ui.press({ key: 'view' })
    expect(await names()).toEqual(['Sub', 'Closed', 'Coordinator', 'Busy sub', 'No transcript'])
    expect(await ui.findAll({ type: 'Text', text: /^└$/ })).toHaveLength(0)
    expect(await ui.findAll({ type: 'Text', text: / · in Coordinator$/ })).toHaveLength(2)
    expect(await ui.findAll({ type: 'Text', text: /^· you wrote 4m ago · in Coordinator$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· no message from you yet · in Coordinator$/ })).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: /^· active 3m ago$/ })).toHaveLength(1)
    expect((await ui.findAll({ type: 'Button' })).map(b => (b as { key: string }).key).filter(key => key.startsWith('fold:'))).toEqual([])
    expect(await ui.findAll({ key: 'switch:s-7' })).toHaveLength(1)

    // A reload keeps the view.
    await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
    expect(await names()).toEqual(['Sub', 'Closed', 'Coordinator', 'Busy sub', 'No transcript'])

    await ui.press({ key: 'view' })
    expect(await names()).toEqual(nested)
    await ui.unmount()
  }
})

test('a transcript is searched from its end once, then only what was added is read', async ($, on) => {
  const path = `${PROJECTS}/C--work-p1/s-1.jsonl`
  const noise = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'm', content: 'x'.repeat(1000) } })}\n`
  // The message straddles the edge of the last 1 MiB, with 1.5 MiB before it.
  const message = prompt(30 * MIN)
  const after = noise.repeat(Math.floor((1024 * 1024) / noise.length) - 1)
  const pad = 1024 * 1024 - after.length - Math.floor(message.length / 2)
  const tree = { [path]: `${noise.repeat(1500)}${message}${after}${' '.repeat(pad - 1)}\n` }
  const { clock, ranges } = setup(on, { '1.json': file(1, { name: 'Long' }) }, {}, '', tree)
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'terminal', ...PANE })
  await ui.press({ key: 'view' })
  expect(await ui.findAll({ type: 'Text', text: /^· you wrote 30m ago( ·|$)/ })).toHaveLength(1)
  expect(ranges).toHaveLength(2)

  await clock.advance(5_000)
  expect(ranges).toHaveLength(2)
  const was = tree[path]!.length
  // Caught half written, the line is read again once it is whole.
  const next = prompt(2 * MIN)
  tree[path] += next.slice(0, 40)
  await clock.advance(5_000)
  expect(await ui.findAll({ type: 'Text', text: /^· you wrote 30m ago( ·|$)/ })).toHaveLength(1)
  tree[path] += next.slice(40)
  await clock.advance(5_000)
  expect(ranges.at(-1)).toEqual({ path, offset: was, length: next.length })
  expect(await ui.findAll({ type: 'Text', text: /^· you wrote 2m ago( ·|$)/ })).toHaveLength(1)
  await ui.unmount()
})

test('a session started by one that has since closed keeps its parent', async ($, on) => {
  const FOLDER = 'C:/AppData/Claude/claude-code-sessions/org/user'
  const parent = { ...parseSession(file(1, { name: 'Parent', hostSessionId: 'local_1' }))!, pid: undefined, status: 'closed', seenAt: NOW - MIN }
  const { clock } = setup(
    on,
    { '2.json': file(2, { name: 'Started', hostSessionId: 'local_2' }) },
    { APPDATA: 'C:\\AppData' },
    '',
    { [`${FOLDER}/local_2.json`]: JSON.stringify({ model: 'm', spawnedFrom: { sessionId: 'local_1' } }) },
    { history: { 's-1': parent } },
  )
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(await marks($)).toBe(1)
})

test('a new session opens with the view last picked, and a reload keeps its own', async ($, on) => {
  // Other sessions keep picking Recently used, whatever this one stores.
  on('store.get', { key: 'view' }, () => ({ value: 'recent' }) as never)
  const { clock } = setup(on, { '1.json': file(1, { name: 'Parent' }), '5.json': file(5, { name: 'Child' }) }, {}, '1 900\n5 1\n')
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  expect(await marks($)).toBe(0)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'desktop', ...PANE })
  expect(await ui.find({ key: 'view' })).toMatchObject({ text: 'Show nested' })
  await ui.press({ key: 'view' })
  await ui.unmount()
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  expect(await marks($)).toBe(1)
})

test('a refresh that can read no session file does not use up a gone session\'s transcript', async ($, on) => {
  const files: Record<string, string> = { '2.json': '{half written' }
  const { clock } = setup(on, files, {}, '', { [`${PROJECTS}/C--work-p7/s-7.jsonl`]: prompt(10 * MIN) }, {
    view: 'recent',
    history: { 's-7': { ...parseSession(file(7, { name: 'Closed', hostSessionId: 'local_7' }))!, seenAt: NOW - MIN } },
  })
  await $.session.start({ source: 'startup', cwd: 'C:/work/p2' } as never)
  await $.command.run({ command: 'sessions', args: '' } as never)
  await clock.advance(0)
  files['2.json'] = file(2, { name: 'Here' })
  await clock.advance(5_000)
  const ui = await $.ui.mount({ plugin: 'sessions', surface: 'desktop', ...PANE })
  expect(await ui.findAll({ type: 'Text', text: /^· you wrote 10m ago( ·|$)/ })).toHaveLength(1)
  await ui.unmount()
})
