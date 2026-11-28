// sidequests – the agent parks what has nothing to do with its current work (above all
// something the user drops in) as a side quest and picks it up later.
//
// A side quest has a title, a status (open, running, done), a summary, a free notes field,
// a stack of user inputs – copied by the plugin from the user's prompts, word for word, so
// the agent never types them again – and a stack of the agent's own notes.
//
// Where: one JSON file per side quest under `<CLAUDE_CONFIG_DIR or ~/.claude>/sidequests/`:
// `session/<session id>/S<n>.json` belongs to one session (it stays there through an exit
// and --resume), `device/D<n>.json` is for every session on this machine. $.fs deletes and
// renames nothing, so a side quest moved to the other scope leaves its old file as a mark
// (`movedTo`).
//
// Every TICK_MS the plugin looks at the two folders (a listing; a file is read only when its
// time changed). A change another session made wakes this session when it is idle, bundled
// for `bundleSeconds`. When the agent has finished its work (classic.Stop) it is stopped once
// and shown what is still open; again only when something new is open.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { Entry, KeptPrompt, PaneRow, Scope, Sidequest, Status } from '../types'
import { langOf, msg } from './i18n'
import type { Lang } from './i18n'

const PREFIX = 'mcp__sidequests__'
const T_ADD = `${PREFIX}add`
const T_UPDATE = `${PREFIX}update`
const T_LIST = `${PREFIX}list`
const T_SHOW = `${PREFIX}show`
const COMMAND = 'sidequests'
const PANE = 'sidequests'

const TICK_MS = 5_000
// After the turn ended: how long before the reminder goes out as a prompt of its own.
const REMIND_DELAY_MS = 1_000
// The user's prompts kept for `inputs`: the newest PROMPTS_KEPT, at most PROMPTS_CHARS together.
const PROMPTS_KEPT = 20
const PROMPTS_CHARS = 200_000
// One input or note; a title, a summary, the notes field.
const ENTRY_CHARS = 100_000
const TEXT_CHARS = 20_000
const TITLE_CHARS = 200
const PANE_COLUMNS = 84
const PANE_MAX_ROWS = 40
const STATUSES: readonly Status[] = ['open', 'running', 'done']

const PROMPTS = { plugin: 'sidequests', key: 'prompts' } as const
const SHOWN = { plugin: 'sidequests', key: 'shown' } as const
const paneRows = atom({ plugin: 'sidequests', key: 'pane' } as const, [] as PaneRow[], { shape: 'pane-1' })
const paneView = atom({ plugin: 'sidequests', key: 'view' } as const, '', { shape: 'view-1' })
const paneShowDone = atom({ plugin: 'sidequests', key: 'showDone' } as const, false, { shape: 'done-1' })

// ---------------------------------------------------------------- Options and module state

let stopHint = true
let wakeMode: 'all' | 'new' | 'off' = 'all'
let bundleMs = 30_000
let configuredLanguage = 'auto'
let userLang: Lang = 'en'

let base: string | null | undefined // <config>/sidequests; undefined: not looked up yet
let busy = false // a turn of the main agent runs
let ticker: { cancel: () => void } | null = null
let ticking = false
let paneOpen = false
let prompts: { session: string; list: KeptPrompt[] } | null = null
let shownCache: { session: string; seen: Record<string, number> } | null = null
// Nobody watches this session (`claude --bg`, `claude -p`, the SDK): it is never woken and
// reminded only of its own side quests.
let unattended = false
let interactive = true
// The engine raised classic.Stop / prompt.compose to this plugin. Where an organization's
// security default is seated, it passes both by the plugins a person installs: the reminder
// then comes as a prompt after the turn, the briefing as context on the first prompt.
let stopHeard = false
let composeHeard = false
let briefedSession = ''

// What the scans saw: file -> its time and content (null: not readable).
const known = new Map<string, { mtimeMs: number; q: Sidequest | null }>()
// Folders scanned once: a file new in one of these is a change, the first scan only learns.
const seeded = new Set<string>()
// Changes other sessions made while this one was idle: id -> the line for the wake-up.
const pending = new Map<string, string>()
let pendingSince: number | null = null

// ---------------------------------------------------------------- Small helpers

async function safe<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch {
    return undefined
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function toast($: EngineInterface, text: string): void {
  void Promise.resolve()
    .then(() => $.ui.toast(text))
    .catch(() => undefined)
}

// One change at a time in this process: two calls in parallel would take the same id.
let chain: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn)
  chain = run.catch(() => undefined)
  return run
}

async function sessionId($: EngineInterface): Promise<string> {
  return (await safe(() => $.session.id())) ?? ''
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)} […cut, ${text.length - max} more characters]` : text
}

function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function ago(lang: Lang, ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 1) return msg(lang, 'justNow')
  if (min < 60) return msg(lang, 'min')(min)
  const h = Math.floor(min / 60)
  if (h < 24) return msg(lang, 'hmin')(h, min % 60)
  return msg(lang, 'dh')(Math.floor(h / 24), h % 24)
}

function agoEn(ms: number): string {
  return ago('en', ms)
}

// The person's language: the option, else Claude Code's language setting, else the
// system's (LANG), else English.
async function resolveLang($: EngineInterface): Promise<Lang> {
  const chosen = langOf(configuredLanguage === 'auto' ? '' : configuredLanguage)
  if (chosen) return chosen
  const setting = await safe(() => $.settings.read({ key: 'language' }))
  const fromSetting = langOf(typeof setting === 'string' ? setting : '')
  if (fromSetting) return fromSetting
  for (const v of [await safe(() => $.env.get('LC_ALL')), await safe(() => $.env.get('LC_MESSAGES')), await safe(() => $.env.get('LANG'))]) {
    const l = langOf(v)
    if (l) return l
  }
  return 'en'
}

// ---------------------------------------------------------------- Where the files are

async function baseDir($: EngineInterface): Promise<string | null> {
  if (base !== undefined) return base
  const configDir = (await safe(() => $.env.get('CLAUDE_CONFIG_DIR')))?.replace(/[\\/]+$/, '')
  const home = await safe(() => $.env.get('HOME'))
  const profile = await safe(() => $.env.get('USERPROFILE'))
  const isWindows = (await safe(() => $.env.get('OS'))) === 'Windows_NT'
  const homeDir = (isWindows ? profile || home : home || profile)?.replace(/[\\/]+$/, '')
  const dir = configDir || (homeDir ? `${homeDir}/.claude` : '')
  base = dir ? `${dir}/sidequests` : null
  return base
}

type Dirs = { sid: string; device: string; session: string }

async function dirs($: EngineInterface): Promise<Dirs> {
  const root = await baseDir($)
  if (!root) throw new Error('no folder for the side quests (neither CLAUDE_CONFIG_DIR nor HOME is set)')
  const sid = await sessionId($)
  const name = sid.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
  return { sid, device: `${root}/device`, session: `${root}/session/${name}` }
}

// ---------------------------------------------------------------- Reading and writing

function str(v: unknown, max = TEXT_CHARS): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}

function entries(v: unknown): Entry[] {
  if (!Array.isArray(v)) return []
  return v
    .filter((x): x is { text: unknown; at: unknown } => !!x && typeof x === 'object')
    .map(x => ({ text: typeof x.text === 'string' ? x.text : '', at: typeof x.at === 'number' ? x.at : 0 }))
    .filter(x => x.text !== '')
}

// A file's content as a side quest; null when it is not one.
function parse(text: string): Sidequest | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || !/^[SD]\d+$/.test(o.id)) return null
  const scope: Scope = o.scope === 'device' ? 'device' : 'session'
  const status: Status = STATUSES.includes(o.status as Status) ? (o.status as Status) : 'open'
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return {
    v: 1,
    id: o.id,
    scope,
    owner: str(o.owner),
    title: str(o.title, TITLE_CHARS) || o.id,
    status,
    summary: str(o.summary),
    notes: str(o.notes),
    inputs: entries(o.inputs),
    agentNotes: entries(o.agentNotes),
    claimedBy: str(o.claimedBy),
    createdAt: num(o.createdAt),
    createdBy: str(o.createdBy),
    updatedAt: num(o.updatedAt),
    updatedBy: str(o.updatedBy),
    change: str(o.change, 500),
    ...(typeof o.movedTo === 'string' && o.movedTo ? { movedTo: o.movedTo } : {}),
  }
}

async function readFile($: EngineInterface, path: string): Promise<Sidequest | null> {
  const text = await safe(() => $.fs.read(path))
  return text === undefined ? null : parse(text)
}

async function save($: EngineInterface, path: string, q: Sidequest): Promise<void> {
  await $.fs.write(path, `${JSON.stringify(q, null, 2)}\n`)
  const st = await safe(() => $.fs.stat(path))
  known.set(path, { mtimeMs: st?.mtimeMs ?? -1, q })
}

type Change = { before: Sidequest | null; q: Sidequest }
type Scan = { list: Sidequest[]; changes: Change[] }

// One folder: its side quests (moved ones included) and what changed since the last scan.
async function scanDir($: EngineInterface, dir: string): Promise<Scan> {
  const list: Sidequest[] = []
  const changes: Change[] = []
  const wasSeeded = seeded.has(dir)
  const found = (await safe(() => $.fs.list(dir))) ?? []
  for (const f of found) {
    if (f.kind !== 'file' || !/^[SD]\d+\.json$/.test(f.name)) continue
    const path = `${dir}/${f.name}`
    const before = known.get(path)
    if (before && before.mtimeMs === f.mtimeMs) {
      if (before.q) list.push(before.q)
      continue
    }
    const q = await readFile($, path)
    known.set(path, { mtimeMs: f.mtimeMs, q })
    if (!q) continue
    list.push(q)
    if (wasSeeded && before?.q?.updatedAt !== q.updatedAt) changes.push({ before: before?.q ?? null, q })
  }
  seeded.add(dir)
  return { list, changes }
}

type Visible = {
  sid: string
  dirs: Dirs
  session: Sidequest[]
  device: Sidequest[]
  // Something changed in the folders since the last scan (by anyone).
  changed: boolean
}

// What this session sees: its own side quests and the device-wide ones. A change another
// session made is noted for the wake-up while this session is idle.
async function visible($: EngineInterface): Promise<Visible> {
  const d = await dirs($)
  const own = await scanDir($, d.session)
  const dev = await scanDir($, d.device)
  const changes = [...own.changes, ...dev.changes]
  if (changes.length) noteForeign(d.sid, changes, await $.clock.now())
  const alive = (q: Sidequest) => !q.movedTo
  return {
    sid: d.sid,
    dirs: d,
    session: own.list.filter(alive).sort(byId),
    device: dev.list.filter(alive).sort(byId),
    changed: changes.length > 0,
  }
}

function byId(a: Sidequest, b: Sidequest): number {
  return Number(a.id.slice(1)) - Number(b.id.slice(1))
}

function noteForeign(sid: string, changes: Change[], now: number): void {
  if (busy || wakeMode === 'off' || unattended) return
  for (const c of changes) {
    if (c.q.updatedBy === sid || c.q.movedTo) continue
    if (wakeMode === 'new' && !(c.q.status === 'open' && c.before?.status !== 'open')) continue
    pending.set(c.q.id, `- ${label(c.q)}: ${c.q.change || 'changed'} (now ${statusEn(c.q, sid)})`)
    if (pendingSince === null) pendingSince = now
  }
}

// The side quest `id` names (S… this session's, D… device-wide); a moved one leads on.
async function find($: EngineInterface, raw: string, d?: Dirs): Promise<{ q: Sidequest; path: string } | null> {
  const dd = d ?? (await dirs($))
  let id = raw.trim().toUpperCase()
  for (let hop = 0; hop < 3; hop++) {
    if (!/^[SD]\d+$/.test(id)) return null
    const path = `${id.startsWith('D') ? dd.device : dd.session}/${id}.json`
    const q = await readFile($, path)
    if (!q) return null
    if (!q.movedTo) return { q, path }
    // Moved into a session: only that session finds it there.
    if (q.movedTo.startsWith('S') && q.owner !== dd.sid) return null
    id = q.movedTo
  }
  return null
}

async function nextNumber($: EngineInterface, dir: string, letter: 'S' | 'D'): Promise<number> {
  const found = (await safe(() => $.fs.list(dir))) ?? []
  let max = 0
  for (const f of found) {
    const m = new RegExp(`^${letter}(\\d+)\\.json$`).exec(f.name)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

// Writes a new side quest under the next free id of its scope. Device-wide, another session
// may take the same id at the same moment: the plugin reads its file back and moves on.
async function create($: EngineInterface, d: Dirs, fields: Omit<Sidequest, 'id' | 'owner'>): Promise<{ q: Sidequest; path: string }> {
  const letter = fields.scope === 'device' ? 'D' : 'S'
  const dir = fields.scope === 'device' ? d.device : d.session
  let n = await nextNumber($, dir, letter)
  for (let attempt = 0; attempt < 6; attempt++, n++) {
    const id = `${letter}${n}`
    const path = `${dir}/${id}.json`
    if (await safe(() => $.fs.exists(path))) continue
    const q: Sidequest = { ...fields, id, owner: fields.scope === 'device' ? '' : d.sid }
    await save($, path, q)
    if (fields.scope === 'session') return { q, path }
    const back = await readFile($, path)
    if (back && back.createdBy === q.createdBy && back.createdAt === q.createdAt) return { q, path }
  }
  throw new Error('found no free id')
}

// ---------------------------------------------------------------- The user's prompts

async function keptPrompts($: EngineInterface, sid: string): Promise<KeptPrompt[]> {
  if (prompts?.session === sid) return prompts.list
  const kept = await safe(() => $.state.get(PROMPTS))
  const v = kept?.value
  prompts = { session: sid, list: v && v.session === sid && Array.isArray(v.list) ? v.list : [] }
  return prompts.list
}

async function remember($: EngineInterface, text: string): Promise<void> {
  const sid = await sessionId($)
  const list = [...(await keptPrompts($, sid)), { text, at: await $.clock.now() }]
  while (list.length > PROMPTS_KEPT) list.shift()
  let total = list.reduce((s, p) => s + p.text.length, 0)
  while (list.length > 1 && total > PROMPTS_CHARS) total -= list.shift()!.text.length
  prompts = { session: sid, list }
  await safe(() => $.state.set(PROMPTS, { session: sid, list }))
}

// The user's prompts, newest first. Those this process saw, else (a resumed session, a
// reloaded plugin that lost them) what the transcript holds.
async function userPrompts($: EngineInterface, need: number): Promise<KeptPrompt[]> {
  const sid = await sessionId($)
  const kept = [...(await keptPrompts($, sid))].reverse()
  if (kept.length >= need) return kept
  const got = await safe(() => $.session.messages({ last: 400 }))
  const rows = Array.isArray(got) ? got : []
  const fromTranscript = rows
    .filter(m => m.role === 'user' && !(m.toolResults?.length) && m.text.trim() !== '' && !/^\s*[<[]/.test(m.text))
    .map(m => ({ text: m.text, at: 0 }))
    .reverse()
  return fromTranscript.length > kept.length ? fromTranscript : kept
}

type InputRef = { n: number; from?: string; to?: string }

function inputRefs(v: unknown): InputRef[] | string {
  if (v === undefined || v === null) return []
  const list = Array.isArray(v) ? v : [v]
  const refs: InputRef[] = []
  for (const x of list) {
    if (x === 'latest') refs.push({ n: 1 })
    else if (typeof x === 'number' || (typeof x === 'string' && /^\d+$/.test(x))) refs.push({ n: Number(x) })
    else if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>
      const n = o.n === undefined ? 1 : Number(o.n)
      refs.push({ n, ...(typeof o.from === 'string' && o.from ? { from: o.from } : {}), ...(typeof o.to === 'string' && o.to ? { to: o.to } : {}) })
    } else return `"${JSON.stringify(x)}" is not an input: give 1 (the latest user message), 2 (the one before) …, or { n, from, to }.`
  }
  for (const r of refs) if (!Number.isInteger(r.n) || r.n < 1) return `${r.n} is not an input number: 1 is the latest user message.`
  return refs
}

// Where `word` stands in `text` from `start` on: exactly, else ignoring case.
function locate(text: string, word: string, start: number): number {
  const exact = text.indexOf(word, start)
  if (exact >= 0) return exact
  return text.toLowerCase().indexOf(word.toLowerCase(), start)
}

async function resolveInputs($: EngineInterface, v: unknown): Promise<{ entries: Entry[]; error?: undefined } | { error: string }> {
  const refs = inputRefs(v)
  if (typeof refs === 'string') return { error: refs }
  if (refs.length === 0) return { entries: [] }
  const list = await userPrompts($, Math.max(...refs.map(r => r.n)))
  const now = await $.clock.now()
  const out: Entry[] = []
  for (const r of refs) {
    const p = list[r.n - 1]
    if (!p) return { error: `There is no user message ${r.n} back: the plugin has ${list.length}.` }
    let start = 0
    let end = p.text.length
    if (r.from) {
      start = locate(p.text, r.from, 0)
      if (start < 0) return { error: `"${r.from}" is not in user message ${r.n} (${oneLine(p.text, 80)}).` }
    }
    if (r.to) {
      const at = locate(p.text, r.to, start)
      if (at < 0) return { error: `"${r.to}" is not in user message ${r.n} after the start (${oneLine(p.text, 80)}).` }
      end = at + r.to.length
    }
    const text = p.text.slice(start, end).trim()
    if (text) out.push({ text: cap(text, ENTRY_CHARS), at: p.at || now })
  }
  return { entries: out }
}

// ---------------------------------------------------------------- Texts for the model

function label(q: Sidequest): string {
  return `${q.id} "${oneLine(q.title, 80)}"`
}

function statusEn(q: Sidequest, sid: string): string {
  if (q.status !== 'running') return q.status
  if (!q.claimedBy) return 'running'
  return q.claimedBy === sid ? 'running in this session' : 'running in another session'
}

function line(q: Sidequest, sid: string, now: number): string {
  const where = q.scope === 'device' ? 'device-wide' : 'this session'
  return `- ${q.id} [${statusEn(q, sid)}] ${oneLine(q.title, 100)} – ${where}, ${q.inputs.length} input${q.inputs.length === 1 ? '' : 's'}, ${q.agentNotes.length} note${q.agentNotes.length === 1 ? '' : 's'}, updated ${agoEn(now - q.updatedAt)}${q.summary ? ` – ${oneLine(q.summary, 120)}` : ''}`
}

function full(q: Sidequest, sid: string, now: number): string {
  const out = [
    `${q.id} – ${q.title}`,
    `Status: ${statusEn(q, sid)} · ${q.scope === 'device' ? 'device-wide' : 'this session'} · created ${agoEn(now - q.createdAt)}${q.createdBy && q.createdBy !== sid ? ' by another session' : ''} · updated ${agoEn(now - q.updatedAt)}${q.updatedBy && q.updatedBy !== sid ? ' by another session' : ''}${q.change ? ` (${q.change})` : ''}`,
    '',
    `Summary: ${q.summary || '–'}`,
    `Notes: ${q.notes || '–'}`,
    '',
    `User inputs (${q.inputs.length}, word for word):`,
    ...(q.inputs.length ? q.inputs.map((x, i) => `[${i + 1}] ${x.text}`) : ['–']),
    '',
    `Agent notes (${q.agentNotes.length}):`,
    ...(q.agentNotes.length ? q.agentNotes.map((x, i) => `[${i + 1}] ${x.text}`) : ['–']),
  ]
  return out.join('\n')
}

// Open for this session: open ones (its own and the device-wide ones) and those running here.
// A session nobody watches counts only its own and those it runs.
function openFor(v: Visible): Sidequest[] {
  const mine = (q: Sidequest) => q.status === 'running' && q.claimedBy === v.sid
  return [...v.session.filter(q => q.status === 'open' || mine(q)), ...v.device.filter(q => (!unattended && q.status === 'open') || mine(q))]
}

const BRIEFING = [
  'Sidequests (plugin): park what has nothing to do with your current work instead of doing it now or losing it.',
  `- The user drops in something unrelated (a message while you work, an aside): park it with ${T_ADD} – a title and inputs: [1] (1 = the user's latest message, 2 = the one before; { n, from, to } copies only the part from the words "from" to "to"). The plugin copies the user's words; never retype them. Add a summary and notes where useful, then carry on with your work.`,
  `- Your own finds that do not belong to the task (a bug seen in passing, a follow-up) as well: ${T_ADD} with note.`,
  `- scope "session" (default) stays with this session, also after --resume; "device" is for every session on this machine.`,
  `- Before you work on one, set it running with ${T_UPDATE} (that claims it; another session's claim is refused); when finished, done with a short addNote of the outcome. ${T_LIST} and ${T_SHOW} show them.`,
  '- When you have finished, the plugin reminds you once of open side quests: work on those that make sense now, else tell the user they are waiting.',
].join('\n')

function reminderText(open: Sidequest[], sid: string, now: number, afterTurn = false): string {
  const n = `${open.length} side quest${open.length === 1 ? '' : 's'}`
  return [
    afterTurn ? `[sidequests] You have finished your turn, and ${n} ${open.length === 1 ? 'is' : 'are'} still open:` : `[sidequests] Before you finish: ${n} still open:`,
    ...open.map(q => line(q, sid, now)),
    '',
    `Work on those that make sense now (${T_SHOW} has everything; set one running with ${T_UPDATE} before you start, and done with a short addNote when finished). Device-wide ones are for any session: take one only if it fits here. Otherwise end your turn and tell the user in one line which side quests are waiting. This reminder comes once; again only when something new is open.`,
  ].join('\n')
}

// ---------------------------------------------------------------- The end-of-work reminder

async function keptShown($: EngineInterface, sid: string): Promise<Record<string, number>> {
  if (shownCache?.session === sid) return shownCache.seen
  const kept = await safe(() => $.state.get(SHOWN))
  const v = kept?.value
  shownCache = { session: sid, seen: v && v.session === sid && v.seen && typeof v.seen === 'object' ? { ...v.seen } : {} }
  return shownCache.seen
}

async function markShown($: EngineInterface, sid: string, open: Sidequest[]): Promise<void> {
  const seen = Object.fromEntries(open.map(q => [q.id, q.updatedAt]))
  shownCache = { session: sid, seen }
  await safe(() => $.state.set(SHOWN, { session: sid, seen }))
}

// The reminder, when something is open that it did not show yet (or another session changed
// since); null otherwise. What it shows counts as shown.
async function reminder($: EngineInterface, afterTurn = false): Promise<string | null> {
  const v = await visible($)
  const open = openFor(v)
  const seen = await keptShown($, v.sid)
  const fresh = open.filter(q => !(q.id in seen) || (seen[q.id] !== q.updatedAt && q.updatedBy !== v.sid))
  await markShown($, v.sid, open)
  if (fresh.length === 0) return null
  return reminderText(open, v.sid, await $.clock.now(), afterTurn)
}

// The reminder as a prompt of its own, once the turn has ended (classic.Stop was passed by).
async function remindAfterTurn($: EngineInterface): Promise<void> {
  if (busy) return
  const text = await reminder($, true)
  if (!text || busy) return
  busy = true // until turn.start / turn.complete take over
  const r = await safe(() => $.prompt.submit({ text }))
  if (!r || r.drop !== undefined) busy = false
}

// ---------------------------------------------------------------- Waking an idle session

async function tick($: EngineInterface): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const v = await visible($)
    if (busy) {
      pending.clear()
      pendingSince = null
    }
    if (paneOpen && v.changed) await safe(() => refreshPane($, v))
    if (!busy && pending.size > 0 && pendingSince !== null && (await $.clock.now()) - pendingSince >= bundleMs) await wake($, v)
  } catch {
    // the next tick tries again
  } finally {
    ticking = false
  }
}

async function wake($: EngineInterface, v: Visible): Promise<void> {
  const lines = [...pending.values()]
  pending.clear()
  pendingSince = null
  const open = openFor(v)
  const now = await $.clock.now()
  const text = [
    `[sidequests] While this session was idle, another session changed side quests it can see:`,
    ...lines,
    '',
    open.length ? `Open for this session now (${open.length}):` : 'Nothing is open for this session now.',
    ...open.map(q => line(q, v.sid, now)),
    '',
    `Work on one only if it fits this session: set it running with ${T_UPDATE} first to claim it (a claim another session holds is refused). Otherwise there is nothing to do – end your turn with one short line.`,
  ].join('\n')
  busy = true // until turn.start / turn.complete take over
  const r = await safe(() => $.prompt.submit({ text }))
  if (!r || r.drop !== undefined) {
    busy = false
    return
  }
  await markShown($, v.sid, open)
}

// ---------------------------------------------------------------- Changing a side quest

type Patch = {
  title?: string
  status?: Status
  summary?: string
  notes?: string
  addInputs?: Entry[]
  addNote?: string
  scope?: Scope
  force?: boolean
}

type Outcome = { ok: true; q: Sidequest; text: string } | { ok: false; text: string }

async function change($: EngineInterface, id: string, patch: Patch): Promise<Outcome> {
  return serial(async () => {
    const d = await dirs($)
    const found = await find($, id, d)
    if (!found) return { ok: false, text: `There is no side quest ${id.trim().toUpperCase()} (this session's are S…, device-wide ones D…; ${T_LIST} shows them).` }
    const old = found.q
    const q: Sidequest = { ...old, inputs: [...old.inputs], agentNotes: [...old.agentNotes] }
    const now = await $.clock.now()
    const what: string[] = []
    if (patch.status === 'running' && old.status === 'running' && old.claimedBy && old.claimedBy !== d.sid) {
      if (!patch.force) {
        return { ok: false, text: `Refused: ${label(old)} is running in another session (updated ${agoEn(now - old.updatedAt)}). Leave it to that session; only if the user asks you to take it over, pass force: true.` }
      }
      q.claimedBy = d.sid
      what.push('taken over from another session')
    } else if (patch.status && patch.status !== old.status) {
      q.status = patch.status
      q.claimedBy = patch.status === 'running' ? d.sid : patch.status === 'open' ? '' : old.claimedBy
      what.push(`status ${old.status} → ${patch.status}`)
    }
    if (patch.title !== undefined && patch.title.trim() && patch.title.trim() !== old.title) {
      q.title = patch.title.trim().slice(0, TITLE_CHARS)
      what.push('title')
    }
    if (patch.summary !== undefined && patch.summary !== old.summary) {
      q.summary = patch.summary.slice(0, TEXT_CHARS)
      what.push('summary')
    }
    if (patch.notes !== undefined && patch.notes !== old.notes) {
      q.notes = patch.notes.slice(0, TEXT_CHARS)
      what.push('notes')
    }
    if (patch.addInputs?.length) {
      q.inputs.push(...patch.addInputs)
      what.push(`${patch.addInputs.length} user input${patch.addInputs.length === 1 ? '' : 's'} added`)
    }
    if (patch.addNote?.trim()) {
      q.agentNotes.push({ text: cap(patch.addNote.trim(), ENTRY_CHARS), at: now })
      what.push('note added')
    }
    const moving = patch.scope !== undefined && patch.scope !== old.scope
    if (what.length === 0 && !moving) return { ok: true, q: old, text: `${label(old)}: nothing changed.` }
    q.updatedAt = now
    q.updatedBy = d.sid
    q.change = what.join(', ')
    if (!moving) {
      await save($, found.path, q)
      return { ok: true, q, text: `${label(q)} saved: ${q.change}. Now ${statusEn(q, d.sid)}.` }
    }
    // Into the other scope under a new id; the old file stays as a mark that leads there.
    const scope = patch.scope as Scope
    const moved = await create($, d, { ...q, scope, change: [`moved here from ${old.id}`, ...what].join(', ') })
    await save($, found.path, { ...old, owner: scope === 'session' ? d.sid : old.owner, movedTo: moved.q.id, updatedAt: now, updatedBy: d.sid, change: `moved to ${moved.q.id}` })
    return {
      ok: true,
      q: moved.q,
      text: `${label(old)} is now ${moved.q.id} (${scope === 'device' ? 'device-wide: every session on this machine sees it' : 'this session\'s'})${what.length ? `; ${what.join(', ')}` : ''}. Now ${statusEn(moved.q, d.sid)}.`,
    }
  })
}

// ---------------------------------------------------------------- The pane

function paneRow(q: Sidequest, sid: string, lang: Lang, now: number): PaneRow {
  return {
    id: q.id,
    scope: q.scope,
    title: q.title,
    status: q.status,
    claim: q.status !== 'running' || !q.claimedBy ? 'none' : q.claimedBy === sid ? 'mine' : 'other',
    summary: q.summary,
    notes: q.notes,
    inputs: q.inputs.map(x => cap(x.text, 2_000)),
    agentNotes: q.agentNotes.map(x => cap(x.text, 2_000)),
    updated: msg(lang, 'updated')(ago(lang, now - q.updatedAt)),
  }
}

const ORDER: Record<Status, number> = { running: 0, open: 1, done: 2 }

async function refreshPane($: EngineInterface, given?: Visible): Promise<void> {
  const v = given ?? (await visible($))
  const now = await $.clock.now()
  const rows = [...v.session, ...v.device]
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt - a.updatedAt)
    .map(q => paneRow(q, v.sid, userLang, now))
  await update($, paneRows, () => rows)
}

async function placePane($: EngineInterface): Promise<boolean> {
  const rows = await read($, paneRows)
  const viewed = await read($, paneView)
  const showDone = await read($, paneShowDone)
  const r = rows.find(x => x.id === viewed)
  const shownRows = rows.filter(x => showDone || x.status !== 'done').length
  const wanted = r
    ? 16 + Math.min(20, r.inputs.length * 2 + r.agentNotes.length * 2)
    : 8 + 2 * Math.max(1, shownRows)
  const res = await safe(() => $.ui.open({ id: PANE, title: msg(userLang, 'paneTitle'), focus: true, closeOnEscape: true, rows: Math.min(PANE_MAX_ROWS, wanted), columns: PANE_COLUMNS }))
  return res?.isPlaced === true
}

async function openPane($: EngineInterface, id = ''): Promise<boolean> {
  paneOpen = true
  await update($, paneView, () => id)
  await refreshPane($)
  return placePane($)
}

function tellModel($: EngineInterface, text: string): Promise<unknown> {
  return safe(() => $.session.append({ message: { type: 'user', content: [{ type: 'text', text: `[The user did this in the sidequests pane.] ${text}` }] } } as never))
}

// /sidequests list: the side quests as text for the person.
async function textList($: EngineInterface, withDone: boolean): Promise<string> {
  const v = await visible($)
  const now = await $.clock.now()
  const all = [...v.session, ...v.device].filter(q => withDone || q.status !== 'done')
  if (all.length === 0) return msg(userLang, 'listNone')
  const count = (s: Status) => [...v.session, ...v.device].filter(q => q.status === s).length
  return [
    `${msg(userLang, 'paneTitle')} – ${msg(userLang, 'header')(count('open'), count('running'), count('done'))}`,
    ...all.map(q => `${q.id}  [${msg(userLang, 'status')(q.status)}] ${oneLine(q.title, 70)} · ${msg(userLang, 'scope')(q.scope)} · ${msg(userLang, 'updated')(ago(userLang, now - q.updatedAt))}`),
  ].join('\n')
}

// ---------------------------------------------------------------- The plugin

export const register: Register = (on, options) => {
  // A fresh start: a reload (or a test) runs register again.
  base = undefined
  busy = false
  ticker = null
  ticking = false
  paneOpen = false
  prompts = null
  shownCache = null
  known.clear()
  seeded.clear()
  pending.clear()
  pendingSince = null
  userLang = 'en'
  unattended = false
  interactive = true
  stopHeard = false
  composeHeard = false
  briefedSession = ''
  stopHint = options.stopHint !== false
  const mode = String(options.wakeIdle ?? 'all').trim().toLowerCase()
  wakeMode = mode === 'off' || mode === 'new' ? mode : 'all'
  const seconds = Number(options.bundleSeconds ?? 30)
  bundleMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 30_000
  configuredLanguage = String(options.language ?? 'auto').trim().toLowerCase() || 'auto'

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'add',
      description:
        'Sidequests: parks something that does not belong to your current work as a side quest, to pick up later. For what the user drops in ' +
        'while you work on something else: pass inputs and the plugin copies the user\'s words itself – never retype them. Returns the id ' +
        '(S… this session\'s, D… device-wide).',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'A short heading.' },
          inputs: {
            type: 'array',
            description:
              'User messages to copy word for word: 1 = the user\'s latest message, 2 = the one before … An object { n, from, to } copies ' +
              'only the part of message n from the words "from" up to and including "to" (either may be left out).',
            items: {
              anyOf: [
                { type: 'integer', minimum: 1 },
                {
                  type: 'object',
                  properties: { n: { type: 'integer', minimum: 1 }, from: { type: 'string' }, to: { type: 'string' } },
                  additionalProperties: false,
                },
              ],
            },
          },
          summary: { type: 'string', description: 'What it is about, in a few words.' },
          notes: { type: 'string', description: 'The free notes field.' },
          note: { type: 'string', description: 'A first entry for the stack of your own notes.' },
          scope: { type: 'string', enum: ['session', 'device'], description: 'session (default): this session\'s, also after --resume. device: every session on this machine sees it.' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'update',
      description:
        'Sidequests: changes a side quest – status (running claims it for this session; done when finished), title, summary, the notes ' +
        'field (replaced), more user inputs (copied like add\'s inputs), one more note of yours, or its scope (moves it: a new id).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'S… or D…' },
          status: { type: 'string', enum: ['open', 'running', 'done'] },
          title: { type: 'string' },
          summary: { type: 'string' },
          notes: { type: 'string', description: 'Replaces the notes field.' },
          addInputs: { type: 'array', description: 'As add\'s inputs: 1 = the user\'s latest message …', items: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'object', properties: { n: { type: 'integer', minimum: 1 }, from: { type: 'string' }, to: { type: 'string' } }, additionalProperties: false }] } },
          addNote: { type: 'string', description: 'One more entry on the stack of your notes (an outcome, a finding).' },
          scope: { type: 'string', enum: ['session', 'device'], description: 'Move it to this session or make it device-wide.' },
          force: { type: 'boolean', description: 'Take over one running in another session – only when the user asks.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'list',
      description: 'Sidequests: lists this session\'s and the device-wide side quests – id, status, title, counts. Open and running ones by default.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'running', 'done', 'active', 'all'], description: 'active (default) = open and running.' },
          scope: { type: 'string', enum: ['session', 'device', 'all'], description: 'all by default.' },
        },
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'show',
      description: 'Sidequests: one side quest in full – summary, notes, every user input word for word, your notes.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'S… or D…' } }, required: ['id'], additionalProperties: false },
      isDeferred: false,
    })
    await $.command.register({ name: COMMAND, description: 'Side quests: the pane (list, open one, set its status); list; show <id>' })
    userLang = await resolveLang($)
    interactive = e.isInteractive !== false
    const attended = await safe(() => $.env.get('CLAUDE_CODE_SESSION_ATTENDED'))
    const entry = (await safe(() => $.env.get('CLAUDE_CODE_ENTRYPOINT'))) ?? ''
    unattended = !interactive || attended === '0' || entry.startsWith('sdk-')
    // The first scan only learns what is there: nothing that was there wakes anyone.
    await safe(() => visible($))
    pending.clear()
    pendingSince = null
    ticker?.cancel()
    ticker = $.clock.every(TICK_MS, () => void tick($))
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    composeHeard = true
    const r = await next(e)
    return { sections: [...r.sections, { id: 'sidequests:info', text: BRIEFING, scope: 'session' as const }] }
  }).catch(($, e, next) => next(e))

  // The user's own prompts, for `inputs`: typed (also while a turn runs) or from Remote Control.
  on('prompt.submit', async ($, e, next) => {
    const kind = e.origin?.kind
    if (!((kind === 'composer' || kind === 'bridge' || kind === 'sdk') && !e.command && !e.isMeta && e.text.trim())) return next(e)
    await safe(() => remember($, e.text))
    // No system prompt section reached the model so far: the briefing once, beside this prompt.
    const sid = await sessionId($)
    if (composeHeard || briefedSession === sid) return next(e)
    briefedSession = sid
    return next({ ...e, context: [...(e.context ?? []), `[sidequests] ${BRIEFING}`] })
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      busy = true
      stopHeard = false
      pending.clear()
      pendingSince = null
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    busy = false
    // The turn ended normally and no classic.Stop reached this plugin: remind after it.
    if (stopHint && interactive && !stopHeard && !e.isAborted && e.reason === 'answer') {
      $.clock.after(REMIND_DELAY_MS, () => void safe(() => remindAfterTurn($)))
    }
    return r
  })

  // Finished: stopped once with what is still open.
  on('classic.Stop', async ($, e, next) => {
    stopHeard = true
    const r = await next(e)
    if (!stopHint || r.block || r.preventContinuation) return r
    const text = await safe(() => reminder($))
    return text ? { ...r, block: text } : r
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- The model's tools

  on('tool.call', { tool: T_ADD }, async ($, e) => {
    const a = e as unknown as Record<string, unknown>
    const title = typeof a.title === 'string' ? a.title.trim() : ''
    if (!title) return { result: 'Not saved: a title is needed.' }
    const got = await resolveInputs($, a.inputs)
    if (got.error !== undefined) return { result: `Not saved: ${got.error}` }
    const scope: Scope = a.scope === 'device' ? 'device' : 'session'
    const made = await serial(async () => {
      const d = await dirs($)
      const now = await $.clock.now()
      const note = typeof a.note === 'string' && a.note.trim() ? [{ text: cap(a.note.trim(), ENTRY_CHARS), at: now }] : []
      return create($, d, {
        v: 1,
        scope,
        title: title.slice(0, TITLE_CHARS),
        status: 'open',
        summary: str(a.summary),
        notes: str(a.notes),
        inputs: got.entries,
        agentNotes: note,
        claimedBy: '',
        createdAt: now,
        createdBy: d.sid,
        updatedAt: now,
        updatedBy: d.sid,
        change: 'new',
      })
    })
    toast($, msg(userLang, 'toastAdded')(made.q.id, oneLine(made.q.title, 60)))
    if (paneOpen) void safe(() => refreshPane($))
    const copied = got.entries.map((x, i) => `  [${i + 1}] ${oneLine(x.text, 90)}`)
    return {
      result: [
        `Saved as ${made.q.id} (${scope === 'device' ? 'device-wide' : 'this session'}, open): "${made.q.title}".`,
        ...(copied.length ? [`User inputs copied (${copied.length}) – check they are the right ones:`, ...copied] : []),
        'Carry on with your work; the plugin reminds you when you have finished.',
      ].join('\n'),
    }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'Sidequests: could not save it.' }))

  on('tool.call', { tool: T_UPDATE }, async ($, e) => {
    const a = e as unknown as Record<string, unknown>
    const id = typeof a.id === 'string' ? a.id : ''
    if (!id.trim()) return { result: 'Not changed: an id is needed (S… or D…).' }
    const got = await resolveInputs($, a.addInputs)
    if (got.error !== undefined) return { result: `Not changed: ${got.error}` }
    const status = STATUSES.includes(a.status as Status) ? (a.status as Status) : undefined
    const out = await change($, id, {
      ...(status ? { status } : {}),
      ...(typeof a.title === 'string' ? { title: a.title } : {}),
      ...(typeof a.summary === 'string' ? { summary: a.summary } : {}),
      ...(typeof a.notes === 'string' ? { notes: a.notes } : {}),
      ...(got.entries.length ? { addInputs: got.entries } : {}),
      ...(typeof a.addNote === 'string' ? { addNote: a.addNote } : {}),
      ...(a.scope === 'device' || a.scope === 'session' ? { scope: a.scope } : {}),
      ...(a.force === true ? { force: true } : {}),
    })
    if (paneOpen) void safe(() => refreshPane($))
    return { result: out.text }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'Sidequests: could not change it.' }))

  on('tool.call', { tool: T_LIST }, async ($, e) => {
    const a = e as unknown as Record<string, unknown>
    const status = typeof a.status === 'string' ? a.status : 'active'
    const scope = typeof a.scope === 'string' ? a.scope : 'all'
    const v = await visible($)
    const now = await $.clock.now()
    const all = [...(scope === 'device' ? [] : v.session), ...(scope === 'session' ? [] : v.device)]
    const shown = all.filter(q => status === 'all' || (status === 'active' ? q.status !== 'done' : q.status === status))
    const count = (s: Status) => all.filter(q => q.status === s).length
    const head = `Side quests (${scope === 'all' ? 'this session\'s S…, device-wide D…' : scope === 'device' ? 'device-wide' : 'this session\'s'}): ${count('open')} open, ${count('running')} running, ${count('done')} done.`
    return { result: [head, ...(shown.length ? shown.map(q => line(q, v.sid, now)) : ['None here.'])].join('\n') }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'Sidequests: could not read them.' }))

  on('tool.call', { tool: T_SHOW }, async ($, e) => {
    const a = e as unknown as Record<string, unknown>
    const id = typeof a.id === 'string' ? a.id : ''
    const d = await dirs($)
    const found = await find($, id, d)
    if (!found) return { result: `There is no side quest ${id.trim().toUpperCase()} (${T_LIST} shows them).` }
    return { result: full(found.q, d.sid, await $.clock.now()) }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'Sidequests: could not read it.' }))

  // ---------------------------------------------------------------- /sidequests

  on('command.run', { command: COMMAND }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/).filter(Boolean)
    const u = <K extends Parameters<typeof msg>[1]>(key: K) => msg(userLang, key)
    try {
      const v = verb.toLowerCase()
      if (v === '' || v === 'pane' || v === 'ui') {
        if (await openPane($)) return { text: u('paneOpened') }
        return { text: await textList($, false) }
      }
      if (v === 'list' || v === 'ls' || v === 'all') return { text: await textList($, true) }
      if (v === 'show' && rest[0]) {
        const d = await dirs($)
        const found = await find($, rest[0], d)
        return { text: found ? full(found.q, d.sid, await $.clock.now()) : u('noSuch')(rest[0].toUpperCase()) }
      }
      if (/^[sd]\d+$/i.test(v)) {
        if (await openPane($, v.toUpperCase())) return { text: u('paneOpened') }
        const d = await dirs($)
        const found = await find($, v, d)
        return { text: found ? full(found.q, d.sid, await $.clock.now()) : u('noSuch')(v.toUpperCase()) }
      }
      return { text: u('usage') }
    } catch (err) {
      return { text: u('toastRefused')(errorText(err)) }
    }
  })

  // ---------------------------------------------------------------- The pane

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const rows = await read($, paneRows)
    const viewed = await read($, paneView)
    const showDone = await read($, paneShowDone)
    const u = <K extends Parameters<typeof msg>[1]>(key: K) => msg(userLang, key)
    const keyed = e.surface === 'terminal'
    const hint = (key: string) => (keyed ? [<Text dimColor>{` (${key})`}</Text>] : [])
    const focus = (key: string) => void safe(() => $.ui.focus({ requestId: PANE, key }))
    const mark = (r: PaneRow) =>
      r.status === 'done' ? <Text dimColor>✓</Text> : r.status === 'running' ? <Text color="warning">▶</Text> : <Text color="success">○</Text>
    const statusText = (r: PaneRow) => (r.claim === 'mine' ? u('claimMine') : r.claim === 'other' ? u('claimOther') : u('status')(r.status))

    const show = (id: string) => async () => {
      await update($, paneView, () => id)
      await placePane($)
      focus('back')
    }
    const back = async () => {
      const from = viewed
      await update($, paneView, () => '')
      await placePane($)
      if (from) focus(`row:${from}`)
    }
    const toggleDone = async () => {
      await update($, paneShowDone, x => !x)
      await placePane($)
    }
    const act = (r: PaneRow, patch: Patch, said: string) => async () => {
      const out = await change($, r.id, patch)
      if (!out.ok) return toast($, u('toastRefused')(oneLine(out.text, 200)))
      await refreshPane($)
      if (out.q.id !== r.id) await update($, paneView, () => out.q.id)
      await placePane($)
      toast($, said.replace('{id}', out.q.id))
      await tellModel($, out.text)
    }

    const current = viewed ? rows.find(r => r.id === viewed) : undefined

    // ---- One side quest
    if (viewed) {
      if (!current) {
        return (
          <Box flexDirection="column">
            <Box flexDirection="row">
              <Button key="back" hotkey="b" autoFocus onPress={back}>
                {`← ${u('paneBack')}`}
                {...hint('b')}
              </Button>
            </Box>
            <Text dimColor>{u('paneGone')}</Text>
          </Box>
        )
      }
      const r = current
      const block = (title: string, items: string[]) => (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>{title}</Text>
          {items.length === 0 ? <Text dimColor>{u('paneEmpty')}</Text> : items.map((x, i) => <Text wrap="wrap" maxLines={6}>{`${i + 1}. ${x}`}</Text>)}
        </Box>
      )
      return (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Button key="back" hotkey="b" autoFocus onPress={back}>
              {`← ${u('paneBack')}`}
              {...hint('b')}
            </Button>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text bold wrap="wrap">
              {mark(r)}
              {` ${r.id}  ${r.title}`}
            </Text>
            <Text dimColor wrap="truncate-end">{`${statusText(r)} · ${u('scope')(r.scope)} · ${r.updated}`}</Text>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text bold>{u('paneSummary')}</Text>
            <Text wrap="wrap" maxLines={4} {...(r.summary ? {} : { dimColor: true })}>{r.summary || u('paneEmpty')}</Text>
            <Text bold>{u('paneNotes')}</Text>
            <Text wrap="wrap" maxLines={6} {...(r.notes ? {} : { dimColor: true })}>{r.notes || u('paneEmpty')}</Text>
          </Box>
          {block(u('paneInputs'), r.inputs)}
          {block(u('paneAgentNotes'), r.agentNotes)}
          <Box flexDirection="row" marginTop={1}>
            <Button key={`open:${r.id}`} hotkey="o" onPress={act(r, { status: 'open' }, msg(userLang, 'toastStatus')('{id}', u('status')('open')))}>
              {u('paneSetOpen')}
              {...hint('o')}
            </Button>
            <Text> </Text>
            <Button key={`running:${r.id}`} hotkey="r" onPress={act(r, { status: 'running', force: true }, msg(userLang, 'toastStatus')('{id}', u('status')('running')))}>
              {u('paneSetRunning')}
              {...hint('r')}
            </Button>
            <Text> </Text>
            <Button key={`done:${r.id}`} hotkey="d" variant="primary" onPress={act(r, { status: 'done' }, msg(userLang, 'toastStatus')('{id}', u('status')('done')))}>
              {u('paneSetDone')}
              {...hint('d')}
            </Button>
          </Box>
          <Box flexDirection="row">
            <Button
              key={`move:${r.id}`}
              hotkey="m"
              onPress={act(r, { scope: r.scope === 'device' ? 'session' : 'device' }, msg(userLang, 'toastMoved')(r.id, u('scope')(r.scope === 'device' ? 'session' : 'device')))}
            >
              {r.scope === 'device' ? u('paneToSession') : u('paneToDevice')}
              {...hint('m')}
            </Button>
          </Box>
          <Box marginTop={1}>
            <Text dimColor>{keyed ? u('paneHelpDetail') : u('paneHelpDetailTouch')}</Text>
          </Box>
        </Box>
      )
    }

    // ---- The list
    const count = (s: PaneRow['status']) => rows.filter(r => r.status === s).length
    const listed = rows.filter(r => showDone || r.status !== 'done')
    return (
      <Box flexDirection="column">
        <Text bold>{`${u('paneTitle')} – ${u('header')(count('open'), count('running'), count('done'))}`}</Text>
        <Text dimColor>{keyed ? u('paneHelp') : u('paneHelpTouch')}</Text>
        {rows.length === 0 && (
          <Box marginTop={1}>
            <Text dimColor>{u('paneNone')}</Text>
          </Box>
        )}
        {rows.length > 0 && listed.length === 0 && (
          <Box marginTop={1}>
            <Text dimColor>{u('paneNoneOpen')}</Text>
          </Box>
        )}
        {listed.map((r, i) => (
          <Box key={`box:${r.id}`} flexDirection="column" marginTop={1}>
            <Button key={`row:${r.id}`} plain {...(i < 9 ? { hotkey: String(i + 1) } : {})} {...(i === 0 ? { autoFocus: true as const } : {})} onPress={show(r.id)}>
              {mark(r)}
              <Text bold>{` ${r.id}`}</Text>
              {`  ${oneLine(r.title, 64)}`}
            </Button>
            <Text dimColor wrap="truncate-end">{`${keyed && i < 9 ? '   ' : ''}${statusText(r)} · ${u('scope')(r.scope)} · ${u('counts')(r.inputs.length, r.agentNotes.length)} · ${r.updated}`}</Text>
          </Box>
        ))}
        <Box flexDirection="row" marginTop={1}>
          <Button key="done-toggle" hotkey="h" onPress={toggleDone}>
            {u('paneShowDone')(showDone)}
            {...hint('h')}
          </Button>
        </Box>
      </Box>
    )
  })

  // Esc on a side quest goes back to the list; on the list it closes the pane.
  on('ui.close', async ($, e, next) => {
    if (e.id !== PANE) return next(e)
    const viewed = await read($, paneView)
    if (e.origin.kind === 'person' && viewed) {
      await update($, paneView, () => '')
      await placePane($)
      void safe(() => $.ui.focus({ requestId: PANE, key: `row:${viewed}` }))
      return { deny: 'sidequests: back to the list' }
    }
    const r = await next(e)
    paneOpen = false
    return r
  })
}
