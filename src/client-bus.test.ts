/**
 * #3067 — the shared client calls the core over the bus. What its callers (the
 * MCP server, the CLI, claude-loop) rely on must not change with the transport:
 * the same answers as a direct call of the method, a refusal with its `status`
 * and body, a daemon
 * restart survived, a call cut in flight never replayed (it may have run) but
 * spooled when it is a post, and a short-lived process that exits without
 * closing the connection.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";

const home = mkdtempSync(join(tmpdir(), "aiball-3067-"));
process.env.AIBALL_HOME = home;
process.env.AIBALL_SOCK = "";

const { createApp } = await import("./app.js");
const { asToken } = await import("./tests/bus-call.js");
const { issueToken } = await import("./db/tokens.js");
const { attachBus } = await import("./bus/server.js");
const { upsertConsumer } = await import("./db.js");
const { createProject } = await import("./db/projects.js");
const { AiballClient } = await import("./client.js");

upsertConsumer({ consumer_id: "boss", kind: "human" });
upsertConsumer({ consumer_id: "worker", kind: "agent" });
createProject({ name: "p-3067" });
const TOKENS: Record<string, string> = {
    boss: issueToken({ kind: "agent", consumer_id: "boss", label: "3067-b" }).token,
    worker: issueToken({ kind: "agent", consumer_id: "worker", label: "3067-w" }).token,
};

const sock = join(home, "d.sock");
const daemon = createServer(createApp());
daemon.on("connection", (s) => { (s as unknown as { __aiballUds: boolean }).__aiballUds = true; });
const wss = attachBus(daemon, { trusted: true });
await new Promise<void>((r) => daemon.listen(sock, () => r()));

const fakes: { close(): void }[] = [];
after(() => {
    for (const f of fakes) f.close();
    // Closing an HTTP server leaves its upgraded (websocket) connections open.
    for (const ws of wss.clients) ws.terminate();
    daemon.closeAllConnections();
    daemon.close();
    rmSync(home, { recursive: true, force: true });
});

function client(agentId: string, socketPath = sock) {
    return new AiballClient({ socketPath, agentId, defaultProject: "p-3067", home: join(home, agentId) });
}

/** The method called directly as `consumer`, its answer as it crosses the wire. */
async function direct(consumer: string, method: string, params: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const r = await asToken(TOKENS[consumer], method, params);
    return { status: r.status, body: JSON.parse(JSON.stringify(r.json)) };
}

test("a ticket filed and read over the bus: the same answer as a direct call", async () => {
    const boss = client("boss");
    const t = await boss.postMessage({ project: "p-3067", kind: "ticket_created", title: "over the bus", body: "b" }) as { id: number };
    assert.equal(typeof t.id, "number");
    const viaBus = await boss.getTicket(t.id, { summary: false });
    const called = await direct("boss", "ticket.get", { id: t.id, full: true });
    assert.deepEqual(viaBus, called.body);
});

test("a refusal keeps its shape: status, and the body with its code", async () => {
    const worker = client("worker");
    const t = await client("boss").postMessage({ project: "p-3067", kind: "ticket_created", title: "for a refusal", body: "b" }) as { id: number };
    const refused = await direct("worker", "message.approve", { id: t.id });
    assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused));
    await assert.rejects(worker.approve(t.id), (e: Error & { status?: number }) => {
        assert.equal(e.status, refused.status, "the status a direct call of the same method gets");
        assert.ok(e.message.includes(JSON.stringify((refused.body as { code: string }).code)), e.message);
        return true;
    });
    await assert.rejects(worker.getTicket(999_999), (e: Error & { status?: number }) => e.status === 404);
});

test("the daemon dropping the connection (a restart): the next call opens a new one", async () => {
    const boss = client("boss");
    await boss.listConsumers();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => setTimeout(r, 50));
    const list = await boss.listConsumers();
    assert.ok(list.some((c) => c.consumer_id === "worker"));
});

/** A bus that says hello, then does what `onCall` says with each call. */
async function fakeBus(onCall: (ws: import("ws").WebSocket, frame: { id: number }) => void) {
    const path = join(home, `fake-${Math.random().toString(36).slice(2, 8)}.sock`);
    const srv = createServer();
    const fake = new WebSocketServer({ server: srv, path: "/bus" });
    const seen: unknown[] = [];
    fake.on("connection", (ws) => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "bus.hello", params: { version: 1, epoch: "e", consumer: "boss", kind: "human", relayed: false } }));
        ws.on("message", (d) => { const f = JSON.parse(String(d)); seen.push(f); onCall(ws, f); });
    });
    await new Promise<void>((r) => srv.listen(path, () => r()));
    fakes.push({ close: () => { for (const ws of fake.clients) ws.terminate(); fake.close(); srv.closeAllConnections(); srv.close(); } });
    return { path, seen };
}

test("a call cut while in flight is not replayed: it may have run", async () => {
    const fake = await fakeBus((ws) => ws.terminate());
    await assert.rejects(client("boss", fake.path).getMessage(1), (e: Error & { code?: string; status?: number }) => {
        assert.equal(e.code, "EBUSCLOSED");
        assert.equal(e.status, undefined, "no status: postMessage spools it");
        return true;
    });
    assert.equal(fake.seen.length, 1, "sent once, never again");
});

test("a post cut in flight goes to the spool, as a request cut after its bytes left does", async () => {
    const fake = await fakeBus((ws) => ws.terminate());
    const c = client("boss", fake.path);
    const r = await c.postMessage({ project: "p-3067", kind: "ticket_created", title: "spooled", body: "b" }) as { queued?: boolean };
    assert.equal(r.queued, true);
    assert.equal(readdirSync(c.spoolDir).length, 1);
});

test("#5609 — a write outwaits a stalled daemon that a read gives up on", async () => {
    // The daemon answers after 300 ms, as one stalled under load does.
    const fake = await fakeBus((ws, f) => { setTimeout(() => ws.send(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { relations: [] } })), 300); });
    const c = new AiballClient({ socketPath: fake.path, agentId: "boss", home: join(home, "slow"), timeoutMs: 100 });
    await assert.rejects(c.getMessage(1), /bus message\.get → timeout after 100ms/, "a read keeps the client's budget");
    await c.relate(1, 2, "depends_on"); // a write waits at least a post's 15 s
    assert.deepEqual(fake.seen.map((f) => (f as { method: string }).method), ["message.get", "ticket.relate"], "each sent once");
});

test("#5609 — reads wait 5 s by default; a verb that is not a read waits as a write", async () => {
    const { isReadMethod } = await import("./client.js");
    assert.equal(new AiballClient({ socketPath: sock, agentId: "boss", home: join(home, "boss") }).timeoutMs, 5000);
    for (const m of ["message.get", "ticket.get", "ticket.list", "message.search", "unread.count", "graph.neighbors"]) assert.ok(isReadMethod(m), m);
    for (const m of ["ticket.relate", "message.post", "message.decide", "ticket.move", "unread.mark_read", "ticket.set_payload", "some.new_verb"]) assert.ok(!isReadMethod(m), m);
});

test("a short-lived process exits without closing the connection", async () => {
    const script = `
        const { AiballClient } = await import(${JSON.stringify(join(import.meta.dirname, "client.ts"))});
        const c = new AiballClient({ socketPath: ${JSON.stringify(sock)}, agentId: "boss" });
        const list = await c.listConsumers();
        console.log("listed", list.length);
    `;
    const started = Date.now();
    const out = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
            env: { ...process.env, AIBALL_HOME: join(home, "child") },
            stdio: ["ignore", "pipe", "inherit"],
        });
        let stdout = "";
        child.stdout.on("data", (d) => { stdout += d; });
        const kill = setTimeout(() => child.kill("SIGKILL"), 15_000);
        child.on("exit", (code) => { clearTimeout(kill); resolve({ code, stdout }); });
    });
    assert.match(out.stdout, /listed \d+/);
    assert.equal(out.code, 0, "exited on its own, not killed");
    assert.ok(Date.now() - started < 15_000);
});
