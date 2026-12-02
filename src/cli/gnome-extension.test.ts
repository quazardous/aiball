/**
 * #2090 — `aiball init gnome-extension` deploys a DIRECTORY, which is the one
 * way it differs from `init skill`'s single file.
 *
 * That difference is the thing worth pinning: a refresh has to REPLACE the
 * destination, not merge into it. A stale `extension.js` from an older layout,
 * left behind next to the new files, is loaded by the shell all the same —
 * a broken extension with no error pointing at the leftover.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// `copyGnomeExtension` rather than `installGnomeExtension`: the latter reports
// through `die()`, which exits the process, so a refusal is only observable as
// a verdict. Testing the exit would test the CLI wrapper, not the decision.
const { copyGnomeExtension, GNOME_EXTENSION_UUID, gnomeExtensionOffer, enabledExtensionsWith } = await import("./bootstrap.js");

/**
 * Comments are stripped before the credential check below. Without this the
 * assertion matches the prose EXPLAINING why there is no bearer token — a
 * test that fails on its own documentation is testing the wrong artefact.
 */
function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const targets: string[] = [];
function freshTarget(): string {
    const d = mkdtempSync(join(tmpdir(), "aiball-2090-"));
    targets.push(d);
    return d;
}

test("it lands the whole extension, not just a manifest", () => {
    const target = freshTarget();
    copyGnomeExtension({ target, force: false });
    const dir = join(target, GNOME_EXTENSION_UUID);
    for (const f of ["metadata.json", "extension.js", "aiballClient.js", "daemonActions.js", "tailscaleState.js", "nodeState.js", "versionState.js", "countersState.js", "aiballBus.js", "stylesheet.css", "icons/aiball-symbolic.svg", "icons/aiball-proxy-symbolic.svg"]) {
        assert.ok(existsSync(join(dir, f)), `${f} is missing — the shell needs all of them`);
    }
});

test("the manifest declares the uuid the directory is named after", () => {
    // GNOME matches the two; a mismatch makes the extension invisible with no
    // error the user can act on.
    const target = freshTarget();
    copyGnomeExtension({ target, force: false });
    const meta = JSON.parse(
        readFileSync(join(target, GNOME_EXTENSION_UUID, "metadata.json"), "utf8"),
    ) as { uuid: string; "shell-version": string[] };
    assert.equal(meta.uuid, GNOME_EXTENSION_UUID);
    assert.ok(meta["shell-version"].length > 0, "an empty shell-version installs nowhere");
});

test("a refresh REPLACES the directory — a stale file does not survive it", () => {
    const target = freshTarget();
    copyGnomeExtension({ target, force: false });
    const dir = join(target, GNOME_EXTENSION_UUID);
    const stale = join(dir, "extensionOldLayout.js");
    writeFileSync(stale, "// left over from a previous version\n", "utf8");

    copyGnomeExtension({ target, force: true });

    assert.ok(!existsSync(stale), "the leftover would be loaded alongside the new files");
    assert.ok(existsSync(join(dir, "extension.js")), "and the real files are back");
});

test("it refuses to clobber without --overwrite", () => {
    const target = freshTarget();
    assert.equal(copyGnomeExtension({ target, force: false }).kind, "installed");
    assert.equal(copyGnomeExtension({ target, force: false }).kind, "skipped-exists");
});

test("the extension holds no token, and asks for none", () => {
    // The whole security argument of #2090 in one assertion: it reads the Unix
    // socket, where same-uid access IS the trust boundary. If it ever grew a
    // bearer header or an Authorization line, it would need a credential to
    // live inside a GNOME extension — which is the thing we refused to do.
    const target = freshTarget();
    copyGnomeExtension({ target, force: false });
    const dir = join(target, GNOME_EXTENSION_UUID);
    for (const f of ["extension.js", "aiballClient.js", "aiballBus.js", "countersState.js", "daemonActions.js", "tailscaleState.js", "nodeState.js"]) {
        const src = stripComments(readFileSync(join(dir, f), "utf8"));
        assert.doesNotMatch(src, /Authorization|Bearer|aiball_token|AIBALL_TOKEN/i, `${f}`);
    }
    assert.match(readFileSync(join(dir, "aiballClient.js"), "utf8"), /UnixSocketAddress/);
    // The bus too: its connection goes through the socket, not the port.
    assert.match(readFileSync(join(dir, "aiballBus.js"), "utf8"), /UnixSocketAddress/);
    assert.doesNotMatch(stripComments(readFileSync(join(dir, "aiballBus.js"), "utf8")), /127\.0\.0\.1|:7777/);
});

// #2251 — the menu's daemon actions. They live in an import-free module so the
// commands are pinned here, without a GNOME Shell; the probe script covers the
// shell loading it.
const ACTIONS_FILE = join(import.meta.dirname, "..", "..", "gnome", GNOME_EXTENSION_UUID, "daemonActions.js");
type Action = { id: string; argv: string[]; when: "up" | "down" };
const actions = await import(pathToFileURL(ACTIONS_FILE).href) as {
    ACTIONS: Action[];
    AUTOSTART: { query: string[]; enable: string[]; disable: string[] };
    isActionSensitive: (a: Action, up: boolean | null) => boolean;
    autostartFromIsEnabled: (stdout: string) => boolean;
};

// #2290 — what the indicator says about the daemon, proxy nodes included.
const NODE_FILE = join(import.meta.dirname, "..", "..", "gnome", GNOME_EXTENSION_UUID, "nodeState.js");
type View = { state: string; upstream?: string | null; version?: string | null };
type Look = { icon: string; styleClass: string | null; localUp: boolean; showCounts: boolean; countsHeading: string | null; stateLines: string[]; boardUrl: string };
const node = await import(pathToFileURL(NODE_FILE).href) as {
    ICON_LOCAL: string;
    ICON_PROXY: string;
    daemonView: (node: unknown, health: unknown) => View;
    replicaWords: (replica: unknown) => string;
    presentation: (view: View, localBoardUrl: string) => Look;
    upstreamName: (url: string | null) => string;
    countLines: (counts: { pending: number; actionable: number; open: number; loops: number } | null) => string[];
    actionLabel: (label: string, proxy: boolean) => string;
    TAKE_LABEL: string;
    takeArgv: (url: string) => string[];
    takeEntry: (view: unknown, selfUrl: string | null) => { visible: boolean; sensitive: boolean; label: string; reasons: string[]; url: string | null };
    takeConfirmation: (upstream: string | null, url: string) => { title: string; body: string; button: string };
    takeResult: (text: string | null) => string;
};

test("the actions module stays loadable outside the shell (no gi:// or resource:// import)", () => {
    assert.doesNotMatch(stripComments(readFileSync(ACTIONS_FILE, "utf8")), /gi:\/\/|resource:\/\//);
});

test("each action runs the command it names — start and stop through systemd, not a second path", () => {
    const argv = Object.fromEntries(actions.ACTIONS.map((a) => [a.id, a.argv.join(" ")]));
    assert.deepEqual(argv, {
        start: "systemctl --user start aiball",
        stop: "systemctl --user stop aiball",
        restart: "aiball restart",
        reload: "aiball reload",
    });
    assert.equal(actions.AUTOSTART.query.join(" "), "systemctl --user is-enabled aiball");
    assert.equal(actions.AUTOSTART.enable.join(" "), "systemctl --user enable aiball");
    assert.equal(actions.AUTOSTART.disable.join(" "), "systemctl --user disable aiball");
});

test("an action is clickable only when it applies: start while down, the others while up", () => {
    const clickable = (up: boolean | null) =>
        actions.ACTIONS.filter((a) => actions.isActionSensitive(a, up)).map((a) => a.id).sort();
    assert.deepEqual(clickable(true), ["reload", "restart", "stop"]);
    assert.deepEqual(clickable(false), ["start"]);
    assert.deepEqual(clickable(null), ["reload", "restart", "start", "stop"], "unknown state guesses nothing");
});

test("the Start at login switch is on only for \`enabled\`", () => {
    assert.equal(actions.autostartFromIsEnabled("enabled\n"), true);
    for (const other of ["disabled\n", "static", "masked", "", "enabled-runtime"]) {
        assert.equal(actions.autostartFromIsEnabled(other), false, other);
    }
});

test("the top-bar icons are logo files, named -symbolic so the shell recolours them", () => {
    const ext = stripComments(readFileSync(join(ACTIONS_FILE, "..", "extension.js"), "utf8"));
    assert.match(ext, /\/icons\/\$\{/, "loaded from the extension's own icons directory");
    assert.doesNotMatch(ext, /view-list-symbolic|action-unavailable-symbolic/, "the generic theme icons are gone");
    assert.equal(node.ICON_LOCAL, "aiball-symbolic.svg");
    for (const file of [node.ICON_LOCAL, node.ICON_PROXY]) {
        assert.match(file, /-symbolic\.svg$/);
        const svg = readFileSync(join(ACTIONS_FILE, "..", "icons", file), "utf8");
        assert.match(svg, /<svg[^>]*viewBox="0 0 16 16"/, `${file} is drawn on the 16 px grid of a panel icon`);
        assert.doesNotMatch(stripComments(svg.replace(/<!--[\s\S]*?-->/g, "")), /<mask|<image/, `${file}: the shell recolours every fill, a mask would render as a solid block`);
    }
});

// #2251 — the tailnet section, pinned against the shapes tailscale really prints.
const TAILNET_FILE = join(import.meta.dirname, "..", "..", "gnome", GNOME_EXTENSION_UUID, "tailscaleState.js");
type TailnetState = { visible: boolean; line: string; url: string | null; canExpose: boolean };
const tailnet = await import(pathToFileURL(TAILNET_FILE).href) as {
    TAILNET: Record<string, string[]>;
    tailscaleProvider: (stdout: string | null) => { enabled?: boolean; path?: string } | null;
    tailscaleConnection: (stdout: string | null) => { connected: boolean; host: string | null };
    aiballTailnetUrl: (stdout: string | null, port: number, path?: string) => string | null;
    tailnetMenu: (s: { provider: unknown; connection?: { connected: boolean }; url?: string | null }) => TailnetState;
};
const SERVE = JSON.stringify({
    TCP: { "8443": { HTTPS: true } },
    Web: { "papy.tail.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:7777" }, "/aiball": { Proxy: "http://127.0.0.1:7777" } } } },
});

test("the tailnet module stays loadable outside the shell (no gi:// or resource:// import)", () => {
    assert.doesNotMatch(stripComments(readFileSync(TAILNET_FILE, "utf8")), /gi:\/\/|resource:\/\//);
});

test("the tailnet URL is the handler proxying to the board, on the configured path", () => {
    assert.equal(tailnet.aiballTailnetUrl(SERVE, 7777, "/aiball"), "https://papy.tail.ts.net:8443/aiball");
    assert.equal(tailnet.aiballTailnetUrl(SERVE, 7777, undefined), "https://papy.tail.ts.net:8443/");
    assert.equal(tailnet.aiballTailnetUrl(SERVE, 7878, "/aiball"), null, "a handler to another port is not the board");
    const on443 = JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { "papy.tail.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:7777" } } } } });
    assert.equal(tailnet.aiballTailnetUrl(on443, 7777, "/"), "https://papy.tail.ts.net/", "the default port is left out");
    for (const junk of ["", "not json", "{}", null]) assert.equal(tailnet.aiballTailnetUrl(junk, 7777, "/"), null);
});

test("tailscale counts as connected only when it is Running", () => {
    assert.deepEqual(
        tailnet.tailscaleConnection(JSON.stringify({ BackendState: "Running", Self: { DNSName: "papy.tail.ts.net." } })),
        { connected: true, host: "papy.tail.ts.net" },
    );
    for (const s of [JSON.stringify({ BackendState: "Stopped" }), JSON.stringify({ BackendState: "NeedsLogin" }), "", null]) {
        assert.equal(tailnet.tailscaleConnection(s).connected, false, String(s));
    }
});

test("the section: hidden without a provider, Expose only when it can change something, no command that takes it down", () => {
    const provider = { enabled: true };
    assert.equal(tailnet.tailscaleProvider(JSON.stringify({ config: {}, tailscale: null })), null);
    assert.deepEqual(tailnet.tailscaleProvider(JSON.stringify({ config: { tailscale: provider } })), provider);
    assert.equal(tailnet.tailnetMenu({ provider: null }).visible, false);
    const served = tailnet.tailnetMenu({ provider, connection: { connected: true }, url: "https://x/aiball" });
    assert.equal(served.url, "https://x/aiball");
    assert.equal(served.canExpose, false);
    assert.equal(tailnet.tailnetMenu({ provider, connection: { connected: true }, url: null }).canExpose, true);
    assert.equal(tailnet.tailnetMenu({ provider, connection: { connected: false }, url: null }).canExpose, false);
    assert.equal(tailnet.tailnetMenu({ provider: { enabled: false }, connection: { connected: true }, url: null }).canExpose, false);
    const argv = Object.values(tailnet.TAILNET).flat();
    assert.ok(!argv.some((a) => a === "down" || a === "reset"), "one stray click must not wipe the machine's serve config");
    assert.deepEqual(tailnet.TAILNET.expose, ["aiball", "providers", "up", "--all"]);
});

test("the installers offer the extension on GNOME only, ask in a terminal, and refresh an existing install", () => {
    const base = { desktop: "GNOME", hasCli: true, installed: false, interactive: true };
    assert.equal(gnomeExtensionOffer(base), "ask");
    assert.equal(gnomeExtensionOffer({ ...base, interactive: false }), "hint");
    assert.equal(gnomeExtensionOffer({ ...base, desktop: "ubuntu:GNOME" }), "ask");
    assert.equal(gnomeExtensionOffer({ ...base, desktop: "KDE" }), "not-gnome");
    assert.equal(gnomeExtensionOffer({ ...base, desktop: undefined }), "not-gnome");
    assert.equal(gnomeExtensionOffer({ ...base, hasCli: false }), "not-gnome");
    assert.equal(gnomeExtensionOffer({ ...base, installed: true }), "refresh");
    assert.equal(gnomeExtensionOffer({ ...base, choice: false }), "declined");
    assert.equal(gnomeExtensionOffer({ ...base, desktop: "KDE", choice: true }), "install", "an explicit yes wins");
});

test("enabling appends the uuid to enabled-extensions once", () => {
    assert.equal(enabledExtensionsWith("@as []\n", "a@b"), "['a@b']");
    assert.equal(enabledExtensionsWith("['x@y', 'z@w']\n", "a@b"), "['x@y', 'z@w', 'a@b']");
    assert.equal(enabledExtensionsWith("['x@y', 'a@b']", "a@b"), null);
});

test("the node module stays loadable outside the shell (no gi:// or resource:// import)", () => {
    assert.doesNotMatch(stripComments(readFileSync(NODE_FILE, "utf8")), /gi:\/\/|resource:\/\//);
});

test("the daemon view reads /api/node first: on a proxy node, relayed health is the remote's", () => {
    assert.deepEqual(node.daemonView(null, null), { state: "down", upstream: null, version: null });
    assert.equal(node.daemonView(null, { ok: true, version: "0.38.0" }).state, "up", "a daemon without /api/node falls back to health");
    assert.deepEqual(
        node.daemonView({ ok: true, proxy: false, upstream: null }, { ok: true, version: "0.39.0" }),
        { state: "up", upstream: null, version: "0.39.0" },
    );
    assert.deepEqual(
        node.daemonView({ ok: true, proxy: true, upstream: "https://a:7777" }, { ok: true, version: "0.39.0" }),
        { state: "proxy-up", upstream: "https://a:7777", version: "0.39.0" },
    );
    assert.equal(
        node.daemonView({ ok: true, proxy: true, upstream: "https://a:7777" }, null).state,
        "proxy-remote-down",
        "the relay is up even when the remote does not answer",
    );
});

test("each state has its icon, colour, board link and counters", () => {
    const local = "http://127.0.0.1:7777/";
    const pick = (l: Look) => [l.icon, l.styleClass, l.localUp, l.showCounts, l.boardUrl];
    assert.deepEqual(pick(node.presentation({ state: "down" }, local)), [node.ICON_LOCAL, "aiball-down", false, false, local]);
    assert.deepEqual(pick(node.presentation({ state: "up", version: "0.39.0" }, local)), [node.ICON_LOCAL, null, true, true, local]);
    const proxyUp = node.presentation({ state: "proxy-up", upstream: "https://a:7777", version: "0.39.0" }, local);
    assert.deepEqual(pick(proxyUp), [node.ICON_PROXY, null, true, true, "https://a:7777/"]);
    assert.equal(proxyUp.countsHeading, "On a's board", "the counters are the remote board's, and say so");
    assert.deepEqual(proxyUp.stateLines, ["Node of a", "Master reachable · 0.39.0"]);
    const remoteDown = node.presentation({ state: "proxy-remote-down", upstream: "https://a:7777" }, local);
    assert.deepEqual(pick(remoteDown), [node.ICON_PROXY, "aiball-upstream-down", true, false, "https://a:7777/"]);
    assert.deepEqual(remoteDown.stateLines, ["Node of a", "Master unreachable"]);
    assert.deepEqual(node.presentation({ state: "up", version: "0.39.0" }, local).stateLines, ["Daemon up · 0.39.0"]);
    assert.deepEqual(node.presentation({ state: "down" }, local).stateLines, ["Daemon down"]);
});

test("a proxy node with a copy of the board says how far along it is, and serves it when cut", () => {
    const local = "http://127.0.0.1:7777/";
    const replica = { kept: 120, total: 4936, complete: false, cursor: 4900, synced_at: "2026-11-09T09:30:00.000Z" };
    const up = node.daemonView({ ok: true, proxy: true, upstream: "https://a:7777", replica }, { ok: true, version: "0.59.0" });
    assert.deepEqual(node.presentation(up, local).stateLines.slice(-1), ["Board copy 120/4936"]);
    const withFiles = node.daemonView({ ok: true, proxy: true, upstream: "https://a:7777", replica: { ...replica, files: { kept: 30, total: 1357 } } }, { ok: true });
    assert.deepEqual(node.presentation(withFiles, local).stateLines.slice(-1), ["Board copy 120/4936, files 30/1357"]);
    const done = node.daemonView({ ok: true, proxy: true, upstream: "https://a:7777", replica: { ...replica, complete: true } }, { ok: true });
    assert.deepEqual(node.presentation(done, local).stateLines.slice(-1), ["Board copy complete"]);
    const cut = node.daemonView({ ok: true, proxy: true, upstream: "https://a:7777", replica }, null);
    const at = new Date("2026-11-09T09:30:00.000Z");
    const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    assert.equal(node.presentation(cut, local).stateLines[1], `Master unreachable · reads from the copy (as of ${hhmm})`, "the time in this machine's zone");
});

test("#5678 — the master by its short name, and one line per counter", () => {
    assert.equal(node.upstreamName("https://papy.tail525625.ts.net:8443/aiball"), "papy");
    assert.equal(node.upstreamName("http://100.64.0.3:7777"), "100.64.0.3");
    assert.equal(node.upstreamName(null), "the master");
    assert.deepEqual(node.countLines({ pending: 130, actionable: 90, open: 278, loops: 9 }), ["130 to moderate", "90 actionable", "278 open", "9 loops"]);
    assert.deepEqual(node.countLines({ pending: 0, actionable: 1, open: 2, loops: 0 }), ["0 to moderate", "1 actionable", "2 open"], "no loops line without loops");
    assert.deepEqual(node.countLines(null), []);
});

test("on a proxy node the actions say they act on the relay", () => {
    assert.equal(node.actionLabel("Stop the daemon — disconnects every loop", true), "Stop the relay — disconnects every loop");
    assert.equal(node.actionLabel("Restart the daemon", false), "Restart the daemon");
});

test("the stylesheet colours both trouble states", () => {
    const css = readFileSync(join(ACTIONS_FILE, "..", "stylesheet.css"), "utf8");
    assert.match(css, /\.aiball-down\s*\{[^}]*color/);
    assert.match(css, /\.aiball-upstream-down\s*\{[^}]*color/);
});

after(() => {
    for (const d of targets) rmSync(d, { recursive: true, force: true });
});

const VERSION_FILE = join(import.meta.dirname, "..", "..", "gnome", GNOME_EXTENSION_UUID, "versionState.js");
type VersionLook = { line: string; command: string | null; releaseUrl: string | null; restart: boolean; notifyKey: string | null };
const ver = await import(pathToFileURL(VERSION_FILE).href) as {
    VERSION: { read: string[]; check: string[] };
    parseVersion: (text: string | null) => unknown;
    versionMenu: (v: unknown) => VersionLook;
};

test("the version module stays loadable outside the shell (no gi:// or resource:// import)", () => {
    assert.doesNotMatch(stripComments(readFileSync(VERSION_FILE, "utf8")), /gi:\/\/|resource:\/\//);
});

test("the version section reads the CLI, and offers this install's command only when an update is out", () => {
    assert.deepEqual(ver.VERSION.read, ["aiball", "--json", "version"]);
    assert.deepEqual(ver.VERSION.check, ["aiball", "--json", "version", "--check"]);
    const daemon = { running: "0.41.0", installed: "0.41.0", latest: "0.41.0", release_url: "https://gh/r", error: null, update_available: false, restart_needed: false, check_disabled: false };
    const cli = (d: object | null) => JSON.stringify({ cli: "0.41.0", daemon: d, update_command: "cd /c && git pull --ff-only --tags && ./install.sh" });

    const current = ver.versionMenu(ver.parseVersion(cli(daemon)));
    assert.equal(current.line, "aiball 0.41.0 — up to date");
    assert.equal(current.command, null);
    assert.equal(current.notifyKey, null);

    const out = ver.versionMenu(ver.parseVersion(cli({ ...daemon, latest: "0.42.0", update_available: true })));
    assert.equal(out.line, "aiball 0.41.0 — 0.42.0 is available");
    assert.equal(out.command, "cd /c && git pull --ff-only --tags && ./install.sh");
    assert.equal(out.releaseUrl, "https://gh/r");
    assert.equal(out.notifyKey, "0.42.0");

    const pulled = ver.versionMenu(ver.parseVersion(cli({ ...daemon, installed: "0.42.0", restart_needed: true })));
    assert.equal(pulled.restart, true);
    assert.match(pulled.line, /0\.42\.0 is installed — restart the daemon/);
    assert.equal(pulled.command, null);

    assert.match(ver.versionMenu(ver.parseVersion(cli(null))).line, /daemon not reachable/);
    assert.match(ver.versionMenu(ver.parseVersion(cli({ ...daemon, check_disabled: true, latest: "0.42.0", update_available: true }))).line, /update check off/);
    assert.equal(ver.versionMenu(ver.parseVersion("aiball: command not found")).line, "version unknown");
});

test("Install the update: the confirmation names the loops cut, a refusal offers no button, the result says how it ended", () => {
    const v = ver as unknown as {
        VERSION: Record<string, string[]>;
        installConfirmation: (dry: unknown) => { ok: boolean; title: string; body: string; button: string | null };
        updateResult: (text: string | null) => string;
    };
    assert.deepEqual(v.VERSION.dryRun, ["aiball", "--json", "update", "--dry-run"]);
    assert.deepEqual(v.VERSION.install, ["aiball", "--json", "update", "--yes"]);

    const go = v.installConfirmation({ ok: true, mode: "release", command: "cd /c && git pull --ff-only --tags && ./install.sh", loops: ["a-claude", "b-claude"] });
    assert.equal(go.button, "Install and restart");
    assert.match(go.body, /disconnects 2 agent loops \(a-claude, b-claude\)/);
    assert.match(go.body, /cd \/c && git pull/);
    assert.match(v.installConfirmation({ ok: true, mode: "dev", command: "x", loops: [] }).body, /No agent loop is connected/);

    const no = v.installConfirmation({ ok: false, reason: "the checkout has uncommitted changes", command: "cd /s && git pull" });
    assert.equal(no.ok, false);
    assert.equal(no.button, null, "nothing to click when it cannot run");
    assert.match(no.body, /uncommitted changes[\s\S]*cd \/s && git pull/);
    assert.equal(v.installConfirmation(null).button, null);

    assert.equal(v.updateResult(JSON.stringify({ status: { state: "ok" } })), "aiball updated.");
    assert.equal(v.updateResult(JSON.stringify({ status: { state: "failed", failed_step: "npm install", error: "exited with 1", log: "/h/update.log" } })),
        "aiball update failed at npm install (exited with 1). Log: /h/update.log");
    assert.match(v.updateResult(JSON.stringify({ ok: false, reason: "no record" })), /cannot update from here: no record/);
    assert.match(v.updateResult("command not found"), /did not report/);
});

// #3129 — the counters come from the bus: `project.list`, read again when the
// board's events say something moved them, at most every few seconds.
const COUNTERS_FILE = join(import.meta.dirname, "..", "..", "gnome", GNOME_EXTENSION_UUID, "countersState.js");
const counters = await import(pathToFileURL(COUNTERS_FILE).href) as {
    BUS_PATH: string;
    SETTLE_MS: number;
    MIN_SPACING_MS: number;
    QUIET_REFRESH_MS: number;
    movesCounters: (e: unknown) => boolean;
    request: (id: number, method: string, params?: Record<string, unknown>) => string;
    classify: (text: string) => Record<string, unknown>;
    sumCounts: (projects: unknown) => { pending: number; actionable: number; open: number; loops: number } | null;
    refreshDelay: (now: number, lastReadAt: number | null, due: boolean) => number | null;
    tickReads: (now: number, lastReadAt: number | null, subscribed: boolean) => boolean;
};

test("the counters module stays loadable outside the shell (no gi:// or resource:// import)", () => {
    assert.doesNotMatch(stripComments(readFileSync(COUNTERS_FILE, "utf8")), /gi:\/\/|resource:\/\//);
});

test("the extension reads no board data over HTTP: the counters are project.list on the bus", () => {
    const src = stripComments(readFileSync(join(import.meta.dirname, "..", "..", "gnome", GNOME_EXTENSION_UUID, "extension.js"), "utf8"));
    assert.doesNotMatch(src, /\/api\/projects/);
    assert.match(src, /'project\.list'/);
    assert.match(src, /'board\.events'/);
    assert.equal(counters.BUS_PATH, "/bus");
});

test("a frame from the daemon: its hello, a reply, a refusal, an event, and noise", () => {
    assert.deepEqual(JSON.parse(counters.request(3, "project.list", { detailed: true })),
        { jsonrpc: "2.0", id: 3, method: "project.list", params: { detailed: true } });
    assert.equal(counters.classify(JSON.stringify({ jsonrpc: "2.0", method: "bus.hello", params: {} })).kind, "hello");
    assert.deepEqual(counters.classify(JSON.stringify({ jsonrpc: "2.0", id: 3, result: [1] })), { kind: "reply", id: 3, result: [1] });
    assert.deepEqual(counters.classify(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: 403, message: "no" } })), { kind: "reply", id: 4, error: "no" });
    assert.deepEqual(counters.classify(JSON.stringify({ jsonrpc: "2.0", method: "bus.event", params: { subscription: "s", subject: "board.events", seq: 1, data: { type: "message_created" } } })),
        { kind: "event", subscription: "s", data: { type: "message_created" } });
    assert.equal(counters.classify("not json").kind, "other");
    assert.equal(counters.classify("null").kind, "other");
});

test("the events that move a counter wake a read; a loop's status bar does not", () => {
    for (const type of ["message_created", "message_decided", "consumer_changed", "project_deleted"])
        assert.equal(counters.movesCounters({ type, data: {} }), true, type);
    for (const type of ["agent_bar", "tag_changed", "rule_changed"])
        assert.equal(counters.movesCounters({ type, data: {} }), false, type);
    assert.equal(counters.movesCounters(null), false);
});

test("the sums across projects, and nothing for a failed read", () => {
    assert.deepEqual(counters.sumCounts([
        { pending_count: 2, actionable_count: 5, open_count: 9, running: true },
        { pending_count: 1, open_count: 1 },
    ]), { pending: 3, actionable: 5, open: 10, loops: 1 });
    assert.equal(counters.sumCounts(null), null);
    assert.equal(counters.sumCounts({ error: "x" }), null);
});

test("a burst of events is one read: it settles, it is spaced, and a read already due absorbs the rest", () => {
    const { SETTLE_MS, MIN_SPACING_MS } = counters;
    assert.equal(counters.refreshDelay(1000, null, false), SETTLE_MS, "the first: after the burst settles");
    assert.equal(counters.refreshDelay(1000, 999, false), MIN_SPACING_MS - 1, "right after a read: spaced");
    assert.equal(counters.refreshDelay(100000, 1000, false), SETTLE_MS, "long after one: only the settle");
    assert.equal(counters.refreshDelay(1000, null, true), null, "a read is due: it sees this event too");
});

test("the tick reads without a subscription, and with one only after a quiet spell", () => {
    assert.equal(counters.tickReads(1000, 900, false), true);
    assert.equal(counters.tickReads(1000, null, true), true);
    assert.equal(counters.tickReads(1000 + counters.QUIET_REFRESH_MS - 1, 1000, true), false);
    assert.equal(counters.tickReads(1000 + counters.QUIET_REFRESH_MS, 1000, true), true);
});

test("#4874 — taking the board over: only on a proxy node, greyed out with why, clickable when ready", () => {
    const ts = "https://b.tail1.ts.net/aiball";
    assert.equal(node.takeEntry({ state: "up" }, ts).visible, false, "a master or a plain daemon has nothing to take");
    assert.equal(node.takeEntry(undefined, ts).visible, false);
    const ready = node.takeEntry(node.daemonView({ ok: true, proxy: true, upstream: "https://a", replica: { complete: true }, switch: { ready: true, reasons: [] } }, { ok: true }), ts);
    assert.deepEqual([ready.visible, ready.sensitive, ready.label, ready.url], [true, true, node.TAKE_LABEL, ts]);
    const copying = node.takeEntry({ state: "proxy-up", switch: { ready: false, reasons: ["copy not complete"] } }, ts);
    assert.equal(copying.sensitive, false);
    assert.match(copying.label, /not now: copy not complete/);
    const noUrl = node.takeEntry({ state: "proxy-up", switch: { ready: true, reasons: [] } }, null);
    assert.equal(noUrl.sensitive, false);
    assert.match(noUrl.reasons[0]!, /expose it on the tailnet/);
    assert.match(node.takeEntry({ state: "proxy-remote-down", switch: { ready: true, reasons: [] } }, ts).reasons[0]!, /out of reach/);
    assert.match(node.takeEntry({ state: "proxy-up" }, ts).reasons[0]!, /update it/, "a daemon too old to say is not offered the gesture");
});

test("#4874 — the switch runs the CLI's gesture, confirmed first, and its answer reads in one line", () => {
    assert.deepEqual(node.takeArgv("https://b"), ["aiball", "--json", "master", "take", "--url", "https://b", "--yes"]);
    const c = node.takeConfirmation("https://a", "https://b");
    assert.match(c.body, /https:\/\/a its node, reaching it at https:\/\/b/);
    assert.match(c.body, /every agent loop of both machines/);
    assert.match(node.takeResult(JSON.stringify({ from: "https://a", to: "https://b", last: 9, restarting: true })), /master now .* revision 9.*restart/);
    assert.equal(node.takeResult("aiball: the switch did not happen: copy not complete\n"), "the switch did not happen: copy not complete");
});
