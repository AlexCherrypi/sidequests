// What the person reads, in English and German. English is the fallback for a language
// or a text not here. What the model reads (tool descriptions, tool results, the briefing,
// the reminder, the wake-up) stays English: it reads that most reliably.

export type Lang = 'en' | 'de'

type Status = 'open' | 'running' | 'done'
type Scope = 'session' | 'device'

const en = {
  // Spans
  justNow: 'just now',
  min: (n: number) => `${n} min ago`,
  hmin: (h: number, m: number) => `${h} h ${m} min ago`,
  dh: (d: number, h: number) => `${d} d ${h} h ago`,
  updated: (span: string) => `updated ${span}`,

  status: (s: Status): string => ({ open: 'open', running: 'running', done: 'done' })[s],
  scope: (s: Scope): string => (s === 'device' ? 'device-wide' : 'this session'),
  claimMine: 'running in this session',
  claimOther: 'running in another session',
  counts: (inputs: number, notes: number) =>
    `${inputs} input${inputs === 1 ? '' : 's'} · ${notes} note${notes === 1 ? '' : 's'}`,

  // The pane
  paneTitle: 'Sidequests',
  header: (open: number, running: number, done: number) => `${open} open · ${running} running · ${done} done`,
  paneHelp: 'Enter or 1–9 opens one · h shows/hides done ones · Esc closes',
  paneHelpTouch: 'Tap one to open it.',
  paneNone: 'No side quests yet. Claude parks one when you drop in something unrelated.',
  paneNoneOpen: 'Nothing open – h shows the done ones.',
  paneShowDone: (shown: boolean): string => (shown ? 'Hide done' : 'Show done'),
  paneBack: 'Back',
  paneSummary: 'Summary',
  paneNotes: 'Notes',
  paneInputs: 'Your inputs',
  paneAgentNotes: "Claude's notes",
  paneEmpty: '–',
  paneSetOpen: 'Open',
  paneSetRunning: 'Running',
  paneSetDone: 'Done',
  paneToDevice: 'Make device-wide',
  paneToSession: 'Move to this session',
  paneHelpDetail: 'o/r/d sets the status · m moves it · b or Esc goes back',
  paneHelpDetailTouch: 'The buttons set the status or move it.',
  paneGone: 'This side quest is gone.',

  // Toasts
  toastAdded: (id: string, title: string) => `Sidequest ${id} parked: ${title}`,
  toastStatus: (id: string, status: string) => `Sidequest ${id}: ${status}`,
  toastMoved: (id: string, to: string) => `Sidequest ${id} is now ${to}`,
  toastRefused: (why: string) => `Sidequests: ${why}`,

  // /sidequests
  usage: '/sidequests – opens the pane · /sidequests list – all of them as text · /sidequests show <id>',
  paneOpened: 'Sidequests pane opened.',
  noSuch: (id: string) => `There is no side quest ${id}.`,
  listNone: 'No side quests open.',
}

type Messages = typeof en

const de: Partial<Messages> = {
  justNow: 'gerade eben',
  min: n => `vor ${n} Min.`,
  hmin: (h, m) => `vor ${h} Std. ${m} Min.`,
  dh: (d, h) => `vor ${d} T. ${h} Std.`,
  updated: span => `geändert ${span}`,

  status: s => ({ open: 'offen', running: 'läuft', done: 'erledigt' })[s],
  scope: s => (s === 'device' ? 'geräteweit' : 'diese Sitzung'),
  claimMine: 'läuft in dieser Sitzung',
  claimOther: 'läuft in einer anderen Sitzung',
  counts: (inputs, notes) => `${inputs} Eingabe${inputs === 1 ? '' : 'n'} · ${notes} Notiz${notes === 1 ? '' : 'en'}`,

  paneTitle: 'Sidequests',
  header: (open, running, done) => `${open} offen · ${running} laufend · ${done} erledigt`,
  paneHelp: 'Enter oder 1–9 öffnet eine · h zeigt/verbirgt erledigte · Esc schließt',
  paneHelpTouch: 'Tippe eine an, um sie zu öffnen.',
  paneNone: 'Noch keine Sidequests. Claude legt eine an, wenn du etwas Fremdes dazwischenwirfst.',
  paneNoneOpen: 'Nichts offen – h zeigt die erledigten.',
  paneShowDone: shown => (shown ? 'Erledigte verbergen' : 'Erledigte zeigen'),
  paneBack: 'Zurück',
  paneSummary: 'Zusammenfassung',
  paneNotes: 'Notizen',
  paneInputs: 'Deine Eingaben',
  paneAgentNotes: 'Claudes Notizen',
  paneSetOpen: 'Offen',
  paneSetRunning: 'Läuft',
  paneSetDone: 'Erledigt',
  paneToDevice: 'Geräteweit machen',
  paneToSession: 'In diese Sitzung holen',
  paneHelpDetail: 'o/r/d setzt den Status · m verschiebt · b oder Esc zurück',
  paneHelpDetailTouch: 'Die Knöpfe setzen den Status oder verschieben sie.',
  paneGone: 'Diese Sidequest gibt es nicht mehr.',

  toastAdded: (id, title) => `Sidequest ${id} geparkt: ${title}`,
  toastStatus: (id, status) => `Sidequest ${id}: ${status}`,
  toastMoved: (id, to) => `Sidequest ${id} ist jetzt ${to}`,
  toastRefused: why => `Sidequests: ${why}`,

  usage: '/sidequests – öffnet die Pane · /sidequests list – alle als Text · /sidequests show <id>',
  paneOpened: 'Sidequests-Pane geöffnet.',
  noSuch: id => `Eine Sidequest ${id} gibt es nicht.`,
  listNone: 'Keine offenen Sidequests.',
}

const TABLES: Record<Lang, Partial<Messages>> = { en, de }

// The text for `lang`, else the English one.
export function msg<K extends keyof Messages>(lang: Lang, key: K): Messages[K] {
  return (TABLES[lang][key] ?? en[key]) as Messages[K]
}

// "de_DE.UTF-8", "german", "Deutsch", "en" … → a language here, else null.
export function langOf(value: string | undefined | null): Lang | null {
  const v = (value ?? '').trim().toLowerCase()
  if (!v) return null
  if (/^(de|ger|deu|deutsch)/.test(v)) return 'de'
  if (/^(en|eng)/.test(v)) return 'en'
  return null
}
