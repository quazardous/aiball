/**
 * #5406 — the inbox filters, sorts and pages on slim ticket heads and reads the
 * whole tickets only for the rows it keeps. Across projects, whatever the
 * order, a page must be exactly the slice of the whole list, rows complete.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aiball-5406-"));
process.env.AIBALL_HOME = home;
process.env.AIBALL_SOCK = "";
after(() => rmSync(home, { recursive: true, force: true }));

await import("./register.js");
const { getMethod } = await import("./methods.js");
const { testCaller } = await import("../tests/lib.js");
const { upsertConsumer } = await import("../db.js");
const { createProject } = await import("../db/projects.js");
const { upsertSubscription } = await import("../db/subscriptions.js");
const { submitMessage } = await import("../messages.js");

upsertConsumer({ consumer_id: "boss", kind: "human" });
upsertConsumer({ consumer_id: "worker", kind: "agent" });
const priorities = ["low", "normal", "high", "urgent"] as const;
for (const P of ["p-a", "p-b", "p-c"]) {
    createProject({ name: P });
    upsertSubscription("worker", P, "owner");
    upsertSubscription("boss", P, "owner");
    for (let i = 0; i < 30; i++) {
        const id = submitMessage({
            project: P, kind: "ticket_created", title: `${P} ${i}`, body: `body of ${P} ${i}`,
            by_agent: i % 2 ? "worker" : "boss", priority: priorities[i % 4],
        }).id;
        if (i % 5 === 0) submitMessage({ project: P, kind: "comment_added", ticket_id: id, parent_id: id, body: "c", by_agent: "worker", summary_until: "s", handback: true });
        if (i % 7 === 0) submitMessage({ project: P, kind: "ticket_closed", ticket_id: id, parent_id: id, by_agent: "boss" });
    }
}

type Row = { id: number; project: string; title: string; snippet?: string; body?: string };
const list = async (p: Record<string, unknown>) =>
    (await getMethod("inbox.list")!.run(testCaller("boss", { kind: "human" }), { view: "turn", ...p })) as { total: number; rows: Row[] };

for (const sort of ["activity", "created_desc", "priority", "band"]) {
    test(`all projects, sort=${sort}: a page is the slice of the whole list`, async () => {
        const whole = await list({ sort });
        assert.equal(whole.rows.length, 90);
        assert.deepEqual(new Set(whole.rows.map((r) => r.project)), new Set(["p-a", "p-b", "p-c"]));
        for (const [offset, limit] of [[0, 10], [25, 20], [80, 20], [0, 200]]) {
            const page = await list({ sort, offset, limit });
            assert.equal(page.total, whole.total, `total at ${offset}+${limit}`);
            assert.deepEqual(page.rows, whole.rows.slice(offset, offset + limit), `page ${offset}+${limit}`);
        }
    });
}

test("a kept row carries what only the whole ticket holds", async () => {
    const page = await list({ project: "p-b", limit: 5, open: true });
    assert.equal(page.rows.length, 5);
    for (const r of page.rows) assert.match(r.title, /^p-b \d+$/);
    assert.ok(page.rows.every((r) => JSON.stringify(r).includes(`body of ${r.title}`)), "the row is built from the whole ticket");
});
