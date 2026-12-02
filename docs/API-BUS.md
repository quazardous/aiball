# The bus

> **Status: every client is on it.** Calls, batches, subscriptions and
> revocation are in place, and every operation of the board is a method (see
> *Methods*). The web UI, the MCP server, the CLI, claude-loop and tvty call
> them over the bus. The HTTP routes that served them are gone; what HTTP
> still does is listed below.

The bus is how a client talks to aiball: **one permanent connection** per
client, JSON-RPC 2.0 over a WebSocket. The core is a table of **methods**,
functions of the caller and their parameters; the bus calls them directly.
HTTP stays for what a browser fetches by URL: the web UI's files, and uploaded
files; for logging in; for the intake a script posts to with a key (a ticket,
a signal), a node's pairing, and the project list the GNOME indicator reads.
It also stays for the probes that answer for the daemon you reach and
need no token: `/api/health`, `/api/node`, `/api/version` and
`/api/auth/status`. A proxy node answers these itself, where the bus would
relay the question upstream.

## Connecting

The WebSocket is at **`/bus`**:

- on the local socket (`~/.local/share/aiball/sock`): the same trust as `/api`
  there, the same user, no token. Who you are is the `x-aiball-consumer`
  header, `human` without it;
- over TCP: a token, as for `/api` — `Authorization: Bearer <token>`, or
  `?token=` where headers cannot be set (a browser);
- over TCP **from this machine** (the loopback), the **machine secret** read
  from `<AIBALL_HOME>/machine-secret` as the bearer: the socket's trust, where
  there is no socket (Windows). Who you are is the `x-aiball-consumer` header
  again, `human` without it, and the methods that act on this machine accept
  you ([`SECURITY.md`](./SECURITY.md)).

**Through a proxy node** ([`REMOTE.md`](./REMOTE.md)), `/bus` is on the node's
socket and port too: the node relays each connection to its upstream's `/bus`,
one upstream connection each, opened as it relays `/api` (the caller's own
token when it has one; otherwise the node token and the consumer named — never
in strict mode). Messages pass as they are; the `bus.hello` is the upstream's;
either side closing closes the other. The upstream sees the caller relayed
(see *Who may call a method*).

The methods that act on **a machine** — its loops (`loop.*`, `consumer.afk`), its
session hosts (`session.*`), its folders (`project.init`, `project.settings`,
`project.settings_set`) and the daemon itself (`daemon.info`, `daemon.reload`) — are
not relayed: the node answers them, for its own machine, as the caller the
upstream's `bus.hello` names (its kind included). They are marked *this machine's*
in the tables below. The upstream refuses them to a relayed caller: they would act
on the upstream's machine. A batch goes one way whole; one that mixes this
machine's methods with the board's is refused, call by call. The same goes for a subject
about the machine (`session.<name>.state`): a node serves the subscription itself,
from its own sessions, and its events arrive on the same connection as the board's;
its end (`bus.unsubscribe`) goes where it lives. Such a subscription carries the
node's own epoch and `seq`, not the upstream's.

The loop controls that reach a loop through its bus connection
(`consumer.stop_loop`, `consumer.prompt`, `consumer.restart_claude`) are answered by
a node when the loop runs on its machine (a plate there names the agent): the node
sends the control on the loop's socket, and asks the loop itself whether Claude is
idle. For any other loop they are relayed, and the upstream refuses them to a relayed
caller, as the node's token could name anyone.

### Machines

Where something runs is said in one vocabulary: `hub` (the daemon that holds the
board), `node:<label>` (a proxy node), `tcp:<address>` (a client reaching the hub
directly over TCP). It names where a consumer's loop is connected from
(`machine` in `consumer.list` and `agent.<id>.state`, null without a loop), which
machine holds a session (`machine` in a consumer's `session` and in
`session.list`), and where the caller is (`machine` in `bus.whoami`).

A client takes for its own what runs on **its** machine: the consumers and the
sessions whose `machine` is the one `bus.whoami` answers. A session is attachable
from its machine only: its socket, or its tmux session, is there. Behind a node,
a consumer's `session` comes from the hub and is empty for the node's own agents:
the node's sessions are read in `session.list` and `session.<name>.state`, which
the node serves for its machine. Each row there carries `agent` (null for a
session without one), `machine` and what attaches it (`attach.socket`), so a
client joins it to its agent by `agent`. A consumer's
`remote` is older and says something else: whether the consumer was last seen
from outside **the hub's** machine. Behind a node it reads the wrong way round
(the hub's agents `false`, the node's own `true`); compare `machine` instead.

The caller is authenticated **once**, on this opening request, by the same code
as an HTTP request, and every call on the connection runs as that caller. An
opening that fails is answered in HTTP with `{ error, code }` (401
`AUTH_REQUIRED` or `TOKEN_INVALID`, 403), and no connection is made.

The daemon's first message is a notification:

```json
{ "jsonrpc": "2.0", "method": "bus.hello",
  "params": { "version": 1, "epoch": "…", "consumer": "claude-aiball-dev", "kind": "agent", "relayed": false } }
```

`epoch` changes when the daemon restarts (see *Subscriptions*).

`kind` and `relayed` say what kind of caller the connection is (see *Who may
call a method*).

## Calls

A text frame holds one JSON-RPC 2.0 message, or a batch of them:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "bus.whoami", "params": {} }
```

```json
{ "jsonrpc": "2.0", "id": 1, "result": { "consumer": "claude-aiball-dev", "kind": "agent", "relayed": false, "transport": "uds", "machine": "hub" } }
```

- A message without `id` is a notification: it runs, and gets no answer.
- Frames on one connection are answered **in the order they came**: a read sent
  after a write sees it.
- A frame is at most 4 MiB; a larger one closes the connection (1009).

**Batches.** An array of calls (at most 100) runs in order and is answered in
one frame, an array of the answers (notifications left out). Each call settles
on its own: one refused does not stop the others.

## Errors

A method's refusal carries an HTTP status and an error code: its JSON-RPC
`code` is the status, and `data.code` is aiball's error code
([`API-ERRORS.md`](./API-ERRORS.md)), which is what a client reacts on.

```json
{ "jsonrpc": "2.0", "id": 4, "error": { "code": 409, "message": "…",
  "data": { "code": "TICKET_HELD", "status": 409, "details": { } } } }
```

A message the bus could not run gets JSON-RPC's own code, and `data.code` too:

| `code` | When | `data.code` |
|---|---|---|
| -32700 | the frame is not JSON | `BAD_REQUEST` |
| -32600 | not a JSON-RPC 2.0 request; an empty batch, or one over 100 | `BAD_REQUEST` |
| -32601 | no such method | `NOT_FOUND` |
| -32602 | invalid params; `data.details.issues` says which | `BAD_REQUEST` |
| -32603 | the method failed; the details stay in the daemon's journal | `INTERNAL` |

## Subscriptions

A client subscribes to a **subject** and gets its current value, then every
change **as data** — never a signal to go and read it again.

- **`bus.subscribe {subject, since?, …}`** answers
  `{ id, subject, seq, epoch, replayed, value | events }`.
- Then **`bus.event`** notifications: `{ subscription, subject, seq, data }`.
- **`bus.unsubscribe {id}`**. Closing the connection ends its subscriptions.

**Order and catching up.** `seq` is one counter for the whole daemon, always
increasing: events reach a client in `seq` order. A client that reconnects
passes `since: {epoch, seq}` — the daemon's epoch and the last `seq` it
received. If the daemon still holds everything after it (the latest 4096
events, and the same epoch), the answer is `replayed: true` with the missed
`events`, in order, and no `value`; otherwise `replayed: false` and the
`value`, whole.

| Subject | `value` | an event's `data` | Who |
|---|---|---|---|
| `agent.<id>.bar` | the bar, as `consumer.bar` returns it, or `null` | the bar | a human, or the agent itself |
| `agent.<id>.state` | the entry `consumer.list` gives | the whole entry again, built by the same code, whenever it changed (presence, loop state, pings, credit, `session`, an agent's `counters`); `null` once the consumer is deleted. `session` is also that of an agent whose loop runs on a proxy node's host, as the node tells the hub ([`SESSION-HOST.md`](./SESSION-HOST.md)) | humans and agents |
| `project.<p>.tickets` | the rows `inbox.list` gives with `view: "turn"`; options `open`, `include_postponed` | `{ op: "upsert", row }` or `{ op: "remove", id, project }` | humans and agents; the rows are the subscriber's |
| `ticket.<id>` | what `ticket.get` gives with `full: true` | `{ type, message }`: `message_created`, `_edited`, `_decided`, `_noted`, `_tagged` | humans and agents |
| `user.<id>.pings` | `{ unread }` | a ping, as the event stream carries it, and `message`: what it points at (`id`, `hashid`, `kind`, `status`, `by_agent`, `created_at`, `project`, `ticket_id`, `title`, `decision`) | oneself |
| `session.<name>.state` | a session without an agent, as `session.list` gives it, or `null` | `{ name, session }`: started, clients, exited, and `session: null` once stopped | humans and agents; this machine's |
| `loop.<name>.state` | the loop as `loop.list` shows it, or `null`; with `*`, keyed by loop name | the whole view again whenever it changed (it appeared, started, stopped, changed mode, clients, model, was superseded); `null` once the loop is forgotten (`rm`). Recomputed while subscribed, on the plates and the board's events, and every 30 s for a tmux session killed silently | humans, local only, this machine's |
| `agent.<id>.backlog` | `{ project, backlog: [{ id, tier, cooled_until }] }`, the agent's backlog as its picker sees it | `{ project, changed: [ids] }`: the tickets whose place changed — sunk by a backlog wake, out of their rest, another tier, in or out. Kept only while subscribed, for an agent with no loop too | humans and agents |
| `agent.<id>.events` | `{ consumer_id, unread, counters }` | `{ event, data }`: a `ping` (not one outside the wake focus), a loop `control` (`kill`, `prompt`, `restart_claude`), a `signal`, its `counters` when a number changed; the waiting signals and spooled prompts come right after the answer; the subscription is the loop's liveness; never replayed. Opening it (with `backlog_cooldown_sec`, the rest its backlog applies after a backlog wake) is where the loop states it for `consumer.backlog` and the counters, and the agent's standing (`x-aiball-role`, `x-aiball-no-claim` on its row); a second loop under the agent from another machine is refused (`CONFLICT`) | the loop itself |
| `board.events` | `null` | every event the board broadcasts, `{ type, data }`, the feed the web UI patches its views from; `project_standing_changed` carries a project's `project.standing_prompt` answer after each change of its standing prompt or wake focus (a focus that runs out on its own date sends nothing) | humans and agents |
| `config.changed` | `null` (`config.managed` is the whole read) | `{ op: "set" \| "clear", key, project, value, by }` on each `config.set` / `config.clear`; `{ op: "reload" }` after a config file was reloaded: read `config.managed` again | humans and agents |
| `agent.<id>.screen` | `{ source }`: `host`, `tmux` or `node`; `null` when it cannot be followed | from the session host, `snapshot` (bytes that repaint the screen, base64, after a reset, with the `size`) then `output` (Claude's output as it comes, base64) and `size`; from tmux or a node, `frame` (the whole visible pane as text, with `cursor` and `geometry`) when it changed; `error` (passing), `unavailable` (why nothing more comes). Options `typing` (on the host, an interactive client: it may type, and takes the size once it does) and `size` (the size it would like). Never replayed: a new subscription gets a fresh snapshot | humans |
| `wizard.<run>.state` | a setting wizard's run, whole, as `project.setting_wizard_start` answers it, or `null`; with `*`, the runs under way and those ended in the last hour, keyed by run | the whole run again at each change | a human, on this machine |

`*` stands for one level: `agent.*.bar`, `agent.*.state` and
`project.*.tickets` give every agent's or project's, including the ones
created after the subscription, with a `value` keyed by agent or project
(every bar is a human's view). Each event names its own subject:
`agent.worker.bar`, `project.aiball.tickets`.

**A view's rows.** A `project.<p>.tickets` row is built by the same code as
`inbox.list`'s, for the subscriber, and pushed only when it changed. Some of
its fields change with time alone — `hot` cooling, a step going stale, a claim's
hold or a snooze ending — and the daemon pushes the row at that moment: a
client never has to read the list again. A ticket that leaves the view (closed
in an `open` view, moved to another project) comes as a `remove`. A project
renamed moves every one of its tickets: each row comes again under the new
name, and leaves the old project's view as a `remove`; each of its agents' entries comes again on `agent.<id>.state` (and on the board's `consumer_changed`), as does an agent's whose folder `project.rename_all` moved. The view is
always sent whole again on `since`: the rows it held could have left it while
the client was away.

## Value shapes

A setting described to a client — a `config.managed` key, a `project.settings`
row — says what kind of value it takes in `shape`, one vocabulary for both, so a
client picks its input without knowing the key. The fields each had before
(`type`, `options`, `min`, `max`, `step`, `unit`) stay beside it.

| `shape.type` | Its fields | The input |
|---|---|---|
| `number` | `integer`, `min?`, `max?`, `step?`, `unit?` | whole or decimal; the bounds inclusive |
| `duration` | `min?`, `max?`, `step?` | seconds on the wire |
| `enum` | `options` | one of them |
| `boolean` | — | true or false |
| `boolean_or_name` | — | true, false or a name |
| `string` | `multiline`, `hint?` | one line or several; `hint`, what a refused value should have been |
| `path` | `kind` (`dir`, `file`), `must_exist` | a folder or file picker; one not there is refused when `must_exist` |
| `url` | `schemes` | an address in one of them (no setting takes one yet) |

## Setting wizards

Some folder settings break things when written bare: `claude.config_dir`
moves the folder's loops to another Claude Code config dir. Such a setting's
row in `project.settings` carries `wizard: { title }`, and a client changes it
through the wizard: aiball knows the steps, runs them, and says each one's
state; the client shows the questions, then follows the run, knowing nothing of
the setting. `project.settings_set` still writes it bare, for scripts and the CLI.

**The preview** (`project.setting_wizard_preview {cwd, key, value}`) runs
nothing and answers `{ key, value, title, loops, questions, steps, fallback }`:

- `loops`: the folder's running loops, `{ name, agent, busy }`;
- `questions`, all asked before the start: `confirm` (answered `true`) and
  `choose` (answered with the `key` of one of its `options`; `default` names
  the one to offer first). A question that does not apply is left out;
- `steps`: `{ id, label }`, the one marked `point_of_no_return` after which
  the run can no longer be cancelled nor undone by its fallback;
- `fallback`: what happens when the run stops before that point, with
  `fallback_code` and `fallback_facts`.

**Codes beside the sentences.** Every `label`, `said` and `fallback` is an
English sentence, shown as is by a client that does not know it. Beside each,
the facts it names are data, for a client that says it in its own language:
a question's `facts`, a step's `code` (with its facts in `details`), and the
fallback's `code` and `details`. Step and question `id`s are stable codes too.

**The run** (`project.setting_wizard_start {cwd, key, value, answers}`) is
planned again from the folder as it is then, and answered at once, still
`running`. It is followed on `wizard.<run>.state`: `{ run, cwd, key, value,
status, started_at, ended_at, steps, fallback, settings }`, sent whole at each
change. `status` is `running`, then `done`, `failed`, `cancelled` or
`interrupted`; each step has a `status` (`pending`, `running`, `done`,
`failed`, `skipped`), `said`, a sentence for the human, its `code`, and
`details`, what it saw or did. At the end `fallback` is `{ ran, said, code,
details }` when it applied, and
`settings` what `project.settings` gives for the folder. One run at a time per
folder. A run is kept on disk at each change: one under way when the daemon
stops comes back `interrupted`, with what it had done, and is not taken up again.

**`claude.config_dir`'s wizard.** `value` is a path, or `null` to go back to
the dir the folder falls back to without its own (the key leaves its
`.aiball.yaml`; `target` in the facts names that dir). A dir that has not been
through Claude's first run (theme, login) is refused at once,
`CONFIG_DIR_NOT_READY` (422, `details.config_dir`), as a loop's start would
refuse it: a fork never carries the account nor the first-run state, so none
makes it ready. Questions: `confirm` (naming the loops), `fork` toward a path
(carry how Claude works in the current dir, linked: CLAUDE.md, settings,
skills, agents, commands, plugins; what the new dir has stays; or keep it as it
is), `move_sessions` (the folder's conversations follow, or not). Steps:
`idle`, wait until the folder's loops are idle (up to 5 min), so no turn is
cut; `stop`; `free`, wait until no Claude runs in the folder (up to 30 s);
`ready`, the new dir checked again; `write`, the point of no return
(`project.settings_set` with `move_sessions` and `fork`); `start`, the loops
again, on their conversation. Without a running loop, `idle`, `stop` and
`start` are left out. Before the write, a failure or a cancel starts the
stopped loops again on the current dir; a `start` that fails names the loops
not back.

Its codes: `idle` says `waiting_busy` (`busy`), then `loops_idle`, or fails
`still_busy`; `stop` says `stopping` (`loop`), `waiting_stop` (`running`),
then `stopped` (`stopped`), or fails `still_running`; `free` says
`claude_in_folder` (`pids`), then `folder_free` or `not_checked`, or fails
`claude_still_in_folder`; `ready` says `target_ready` (`dir`), or fails
`target_not_ready`; `write` says `written` (`dir`, and what
`project.settings_set` answered); `start` says `starting` (`loop`), then
`started` (`started`), or fails `not_started` (`failed`). The fallback says
`restarted_on_current` or `not_restarted` (`dir`, `restarted`, `failed`); a
cancelled step says `cancelled`, an unexpected failure `error`. The questions'
facts: `confirm` `{ current, target, loops }`, `fork` `{ current, target }`,
`move_sessions` `{ from, to }`.

## Who may call a method

Every method declares the kinds of caller it admits, and the bus checks it
before running it (403 otherwise; `MODERATOR_ONLY` for a human's gesture):

| Kind | Who |
|---|---|
| `human` | a human |
| `agent` | an agent |
| `key` | an API key; the method also names the scope the key needs (403 `KEY_SCOPE_MISSING` without it) |

**Relayed.** A caller that comes through a proxy node is the consumer the node
names, with `relayed: true`. The node's token is the weak point
([`SECURITY.md`](./SECURITY.md)): a method that must not be reached that way
(the loop controls through the board: `consumer.stop_loop`, `consumer.prompt`,
`consumer.restart_claude`, the all-loops gestures) refuses a relayed caller, whoever
it names.

## Revocation

The connection rests on the identity settled when it opened. When the token
under it is revoked (a logout, a node revoked, a key deleted) or expires, the
daemon closes the connection with code **4001**. A token deleted outside the
daemon (by the CLI) is caught by the keepalive check, within 25 seconds. A
connection on the local socket rests on no token.

Other close codes: **4002**, the client did not read what it was sent (more
than 8 MiB waiting); 1003, a binary frame.

## Keepalive

The daemon pings every 25 seconds; a client that has not answered by the next
ping is cut. WebSocket libraries answer pings on their own.

## The contract, generated

The methods are published as an OpenRPC document and the subjects as an
AsyncAPI one, both generated from the code (the methods' params from their
schemas, their descriptions from the comments above them):
[`api-bus.openrpc.json`](./api-bus.openrpc.json) and
[`api-bus.asyncapi.json`](./api-bus.asyncapi.json), served live by
`rpc.discover` and `bus.subjects`. `npx tsx scripts/bus-contract.ts` rewrites
them; a test fails when they are stale.

## Methods

Parameters are the fields the HTTP route took, when there was one — its path,
query and body fields, under the same names — as one object; a yes/no flag is
a boolean, and "1" is accepted too. Results are what the route answered.

| Method | Callers | Replaces |
|---|---|---|
| `bus.whoami` | human, agent | — who the connection runs as: `{ consumer, kind, relayed, transport, machine }`; `machine` is where the caller is (see *Machines*) |
| `rpc.discover` | human, agent | — this bus's methods, as OpenRPC |
| `bus.subjects` | human, agent | — this bus's subjects, as AsyncAPI |
| `bus.subscribe` | human, agent | — see *Subscriptions* |
| `bus.unsubscribe` | human, agent | — see *Subscriptions* |
| `session.start` | human, this machine's | — a session on this machine ([`SESSION-HOST.md`](./SESSION-HOST.md)); `HOST_BUSY`. A start guard of `claude-loop start` refusing answers 422 with its own code and sentence (`CONFIG_DIR_NOT_READY`, `FOLDER_OF_ANOTHER_AGENT`, `CONVERSATION_HELD`, [`API-ERRORS.md`](./API-ERRORS.md)); any other failed start, 500 with what the loop wrote. An agent's loop runs where `mode` says (`host` or `tmux`); without it, where its start decides, as from a terminal (the folder's `claude_loop.session`, tmux for a folder bound to a remote daemon), and the answer says where it came up. In tmux it answers `{ agent, host: "tmux", tmux }`: `tmux` is the session to attach. `remote_control` (`true`, `false` or a name) starts Claude with Remote Control or without, over the project's `claude.remote_control`; the loop keeps it for its restarts. `resume` (`latest` or a conversation id) makes the agent's loop resume that conversation of the folder instead of the one it recorded, and record it for its next starts; refused before anything starts when the folder has no such conversation (`NOT_FOUND`) or another agent's running loop is on it (`CONFLICT`). `afk` (`off` or `wait_inf`, with a named `agent` or `crew`) sets the agent's hold first: its loop starts in it. `size` (`{ rows, cols }`) is the starting size of a named session, and of an agent loop's host; without it, an agent's session starts at its last size, not 80×24 |
| `session.stop` | human; an agent its own session, locally (its loop's `rm`); this machine's | — ends a session and its host |
| `loop.list` | human, local only, this machine's | — the loops of this machine, stopped ones included, from their plates: `{ name, cwd, agent, project, role, mode: host\|tmux, running, remote_control, model, tmux?, attach?, clients, interactive, started_at, last_seen_at, superseded, kernel }`; `kernel` says whether a running loop's kernel (its wakes, bar and presence) is alive — `false` while `running` means its Claude runs with nothing driving it, which `loop.reload` repairs; `remote_control` is what Claude started with: `false`, or the session's name; `model` is the running loop's, as its bar says (`{ id, name }`, else null); `started_at` is when the loop last started, `last_seen_at` when its log was last written (null when it has none); `superseded` marks a stopped loop whose agent has a loop that runs, or a later one — the one to show is the other; `clients` / `interactive` are the clients attached to a loop that runs and those with the controls (null when stopped or not said yet); `afk_hold` is the agent's hold (`off` or `wait_inf`), the one the loop starts in, kept while it is stopped |
| `loop.clients_readonly` | human, local only, this machine's | — `{ name }` or `{ agent }`, `keep_pid?`: every other client of a loop in tmux (all but the one whose process is `keep_pid`, the client taking the controls) becomes a read-only copy, which shows the COPY mark; answers `{ name, clients, interactive }`. A loop on the session host is refused (`CONFLICT`): its clients take the controls there. Under psmux (Windows), which cannot tell its clients apart, both are refused (`NOT_IMPLEMENTED`, 501) and nothing is changed; `interactive` is null there |
| `loop.clients_detach` | human, local only, this machine's | — the same, detaching those clients instead |
| `loop.restart` | human, local only, this machine's | — restarts a loop from its plate, its conversation resumed (`fresh`: a fresh one): where it ran, or in `mode` to move it between the session host and tmux; answers its `loop.list` view once it is back. A running loop whose Claude works is refused (`NOT_IDLE`) unless `force`. `remote_control` changes Claude's Remote Control for this start and the next; without it the loop keeps its own. `resume` (`latest` or a conversation id) relaunches it on that conversation of its folder instead, recorded for the next restarts; refused before anything stops with `fresh` (400), when the folder has no such conversation (`NOT_FOUND`), or when another agent's running loop is on it (`CONFLICT`). `afk` (`off` or `wait_inf`) sets the agent's hold first: the loop restarts in it, held before its boot seals. `size` (`{ cols, rows }`) is the session host's starting size; without it, the session's last one |
| `loop.remove` | human, this machine's (local callers only) | — `{ name }` or `{ agent }` (its latest loop) → `{ removed }`: forget a stopped loop, as `claude-loop rm` does. Its state dir goes, it leaves `loop.list`, and `loop.<name>.state` turns `null` at once; a host session of its agent left without its command goes too. A loop that runs is refused (`CONFLICT`). The project's folder, its `.aiball.yaml` and `.aiball-session_id`, its tickets and the agent stay: `consumer.delete` forgets the agent, and a start with `fresh` begins a new conversation |
| `loop.reload` | human, local only, this machine's | — reloads a loop, as `claude-loop reload` does, on the session host as in tmux: its kernel respawned, Claude left running; answers the loop's view. The way back for a loop whose Claude runs and whose kernel died (`kernel: false`); the daemon does it itself at start for the host loops it takes back. A loop that does not run is `LOOP_NOT_FOUND` (that one needs `loop.restart`) |
| `loop.wake` | human, local only, this machine's | — wakes a loop now, as `claude-loop wake` does: it tries a wake at its next heartbeat for the events waiting, without waiting for its tempo; `{ name, requested: true }`. A loop that does not run is `LOOP_NOT_FOUND`; a loop whose Claude works is refused (`NOT_IDLE`) unless `force` |
| `session.list` | human, agent, this machine's | — every session this daemon hosts; a session without an agent carries its `label` (or null) |
| `session.label` | human, this machine's | — `{ name, label }`: a label for a session without an agent, shown in place of its name; `null` takes it away. The name stays the key. An agent's session is refused (`CONFLICT`); answers the session's view, and `session.<name>.state` says it to every client |
| `session.conversations` | human, this machine's (local callers only) | — `{ cwd, crew?, limit? }` → `{ tracked, conversations: [{ id, updated_at, first_prompt, held_by }] }`: the conversations Claude Code keeps for the folder, the most recently written first (20 by default). `first_prompt` is the first thing the user typed, cut to 120 characters; `held_by` the agent whose running loop is on it (a start would refuse it). `tracked` is the one the folder's loop would resume on its own (the main loop's, or `crew`'s), null when none is recorded or its transcript is gone: a client asks before a first start whether to resume one (`session.start`'s `resume`) |
| `inbox.list` | human, agent | `GET /api/inbox` — the result is `{ total, rows }`: the rows (with `view: "turn"`, the pilot's fields; see [`API-INBOX.md`](./API-INBOX.md)) and the count HTTP sends as `X-Total-Count` |
| `ticket.get` | human, agent | `GET /api/tickets/:id` — flags (`full`, `brief`, `digest`, `include_deleted`) are booleans |
| `tag.list` | human, agent | `GET /api/tags` |
| `project.milestones` | human, agent | `GET /api/projects/:project/milestones` |
| `mention.suggestions` | human, agent | `GET /api/mention-suggestions` |
| `consumer.list` | human, agent | `GET /api/consumers` |
| `consumer.backlog` | human, or the agent itself | `GET /api/consumers/:consumer_id/backlog` |
| `consumer.bar` | human, or the agent itself | `GET /api/consumers/:consumer_id/bar` |
| `consumer.set_bar_host` | human, not relayed | `POST /api/consumers/:consumer_id/bar-host` |
| `consumer.afk` | human, this machine's | `POST /api/agents/:name/afk` |
| `consumer.set_afk_hold` | human | — `{ name, afk: off \| wait_inf }` → `{ consumer_id, afk_hold, applied }`: an agent's hold, kept by aiball while no loop runs; a loop of the agent starts in it. With its loop running on this machine it is held or released at once (`applied`). Announced as `consumer_changed`. An unknown agent, or a human, is `CONSUMER_NOT_FOUND` |
| `consumer.restart_claude` | human; through a proxy node, only for a loop of its machine | — restarts an agent's Claude after it installed an update (its bar's `alerts.restart_needed`): refused `NOT_IDLE` while Claude works, unless `when_idle`: then the loop holds the order until Claude's next idle, however long, its bar says `alerts.restart_pending` meanwhile, and a second order changes nothing; the loop resumes the conversation and tells the agent once it is back. `cancel` (not with `when_idle`) withdraws a held order: the loop does not restart Claude, `restart_pending` goes back to false, `restart_needed` stays; answers `cancelled`, whether a restart was waiting (the agent's bar says it; through a proxy node, the loop's socket, and null for a loop too old to say). Without one nothing is sent, a no-op: a loop started before `cancel` existed would read it as a restart order |
| `consumer.counters` | human, or the agent itself | — an agent's counters computed now: `open`, `actionable`, `backlog` (cooled-down threads left out), `events` (unread pings), `wakes` (those of them that wake it: not a ticket another agent holds); a changed number is pushed on `agent.<id>.state` too. The daemon computes them on the events that move them (a ticket's lifecycle, a ping written or read); this is for what moves with time alone |
| `agent.pane_keys` | human | `POST /api/agents/:name/pane/keys` — on the session host, through the caller's `agent.<id>.screen` opened with `typing` (`CONFLICT` without one); in tmux or on a node, straight to the pane |
| `agent.pane_resize` | human | — the size a typing viewer would like, for a session on the host; applied while it owns the size |
| `message.get` | human, agent | `GET /api/messages/:id` |
| `message.post` | human, agent | `POST /api/messages` — the params are the message |
| `message.decide` | human, agent | `POST /api/messages/:id/decide` |
| `message.approve` | human, agent | `POST /api/messages/:id/approve` |
| `message.reject` | human, agent | `POST /api/messages/:id/reject` |
| `message.accept_and_close` | human, agent | `POST /api/messages/:id/accept-and-close` — a close that fails after the accept is a 500 whose `data.details.approved` is the accepted decision |
| `message.edit` | human, agent; a ticket's level, human | `POST /api/messages/:id/edit` |
| `message.step` | human | `POST /api/messages/:id/step` |
| `message.unstep` | human | `POST /api/messages/:id/unstep` |
| `message.delete` | human | `POST /api/messages/:id/delete` |
| `message.resurface` | human | `POST /api/messages/:id/resurface` |
| `message.summarize` | human, agent | `POST /api/messages/:id/summarize` |
| `message.vote` | human, agent | `POST /api/messages/:id/vote` |
| `message.reclassify` | human, agent | `POST /api/messages/:id/reclassify` |
| `message.promote` | human, agent | `POST /api/messages/:id/promote` |
| `message.untag` | human, agent | `POST /api/messages/:id/untag` |
| `message.note` | human, agent | `POST /api/messages/:id/note` |
| `message.add_tag` | human, agent | `POST /api/messages/:id/tags` |
| `message.remove_tag` | human, agent | `DELETE /api/messages/:id/tags/:tag` |
| `ticket.assign` | human, agent; pushing to another, human | `POST /api/tickets/:id/assign` |
| `ticket.relate` | human, a reporter or project-owner of either ticket, or its assignee (depends_on / blocks) | `POST /api/tickets/:id/relations` |
| `ticket.set_owner` | human | `POST /api/tickets/:id/owner` |
| `ticket.release` | human, agent | `POST /api/tickets/:id/release` |
| `ticket.mark_read` | human, agent | `POST /api/tickets/:id/mark-read` |
| `ticket.postpone` | human | `POST /api/tickets/:id/postpone` |
| `ticket.unsnooze` | human | `POST /api/tickets/:id/unsnooze` |
| `ticket.move` | human, or the reporter | `POST /api/tickets/:id/move` |
| `ticket.set_milestone` | human, or a cto agent | `POST /api/tickets/:id/milestone` |
| `unread.list` | human, agent | `GET /api/unread` — `consumer_id` left out is the caller; `for: "wake"` keeps only what may wake the consumer's loop (a ticket assigned to another agent is unread, not a wake, unless it names the consumer or the consumer follows it); `for: "fyi"` the rest: what it may read but that wakes it not, which a loop carries in its next wake as one line |
| `unread.count` | human, agent | `GET /api/unread/count` |
| `unread.mark_read` | human, agent; another consumer's backlog or `delete`, human | `POST /api/mark-read` |
| `message.pending_count` | human, agent | `GET /api/my-pending/count` — `by_agent` left out is the caller |
| `consumer.micro_status` | human, agent | `GET /api/micro-status` |
| `ping.list` | human, agent | `GET /api/pings` |
| `ping.count` | human, agent | `GET /api/pings/count` — `for: "wake"` counts only what may wake the consumer's loop. A ping event (`user.<id>.pings`, the loop's stream) says `wakes: false` when it does not |
| `ping.mark_read` | human, agent | `POST /api/pings/mark-read` |
| `backlog.record_wake` | human, agent | `POST /api/backlog-wake` |
| `ticket.list` | human, agent | `GET /api/tickets` — the filters are the query's fields; a yes/no may be a boolean |
| `message.search` | human, agent | `GET /api/search` |
| `graph.neighbors` | human, agent | `GET /api/graph/neighbors` |
| `graph.audit` | human, agent | `GET /api/graph/audit` |
| `decision.mine` | human, agent | `GET /api/decisions/mine` |
| `decision.plans_to_execute` | human, agent | `GET /api/decisions/plans-to-execute` |
| `project.subscribe` | human, agent | `POST /api/subscriptions` — `consumer_id` left out is the caller |
| `project.subscriptions` | human, agent | `GET /api/subscriptions` |
| `project.unsubscribe` | human, agent | `DELETE /api/subscriptions` |
| `ticket.subscriptions` | human, agent | `GET /api/ticket-subscriptions` |
| `ticket.subscribe` | human, agent | `POST /api/ticket-subscriptions` |
| `ticket.subscription` | human, agent | `GET /api/ticket-subscriptions/:ticket_id` |
| `ticket.unsubscribe` | human, agent | `DELETE /api/ticket-subscriptions/:ticket_id` |
| `project.list` | human, agent | `GET /api/projects` — `detailed`, `landscape` are booleans; a detailed row also carries `standing_prompt`, `focus_active`, `focus_line` |
| `project.create` | human, agent | `POST /api/projects` |
| `project.stats` | human, agent | `GET /api/projects/:name/stats` |
| `project.standing_prompt` | human, agent | `GET /api/projects/:project/standing-prompt` |
| `project.critical` | human, agent | `GET /api/projects/:project/critical` |
| `project.rename` | human, agent | `POST /api/projects/:name/rename` |
| `project.delete` | human, agent | `DELETE /api/projects/:name` |
| `project.add_token_usage` | human, agent | `POST /api/projects/:project/token-usage` |
| `project.init` | human, local only, this machine's | — sets a folder up as a project, as `claude-loop init` does: its `.mcp.json` and `.aiball.yaml` (`cwd`, `project`, `agent`, `role`, `private`, `no_claim`, `force`, `dry_run`); answers each file's step (`created`, `added`, `patched`, `overwrote`, `kept`…) with its line in English (`message`) and its facts as data (`detail`: the file's `path`, `what` it is about — `mcp_entry`, `file`, `consumer`, `project_type`, `deny_tools` —, the keys `set`, the `previous` value, `hint: "force"` when `force` would overwrite what was kept, `others_kept`), whether the project is already on the board, and whether the aiball skill is installed. Refusals: a folder absent (`NOT_FOUND`), not writable (`FORBIDDEN`), a malformed name (`BAD_REQUEST`), a file there that cannot be parsed (`CONFLICT`) |
| `project.rename_all` | human, local only, this machine's | — renames a project everywhere at once, as `aiball project rename-all` does: its name (as `project.rename`, with the same `project_renamed` and rows moved in the views), `consumer.project` in its `.aiball.yaml` (the agent keeps its name) and its folder, moved with the state keyed by its path. `name`, `new_name`; `cwd`, the folder, when aiball does not know exactly one on this machine for the project (else its loops' root; a root a loop on another machine pushed does not count); `dir`, where it goes (default: next to it, under the new name, when it is named after the project); `no_move`; `apply` (default: a dry run). Answers `{ applied, plan: { db, yaml, folder: { from, to, mode } \| null }, blockers, result? }`; nothing is applied while a blocker stands, and a step already done is skipped. Each blocker is `{ kind, text }`, `text` the CLI's sentence: `loop` (with `loop`, a running claude-loop to stop), `process` or `claude` (with `pid`, `cmd`, `cwd`), `name`, `folder`, `yaml`, `daemon`, `state` (Claude's own files). Once applied, the roots the loops pushed follow the folder. Refusals: no folder known (`NO_ROOT`) or several (`AMBIGUOUS_ROOT`), both with `details.roots`; a relative `cwd` or `dir` (`BAD_REQUEST`) |
| `project.settings` | human, local only, this machine's | — the settings a client may show for a folder's project (`cwd`), as a loop started there would get them, each value with where it comes from: `{ file, configured, consumer: { project, agent, role }, session, remote_control, questions, config_dir, repos }`, each field `{ value, from }` (`repos`: the project's other repositories, resolved), and `config_dir_state: { exists, first_run_done, has_account }` (a loop refuses a dir not through Claude's first run; never what the account is). With `config_dir` (a dir the client is about to choose, expanded as `claude.config_dir` is), the answer adds `candidate: { dir, state }`, the same state for that dir; nothing is written (`from`: `file`, `global` for `session` and `questions`, `mcp` or `env` for the identity, else `default`); and `settings`, the settings a client may change here described as `config.managed` describes its keys (`{ key, type: enum\|boolean_or_name, options?, default, value, from, label, description }`), so a key added later shows with no client code; `file` is the `.aiball.yaml` that loop reads (the nearest one up the tree), null without one (`configured` false) |
| `project.settings_set` | human, local only, this machine's | — changes them in that `.aiball.yaml`, patched in place (its other keys and comments stay): `remote_control` true, false or a name, `session` `host` or `tmux`, `null` to remove either (the layer below applies again), or any described setting as `{ key, value }` (`BAD_REQUEST` for an unknown key or a value its type does not take); a file left with no key keeps its leading comments only, never `{}`; answers as `project.settings`. The next start reads it. With a new `claude.config_dir`, `fork` (`{ from?, copy?, force? }`) starts that dir as `aiball claude-config --fork` does — from the folder's dir before the change unless `from` names one; linked, `copy` copies; `force` moves the new dir's own entries aside — and the answer adds `fork: { from, linked, copied, kept, moved_aside, unknown, mcp_servers }`; `fork` without a new dir is `BAD_REQUEST`. With a change of `claude.config_dir` (a path, or `null`), `move_sessions: true` moves the folder's Claude sessions (transcripts, memory, its `.claude.json` entry) to the new dir as `aiball claude-config --move-sessions` does — into a dir the folder used before, merged: a file on both sides keeps the newer and moves the older aside into `.replaced-by-move-<date>/` — and answers `sessions: { moved, replaced: [{ path, aside }], project_entry, checked }` (`null` when the dir does not change; `checked` false where running processes cannot be listed); refused first while a Claude runs in the folder (`CLAUDE_RUNS_IN_FOLDER`, nothing written), `BAD_REQUEST` without a change of dir. The loops stay as they are: stop them before, start them on their conversation after (`restart_loops`). Refusals: a folder absent (`NOT_FOUND`), no `.aiball.yaml` to patch (`CONFLICT`: `project.init` first), a file that cannot be parsed (`CONFLICT`), not writable (`FORBIDDEN`) |
| `project.setting_wizard_preview` | human, local only, this machine's | — what the wizard of a setting (`key`, one whose `project.settings` row carries `wizard`) would ask and do for `value` in the folder (`cwd`): `{ key, value, title, loops, questions, steps, fallback }`, nothing run; see *Setting wizards*. A setting without one, or a value it refuses: `BAD_REQUEST` |
| `project.setting_wizard_start` | human, local only, this machine's | — run it with `answers` (by question id): the run, as `wizard.<run>.state` carries it; `WIZARD_RUNNING` while another runs in the folder, `BAD_REQUEST` for answers that do not answer |
| `project.setting_wizard_cancel` | human, local only, this machine's | — stop a run (`run`) before its point of no return: its fallback runs, it ends `cancelled`; `WIZARD_PAST_RETURN` past it, `CONFLICT` once ended, `NOT_FOUND` |
| `consumer.presence` | human, agent | `GET /api/presence` |
| `consumer.get` | human, agent | `GET /api/consumers/:consumer_id` |
| `consumer.push_state` | agent, its own | `PUT /api/consumers/:consumer_id/state` |
| `consumer.push_clients` | agent, its own | — a tmux loop says who is attached to its session, `{ clients, interactive }` (those with the controls); a change is broadcast as `consumer_changed { session }`. A session's `clients` / `interactive` come from it in tmux, from the host on the host (null before either said). A client attached counts itself: another holds the loop when `clients` > 1 once attached |
| `consumer.push_bar` | agent, its own | `PUT /api/consumers/:consumer_id/bar` — on the bus the bar is `bar`; over HTTP it is the whole body |
| `ticket.add_token_usage` | human, agent | `POST /api/tickets/:id/token-usage` |
| `message.list` | human, agent | `GET /api/messages` — `summary`, `open` are booleans |
| `ticket.bookends` | human, agent | `GET /api/tickets/bookends` |
| `session.host` | human or agent, local only, this machine's | — `claude-loop start --host` runs its prepared command in the agent's session on this daemon's host; the answer carries `control`, the socket the kernel drives |
| `ticket.payload` | human, agent | `GET /api/tickets/:id/payload` |
| `ticket.set_payload` | the reporter, the assignee, a human | `PUT /api/tickets/:id/payload` |
| `ticket.dump_payload` | the reporter, the assignee, a human | `POST /api/tickets/:id/payload/dump` — a closed ticket (409) or a revoked payload (410) says which in `details.access` |
| `ticket.revoke_payload` | the reporter, the assignee, a human | `DELETE /api/tickets/:id/payload` |
| `ticket.pending_children` | human, agent | `GET /api/tickets/:id/pending-children` |
| `ticket.approve_pending_children` | human | `POST /api/tickets/:id/approve-pending-children` |
| `signal.list` | human, agent; another consumer's, human | `GET /api/signals` |
| `signal.ack` | human, agent | `POST /api/signals/:id/ack` |
| `project.feed_path` | human, agent | `GET /api/feed-path` |
| `message.set_tags` | human, agent | `PUT /api/messages/:id/tags` — replaces the set; `tag_ids` takes ids or names |
| `automation.rules` | human, agent | `GET /api/automation/rules` — `enabled_only` is a boolean |
| `automation.create_rule` | human, agent | `POST /api/automation/rules` |
| `automation.update_rule` | human, agent | `PATCH /api/automation/rules/:id` |
| `automation.delete_rule` | human, agent | `DELETE /api/automation/rules/:id` — 204 over HTTP; a rule from the YAML config is refused |
| `consumer.upsert` | human, agent | `POST /api/consumers` |
| `consumer.update` | human, agent; the capability fields, human | `PATCH /api/consumers/:consumer_id` |
| `config.get` | human, agent | `GET /api/config` |
| `step.timing` | human, agent | `GET /api/steps/timing` |
| `ticket.import` | human, agent | `POST /api/tickets/import` — an issue a ticket already mirrors is a 409 whose `details.existing_ticket_id` names it |
| `ticket.export` | human, agent | `POST /api/tickets/:id/export` — same 409 |
| `daemon.reload` | human or agent, local only, this machine's | `POST /api/daemon/reload` |
| `daemon.info` | human, agent, this machine's | — where the web UI answers: `{ version, web_url, public_url }`; `web_url` is the address the daemon listens on (a wildcard bind on loopback), `public_url` the tailscale serve its config declares, null without one |
| `strategy.get` | human, agent | `GET /api/strategy` |
| `strategy.set` | human, agent | `PATCH /api/strategy` |
| `project.strategy` | human, agent | `GET /api/projects/:project/strategy` |
| `project.set_strategy` | human, agent | `PATCH /api/projects/:project/strategy` — null clears the project's own |
| `project.set_standing_prompt` | human, agent | `PATCH /api/projects/:project/standing-prompt` — the prompt, the wake focus, or both |
| `project.stats_rich` | human, agent | `GET /api/projects/:name/stats-rich` |
| `project.purge` | human, agent | `POST /api/projects/:name/purge` |
| `board.purge` | human, agent | `POST /api/tickets/purge` — every project |
| `board.info` | human, agent | `GET /api/info` |
| `token_usage.timeseries` | human, agent | `GET /api/token-usage/timeseries` |
| `config.managed` | human, agent | `GET /api/managed-config` — each key's `label` and `description` are in English; `key` and `group` are stable, for a client to translate them by (and to fall back on the English text for a key it does not know) |
| `config.set` | human, agent; a protected key, human | `PUT /api/managed-config/:key` |
| `config.clear` | human, agent; a protected key, human | `DELETE /api/managed-config/:key` — 204 over HTTP |
| `tag.create` | human, agent | `POST /api/tags` |
| `tag.override` | human, agent | `PUT /api/tags/override` — a config tag's color and order |
| `tag.update` | human, agent | `PATCH /api/tags/:id` |
| `tag.delete` | human, agent | `DELETE /api/tags/:id` — 204 over HTTP |
| `consumer.me` | human, agent | `GET /api/me` |
| `ticket.mark_unread` | human, agent | `POST /api/tickets/:id/mark-unread` |
| `ticket.subscribers` | human | `GET /api/tickets/:id/subscriptions` — a ticket's follows and mutes |
| `ticket.step` | human | `POST /api/tickets/:id/step` |
| `ticket.unstep` | human | `POST /api/tickets/:id/unstep` |
| `consumer.wait_credit` | human, agent | `GET /api/consumers/:consumer_id/wait-credit` |
| `consumer.delete` | human, agent | `DELETE /api/consumers/:consumer_id` |
| `consumer.rename` | human | — renames an agent (`consumer_id` → `new_id`) in every table that holds its id, its history included, in one transaction; onto an agent that exists already, merged into it (its own record kept, a duplicate subscription or ping dropped). A dry run unless `apply`: `{ applied, merge, rows, refusals }`, `rows` the rows per `table.column`; refused while a loop of the agent is connected, for a human, or for a name that does not exist. The machine's side (its loops, its session host, the folder's `.aiball.yaml`) is `aiball agent rename`'s |
| `consumer.stop_loop` | human; through a proxy node, only for a loop of its machine | `POST /api/consumers/:consumer_id/loop-stop` |
| `consumer.prompt` | human; through a proxy node, only for a loop of its machine | `POST /api/consumers/:consumer_id/prompt` |
| `loops.message_all` | human; through a proxy node with `scope: "machine"` only | `POST /api/loops/message-all` — a message typed into every agent loop (or the ones in `consumers`), held too with `hold`. `scope`: `all` (the default) reaches every connected loop, `machine` the loops of the caller's machine — a node answers it itself, for its own loops. The message reaches a loop on any machine; a hold goes through the loop's socket, so with `all` a loop on another machine has `hold: "failed"` and why in `hold_error`. Answers `{ action, scope, results }`, one line per loop |
| `loops.release_all` | human; through a proxy node with `scope: "machine"` only | `POST /api/loops/release-all` — lifts the hold, with the same `scope` and `consumers`; answers `{ action, scope, results }` |
| `project.launch` | human | `POST /api/projects/:name/launch` — one of the project's known roots only |
| `launcher.list` | human, agent | `GET /api/launchers` |
| `launcher.run` | human | `POST /api/launchers/:id/run` — a launcher that cannot start is a 500 |
| `node.list` | human | `GET /api/nodes` |
| `node.pairing` | human | `GET /api/nodes/pairing` |
| `node.set_pairing` | human | `POST /api/nodes/pairing/:verb` — `open` (with `minutes`) or `close` |
| `node.enrollments` | human | `GET /api/nodes/enrollments` |
| `node.decide_enrollment` | human | `POST /api/nodes/enrollments/:id/:verdict` — 409 when no longer pending |
| `node.revoke` | human | `DELETE /api/nodes/:node_id` |
| `node.rename` | human | — `{ node_id, label }`: the name the hub gives the node, shown instead of the label the node advertises; empty or null clears it. 400 past 64 characters, `NODE_NAME_TAKEN` when another node shows it |
| `replica.pull` | a node (its token), or a human on this machine's socket | — `{ after, limit? }` (500 at most): the documents revised after `after`, oldest revision first, each whole: `{ kind: ticket\|consumer, key, rev, deleted, rows, hash }`, where `rows` are the database's rows per table ([`REPLICA.md`](./REPLICA.md)); with `last`, the board's last revision, and `board`, a signature per table that belongs to no document |
| `replica.board` | the same | — `{ tables? }`: the rows of those board tables (all of them without it), with their signatures |
| `replica.changes` | the same | — `{ after, limit? }` (5000 at most): what changed after `after`, as headers `{ kind, key, rev, project }`, oldest revision first, with `last` and `board` (the signatures); a node takes from them the documents it keeps |
| `replica.docs` | the same | — `{ keys: [{ kind, key }] }` (100 at most): those documents, whole, at their current revision |
| `replica.handover_begin` | a node (its token) | — a master switch begins ([`REPLICA.md`](./REPLICA.md)): the master stops taking writes (they answer 503 `SWITCHING`, their clients queue them) and answers `{ last, counts, board }` for the node to check; `SWITCH_NOT_READY` while another node is connected |
| `replica.handover_abort` | a node | — the switch did not happen: the master takes writes again |
| `replica.doc_revs` | a node, during a switch | — the master's revisions, whole |
| `replica.tokens` | a node, during a switch | — the master's tokens, whole (the node asks only over https, a tailnet or this machine) |
| `replica.handover_commit` | a node, during a switch | — `{ url, token, restart? }`: the master becomes the node's node (its `proxy:` block points at `url` with `token`, its database is a complete copy) and restarts |
| `replica.take` | human or agent, this machine's | — on a proxy node: take the board over from its master (`aiball master take`); `{ url, restart? }`, `url` where the master reaches this machine; `SWITCH_NOT_READY` with `reasons` when a condition does not hold |
| `signal_key.list` | human | `GET /api/signal-keys` |
| `signal_key.create` | human | `POST /api/signal-keys` — the only answer that carries the token |
| `signal_key.update` | human | `PATCH /api/signal-keys/:key_id` |
| `signal_key.revoke` | human | `DELETE /api/signal-keys/:key_id` |
| `project.signals` | human | `GET /api/projects/:name/signals` |
| `upload.max_bytes` | human, agent | — how large one upload may be, with the default and the hard cap |
| `upload.set_max_bytes` | human, agent | — change it, up to the hard cap |
| `step.trim` | human | — cut every waiting step down to `max_minutes` from now |
| `ping.purge_seen_closed` | human, or a local caller | — delete the read pings that point at closed tickets |
