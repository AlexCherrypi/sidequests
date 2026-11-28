# sidequests

A Claude Code plugin for side quests. Claude is working on something, and you drop in
something completely unrelated. Instead of switching tracks or losing it, Claude parks it
as a side quest – your words copied by the plugin as you wrote them, so Claude never types
them again – with a title, a summary and notes of its own, and carries on. When it has
finished its work it is reminded once: "there are 2 open side quests", and it works on
them or tells you they are waiting.

```
/plugin install sidequests --marketplace AlexCherrypi/sidequests
```

## A side quest

- a **title**, a **status** – open, running, done – a **summary** and a free **notes** field
- a stack of **your inputs**: the plugin keeps your last prompts (also those typed while
  Claude works) and copies the ones Claude names, whole or a part from some words to others
- a stack of **Claude's notes**: findings, the outcome when it is done
- a **scope**: this session's (`S1`, `S2` …; it stays with the session through an exit and
  `--resume`) or **device-wide** (`D1`, `D2` …; every session on this machine sees it)

## What Claude gets

| Tool | What it does |
| --- | --- |
| `add` | Parks a side quest: `title`, `inputs` (`[1]` = your latest message, `2` the one before, `{ n, from, to }` a part), `summary`, `notes`, `note`, `scope`. |
| `update` | Status, title, summary, notes (replaced), more inputs (`addInputs`), one more note (`addNote`), or the scope (moves it, with a new id). `running` claims it for the session; another session's claim is refused unless Claude passes `force` (only when you ask). |
| `list` | Open and running ones by default; `status`, `scope` to filter. |
| `show` | One side quest in full, every input word for word. |

A short section in the system prompt tells Claude when to park something.

## Reminded, and woken

- **At the end of its work** (the Stop hook) Claude is stopped once with what is still open:
  this session's open ones, the device-wide open ones, and those running in this session.
  It comes again only when something new is open, or another session changed one – never
  for Claude's own changes.
- **While a session is idle**, a change another session makes to a side quest it can see –
  a device-wide one, or one of its own – wakes it with a message saying what changed.
  Changes within `bundleSeconds` (30) go out as one. The session that made the change is not
  woken, nor one that is working (its reminder at the end covers it). That is what a
  device-wide session does that works through what other sessions park.
- **A session nobody watches** – `claude --bg`, `claude -p`, the SDK
  (`CLAUDE_CODE_SESSION_ATTENDED=0` or an `sdk-*` entry point) – is never woken, and its
  reminder names only its own side quests and those it runs.

### Under an organization's security default

On Team and Enterprise plans Claude Code seats its built-in security default
(`cc-plugin-sec-default@builtin`) outermost in the hook chain. It keeps classic hooks and the
system prompt out of reach of the plugins a person installs: their `classic.Stop` and
`prompt.compose` hooks are passed by. sidequests notices and takes another road – the
reminder comes as a prompt of its own right after the turn, the briefing beside the first
prompt of the session. An administrator who seats the plugin in the organization's tier
(managed `enabledPlugins` plus `extraKnownMarketplaces`, or `prependPlugins`) gets the plain
Stop hook back.

## /sidequests

`/sidequests` opens a pane: the list with status, scope and counts (`h` shows the done ones);
Enter or `1`–`9` opens one – summary, notes, your inputs, Claude's notes – where `o`, `r`, `d`
set it open, running or done and `m` moves it between this session and device-wide. Claude is
told what you changed there. `/sidequests list` and `/sidequests show <id>` answer as text. In
English and German.

## Options

| Option | Default | |
| --- | --- | --- |
| `stopHint` | on | The reminder at the end of Claude's work. |
| `wakeIdle` | `all` | Wake an idle session on every change (`all`), only on new or reopened ones (`new`), or never (`off`). |
| `bundleSeconds` | 30 | Changes within this time go out as one message. |
| `language` | `auto` | The pane, `/sidequests` and the toasts: `en`, `de`, or Claude Code's language setting, else `LANG`. What Claude reads stays English. |

## Where it is kept

One JSON file per side quest under `$CLAUDE_CONFIG_DIR` (else `~/.claude`)`/sidequests/`:
`device/D<n>.json` and `session/<session id>/S<n>.json`. A side quest moved to the other
scope leaves its old file behind as a mark that leads to the new id. The plugin looks at the
two folders every 5 seconds (a listing; a file is read only when its time changed).
