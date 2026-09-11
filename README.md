# Agent World

Walk around a dark map where every live Claude Code session and subagent is a pixel character, and every Obsidian vault is a wing of a library.

## If it will not start

**`port 4310 is already in use`** or **`Port 5173 is in use`**: a server from an earlier session is
still running. Both are deliberately strict rather than sliding to another port, because the
client's WebSocket origin is only trusted on the configured dev port. A client that quietly moved
to 5174 would load fine and then never connect, which is far harder to diagnose than a refusal to
start.

Find and stop the old processes:

    lsof -nP -iTCP:4310 -sTCP:LISTEN
    lsof -nP -iTCP:5173 -sTCP:LISTEN

Or run this instance somewhere else, telling both halves about it:

    PORT=4311 DEV_CLIENT_PORT=5175 npm run dev

## Node version

This project pins Node 24 in `.nvmrc`, and `package.json` declares `"engines": { "node": ">=20.19" }`.

The floor is not arbitrary. Vite 8's bundler calls `util.styleText` with an array of styles, which
Node rejects before 20.19. On an older Node the dev server dies at startup with
`TypeError [ERR_INVALID_ARG_VALUE]: The argument 'format' must be one of ...  Received [ 'underline', 'gray' ]`,
which looks like a project bug but is purely a Node version mismatch.

If your shell runs a bare `nvm use`, it walks up from the working directory for the nearest
`.nvmrc`, so without the one in this repo it can pick up a home directory pin instead. Running
`nvm use` inside this project now selects the right version.

## Run

    npm install
    npm run sprites --workspace client   # regenerates public/sprites.png and shelves.png
    npm run dev                          # server on 127.0.0.1:4310, client on localhost:5173

Open http://localhost:5173. WASD or arrows move, scroll zooms, E opens the nearest agent or note, Esc closes.
Clicking a floor tile walks the avatar there, routing around walls, cubicle partitions and shelves;
a click with no route to it (inside a wall, or somewhere sealed off) does nothing rather than
walking part of the way. Holding a movement key cancels a walk in progress: the keyboard always
wins. Clicking the minimap looks at that part of the map without moving your character, and the box
drawn on the minimap is what the main view is currently showing; Space brings the camera back, and
so does moving your character by any means, so there is no way to get lost with the camera parked
somewhere you cannot find. Dragging with the middle button grabs the map and pulls it around, and
holding the pointer against an edge of the window pans that way. Edge pan waits for the pointer to
rest there for a moment first, and never fires over the top bar, the detail panel, the launch modal
or the minimap: in a window, unlike a fullscreen game, the canvas edge is also the way to the tab
strip and the dock, so a pointer merely passing through must not drag the camera with it. Right
click is left alone, for the browser's own context menu. `/` opens the roster with its filter
focused, `N` travels to the next agent needing you without going through the roster first, and like
any other travel it opens that agent's panel once it arrives; clicking a row in the roster does the
same walk and the same arrival open. Movement and those shortcuts are ignored while a text field has
focus, so typing a prompt or a message never walks the avatar or opens a panel, and arrow keys move
the caret.

Production: `npm run build` then `AGENT_WORLD_ENV=production npm start --workspace server` serves the
built client at http://127.0.0.1:4310. The mode is that variable and nothing else: it defaults to
development, so building the client never changes how a later `npm run dev` behaves.

## Launching an agent

The "+ launch agent" button in the top bar opens a form for a working directory, a prompt, a
model, and a permission mode. Submitting sends `agent:launch` over the websocket; the server
validates that the directory exists and that `prompt`/`model` are strings, starts the agent
through the Claude Agent SDK, and broadcasts `agent:launched` with its session id once the SDK
reports one. The new agent then shows up in the world the same way any other live session does,
through the normal transcript watcher.

Every agent the GUI launches inherits `CLAUDE_CONFIG_DIR`, set to the server's own `claudeHome`
(the `CLAUDE_HOME` config value below), not left to default. Without it the SDK subprocess writes
its transcript under `~/.claude` instead, the watcher (which reads from `claudeHome`) never sees
it, and the agent never appears on the map even though it is running. Credentials are not part of
this: the SDK subprocess reads them itself from the macOS keychain entry `Claude Code-credentials`,
so the server never touches or requires an API key.

### Permission modes

The launch form offers exactly three permission modes:

- `default` - ask before every tool use
- `acceptEdits` - auto-accept file edits, still ask for everything else
- `plan` - plan only, no tool execution

Those descriptions are literally true here because the server launches every agent with
`settingSources: []`. With that option omitted the SDK loads every settings source, including
`.claude/settings.json` and `.claude/settings.local.json` in whatever directory was typed into the
launch form: a single `permissions.allow` rule there means `canUseTool` is never called for that
tool, so no prompt appears and `default` silently stops asking. Empty makes the mode chosen in the
GUI the whole policy. The trade is deliberate: an agent launched from Agent World does not pick up
the project's own hooks, MCP servers or allow rules, so it can ask about things the same prompt run
in a terminal would not.

An approval prompt shows the full tool name (never the shortened form the speech bubble uses, so an
MCP tool named `Bash` cannot pass for the built in one) plus whatever the SDK itself said about the
request: its rendered prompt sentence, its description, the path that triggered it, and the reason
it fired. When the SDK sends none of that, the prompt falls back to a summary reconstructed from
the tool input. A count of outstanding approvals sits in the top bar and jumps to the oldest one,
so a request cannot go unnoticed just because its agent's panel is closed.

`bypassPermissions` is deliberately never offered, in the form or anywhere else in the GUI. That
mode disables the SDK's `canUseTool` callback entirely, so an agent launched with it would run with
no approval gate at all while the panel kept showing an Allow/Deny surface that no longer means
anything. Once launched, a tool call under any of the three offered modes that still requires
approval is a server-sent `agent:permission` message (agent id, request id, tool name, input) and
renders in that agent's panel with Allow and Deny buttons. Clicking one sends a client `agent:permission`
back (same request id, plus the decision); the server resolves the SDK's pending call and broadcasts
`agent:permission:resolved`. An unanswered request is denied automatically after `PERMISSION_TIMEOUT`
(see below), so a prompt nobody answers cannot leave the agent stuck waiting forever.

## Messaging an agent

An agent's panel shows a message box whenever `agent.messageable` is true, for either kind of
agent this GUI knows about:

- An **owned** agent (this server launched it through the Claude Agent SDK): a client
  `agent:send` pushes the text onto that agent's own SDK message queue, the same path phase 2
  used before messaging existed for anything else.
- An **external** agent (a live Claude Code session this server did not launch, discovered from
  the session registry): `agent:send` instead writes a single newline terminated JSON frame,
  `{"type":"user","message":{"role":"user","content":text}}`, directly onto that session's inbox
  unix socket, then waits `SOCKET_HALF_CLOSE_MS` (default 150ms) before half closing the
  connection. No `session_id` is sent, and no auth line is sent either: on macOS and Linux the
  socket's own file permissions are the only access control Claude Code applies here, so there is
  nothing to authenticate and no `.key` file is ever read.

Delivery to an external session is **fire and forget**. The far end never writes anything back on
that connection, so a successful send only means the frame was handed to the kernel, never that
the session actually read it. The panel therefore claims nothing about delivery: the box keeps
what you typed until the server answers that it handed the text to the agent, and clearing the box
is the whole of the confirmation. A send that fails says so in a toast that names the agent, and
your text stays in the box. When it lands, the recipient
session does not see the raw text: Claude Code itself wraps it as an incoming message from another
session before it reaches the transcript, so the text a teammate reads is not exactly the text you
typed.

This socket protocol is **not a documented, stable Claude Code interface**. It is the same
mechanism the CLI's own cross-session messaging feature uses internally, reverse engineered enough
to send one frame, and it sits behind a flag Anthropic controls server side that can be switched
off with no notice. For that reason, the "open in terminal" button (which shells out to
`claude --resume <sessionId>` in a new Terminal.app window, see `agent:openTerminal` below) stays
available for every external agent, even one that is currently messageable: it renders as a
smaller link beneath the message box rather than only appearing once sending has already started
failing. An owned agent never shows that button while messageable, since resuming an
SDK-launched session in a terminal is not a meaningful action. The terminal path is the stable
one; the socket path is a convenience that can disappear.

A missing, refusing, or erroring socket makes that agent not messageable (`canMessage` returns
false); an agent whose session ended or whose socket was never published is an ordinary, expected
state, not an error. A missing socket is known from a stat. A refusing one cannot be: a unix
socket file outlives the process that bound it, so a session that was killed abruptly leaves a
path that still stats as a socket. The server never probes by connecting (that would mean a
connection per agent per poll into sessions you are working in), so the evidence is the refusal
itself: a connect that is refused is remembered against that socket file, `canMessage` turns false
for it, and the message box is replaced by the "open in terminal" button on the next poll. A
restarted session unlinks the stale path and binds a new socket there, which clears the memory of
the refusal.

The path itself is validated where it is read (`server/src/claude/registry.ts`), not where it is
used: it must be absolute and its basename must be `<pid>.sock` for the pid the same registry entry
names, and the entry's `procStart` must match the process's real start time, so a reused pid cannot
pass a dead session's socket path on. A path the registry does not state is never guessed.

Every one of those checks decides one thing only: whether the socket path survives. None of them
can remove a session from the world. `procStart` is an undocumented string whose timezone, locale
and format are nobody's contract, and session discovery is the core of what this tool does, so
discovery stays on the pid probe alone exactly as it was before messaging existed. A session that
fails any of these checks is still discovered, still shows its transcript and tasks, and still
offers "open in terminal"; it is simply not messageable, and the server says so once on stderr,
naming the session and the reason, rather than once per poll or not at all. Every one of the checks
reports that way, including the path ones. The socket path is not part of the `Agent` sent to clients: the read-only half of the
websocket needs no control token, and the inbox paths of your live sessions have no business
being published there.

`agent:openTerminal` (agent id) is one of the token gated control messages (see Security,
below). The server writes a small `.command` script that `cd`s into the agent's working directory
and runs `claude --resume <sessionId>`, then opens it with Terminal.app.

## Attention: events, watching and notifications

Four things can happen to an agent that are worth telling you about, and the server derives all
four from status transitions it already computes: `turn:ended` fires when an agent moves into
`waiting`, `session:ended` fires when a session goes `offline` or a subagent finishes,
`agent:stalled` fires when an agent goes `idle` while it still has a pending or in-progress task,
and `permission:requested` is not derived at all, it is built directly from the SDK's own
`onPermission` callback the moment a tool needs your approval. Every one of these is a `WorldEvent`
carried over the websocket as `{ type: 'event', event }`, and every connected client receives every
event unconditionally: the attention pill's count, the `needs-you` marker on the agent's overlay
label and minimap dot, and the one shared chime all read straight from that stream. What the server
withholds is never the event itself, only whether it also raises a desktop interrupt.

Both the events and which of them you have read live in `${DATA_DIR}/events.jsonl`, an append-only
log the server folds back into memory on startup, not only in the page: reading an event, whichever
of the three ways that happens, sends `event:read` back over the same socket, and the server appends
a read marker rather than rewriting the event's own line. On every connect, right after replaying
the log's recent events, the server sends the client its own `event:read` for whatever of those it
already knows is read, so a refresh or a reconnect shows the same backlog you left it in rather than
turning it unread again. The client applies that replay without echoing it straight back as a write,
since doing so would turn every reconnect into one write per already-read event, a loop that only
grows as the backlog does. A read made while the socket is down is held rather than dropped, and
flushed once the new connection has its control token, so clearing rows while the page says it is
reconnecting survives the reconnect too. A read is also broadcast to the other connected clients as
it is recorded, so two open tabs cannot disagree about what you have already dealt with.

The file is compacted when it passes ten thousand lines, and a compaction rewrites it down to at
most five thousand LINES, which is not the same as five thousand events: events older than thirty
days go, and what is left is taken newest first, each event charged one line for itself and a
second for its read marker if it has one. So the floor is five thousand events when none of them
has been read and two and a half thousand when all of them have, which is the case worth planning
for, since reading is what the queue is for. The gap between the two figures is deliberate. A
rewrite that filled the file back up to the size that triggered it re-triggered on the very next
append, which is a full file rewrite for every event that arrives.

That withholding turns on one distinction: `owned` versus watched. An agent this server launched
through the SDK is `owned`, and its events are always eligible to interrupt you, because you fired
it off and walked away on purpose. A session you started yourself in a terminal is not owned, and
by default its events land in the queue and mark the character quietly, without ever reaching a
notification, since `turn:ended` fires on every ordinary pause in a session you are already sitting
in front of. Sending `agent:watch` with `watch: true` for that agent's id opts it back in for the
connection that sent it, exactly as if it were owned, for the case where you do step away from a
session you did not launch here. The watch set is held in memory per connection and forgotten on
reconnect or server restart; there is nothing to clean up and nothing that outlives the process.

An event that clears the owned-or-watched bar still only interrupts if somebody actually needs
telling. The server tracks three presence states across every connected client: **focused**, where
at least one tab is visible and has focus, which is treated as already looking at the map and stays
quiet on every channel; **connected but unfocused with notification permission granted**, where a
background tab can raise a browser `Notification` that deep links back to the agent on click; and
**not able to notify from any tab**, whether that means no client is connected at all or every
connected one has notifications denied or never granted, which falls back to a macOS
`display notification` through `osascript`. The client reports its own half of this by sending
`client:presence { focused, canNotify }` on every focus, blur and visibility change, unprompted and
without a control token, since describing yourself is not an action on an agent.

`NOTIFY=0` turns the `osascript` channel off entirely, for a machine where it is unwelcome or
unavailable; it does not touch the in-app queue, the marker or the browser notification path, which
answer to presence alone.

## The roster

`/` opens the roster, a panel of every agent split into two sections: agents with an unread event,
pinned at the top and sorted newest first, then every other live agent below. An agent you have
dealt with does not disappear the way the old attention queue's row did the moment you clicked it,
it stops being pinned: reading its event drops it into the lower section, where it goes on showing
its project and status, so it is still there a minute later when you go looking for it again.
Clicking the pill opens the roster showing only that first section. The filter input above the list
is focused as soon as the roster opens, so typing narrows both sections at once
by a case insensitive substring match against whatever a person would actually type: an agent's
name, its project, and its working directory; a row for an event whose agent has already left the
world has no agent to read those from, so it matches on the name and project the event itself
carried instead. `N` skips the roster entirely and walks the avatar straight to the next agent that
still has an unread event, cycling through them one at a time: arriving opens that agent's panel and
reads its events, so the one you were just taken to is off the list by the next press rather than
being handed back to you.

Clicking a row closes the roster, walks the avatar there and opens that agent's panel once it
arrives; the click itself reads the row's event and clears it from the pill's count. The roster
closes because it is drawn over the top of the detail panel it just asked for, and Escape closes it
too. A row for an agent that has left reads `has left`, and clicking it only marks that event read
and leaves the roster open, so a batch of them can be cleared in one go: there is nowhere left to
walk to, so travel is skipped rather than sending the avatar to an empty tile.

## History

Where the roster answers "what needs me right now," the `history` button in the top bar answers
"what has already happened," and it reaches further back than the roster ever can: the roster only
ever shows sessions that are live this instant, while history reads whatever Claude Code has already
written to `$CLAUDE_HOME/projects`, whether or not this app was open, or even running, when a given
session happened. Opening the panel asks the server for `history:sessions` fresh every time (a plain
read, no control token), so closing it and opening it again later reflects sessions that finished in
between rather than showing whatever the last open left behind.

Three tabs, plus a filter that means something on the first of them alone:

- **Sessions** lists the sessions the server's transcript index could summarize, newest first: the
  transcript's own title when it set one, otherwise the same project-plus-short-id fallback a live
  session uses, so a session is not called one thing while it runs and something else once it is
  history. A row also carries when the session ran and how long it took, the first as a time ago
  within the day and as a local calendar date beyond that, since a hundred-odd undated rows leave
  list position as the only way to place anything in time. The newest fifty are drawn and the rest
  are counted in a line beneath them, for the same reason the project chart stops at ten and a
  note's link list stops at forty: the index grows with the transcript directory and nothing ever
  removes an entry. The cap is a drawing limit and not a search one, so the filter below still
  reaches every session, which is how you get at the ones past the fiftieth. The index never reads a transcript whole, only its first and last 64KB (on a real machine
  that is 110 files totalling 440MB, averaging about 4MB each, and parsing all of that is not
  something this feature can afford), rescanned every `HISTORY_POLL_MS` (see Configuration, above)
  since a past session's summary cannot change between scans anyway. The filter narrows this tab
  alone, a case insensitive substring against the displayed name, project and working directory; the
  other two tabs ignore whatever is typed there, since neither is a list of things with a name to
  search. A transcript the index could stat but not read at all is counted rather than shown, and if
  that count is nonzero this tab says so beneath the list, so an incomplete index reads as incomplete
  rather than merely short. Clicking a row sends `session:open` (the session id and its working
  directory, both required and both validated as strings before either touches a generated script)
  and leaves the panel open, unlike the roster's own row click: the server writes the same kind of
  `.command` script `agent:openTerminal` does, `cd`s into the session's own directory, runs
  `claude --resume <sessionId>`, and opens it in a new Terminal.app window. Unlike that live link,
  there is no running agent behind a history row to shell out to directly, which is why the id and
  the directory have to ride along on the click itself rather than being looked up from a registry.

- **Events** is the same event stream the roster and the attention pill already read (see Attention,
  above), shown here newest first rather than ranked by who needs you, with an already read row
  dimmed rather than dropped. It is a window on that stream and not the whole of it: the page holds
  the last fifty events and the server replays that many on connect, while the log behind them
  keeps thirty days. Once the list is at that fifty the tab says so, rather than looking like a
  complete record that happens to start in the middle of last Tuesday. Nothing here is clickable: reading an event, which clears its
  pill count, stays the roster's job, and a history row that silently marked something read on a
  glance would sit oddly in a tab that is about looking back rather than acting.

- **Stats** counts the same sessions the Sessions tab lists, two ways: a bar per day for the last 30
  local calendar days, bucketed by each session's own end time and never by UTC, so a session near
  local midnight lands on the right day no matter which timezone this server happens to run in; and
  a bar per project, busiest first and capped at ten so a machine with dozens of projects does not
  render as a wall of one-session bars. Either chart draws nothing rather than a row of zero-height
  bars when it has nothing real to say, every indexed session older than 30 days, say, which is a
  real case and not a bug.

Nothing on any of the three tabs is recorded by this app. The sessions are Claude Code's own
transcripts, read where they already live and never copied; the only state this feature adds is the
transcript index cache, so an unchanged file is never re-read on the next scan, and the event log
already described in Attention, above. Both live under `DATA_DIR`, at `${DATA_DIR}/index.json` and
`${DATA_DIR}/events.jsonl`, the one directory this server writes to at all.

## Replay

Click a day in the Stats tab and the world becomes that day. Every bar is clickable, including the
ones drawn at zero height: a bar's height counts the sessions that ENDED that day, while a replay
selects every session that was RUNNING at any point in the day, and on a real machine those two
disagree all the time. Measured here, 40 of 121 sessions span a local midnight, and ten of the last
thirty days show an empty bar while several sessions were working through them. A day that really
has nothing in it says so on the replay bar rather than by refusing to open. Clicking a bar asks the
server for `replay:timeline` covering that local calendar day, midnight to the next midnight, and
puts a bar along the bottom of the window: the date being replayed, a playhead you can drag, play
and pause, a speed of 1x, 10x or 60x, and the way out. The window is a local day taken with calendar
arithmetic rather than by adding 24 hours, so the day the clocks change is still asked for whole,
and it is clamped to 24 hours so the autumn day that is 25 hours long is still a request the server
will accept. The server caps a request at 24 hours, and a day bar is the only way in, so a day is
also the widest thing the client can ask for.

Nothing is recorded for this. The timeline is derived on request from the same transcripts the
History panel already indexes, sitting where Claude Code wrote them, so a day that happened before
this app was ever installed replays exactly as well as yesterday. What comes back is the agents
that overlapped the window and the moments their activity CHANGED, not a frame by frame recording:
a run of forty `Read` calls is one change, because it is one visit to the filing cabinet, which is
what lets a whole day arrive in a single message. Two figures worth knowing before you click, both
measured on a real machine: a busy day is around 150MB of transcript, read once when you ask for
it, and roughly half the changes in the answer are an agent pausing between tools rather than going
anywhere new.

While replay is open the world draws that day's agents instead of today's, and they are ghosts: not
clickable, no highlight, `E` does nothing, and the roster, the `N` key and a clicked desktop
notification will not walk you anywhere. That is deliberate rather than unfinished. A ghost's
status, current tool, transcript tail and task list are not in the timeline, only where it was and
what it was doing, so a panel opened on one would render mostly blank fields and read as broken
rather than as honestly empty. Travelling is refused for a sharper reason: a session that ran on
the replayed day may well still be running right now, so "take me to that agent" has a perfectly
valid live answer, and following it would walk you across the office to today's seat in the middle
of watching yesterday. Live traffic keeps arriving the whole time, into the live world rather than
into the one on screen, so leaving replay shows the office as it is at that moment rather than as
it was when you started watching.

Replay uses TODAY's rooms. Cubicles come from your configured projects, which change rarely, so a
past day is replayed in the present office: a project you created since then simply has an empty
room, and a project you deleted has no room at all. The alternative, reconstructing the floor plan
of the day in question, would need a record of the layout over time, which is exactly the kind of
thing this feature exists not to keep.

Two states get said out loud rather than left to be inferred from an empty floor. While the request
is in flight the bar says it is reading the day, and if the answer comes back with nobody in it the
bar says the day was quiet. Both draw the same empty world, and an empty world under a bar that
says nothing is indistinguishable from a broken one. Transcripts the window could not read are
counted on the bar too, for the same reason the Sessions tab counts them: a partial day with
nothing saying so reads as a complete day that was quieter than it was.

## Projects on the floor

Set `PROJECT_DIRS` to one or more workspace roots (colon separated, the same shape as `PATH`) and
every directory one level down becomes a desk on the floor: a quiet marker with the project's
folder name beneath it. Point it at wherever your projects live and the floor becomes a map of
every one of them, not only the ones that happen to have a live session running right now.

    PROJECT_DIRS=~/Desktop/Workspace npm run dev

Each desk sits inside its own cubicle: a walled room with a doorway in its bottom wall, a tinted
floor, and the project's name on a plate across the top wall. The tint and the plate are both there
for the zoomed-in case, where a 13x16 room is bigger than the screen and none of its walls are in
frame: without them, standing in someone's office looked exactly like standing on open floor. The
desk keeps its own small label as well, since that one is readable up close and dims when a
character sits down, while the nameplate is what you read from the corridor outside.

A session whose working directory matches one of those project paths sits at that project's desk
instead of getting a separate slot on the floor, so a glance at the floor tells you which projects
are active and which are empty. A desk with a session sitting at it dims its own label, so the
character's name is what you read, not the desk under it. A desk is scenery only: it never enters
the proximity search, pressing E near one does nothing, and it opens no panel.

Two terminals open in the same repository is ordinary, so a desk seats more than one session: the
first sits at the desk itself and every later one fans off it, each with its own subagents
underneath, so all of them stay separately visible and separately reachable.

The scan reads one level below each root and skips `node_modules`, `dist` and `build`. If a root
yields more directories than a workspace root plausibly holds, it says so once and still draws
them: pointing `PROJECT_DIRS` at a repository rather than at the directory the repositories live
in is the usual reason. Both the root and each project directory are resolved through symlinks,
and a session's `cwd` is resolved the same way before it is matched, because a process reports its
physical working directory. Matching ignores a trailing separator, and ignores case on macOS and
Windows, whose filesystems do; on Linux case is significant, as it is there.

The scan happens at server startup, and again every time a directory appears or disappears directly
inside a configured root: a project created there gets a desk and a cubicle without a restart, and
one that disappears loses both. `PROJECT_DIRS` names the workspace roots, not the projects inside
them, so this covers the ordinary case without any configuration change: adding a project to a root
you have already configured is exactly the kind of change the watcher picks up on its own, and the
variable never has to be touched again as a workspace grows.

Project paths always come from `PROJECT_DIRS` itself, read directly off the filesystem, or from a
live session's own `cwd` exactly as the session registry states it. They are never guessed from
the encoded directory names Claude Code uses under `$CLAUDE_HOME/projects` (every `/` replaced
with `-`): that encoding is lossy and cannot be reliably turned back into a real path.

## Motion

A session's sprite is not fixed to its seat once it is actually running a tool: it crosses its own
cubicle to a small piece of furniture that stands for the kind of work, and walks back once the tool
stops. Three props stand in the column between the room's left wall and its desk, the one column the
seat layout above never places a seat in: a green marker for `Bash` (terminal), a blue one for
`Read`, `Edit`, `Write` and `NotebookEdit` (files), and an amber one for `Grep` and `Glob` (search).
A tool with no entry in that table, `WebFetch` chief among them, leaves the session seated: there is
no honest piece of scenery for fetching a URL, and inventing one would claim more than the office
actually knows about what is happening.

One of those four tools is a special case. `Read`, `Edit`, `Write` and `NotebookEdit` on a path that
resolves to a note already in a tracked vault does not walk the session to its cubicle's own files
prop; it walks the session across the whole map to the shelf holding that note, the same shelf the
library already draws for everyone else. The true scenery for editing a note is the note itself, not
a filing cabinet standing in for it, and a note being opened or saved is exactly the same signal a
live vault edit already sends the library layer.

The walk does not start the instant a tool does. A session that changes tools every few seconds,
which is most of them most of the time, would otherwise flicker between its seat and three different
props inside a single second, so an activity has to hold for `SETTLE_MS` before it is worth crossing
the room for, and once it stops the sprite lingers at the prop for `RETURN_MS` rather than walking
home and straight back out for a one line reply sandwiched between two calls of the same tool. Both
are two second multiples (`SETTLE_MS` is 2 seconds, `RETURN_MS` is 4) and both are exported from
`client/src/game/core/props.ts`, the one place that owns them.

Two sessions in one repository share a cubicle, and so does every subagent, which inherits its
parent's working directory. They do not share a pixel: each agent claims a place to stand in its own
room and keeps it for as long as it is there, so a session and its subagent both running `Bash`
stand beside each other at the same terminal and either one can be highlighted, opened, read or
messaged. Two agents in the SAME room reading the same note stand apart at its shelf too, though
two in different rooms still share that shelf's own point: a place to stand is claimed per room,
and a shelf belongs to no room. This is the same problem the desk seating above solves, one
layer up, and the shelf case is only half solved.

An agent that stops mid-tool is not left standing at the prop. The server only shows an activity
while the session is actually working, so a session that is Ctrl-C'd, crashes, or simply goes quiet
holding a tool open sits back down rather than standing at a filing cabinet forever under an "idle"
speech bubble.

None of this moves the seat. `Agent.position`, the field the server actually assigns, never changes:
a prop is a second destination the client alone computes and sends the sprite to and recalls it
from, every frame, laid on top of a seat the layout never stops owning. A relayout, a note deleted
mid read, or the freeze toggle below all just change next frame's answer to "where does this sprite
belong," never where the session itself actually is.

What does follow the sprite is anything whose job is to point at it. Travelling to an agent (a
roster row, `N`, a desktop notification's click) walks you to wherever that agent is headed this
frame rather than to its chair, because the one promise travel makes is that you arrive close enough
for `E` to work on what you went to see. The minimap dots read the same way, so a session that has
walked across the map to the library shows up in the library, which is the whole reason that walk is
worth taking.

The `freeze` button in the top bar turns all of this off at once: every sprite walks back to its
seat and sits there regardless of what any session is doing, the whole office holding still rather
than one agent at a time. It reads `unfreeze` while motion is off, and, like the mute toggle beside
it, the choice persists in this browser across a reload.

## Library legibility

At real scale, a couple hundred notes and a couple thousand wikilinks in one vault, showing every
note name and every link line at once is unreadable. Names and links are thinned out separately,
because a distance alone cannot do both jobs.

A wikilink line draws only while both of the notes it joins are within the library focus radius of
the avatar, so what you see is the neighbourhood you are standing in rather than every distant
note a nearby hub happens to mention.

Note names are not distance gated at all. A fixed number of them show at once: the shelf you are
currently highlighting, the note in the open panel, and the nearest others up to that count, so
the nearest few names always show however far away they are and a dense row can never smear into
itself however tightly packed it is. Real note titles are sentences, not short ids, so any radius
wide enough to show more than about two names in a crowded row already overlaps them.

Neither rule changes what exists: the note, the world and any panel already open on it are
untouched, and only what is drawn on the floor changes. Folder labels and vault signs are subject
to neither, since they are the map itself and stay visible however far the avatar is. A folder
label is shortened to fit, and carries its full path as a hover tooltip; a desk label carries the
project's full path the same way, which is what tells two projects with the same directory name
under different roots apart.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| CLAUDE_HOME | ~/.claude-personal | Claude Code data root; also set as `CLAUDE_CONFIG_DIR` for every agent the GUI launches |
| OBSIDIAN_REGISTRY | ~/Library/Application Support/obsidian/obsidian.json | vault list |
| VAULT_DIRS | unset | colon-separated vault paths, overrides the registry |
| PROJECT_DIRS | unset | colon-separated workspace roots; every directory one level down becomes a desk on the floor (see Projects on the floor, above) |
| PORT | 4310 | server port |
| POLL_MS | 1000 | transcript poll interval |
| HISTORY_POLL_MS | 60000 | how often the transcript history index rescans; deliberately much slower than POLL_MS, since a past session's summary cannot change |
| LIVE_WINDOW | 300000 | ms of quiet before a transcript-only session is dropped |
| IDLE_AFTER | 120000 | ms of quiet before an agent shows idle |
| SUBAGENT_GRACE | 60000 | ms after a subagent ends its turn before it shows done |
| AGENT_WORLD_ENV | development | `production` serves the built client from `client/dist` and drops the dev origin; anything else is development |
| DEV_CLIENT_PORT | 5173 | Vite dev server port; its origin is accepted by the websocket check in development |
| PERMISSION_TIMEOUT | 600000 | ms an agent's tool-approval request waits before it is denied automatically |
| NOTIFY | 1 | set to 0 to disable the macOS notification sink; every in-app channel is unaffected |
| DATA_DIR | ~/.agent-world | where the transcript index cache and the event log live; the first persistent state this server writes, kept out of CLAUDE_HOME which belongs to Claude Code |
| SOCKET_HALF_CLOSE_MS | 150 | ms between writing a message frame into an external session's inbox socket and half closing the connection; raise it if messages are intermittently lost |

## Security

The server binds to `127.0.0.1` only and accepts requests whose `Host` is a loopback literal.
`/ws` is upgraded for a request with no `Origin` header (a non-browser client) or an `Origin` on
`localhost`/`127.0.0.1` at either the server port or, in development, `DEV_CLIENT_PORT`. Anything
else gets a 403. Set `DEV_CLIENT_PORT` if Vite picks a different port than 5173, or the browser will
not be able to connect in dev.

What that origin check actually buys: a page on some site the user happens to be browsing cannot
open a websocket to this server, because its origin matches neither port. That holds in both modes.
Production not naming `DEV_CLIENT_PORT` is tidiness, not a second line of defence: a hostile page
served from `localhost:5173` would mean something on this machine is already running code, and at
that point the origin check is not what is protecting anything.

Allowing a missing `Origin` is what keeps non-browser clients (this repo's test suites, the
Playwright fixture, curl) working, and in phase 1 that only exposed reads. Launching an agent is
code execution as this user, in any directory, so the control messages `agent:launch`,
`agent:send`, `agent:permission`, `agent:openTerminal`, `agent:watch`, `event:read` and
`session:open` additionally require a token generated once per server run. The last two arrived
with the history sub-project: `session:open` runs `claude --resume` on a past session, which is
the same code execution `agent:openTerminal` is gated for, and `event:read` writes to the
server's own event log, which is state a stranger on the port has no business editing. That list lives once, as `CONTROL_MESSAGE_TYPES` in
`shared/src/protocol.ts`, and both the server (which enforces the token) and the client (which
attaches it) import it: a hand-written mirror on either side is how `agent:watch` was once gated by
the server and never signed by the client.

The page fetches the token with `POST /control-token`, which does require a present, allowed
`Origin` (a browser omits `Origin` on a same-origin GET, which is why it is a POST) and the same
loopback `Host`. A control message with a missing or wrong token is refused and nothing runs.
Read-only messages are unchanged and need no token.

What that does and does not protect:

- It does stop a process that merely opens a socket to the port and speaks the protocol from
  launching an agent, sending it text, or answering its permission prompts. Permission decisions
  are broadcast to every client, so before this a local process could have approved its own
  requests.
- It does not stop a local process that can make HTTP requests to the same port. Such a process can
  send an `Origin` header of its own choosing and read the token from `/control-token`, exactly as
  the page does. Closing that would mean refusing a missing `Origin` outright, which would lock out
  the test suites and the fixture.
- `history:sessions` is deliberately not token gated either, and it is the widest read this server
  offers. It is a read, and the token gates code execution rather than reading, so the rule is
  applied consistently. But it is worth being precise about what a local process that opens the
  socket now gets for one unsigned message: every working directory, project name, transcript
  title, model and git branch the index found on disk, for every Claude Code session this machine
  has ever run, not only the ones live right now. The read-only half of phase 1 exposed the current
  world; this exposes the whole history of it. Same trust boundary, materially more behind it.
- `client:presence` is deliberately not token gated: it is a client describing itself, not an
  action on an agent. It does now decide something, though, since the server routes a desktop
  interrupt on it, so a local process that keeps reporting `{focused: true}` can silence every
  desktop notification this server would otherwise raise. Nothing is lost: the event still reaches
  every open tab, the attention queue and the character marker. Gating it would not help anyway,
  for the reason in the bullet above.
- The real boundary is the loopback bind and the OS user account: anything running as you, on this
  machine, can already run whatever it likes. Do not run this server on a machine where you do not
  trust every local process, and do not expose the port.

Nothing is authenticated beyond that. There is no login, the token is not persisted, and it changes
every time the server restarts (the page refetches it on every reconnect).

## Tests

    npm test          # server and client unit tests
    npm run e2e       # Playwright smoke test against a fixture server

The Playwright suite runs against `client/e2e/fixtureServer.ts`, a bare websocket server that
speaks the same `ServerMessage`/`ClientMessage` shapes as the real one but never spawns an agent.
Alongside walking the map and reading a note, it covers launching (open the panel, fill it in,
submit, and check the outbound `agent:launch` is well formed, carrying the control token the fixture
handed out), the permission prompt (receive an `agent:permission`, see Allow/Deny in the agent
panel, click Allow, and check the outbound decision) and click-to-move (click a floor tile and watch
the avatar arrive on it, interrupt a walk with a held key, click a wall and see nothing happen).
Click-to-move is end-to-end only on purpose: the pathfinder and the blocked-tile set are unit tested
without Phaser (`pathfinding.test.ts`, `blocked.test.ts`), but whether a click actually reaches the
scene and moves the sprite can only be answered by a real browser running a real frame loop.
No test in this repo spawns a real Claude Code agent or makes a network call; that check is done by
hand, launching the real app against a scratch directory.

## Where code goes

Three rules. They were applied to the whole tree at once rather than growing organically, so the
answer to "where does this file go" is the same everywhere, and a file in the wrong place is visible
rather than merely inconsistent.

**A test lives where its subject lives.** A test named `<base>.test.ts`, or
`<base>.<qualifier>.test.ts`, sits in the directory holding `<base>.ts`. So
`server/src/claude/agentTracker.ts` is tested by `server/test/claude/agentTracker.test.ts`, and its
second suite is `agentTracker.activity.test.ts` beside it. A test with no single subject stays at the
top of its test directory: `integration.test.ts`, `control-integration.test.ts` and
`socketWiring.test.ts` are the ones that qualify today, and `socketWiring` earns it by driving an
`AgentTracker`, a raw node socket and a temporary directory together. Filing a cross-cutting test
under one module would be a worse lie than leaving it loose.

Note what this rule is worth: a test file that stops matching its vitest include glob does not fail,
it silently stops running while the suite still reports green. When you move tests, check the FILE
count as well as the test count.

**A file whose primary export is a class is named for that class, in PascalCase.** `WorldScene.ts`,
`AgentSprite.ts`, `LibraryLayer.ts`. Everything else is camelCase: `clickToMove.ts`, `historyData.ts`.
On macOS a rename that only changes capitalization can be silently ignored, so do those through a
temporary name and confirm `git status` recorded a rename.

**Logic that needs no browser lives in `core/`.** `client/src/game/core/` and `client/src/ui/core/`
hold modules that can be tested without a scene or a DOM, which is a property this codebase relies on
heavily: the pathfinder, the blocked-tile set, the travel budget and the prop geometry are all
verified as plain functions, and only the fact that a click reaches the scene is left to Playwright.

A module belongs in `core/` when it imports no Phaser value, touches no `document` or `window`, and
its own test carries no `@vitest-environment jsdom` pragma. **The rule is transitive**, and that is
the part that catches people: `agentPanel.ts` and `notePanel.ts` satisfy all three conditions when you
read them alone, and neither belongs in `core/`, because one imports `bubbleFor` from `AgentSprite.ts`
which imports Phaser, and the other imports `capBody` from `noteBody.ts` which touches `document`. A
file qualifies only if what it imports qualifies too.

`clickToMove.ts` is the honest near miss: it is otherwise pure, but it imports a Phaser value, so it
stays in `client/src/game/`.

## Sprites

`client/public/sprites.png` is generated pixel art: 9 characters x 12 frames of 16 x 24 px. Column = direction * 3 + frame (down, left, right, up; frame 1 is standing). Row 8 is the player. Drop in any CC0 sheet cut to the same grid to restyle.
