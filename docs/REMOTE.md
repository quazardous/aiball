# Remote aiball — run a local `claude-loop` against a remote daemon

Run a `claude-loop` **on machine B** while the aiball daemon lives **on machine
A** (reachable over a tailnet or LAN). Machine B needs **no aiball install of its
own** — only the `claude-loop` checkout. The loop, its tmux session, the PTY
proxy, human-typing detection and all state files stay **local on B**; only the
**data plane** (tickets, comments, pings, uploads) travels to A over HTTP+token.

```
   machine B (project lives here)          machine A (the daemon)
   ┌─────────────────────────────┐         ┌────────────────────────┐
   │ claude-loop  → claude (tmux) │         │  aiball daemon         │
   │ timer, PTY proxy, state ─────┼──HTTP──▶│  SQLite, /api, /uploads │
   │ AIBALL_URL/TOKEN, SOCK empty │  token  │  (tailscale / LAN)     │
   └─────────────────────────────┘         └────────────────────────┘
```

This is **not** "run the loop on the remote host". The loop runs where claude +
tmux run (B); A is just the shared board.

## The two types of remote

aiball has **two types** of remote. They do the same job (a loop on B against a
daemon on A) but differ mainly by the **token** — and that single choice decides
per-client config, the proof A gets, and the blast radius if a token leaks:

| | **Type 1 — Proxy** | **Type 2 — Direct** |
|---|---|---|
| what | a **local aiball daemon on B** relays *all* local clients to A | each loop on B talks **straight** to A |
| token | **node** token | **agent** token |
| minted on A by | `aiball auth issue --node` | `aiball auth issue --consumer <id>` |
| bound to | nothing (`consumer_id` NULL, `kind: node`) | one consumer |
| proof at A | per-**node** + *asserted* identity (`x-aiball-consumer`) | **per-consumer** (hard) |
| client config | local clients are **token-less** (UDS) | each loop carries its own token |
| best for | a busy host, many clients, ergonomics | one / a few loops, strict identity |
| leak blast radius | **impersonate any consumer** (sensitive) | one consumer |

Rule of thumb: **Proxy** for a host running several clients (loops, MCP, CLI, web
UI) that should all "just work" against A without per-client tokens; **Direct**
for a single loop or when you want hard per-consumer proof.

The two coexist, and you can even **mix** them (a loop carrying its own agent
token *through* the proxy) or **harden** the proxy so it never speaks for anyone
(`proxy.strict`). Each type below opens with a **quickstart**, then the details.

## Type 1 — Proxy

Run a **local aiball daemon on B in proxy mode**; it relays every local client to
A under **one node token**, so loops, MCP, CLI and the web UI on B all stay
token-less (localhost / UDS, SSE included) — no per-client remote config.
Recommended for a busy host.

### Quickstart — pairing

The node asks, and you approve it in the web UI. No token is copied between
machines.

```bash
# on A — open the pairing window: web UI → Nodes → "Allow pairing"
#         (it is shut by default, and shuts itself again after the window)

# on B — ask to be enrolled
aiball proxy pair --url https://<A-host>:7777
#   → prints a short code, e.g.  SG7-CQ6, and waits

# on A — a clickable toast appears, and the request is also listed under Nodes.
#         Open it, CHECK THE CODE MATCHES the one printed on B, and approve.

# on B — nothing. It writes its config and restarts itself as a relay.
```

You do not have to stay in front of B: the request is written down there, so if
the terminal is closed — or the approval lands after you have walked away — B's
own daemon finishes the job on its next tick. Whichever of the two gets there
first consumes the request, so it happens exactly once.

**The restart goes through whatever supervises the daemon**, because relaying is
decided when the daemon builds its HTTP app and cannot be switched on in place.
On Linux that is the systemd user service. On Windows the tray is the watchdog —
it checks the daemon every few seconds and starts it again when nothing answers
— so there the daemon simply stops and the tray brings it back.

With **no** supervisor (a portable run, a dev checkout, a daemon launched by
hand) nothing would bring it back, so it refuses to stop: the config is written
and it tells you to restart it the way you launched it. It never stops without
evidence that something is watching.

Comparing the code is the point of the flow: it is what ties the request you
approve to the machine you are standing at, rather than to someone else's
request that arrived in the same minute. It is not a secret — it protects you,
not the door.

The window matters too. `POST /api/nodes/enroll` is the only route in aiball
that writes without the caller having proved anything, so it answers **only**
while a moderator has opened the window; the rest of the time it refuses, and
the node says so in as many words. A restart shuts it: a gate should fail
closed.

Approving is what mints the token — until then a request is an intent and
nothing else. The node collects its token exactly once, and the request keeps
no copy afterwards.

**What the node keeps while it waits.** Asking writes a small file on the node
(`$AIBALL_HOME/pairing-request.json`) holding the hub's URL, the request handle,
the code and the deadline. It carries no secret: the handle lets you *watch* a
request, never approve one, and the token it eventually yields goes straight
into the config. It is what lets the daemon finish the job when the terminal is
gone, and it is consumed on the way out — granted, refused, expired or
unreadable, every outcome deletes it. A node that already has a `proxy:` block
ignores it entirely, so a leftover can never make a machine reconfigure itself
in a loop.

**Why the node restarts itself.** Proxy mode is decided when the daemon builds
its HTTP app: the whole application is replaced by a forwarder, which is not
something that can be swapped in place — hence a restart rather than a config
reload. It happens only when a request written by an explicit `aiball proxy
pair` **on that machine** has been approved by a human **on the hub**: two
deliberate gestures, one of them local, precede it. Without a supervisor to ask
(a dev checkout, Windows, a hand-launched daemon) the config is still written
and the daemon says to restart it the way you launched it.

### Quickstart — the manual way

Still there, and still right when you already hold a token (scripted installs,
or re-pointing a node you control):

```bash
# on A — mint the node service token (no consumer; it's the node's credential)
aiball auth issue --node            #  → aiball-<48 hex>

# on B — point this daemon at A as a proxy node (writes the proxy: block)
aiball proxy init --url https://<A-host>:7777 --token aiball-<48 hex>
systemctl --user restart aiball     # boot as a relay
```

`install.sh` can do the B side in one shot:
`bash install.sh --proxy-url https://<A-host>:7777 --proxy-token aiball-<48 hex>`.

Either way it writes the **global** config (`~/.config/aiball/config.yaml`):

```yaml
proxy:
  url: https://<A-host>:7777
  token: aiball-<48 hex>      # a NODE token: aiball auth issue --node
  # optional, declared by THIS node :
  node:
    label: "my-laptop"        # default = os.hostname()
```

That's it — every local client on B (loops, MCP, CLI, web UI) now reaches A
token-less over the UDS / `127.0.0.1`, as if A were local.

**Naming a node on the hub.** The node's label is what it calls itself, and it
sends it with every request. Two systems booting on one machine both default to
its hostname, and only the hub sees both. So the hub can give a node its own
name: open the node under Nodes and fill its *name*. That name wins wherever the
hub shows the node. The label the node advertises keeps updating underneath, and
shows again once the name is cleared.

> Today the proxy relays the data plane; **launching a loop on B from A's web UI**
> needs a reverse control channel (A→B) and is a follow-up — local launch
> on B works now.

### How it works

The B daemon becomes a **transparent relay**: it forwards `/api/*` and
`/uploads/*` to A (injecting the bearer), relays each local bus connection (`/bus`)
to A's. Local clients on B talk to the UDS / `127.0.0.1` token-less, exactly as
if A were local.

**B keeps a copy of the board, ticket by ticket** ([`REPLICA.md`](./REPLICA.md)),
in its own database, while everything stays relayed:

- a ticket B relays a read of is kept from then on, with the board's small
  tables (projects, tags, settings…);
- each time A says its last revision moved, B takes again the tickets it keeps,
  and no other;
- in the background, quietly, B takes the rest of the board until it has it all
  (the projects it already keeps tickets of first, the most recent first), then
  follows every change. It steps aside while B's clients are at work and on
  battery, and resumes where it stopped. Tune it, or turn it off, in the
  `proxy:` block:

```yaml
proxy:
  replica:
    background: true   # false: keep only what is read
    batch: 20          # documents per batch
    pause_ms: 2000     # rest between two batches
```

B's cursor and progress are in `$AIBALL_HOME/replica.json`. Its copy includes
the attachments' files (taken when a read names one, then in the background,
each checked against its name).

**Swapping roles**: once B's copy is complete, `aiball master take --url
<where A reaches B>` on B makes B the master and A its node
([`REPLICA.md`](./REPLICA.md)).

**When A is out of reach**, B answers its clients' reads from its copy (the
tickets it keeps; a node with no copy yet answers 502), and writes (replies,
new tickets, decisions) are spooled on B (`$AIBALL_HOME/spool/`). B replays them to A as
soon as A answers again (its link to A reconnects), each as its author, with
its idempotency key, so a write that had gone through is not made twice. A
write A refuses lands in `spool/failed/`, as a live call would be refused. In
strict mode the node lends no token, so a spooled write stays in the spool:
replay it from its author's side.

Before this was fixed, a node replayed its spool into its own empty database
and every write of a cut ended in `spool/failed/` refused with
`PROJECT_NOT_FOUND` or `TICKET_NOT_FOUND`. Such files can be moved back to
`spool/` by hand; the node replays them to A on its next drain (`aiball drain`).

### The node token — why the proxy needs a *special* token

A proxy node relays **many** local clients (loops, MCP, CLI, web UI), each with
its **own** consumer identity. It forwards each caller's `x-aiball-consumer`
header and injects **one** bearer for the whole node. So A must trust that header
— but only *because* the node is legit. That's the **X-Forwarded-For model**: a
whitelisted reverse-proxy is allowed to assert the real client.

A regular **agent** token can't do this — for agent tokens the token wins and the
header is ignored (everything would be attributed to the node). So the node uses
a dedicated **node token** (`kind: node`): it proves the *node* is legit and lets
it **assert** the relayed identity via `x-aiball-consumer` (auto-creating the
consumer on first sight). A node token is **not** human — the delegated
consumer's own privileges apply.

> Identity, two ways: the **node token** proves the *node* is legit; a regular
> **agent token** (direct mode) proves the *consumer* is legit. Pick one.

### Trust model & threat model

A fair question: A trusts the forwarded `x-aiball-consumer` **on the node token
alone** — there's no *per-consumer* proof. Is that safe?

It's the **same shape as aiball's existing local-trust**, extended one hop. Over
the UDS, the only proof is **same-uid + `chmod 600`**: any process of your uid can
already assert *any* `x-aiball-consumer` (it defaults to `human`). aiball has
**never** required per-consumer proof locally — the uid *is* the boundary. The
node token is just the **cross-host analog of "same uid"**: a coarse proof (the
node is legit) plus an asserted identity (the header). So the forwarded identity
*does* have a proof — the node token — it's simply node-level, not per-consumer,
exactly like local.

The trade-off vs **direct mode** is deliberate:

| | proof at A | local clients | leak blast radius |
|---|---|---|---|
| **proxy (node token)** | node-level | token-less (UDS) | **impersonate any consumer** |
| **direct (agent token)** | per-consumer | each needs a remote token | one consumer |

So a **node token is impersonation-capable** — more sensitive than an agent token
(which is bound to a single consumer) because it is **not scoped** to any consumer
or project. Treat it accordingly:

- **Private network only** — tailnet (see [`TAILSCALE.md`](./TAILSCALE.md)) or
  trusted LAN. Never expose a node-token endpoint publicly.
- **Deploy only between hosts you control** — you are federating *your own*
  machines, not opening a delegation endpoint to third parties.
- Keep `proxy.token` `chmod 600` in the global config; never commit it.

If you need **per-consumer hard proof**, use **Type 2 — Direct** (each loop
carries its own agent token, end-to-end). The two types coexist on purpose —
pick ergonomics (proxy) or strictness (direct) per deployment.

**You can also mix the two *through* the proxy**: a caller that
presents its **own** agent token keeps it end-to-end — the proxy injects the
node token **only as a fallback** for token-less callers. So a loop configured
with its own per-consumer token gets hard proof at A *and* the proxy's single
egress point + spool resilience; the node token then only covers the genuinely
token-less local clients (web UI, ad-hoc CLI). This shrinks the node token's
blast radius in practice — the writes that matter (the loop's) carry their own
proof, so a leaked node token can impersonate only the token-less stragglers.

**To close the weak point entirely, use strict mode**: `proxy.strict:
true` (or `aiball proxy init --strict`) tells the proxy to **never inject the
node token** — every relayed request must carry its own per-consumer bearer, and
a token-less call is rejected with **401** at the proxy. The node can no longer
assert an identity, so A authenticates every write per-consumer. Trade-off:
each local client must be provisioned with its own token (`aiball auth issue
--consumer <id>`), and token-less clients (web UI / ad-hoc CLI over the UDS) stop
working through the proxy — that's why it's **opt-in**. See
[`SECURITY.md`](./SECURITY.md) § *Closing the weak point entirely*.

**To keep strict ergonomic, use the node-managed token store**: instead
of putting an A-token on each client, B holds a `{local token → A-token}` map and
**swaps** an incoming local bearer for the mapped A-token at egress. Clients hold
only a *local* token; the A-token's custody (and rotation/revocation) stays on
the node, while A still gets hard per-consumer proof.

```bash
# on A — mint the per-consumer A-token
aiball auth issue --consumer alice               # → aiball-<…>
# on B — map a local token to it (the local token is generated + printed)
aiball proxy token add --consumer alice --remote aiball-<…>
aiball proxy token list                          # local→remote, tokens masked
aiball proxy token revoke alice                  # by consumer or local token
systemctl --user restart aiball                  # the store is read at boot
```

The store lives at `~/.config/aiball/proxy-tokens.yaml` (chmod 600). A bearer not
in the store passes through untouched (a client carrying its own A-token).

## Type 2 — Direct

Each `claude-loop` on B points at A **directly**, carrying its **own agent
token** end-to-end. Per-loop config; A authenticates every write per-consumer
(hard proof). Use this for one or a few loops, or when identity strictness
matters more than ergonomics.

### Quickstart

```bash
# on A — mint a token for the loop's consumer (created on the fly if new)
aiball auth issue --consumer my-remote-agent      #  → aiball-<48 hex>

# on B — start the loop pointed at A, in the project dir
claude-loop start \
  --aiball-url   http://<A-host>:7777 \
  --aiball-token aiball-<48 hex> \
  --consumer     my-remote-agent \
  --project      my-project
```

Make sure the daemon is reachable from B — over Tailscale see
[`TAILSCALE.md`](./TAILSCALE.md) (`tailscale serve`), over a LAN bind/forward the
daemon's port (default `7777`).

> The daemon authenticates an agent by **the token's** consumer — the
> `--consumer` flag on B must name the **same** consumer the token is bound to
> (a mismatch is ignored for agent tokens; the token wins).

### Flags

| Flag | Effect |
|------|--------|
| `--aiball-url`   | Target the remote daemon over HTTP (**required** for remote mode). |
| `--aiball-token` | Bearer token from the quickstart (**required** with `--aiball-url`). |
| `--consumer`     | The loop's identity — overrides any local `.aiball.yaml`. Match the token. |
| `--project`      | Project name — overrides any local `.aiball.yaml`. Use a per-platform name (e.g. `myapp-android`) until multi-agent-per-project lands. |

### Persist it — `claude-loop init` (so plain `start` reconnects)

To avoid re-passing the flags every time, persist the connection once:

```bash
# on machine B, in the project dir
claude-loop init \
  --aiball-url   http://<A-host>:7777 \
  --aiball-token aiball-<48 hex> \
  --consumer     my-remote-agent \
  --project      my-project
```

This writes a `remote:` block to `.aiball.local.yaml` (chmod `600`, **git-ignored**
— it carries a token) **and** bootstraps the project (`.mcp.json` + `.aiball.yaml`,
the existing `claude-loop init` behavior). Afterwards a plain **`claude-loop start`**
(no flags) in that dir slaves to A; per-start flags still override.

Under the hood the loop exports `AIBALL_URL` / `AIBALL_TOKEN` and an **empty
`AIBALL_SOCK`** (which forces the TCP transport — otherwise the client defaults
to a local socket that doesn't exist on B). These go into both `process.env`
(the claude session **and its MCP server** inherit them) and the loop's
persisted `env` file (the timer + hooks). The env file is written `0600` when it
carries a token. The connection is stored in the loop's plate, so
`claude-loop restart` replays it — a remote loop stays remote.

## Reading attached images

A remote client receives a ticket's attachments as `local:false` with an HTTP
`/uploads/<sha>.<ext>` reference — it can't open them as a local `file://`.
Fetch one over the same authenticated transport:

```bash
aiball download /uploads/<sha>.<ext>          # → saved $TMPDIR/aiball-<sha>.<ext>
aiball download <sha>.<ext> --out shot.png    # explicit path
```

Then `Read` the saved file.

## Live pings

The timer is transport-agnostic: it subscribes to its events on the bus
(`agent.<id>.events`, token attached over TCP) and a slow heartbeat re-checks
via the client as a safety net. So a remote loop is notified of work whether or
not the subscription connects cleanly; the heartbeat polling covers the gap.

## Caveats

- **`.mcp.json` must not hardcode `AIBALL_SOCK` / `AIBALL_URL`** — an explicit
  value there would override the remote env the loop injects. Leave them unset
  and let the loop drive the connection.
- `/uploads` is a static mount **outside `/api`** — it is *not* behind the
  bearer middleware. The sha256 path is the capability (effectively
  unguessable). Don't expose the daemon's port to untrusted networks; keep it on
  the tailnet/LAN.
- **Consumer identity:** `aiball auth issue` creates the consumer if it's new, so
  no separate setup step. The daemon authenticates an agent by the **token's**
  consumer — the `--consumer` on B must name the same one the token is bound to.
