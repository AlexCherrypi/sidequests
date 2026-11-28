import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const NOW = Date.parse('2026-11-28T10:00:00.000Z')
const BASE = '/home/u/.claude/sidequests'
const DEV = `${BASE}/device`
const own = (session: string) => `${BASE}/session/${session}`

type Q = Record<string, unknown> & { id: string; status: string; inputs: { text: string }[]; agentNotes: { text: string }[] }

function world(on: On, opts: { lang?: string; env?: Record<string, string> } = {}) {
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  let stamp = 1
  const seen = {
    session: 'sess-1',
    prompts: [] as string[],
    contexts: [] as (readonly string[] | undefined)[],
    toasts: [] as string[],
    told: [] as string[],
    get: (path: string) => JSON.parse(files.get(path) ?? 'null') as Q | null,
    // What another session writes.
    put: (path: string, q: Record<string, unknown>) => {
      files.set(path, JSON.stringify(q))
      mtimes.set(path, stamp++)
    },
  }
  mock.env(on, { HOME: '/home/u', LANG: opts.lang ?? 'en_US.UTF-8', ...opts.env })
  mock.store(on)
  const clock = mock.clock(on, { now: NOW })
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
  const isDir = (path: string) => [...files.keys()].some(k => k.startsWith(`${path}/`))
  on('fs.read', (_$, e) => {
    const text = files.get(e.path)
    if (text === undefined) throw missing(e.path)
    return { value: text } as never
  })
  on('fs.write', (_$, e) => {
    files.set(e.path, e.text)
    mtimes.set(e.path, stamp++)
    return { value: undefined } as never
  })
  on('fs.exists', (_$, e) => ({ value: files.has(e.path) || isDir(e.path) }) as never)
  on('fs.stat', (_$, e) => {
    if (files.has(e.path)) return { value: { kind: 'file', size: 1, mtimeMs: mtimes.get(e.path) ?? 0, isLink: false } } as never
    if (isDir(e.path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } as never
    throw missing(e.path)
  })
  on('fs.list', (_$, e) => {
    const dir = String(e.path)
    if (!isDir(dir)) return { value: [] } as never
    const names = new Set([...files.keys()].filter(k => k.startsWith(`${dir}/`)).map(k => k.slice(dir.length + 1).split('/')[0]!))
    return {
      value: [...names].map(name => {
        const path = `${dir}/${name}`
        const file = files.has(path)
        return { name, kind: file ? 'file' : 'dir', size: 1, mtimeMs: file ? (mtimes.get(path) ?? 0) : 0, isLink: false }
      }),
    } as never
  })
  on('settings.read', () => ({ value: {} }) as never)
  on('session.id', () => ({ value: seen.session }) as never)
  on('session.messages', () => ({ value: [] }) as never)
  on('session.append', (_$, e, next) => {
    seen.told.push(JSON.stringify(e))
    return next(e)
  })
  on('prompt.submit', (_$, e) => {
    seen.prompts.push(e.text)
    seen.contexts.push(e.context)
    return { text: e.text, ...(e.context ? { context: e.context } : {}) }
  })
  on('prompt.compose', () => ({ sections: [] }) as never)
  on('turn.start', () => ({ turnId: 't1' }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('classic.Stop', () => ({}) as never) // no settings hook beneath
  on('ui.toast', (_$, e) => {
    seen.toasts.push(String((e as unknown as { text: string }).text))
    return { value: undefined } as never
  })
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  on('ui.focus', () => ({ value: undefined }) as never)
  on('tool.register', (_$, e) => ({ value: { tool: `mcp__sidequests__${e.name}` } }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }) as never)
  on('session.start', () => ({ cwd: '/' }) as never)
  return { seen, clock }
}

const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
const typed = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } } as never)
const call = async ($: Engine, tool: string, input: Record<string, unknown> = {}) =>
  String(((await $.tool.call({ tool: `mcp__sidequests__${tool}`, ...input } as never)) as { result?: unknown }).result ?? '')
const stop = async ($: Engine) => ((await $.classic.Stop({ stop_hook_active: false } as never)) as { block?: string }).block
const turnStart = ($: Engine) => $.turn.start({ turnId: 't1' } as never)
const turnEnd = ($: Engine) => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)

// A side quest as another session writes it.
function quest(id: string, by: string, over: Record<string, unknown> = {}) {
  return {
    v: 1,
    id,
    scope: id.startsWith('D') ? 'device' : 'session',
    owner: id.startsWith('D') ? '' : by,
    title: `Quest ${id}`,
    status: 'open',
    summary: '',
    notes: '',
    inputs: [],
    agentNotes: [],
    claimedBy: '',
    createdAt: NOW,
    createdBy: by,
    updatedAt: NOW,
    updatedBy: by,
    change: 'new',
    ...over,
  }
}

describe('parking', () => {
  test('copies the latest user prompt word for word, or a part of it', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await typed($, 'Fix the login test, please.')
    const aside = 'Oh and by the way: the printer in the office prints crooked, have a look later.'
    await typed($, aside)

    const r = await call($, 'add', { title: 'Printer', inputs: [1], summary: 'Printer prints crooked', note: 'Seen while fixing login' })
    expect(r).toMatch(/^Saved as S1 \(this session, open\): "Printer"\./)
    const q = seen.get(`${own('sess-1')}/S1.json`)!
    expect(q.inputs.map(x => x.text)).toEqual([aside])
    expect(q.agentNotes.map(x => x.text)).toEqual(['Seen while fixing login'])
    expect(q.summary).toBe('Printer prints crooked')
    expect(seen.toasts).toContain('Sidequest S1 parked: Printer')

    // A part, from words to words; and the message before.
    await call($, 'update', { id: 's1', addInputs: [{ n: 1, from: 'the printer', to: 'crooked' }, 2] })
    expect(seen.get(`${own('sess-1')}/S1.json`)!.inputs.map(x => x.text)).toEqual([aside, 'the printer in the office prints crooked', 'Fix the login test, please.'])

    // Nothing there: said, nothing saved.
    expect(await call($, 'add', { title: 'x', inputs: [5] })).toMatch(/^Not saved: There is no user message 5 back/)
    expect(await call($, 'add', { title: 'x', inputs: [{ n: 1, from: 'elephant' }] })).toMatch(/^Not saved: "elephant" is not in user message 1/)
    expect(seen.get(`${own('sess-1')}/S2.json`)).toBeNull()
  })

  test('a slash command and a plugin prompt are no user input', async ($, on) => {
    world(on)
    await start($)
    await typed($, 'the real one')
    await $.prompt.submit({ text: '[ctm] a wake-up', wait: false, origin: { kind: 'plugin' } } as never)
    const r = await call($, 'add', { title: 'x', inputs: [1] })
    expect(r).toContain('[1] the real one')
  })

  test('two adds at once get two ids', async ($, on) => {
    const { seen } = world(on)
    await start($)
    const [a, b] = await Promise.all([call($, 'add', { title: 'one' }), call($, 'add', { title: 'two' })])
    expect([a, b].map(x => /Saved as (S\d)/.exec(x)?.[1]).sort()).toEqual(['S1', 'S2'])
    expect(seen.get(`${own('sess-1')}/S2.json`)?.title).toBeTruthy()
  })
})

describe('changing', () => {
  test('running claims it; another session is refused unless it forces', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await call($, 'add', { title: 'Shared', scope: 'device' })
    expect(await call($, 'update', { id: 'D1', status: 'running' })).toBe('D1 "Shared" saved: status open → running. Now running in this session.')
    expect(seen.get(`${DEV}/D1.json`)!.claimedBy).toBe('sess-1')

    seen.session = 'sess-2'
    expect(await call($, 'update', { id: 'D1', status: 'running' })).toMatch(/^Refused: D1 "Shared" is running in another session/)
    expect(await call($, 'update', { id: 'D1', status: 'running', force: true })).toMatch(/taken over from another session/)
    expect(seen.get(`${DEV}/D1.json`)!.claimedBy).toBe('sess-2')
    // Its own session's ones are not there for another session.
    expect(await call($, 'show', { id: 'S1' })).toMatch(/^There is no side quest S1/)
  })

  test('moving to device-wide gives a new id and leaves a mark that leads there', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await call($, 'add', { title: 'Move me' })
    expect(await call($, 'update', { id: 'S1', scope: 'device', addNote: 'any session may do it' })).toMatch(/^S1 "Move me" is now D1 \(device-wide/)
    expect(seen.get(`${own('sess-1')}/S1.json`)!.movedTo).toBe('D1')
    const d1 = seen.get(`${DEV}/D1.json`)!
    expect([d1.scope, d1.owner, d1.change]).toEqual(['device', '', 'moved here from S1, note added'])
    expect(await call($, 'show', { id: 'S1' })).toMatch(/^D1 – Move me/)
    const list = await call($, 'list')
    expect(list).toMatch(/1 open, 0 running, 0 done/)
    expect(list).toContain('- D1 [open] Move me – device-wide')
    expect(list).not.toContain('S1 [')
  })

  test('show has everything, list leaves out the done ones', async ($, on) => {
    world(on)
    await start($)
    await typed($, 'Please write the release notes for 2.0 later.')
    await call($, 'add', { title: 'Release notes', inputs: [1], summary: 'For 2.0', notes: 'Ask about the date' })
    await call($, 'add', { title: 'Old thing' })
    await call($, 'update', { id: 'S2', status: 'done', addNote: 'Done already' })
    const shown = await call($, 'show', { id: 'S1' })
    expect(shown).toContain('Summary: For 2.0')
    expect(shown).toContain('Notes: Ask about the date')
    expect(shown).toContain('[1] Please write the release notes for 2.0 later.')
    const list = await call($, 'list')
    expect(list).toContain('S1 [open] Release notes')
    expect(list).not.toContain('Old thing')
    expect(await call($, 'list', { status: 'all' })).toContain('S2 [done] Old thing')
  })
})

describe('the end-of-work reminder', () => {
  test('stops once, again only when something new is open', async ($, on) => {
    const { seen } = world(on)
    await start($)
    expect(await stop($)).toBeUndefined()
    await call($, 'add', { title: 'First' })
    const first = await stop($)
    expect(first).toMatch(/^\[sidequests\] Before you finish: 1 side quest still open:\n- S1 \[open\] First/)
    expect(await stop($)).toBeUndefined()

    await call($, 'add', { title: 'Second' })
    const second = await stop($)
    expect(second).toContain('2 side quests still open')
    // The agent's own changes bring no new stop.
    await call($, 'update', { id: 'S2', status: 'running' })
    expect(await stop($)).toBeUndefined()
    // Another session's change does.
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2'))
    expect(await stop($)).toContain('- D1 [open] Quest D1 – device-wide')
    expect(await stop($)).toBeUndefined()
  })

  test('is off with the option', { options: { stopHint: false } }, async ($, on) => {
    world(on)
    await start($)
    await call($, 'add', { title: 'First' })
    expect(await stop($)).toBeUndefined()
  })
})

describe('waking', () => {
  test('an idle session hears of another session\'s changes, bundled', async ($, on) => {
    const { seen, clock } = world(on)
    await start($)
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2'))
    await clock.advance(5_000)
    expect(seen.prompts).toEqual([])
    await clock.advance(10_000)
    seen.put(`${DEV}/D2.json`, quest('D2', 'sess-2', { title: 'Second one' }))
    await clock.advance(25_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/^\[sidequests\] While this session was idle, another session changed side quests it can see:\n- D1 "Quest D1": new \(now open\)\n- D2 "Second one": new \(now open\)/)
    // Its turn: the reminder has nothing new.
    await turnStart($)
    expect(await stop($)).toBeUndefined()
    await turnEnd($)
    await clock.advance(60_000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('not by its own changes, nor while it works', async ($, on) => {
    const { seen, clock } = world(on)
    await start($)
    await call($, 'add', { title: 'Mine', scope: 'device' })
    await clock.advance(60_000)
    expect(seen.prompts).toEqual([])
    await turnStart($)
    seen.put(`${DEV}/D2.json`, quest('D2', 'sess-2'))
    await clock.advance(60_000)
    // Its reminder at the end covers what came while it worked.
    expect(await stop($)).toContain('D2 [open] Quest D2')
    await turnEnd($)
    await clock.advance(60_000)
    expect(seen.prompts).toEqual([])
  })

  test('what was there at the start wakes nobody', async ($, on) => {
    const { seen, clock } = world(on)
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2'))
    await start($)
    await clock.advance(60_000)
    expect(seen.prompts).toEqual([])
  })

  test('with "new", only new or reopened ones wake', { options: { wakeIdle: 'new' } }, async ($, on) => {
    const { seen, clock } = world(on)
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2'))
    await start($)
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2', { status: 'running', claimedBy: 'sess-2', updatedAt: NOW + 1, change: 'status open → running' }))
    await clock.advance(60_000)
    expect(seen.prompts).toEqual([])
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2', { status: 'open', updatedAt: NOW + 2, change: 'status running → open' }))
    await clock.advance(60_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toContain('- D1 "Quest D1": status running → open (now open)')
  })
})

describe('the pane', () => {
  const PANE = {
    plugin: 'sidequests',
    component: 'Pane',
    requestId: 'sidequests',
    surface: 'terminal',
    props: { title: 'Sidequests', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  } as const

  test('lists them, opens one and sets its status', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await typed($, 'Look at the flaky CI job some time.')
    await call($, 'add', { title: 'Flaky CI', inputs: [1] })
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2', { status: 'done' }))
    expect(((await $.command.run({ command: 'sidequests', args: '' } as never)) as { text?: string }).text).toBe('Sidequests pane opened.')
    const ui = await $.ui.mount(PANE as never)
    expect((await ui.find({ type: 'Text', text: /^Sidequests – / } as never))?.text).toBe('Sidequests – 1 open · 0 running · 1 done')
    expect(await ui.find({ key: 'row:D1' } as never)).toBeUndefined() // done ones hidden
    await ui.press({ key: 'row:S1' } as never)
    expect((await ui.find({ type: 'Text', text: /^1\. / } as never))?.text).toBe('1. Look at the flaky CI job some time.')
    await ui.press({ key: 'done:S1' } as never)
    expect(seen.get(`${own('sess-1')}/S1.json`)!.status).toBe('done')
    expect(seen.told.join('\n')).toContain('[The user did this in the sidequests pane.] S1 \\"Flaky CI\\" saved: status open → done.')
    await ui.press({ key: 'back' } as never)
    await ui.press({ key: 'done-toggle' } as never)
    expect(await ui.find({ key: 'row:D1' } as never)).toBeTruthy()
    await ui.unmount()
  })

  test('speaks German', async ($, on) => {
    world(on, { lang: 'de_DE.UTF-8' })
    await start($)
    await call($, 'add', { title: 'Etwas' })
    await $.command.run({ command: 'sidequests', args: '' } as never)
    const ui = await $.ui.mount(PANE as never)
    expect((await ui.find({ type: 'Text', text: /^Sidequests – / } as never))?.text).toBe('Sidequests – 1 offen · 0 laufend · 0 erledigt')
    await ui.unmount()
  })
})

describe('where classic hooks and the system prompt are passed by (an organization\'s security default)', () => {
  test('the reminder comes as a prompt after the turn, once', async ($, on) => {
    const { seen, clock } = world(on)
    await start($)
    await turnStart($)
    await call($, 'add', { title: 'Later' })
    await turnEnd($)
    await clock.advance(2_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/^\[sidequests\] You have finished your turn, and 1 side quest is still open:\n- S1 \[open\] Later/)
    // That prompt's turn ends: nothing new, nothing more.
    await turnStart($)
    await turnEnd($)
    await clock.advance(2_000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('not where classic.Stop came, nor after an interrupted turn', async ($, on) => {
    const { seen, clock } = world(on)
    await start($)
    await turnStart($)
    await call($, 'add', { title: 'Later' })
    expect(await stop($)).toContain('S1 [open] Later')
    await turnEnd($)
    await clock.advance(2_000)
    expect(seen.prompts).toEqual([])
    await turnStart($)
    await call($, 'add', { title: 'Second' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as never)
    await clock.advance(2_000)
    expect(seen.prompts).toEqual([])
  })

  test('the briefing comes beside the first prompt when no system prompt section was asked', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await typed($, 'first')
    await typed($, 'second')
    expect(seen.contexts[0]?.join('\n')).toMatch(/^\[sidequests\] Sidequests \(plugin\): park what has nothing to do/)
    expect(seen.contexts[1]).toBeUndefined()
  })

  test('no briefing beside a prompt once the system prompt section was asked', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await $.prompt.compose({ sections: [] } as never)
    await typed($, 'first')
    expect(seen.contexts[0]).toBeUndefined()
  })
})

describe('a session nobody watches (claude --bg, -p, the SDK)', () => {
  test('is never woken and reminded only of its own side quests', async ($, on) => {
    const { seen, clock } = world(on, { env: { CLAUDE_CODE_SESSION_ATTENDED: '0' } })
    await start($)
    seen.put(`${DEV}/D1.json`, quest('D1', 'sess-2'))
    await clock.advance(60_000)
    expect(seen.prompts).toEqual([])
    expect(await stop($)).toBeUndefined()
    await call($, 'add', { title: 'Own one' })
    const text = await stop($)
    expect(text).toContain('S1 [open] Own one')
    expect(text).not.toContain('D1')
    // One it runs counts as its own.
    await call($, 'update', { id: 'D1', status: 'running' })
    seen.put(`${DEV}/D2.json`, quest('D2', 'sess-2'))
    await call($, 'add', { title: 'Another' })
    const again = await stop($)
    expect(again).toContain('D1 [running in this session]')
    expect(again).not.toContain('D2')
  })
})
