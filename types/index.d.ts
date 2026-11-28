// A side quest: one file of its own, `<config>/sidequests/device/D<n>.json` (device-wide) or
// `<config>/sidequests/session/<session id>/S<n>.json` (this session's).
export type Status = 'open' | 'running' | 'done'
export type Scope = 'session' | 'device'

// One user input (copied by the plugin, word for word) or one of the agent's notes.
export type Entry = { text: string; at: number }

export type Sidequest = {
  v: 1
  id: string
  scope: Scope
  // The session it belongs to (scope session); '' device-wide.
  owner: string
  title: string
  status: Status
  summary: string
  // The free field for notes, replaced as a whole.
  notes: string
  inputs: Entry[]
  agentNotes: Entry[]
  // The session that set it running; '' none.
  claimedBy: string
  createdAt: number
  createdBy: string
  updatedAt: number
  updatedBy: string
  // What changed last, for the other sessions ("status running → done").
  change: string
  // Moved to another scope: the new id. The file stays as this mark ($.fs deletes nothing).
  movedTo?: string
}

// A prompt the user typed, as the plugin keeps it for `inputs`.
export type KeptPrompt = { text: string; at: number }

// One side quest as the pane draws it.
export type PaneRow = {
  id: string
  scope: Scope
  title: string
  status: Status
  // Running in this session, or in another one.
  claim: 'none' | 'mine' | 'other'
  summary: string
  notes: string
  inputs: string[]
  agentNotes: string[]
  // "updated 5 min ago"
  updated: string
}

declare module 'claude-code' {
  interface PluginState {
    sidequests: {
      // The user's last prompts in this session, newest last.
      prompts: { session: string; list: KeptPrompt[] } | null
      // What the end-of-work reminder showed last: id -> updatedAt.
      shown: { session: string; seen: Record<string, number> } | null
      pane: Shaped<PaneRow[]>
      // The side quest the pane shows; '' the list.
      view: Shaped<string>
      // The pane lists done ones too.
      showDone: Shaped<boolean>
    }
  }
}
