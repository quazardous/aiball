// #424 — the Nodes view: each proxy node = a `tokens` row with kind='node'
// (minted by `aiball auth issue --node`). This assembles a panel-friendly view
// — label, created/last-used, the node's last peer IP — and groups the
// consumers it relays (consumers.last_seen_via='node' with a matching
// last_seen_ip). The token VALUE is never exposed: a node is addressed by a
// stable, non-secret `node_id` = sha256(token) prefix.
import { eq } from "drizzle-orm";
import * as schema from "../schema.js";
import { getDb } from "./connection.js";
import { notifyTokenRevoked, tokenHandle } from "./tokens.js";
import { consumersRelayedBy } from "../relayed-by.js";

export interface RelayedConsumer {
    consumer_id: string;
    last_seen_at: string | null;
}

export interface NodeView {
    /** Stable, non-secret handle (sha256(token) prefix) — use for revoke. */
    node_id: string;
    /** The name the panel shows: the hub's (#5677) when the node was renamed,
     *  else the label the node advertises. */
    label: string | null;
    /** #5677 — the label the node advertises itself, whatever the hub named it. */
    node_label: string | null;
    /** #5677 — true when the hub renamed the node: `label` is then the hub's name. */
    renamed: boolean;
    created_at: string;
    last_used_at: string | null;
    /** The node's last peer IP (stamped on relay). NULL if never used since #424. */
    last_seen_ip: string | null;
    /** #524: provider-resolved hostname shipped in the WS `hello` frame
     *  (tailscale → hostname → …). NULL if the node never advertised it
     *  (legacy pre-#524 or non-WS node). */
    display_host: string | null;
    /** #524: id of the provider that resolved `display_host` (`"tailscale"`,
     *  `"hostname"`, …). NULL when display_host is NULL. Used by the UI for a
     *  chip beside the host. */
    display_host_provider: string | null;
    /** Consumers this node relays (matched by last_seen_ip). */
    relayed: RelayedConsumer[];
    relayed_count: number;
    /** #2085 — set on a node that no longer exists: its credential is gone, and
     *  this row is the receipt for the click that destroyed it. Shown greyed
     *  for a while, then forgotten. NULL on a live node. */
    revoked_at?: string | null;
    revoked_by?: string | null;
}

/**
 * #2085 — how long a revoked node stays on the list. Short, for the same reason
 * a refused pairing request is: someone was there and pressed the button, so
 * what is owed is an acknowledgement, not a record outliving their afternoon.
 * The permanent audit of a credential's life is not this panel's job.
 */
export const REVOKED_RETENTION_MS = 60 * 60 * 1000;

/** Non-secret handle for a node token (never expose the token value). */
export function nodeId(token: string): string {
    return tokenHandle(token);
}


export function listNodes(): NodeView[] {
    const db = getDb();
    const nodes = db.select().from(schema.tokens).where(eq(schema.tokens.kind, "node")).all();
    const seenAt = new Map(db.select({ id: schema.consumers.consumerId, at: schema.consumers.lastSeenAt }).from(schema.consumers)
        .where(eq(schema.consumers.lastSeenVia, "node")).all().map((c) => [c.id, c.at ?? null] as const));
    return nodes.map((n) => {
        // #3349 — the consumers whose calls came through this node's token, not
        // an address match: behind tailscale serve every node is the loopback.
        const rel: RelayedConsumer[] = consumersRelayedBy(nodeId(n.token)).map((consumer_id) => ({ consumer_id, last_seen_at: seenAt.get(consumer_id) ?? null }));
        return {
            node_id: nodeId(n.token),
            label: n.name ?? n.label,
            node_label: n.label,
            renamed: n.name != null,
            created_at: n.createdAt,
            last_used_at: n.lastUsedAt,
            last_seen_ip: n.lastSeenIp ?? null,
            display_host: n.displayHost ?? null,
            display_host_provider: n.displayHostProvider ?? null,
            relayed: rel,
            relayed_count: rel.length,
        };
    });
}

/**
 * #2085 — live nodes plus the ones revoked recently enough to still be news.
 * A tombstone can never relay anything, so it carries no consumers; everything
 * else is what the panel last showed, copied at revocation so the row still
 * reads like the node it replaces.
 */
export function listNodesWithRevoked(nowMs: number = Date.now()): NodeView[] {
    const cutoff = new Date(nowMs - REVOKED_RETENTION_MS).toISOString();
    const tombs = getDb().select().from(schema.nodeRevocations).all()
        .filter((r) => r.revokedAt > cutoff)
        .map((r): NodeView => ({
            node_id: r.nodeId,
            label: r.label,
            node_label: r.label,
            renamed: false,
            created_at: r.createdAt ?? r.revokedAt,
            last_used_at: r.lastUsedAt,
            last_seen_ip: r.lastSeenIp,
            display_host: r.displayHost,
            display_host_provider: r.displayHostProvider,
            relayed: [],
            relayed_count: 0,
            revoked_at: r.revokedAt,
            revoked_by: r.revokedBy,
        }));
    return [...listNodes(), ...tombs];
}

/**
 * Revoke a node by its non-secret handle. The token row is DELETED, exactly as
 * before — the credential ceases to exist and no lookup has to learn a new rule
 * to keep refusing it. #2085 only adds a tombstone first, so the panel can show
 * for an hour that this is what happened, instead of a row silently vanishing.
 */
export function revokeNode(node_id: string, by?: string | null): boolean {
    const db = getDb();
    const nodes = db.select()
        .from(schema.tokens)
        .where(eq(schema.tokens.kind, "node"))
        .all();
    const match = nodes.find((n) => nodeId(n.token) === node_id);
    if (!match) return false;
    const r = db.delete(schema.tokens).where(eq(schema.tokens.token, match.token)).run();
    if (r.changes === 0) return false;
    notifyTokenRevoked(match.token);
    // After the delete, and best-effort: a tombstone that fails to be written
    // must never leave a credential alive. `onConflictDoUpdate` so re-minting
    // and revoking the same node twice overwrites rather than throws.
    try {
        const row = {
            nodeId: node_id,
            label: match.name ?? match.label ?? null,
            displayHost: match.displayHost ?? null,
            displayHostProvider: match.displayHostProvider ?? null,
            lastSeenIp: match.lastSeenIp ?? null,
            createdAt: match.createdAt ?? null,
            lastUsedAt: match.lastUsedAt ?? null,
            revokedAt: new Date().toISOString(),
            revokedBy: by ?? null,
        };
        db.insert(schema.nodeRevocations).values(row)
            .onConflictDoUpdate({ target: schema.nodeRevocations.nodeId, set: row })
            .run();
    } catch (e) {
        console.error("node revocation tombstone failed (the token IS revoked):", e);
    }
    return true;
}

/** #5677 — the longest name the hub gives a node: it is a row heading, not a note. */
export const NODE_NAME_MAX = 64;

export type RenameNodeResult =
    | { ok: true; node: NodeView }
    | { ok: false; reason: "not_found" | "too_long" | "taken"; taken_by?: string };

/**
 * #5677 — the hub names a node. The name wins over the label the node
 * advertises (which keeps syncing underneath, and shows again if the name is
 * cleared): two boots of one machine both call themselves after its hostname,
 * and only the hub sees both. An empty name clears it. Two live nodes cannot
 * share a name, case aside: the panel would no longer tell them apart.
 */
export function renameNode(node_id: string, name: string | null): RenameNodeResult {
    const db = getDb();
    const nodes = db.select().from(schema.tokens).where(eq(schema.tokens.kind, "node")).all();
    const match = nodes.find((n) => nodeId(n.token) === node_id);
    if (!match) return { ok: false, reason: "not_found" };
    const wanted = name?.trim() || null;
    if (wanted && wanted.length > NODE_NAME_MAX) return { ok: false, reason: "too_long" };
    if (wanted) {
        const lower = wanted.toLowerCase();
        const other = nodes.find((n) => n.token !== match.token && (n.name ?? n.label ?? "").toLowerCase() === lower);
        if (other) return { ok: false, reason: "taken", taken_by: nodeId(other.token) };
    }
    db.update(schema.tokens).set({ name: wanted }).where(eq(schema.tokens.token, match.token)).run();
    return { ok: true, node: listNodes().find((n) => n.node_id === node_id)! };
}
