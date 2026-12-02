# The GNOME Shell extension

A top-bar indicator for the aiball daemon: whether it is up, which version, and
how much is waiting for you. It is the Linux counterpart of the Windows tray —
but not a port of it, for reasons worth stating before you install it.

## Install

```bash
aiball init gnome-extension
gnome-extensions enable aiball@quazardous.github.io
```

**On Wayland the second command prints `L'extension … n'existe pas`, and that
is expected — it still did its job.** A running Wayland shell cannot rescan the
extensions directory, so it does not yet know about the files the first command
just wrote; the enable call nevertheless records the choice in
`org.gnome.shell enabled-extensions`. Log out and back in, and the shell picks
up both the files and the setting. On X11, `Alt+F2` then `r` is enough and the
message does not appear.

`aiball init gnome-extension --enable` does both steps, and also writes the
setting directly, so the choice holds even when the running shell refuses it.

**The installers offer it.** On GNOME, `./install.sh` and `aiball install
--service` ask whether to install the extension when run in a terminal, and
print a one-line hint otherwise; an extension that is already installed is
refreshed. `--gnome-extension` installs it without asking,
`--no-gnome-extension` never offers it. `./install.sh --uninstall` removes it.

Check it landed with `gnome-extensions info aiball@quazardous.github.io` after
logging back in: `État: ACTIVE`.

Refresh it after an aiball upgrade with `aiball init gnome-extension
--overwrite`. A refresh **replaces** the installed directory rather than
merging into it: a stale file from an older layout would otherwise be loaded
by the shell alongside the new ones, and nothing would say so.

## What it is not

**It does not supervise the daemon.** The Windows tray polls every few seconds
and restarts what it finds dead, because a Windows user session has no service
manager. On Linux `systemctl --user` already does that job, has done it longer,
and does it better. A second watcher would duplicate it and could fight it —
so this extension is visibility and shortcuts, and nothing else. Its start and
stop entries are buttons you press — they go through `systemctl --user`, and
nothing in the extension acts on its own.

## What it shows

The icon is the aiball logo — the Windows tray's sphere, redrawn in one colour
so it takes the panel theme's colour like any system icon. It turns red while
the daemon is down. It is an icon of its own, with its own menu, beside the
system menu.

The top bar carries the icon alone, no number: its colour says when something
is wrong, and the counts are one click away. The menu says each thing on a short
line of its own:

- the daemon's state and version,
- whether an update is out, with *Copy the update command* (the exact command
  for how this machine was installed), *Install the update*, *Release notes*,
  and *Check for updates*. *Install the update* runs `aiball update` after a
  dialog that names the agent loops the daemon restart disconnects, or says why
  it cannot run from here, and a notification says how it ended. It reads `aiball --json version` when the menu opens; the daemon
  checks GitHub when it starts, so the extension makes no network call. A new
  release shows one notification, not one per refresh. See *Staying up to
  date* in [INSTALL.md](./INSTALL.md);
- tickets to moderate, actionable tickets, open tickets — summed across every
  project, one line each,
- how many loops are running, when some are,
- shortcuts to open the board, and to start, stop, restart the daemon or reload
  its config — each greyed out while it cannot apply (start while the daemon
  is up, the others while it is down). Stopping disconnects every loop, and
  the entry says so;
- a **Start at login** switch that mirrors `systemctl --user is-enabled aiball`
  and flips it with `enable` / `disable`;
- when a tailscale provider is configured, the **tailnet**: whether Tailscale is
  connected and the URL it serves the board on, with *Open on the tailnet*,
  *Copy the tailnet URL*, and *Expose on the tailnet* (`aiball providers up
  --all`, clickable only when Tailscale is connected and the board is not
  served). It reads `aiball providers status --json`, `tailscale status
  --json` and `tailscale serve status --json` when the menu opens — no token.

There is deliberately no entry to take the tailnet down: `aiball providers
down` runs `tailscale serve reset`, which wipes the machine's whole serve
configuration, not only aiball's. That stays a command-line gesture.

## On a proxy node

On a machine where aiball runs as a proxy node — a local relay to a remote
aiball — `/api/health` answers for the remote. So the extension reads
`/api/node` first, which the local daemon always answers itself, the way the
Windows tray does:

- **the relay is down** → the logo in red, as on any machine;
- **the relay is up and the remote answers** → the logo with an upward arrow,
  in the panel's colour; the counters are the remote board's, and say so;
- **the relay is up but the remote does not answer** → the same icon in orange,
  and no counters.

The menu names the master by its short name ("Node of papy", "Master
reachable · 0.60.1"), and heads the counters "On papy's board". A node that
keeps a copy of the board says how far along it is on a line of its own ("Board
copy 120/4936", "Board copy complete"), and, when the remote does not answer,
that it serves reads from its copy and as of when, in this machine's time.

On such a node the menu also offers *Take the board over (become the master)*:
greyed out with the reason while the node cannot (its copy is not complete, the
master is out of reach, no tailnet URL where the master would reach it), and
otherwise a confirmation that says both machines restart, with their loops, then
`aiball master take`. See [`REPLICA.md`](./REPLICA.md).

The menu names the upstream, *Open the board* opens the remote board (the relay
only serves a landing page), and start / stop / restart say they act on the
relay. Every read has a deadline of a few seconds, so a remote that hangs
cannot pile requests up inside the shell.

## No token lives in it

The extension talks to the **Unix socket**, never the HTTP port — its probes
over HTTP, its counters over the bus (a WebSocket on the same socket). That is a
deliberate design point rather than a convenience: a client on the port needs a
credential, whereas the socket's trust boundary is the operating system's — a
process of the same user may open it, and a GNOME extension already is one. So
there is nothing to store, nothing to rotate, and nothing to leak from a
desktop component.

There is a test that fails if the extension ever grows an authorization header.

## Refresh rates, and why they differ

Liveness is polled every 5 seconds. The counters are not polled: the extension
subscribes to the board's events on the bus and reads the counters again when
one of them may have moved a number — a ticket filed, decided or moderated, a
loop coming or going. The two reads are not the same cost: the health check
answers in about 1.5 ms, while the counters cost 150-220 ms on a real board,
and the daemon serves callers one at a time.

A burst of events costs one read: it waits two seconds for the burst to settle,
and never reads more than once every ten. A loop's status bar, which updates
all the time, moves no counter and wakes nothing. With nothing happening, the
counters are read again after five quiet minutes anyway: a postponed ticket
coming back moves them, and no event says so. When the bus is down, or the
subscription is refused, the counters are read every 30 seconds instead.

And **the counters refresh when the menu opens**: the number you read is fresh
at the moment you read it.

## The maintenance it commits you to

A GNOME extension declares the Shell versions it supports in `metadata.json`,
and **that list breaks at every major release**. This is a recurring
obligation, not a one-off: when GNOME ships a new major, the extension has to
be checked and the list widened, or it silently stops loading.

The shipped manifest declares Shell 48, 49 and 50. Only **50.4** has been
exercised; the two older entries rest on the extension API being stable across
that range, not on a run.

That obligation is only bearable if checking is one command, so it is:

```bash
scripts/probe-gnome-extension.sh
```

It runs a **headless, throwaway** GNOME Shell — no window on your desktop, its
own dconf and data directory, your live session and its extension list left
alone — loads the extension there and asks the shell for its state. `ACTIVE`
means it loaded and `enable()` ran without throwing; anything else prints the
exception the shell recorded. Exit status follows, so it can gate a release.

The probe is known to discriminate: pointing an import at a missing module
turns `ACTIVE` into `ERROR`. A check that cannot fail would tell you nothing.

What it does **not** cover is what the thing looks like — headless has no
screen. Placement, the icon and the label still want a human eye, once.
