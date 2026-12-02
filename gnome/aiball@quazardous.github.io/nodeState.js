/*
 * What the indicator says about the daemon, as pure functions — import-free
 * like daemonActions.js, so a plain Node test can pin it.
 *
 * A proxy node is a local daemon that relays every `/api/*` call to a remote
 * aiball. There, `/api/health` answers for the REMOTE: reading it alone made the
 * extension report "daemon down" while the local relay ran fine, and present the
 * remote board's counters as local. `/api/node` is answered locally and never
 * relayed, so it is read first — the way the Windows tray already does.
 */

export const NODE_PATH = '/api/node';
export const HEALTH_PATH = '/api/health';

export const ICON_LOCAL = 'aiball-symbolic.svg';
export const ICON_PROXY = 'aiball-proxy-symbolic.svg';

/**
 * `node` is the /api/node body, or null when it could not be read (daemon down,
 * or a daemon too old to have the route — it then falls back to health, as the
 * tray does). `health` is the /api/health body, or null.
 */
export function daemonView(node, health) {
    if (node?.proxy === true) {
        // The node's copy of the board, when it keeps one.
        const replica = node.replica ? {replica: node.replica} : {};
        // #4874 — whether it may take the board over now, and why not.
        if (node.switch) replica.switch = node.switch;
        return health?.ok
            ? {state: 'proxy-up', upstream: node.upstream ?? null, version: health.version ?? null, ...replica}
            : {state: 'proxy-remote-down', upstream: node.upstream ?? null, version: null, ...replica};
    }
    if (node?.ok || health?.ok) return {state: 'up', upstream: null, version: health?.version ?? null};
    return {state: 'down', upstream: null, version: null};
}

/** The node's copy, in a few words: complete, or how far along; '' without one. */
export function replicaWords(replica) {
    if (!replica) return '';
    if (replica.complete) return 'Board copy complete';
    const docs = replica.total ? `Board copy ${replica.kept}/${replica.total}` : `Board copy: ${replica.kept} documents`;
    return replica.files && replica.files.total > 0 ? `${docs}, files ${replica.files.kept}/${replica.files.total}` : docs;
}

function withSlash(url) {
    if (!url) return null;
    const s = String(url);
    return s.endsWith('/') ? s : `${s}/`;
}

/**
 * #5678 — the master by the name a person uses for it: the first label of its
 * host (`papy` for https://papy.tailnet.ts.net:8443/aiball), the whole host
 * for an address, the text itself when it is not a URL.
 */
export function upstreamName(url) {
    if (!url) return 'the master';
    let host;
    try {
        host = new URL(String(url)).hostname;
    } catch {
        return String(url);
    }
    if (!host) return String(url);
    if (/^[0-9.]+$/.test(host) || host.includes(':')) return host;
    return host.split('.')[0];
}

/** A time of day, `HH:MM` in this machine's zone. */
function hhmm(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * What the indicator shows for a daemon view: its icon and colour, whether the
 * counters apply, the link to the board, and (#5678) the menu's state as short
 * lines, one fact each, rather than one sentence that runs off the menu.
 */
export function presentation(view, localBoardUrl) {
    const name = upstreamName(view.upstream);
    const version = view.version ? ` · ${view.version}` : '';
    switch (view.state) {
    case 'proxy-up':
        return {
            icon: ICON_PROXY, styleClass: null, localUp: true, showCounts: true,
            countsHeading: `On ${name}'s board`,
            stateLines: [`Node of ${name}`, `Master reachable${version}`, replicaWords(view.replica)].filter(Boolean),
            // The relay only serves a landing page: the board worth opening is the remote one.
            boardUrl: withSlash(view.upstream) ?? localBoardUrl,
        };
    case 'proxy-remote-down': {
        // Cut, a node with a copy answers reads from it: say so, and how fresh.
        const asOf = view.replica?.synced_at ? hhmm(view.replica.synced_at) : null;
        const reads = view.replica?.kept ? ` · reads from the copy${asOf ? ` (as of ${asOf})` : ''}` : '';
        return {
            icon: ICON_PROXY, styleClass: 'aiball-upstream-down', localUp: true, showCounts: false,
            countsHeading: null,
            stateLines: [`Node of ${name}`, `Master unreachable${reads}`, replicaWords(view.replica)].filter(Boolean),
            boardUrl: withSlash(view.upstream) ?? localBoardUrl,
        };
    }
    case 'up':
        return {
            icon: ICON_LOCAL, styleClass: null, localUp: true, showCounts: true, countsHeading: null,
            stateLines: [`Daemon up${version}`],
            boardUrl: localBoardUrl,
        };
    default:
        return {
            icon: ICON_LOCAL, styleClass: 'aiball-down', localUp: false, showCounts: false, countsHeading: null,
            stateLines: ['Daemon down'],
            boardUrl: localBoardUrl,
        };
    }
}

/** #5678 — the counters, one menu line each; the loops only when some run. */
export function countLines(counts) {
    if (!counts) return [];
    const lines = [`${counts.pending} to moderate`, `${counts.actionable} actionable`, `${counts.open} open`];
    if (counts.loops > 0) lines.push(`${counts.loops} loop${counts.loops > 1 ? 's' : ''}`);
    return lines;
}

/** On a proxy node, start / stop / restart act on the local relay, and say so. */
export function actionLabel(label, proxy) {
    return proxy ? String(label).replace('the daemon', 'the relay') : String(label);
}

/*
 * Taking the board over (become the master): on a proxy node only. The daemon
 * says through /api/node whether it may, and why not; the extension adds what
 * only it knows here: the URL where the master will reach this machine, read
 * from Tailscale. The gesture is `aiball master take`, run like the other
 * actions, after a confirmation that says what restarts.
 */
export const TAKE_LABEL = 'Take the board over (become the master)';

export function takeArgv(url) {
    return ['aiball', '--json', 'master', 'take', '--url', String(url), '--yes'];
}

/**
 * The menu entry. `view` is daemonView's result (with the node's `switch`),
 * `selfUrl` the tailnet URL this board is served on, or null.
 */
export function takeEntry(view, selfUrl) {
    if (!String(view?.state ?? '').startsWith('proxy'))
        return {visible: false, sensitive: false, label: TAKE_LABEL, reasons: [], url: null};
    const reasons = [];
    if (view.state === 'proxy-remote-down') reasons.push('the master is out of reach: it hands the board over itself');
    if (!view.switch) reasons.push('this daemon does not say whether it can take over (update it)');
    else reasons.push(...(view.switch.reasons ?? []));
    if (!selfUrl) reasons.push('no URL where the master reaches this machine: expose it on the tailnet');
    const sensitive = reasons.length === 0;
    return {
        visible: true,
        sensitive,
        label: sensitive ? TAKE_LABEL : `${TAKE_LABEL} — not now: ${reasons[0]}`,
        reasons,
        url: selfUrl ?? null,
    };
}

/** The confirmation, as the CLI asks it. */
export function takeConfirmation(upstream, url) {
    return {
        title: 'Take the board over?',
        body: `This machine becomes the master, and ${upstream ?? 'the current master'} its node, reaching it at ${url}.\n\n` +
            'The master stops taking writes while this machine catches up and checks its copy. ' +
            'Then both daemons restart, and every agent loop of both machines with them.',
        button: 'Take over and restart',
    };
}

/** What `aiball --json master take` answered, in one line for a notification. */
export function takeResult(text) {
    let r = null;
    try {
        r = JSON.parse(String(text ?? ''));
    } catch {
        // Not JSON: the CLI refused, and said why on its error output.
    }
    if (r && r.to) return `this machine is the master now (from ${r.from}, at revision ${r.last})${r.restarting ? '; both daemons restart' : ''}`;
    const said = String(text ?? '').trim().replace(/^aiball: /, '').replace(/^the switch did not happen: /, '');
    return `the switch did not happen${said ? `: ${said}` : ''}`;
}
