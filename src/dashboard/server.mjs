// Zero-dependency Localhost Live Web Dashboard & SSE Server for chorus-lease-mcp
import { createServer } from "node:http";
import { watch, existsSync } from "node:fs";
import { dirname, basename } from "node:path";

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new HttpError(413, "Request body exceeds 64KB limit"));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, "Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isLocalHostname(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function validateLocalRequest(req) {
  const hostHeader = req.headers.host;
  if (hostHeader) {
    let parsedHost;
    try {
      parsedHost = new URL(`http://${hostHeader}`);
    } catch {
      throw new HttpError(403, "Invalid Host header");
    }
    if (!isLocalHostname(parsedHost.hostname)) {
      throw new HttpError(403, "Dashboard only accepts localhost Host headers");
    }
  }
  const originHeader = req.headers.origin;
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (req.method === "POST") {
    if (fetchSite === "cross-site") {
      throw new HttpError(403, "Cross-site POST requests are forbidden");
    }
    if (originHeader) {
      let parsedOrigin;
      try {
        parsedOrigin = new URL(originHeader);
      } catch {
        throw new HttpError(403, "Invalid Origin header");
      }
      if (!isLocalHostname(parsedOrigin.hostname)) {
        throw new HttpError(403, "Cross-origin POST requests are forbidden");
      }
    }
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (!ct.includes("application/json")) {
      throw new HttpError(415, "POST API endpoints require Content-Type: application/json");
    }
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>CHORUS Live Capability Lease Dashboard</title>
  <style>
    :root {
      --bg: #080d1a; --panel: #11182c; --card: #18223d; --border: #283862;
      --text: #eaf0ff; --muted: #8fa3cf; --blue: #60a5fa; --green: #34d399;
      --amber: #fbbf24; --red: #f87171; --violet: #a78bfa;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background: var(--bg); color: var(--text); }
    header { display: flex; justify-content: space-between; align-items: center; padding: 16px 24px; background: linear-gradient(135deg, #0f172a, #1b1335); border-bottom: 1px solid var(--border); }
    header h1 { margin: 0; font-size: 19px; }
    header .sub { font-size: 12px; color: var(--muted); }
    .pill { padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; border: 1px solid transparent; }
    .pill.ok { background: rgba(52,211,153,.15); color: var(--green); border-color: rgba(52,211,153,.4); }
    .pill.bad { background: rgba(248,113,113,.15); color: var(--red); border-color: rgba(248,113,113,.4); }
    .pill.warn { background: rgba(251,191,36,.15); color: var(--amber); border-color: rgba(251,191,36,.4); }
    .grid { display: grid; grid-template-columns: 1.25fr 1fr; gap: 16px; padding: 18px 24px; max-width: 1460px; margin: 0 auto; }
    @media (max-width: 980px) { .grid { grid-template-columns: 1fr; } }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .panel h2 { margin: 0 0 12px; font-size: 14px; color: var(--blue); text-transform: uppercase; letter-spacing: .6px; display: flex; justify-content: space-between; }
    .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 14px; }
    .stat { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
    .stat .k { font-size: 11px; color: var(--muted); }
    .stat .v { font-size: 18px; font-weight: 700; margin-top: 2px; }
    .res-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 8px; }
    .res-card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px; font-size: 12px; }
    .res-card.spof { border-color: var(--red); background: rgba(248,113,113,.09); }
    .res-card.tight { border-color: var(--amber); }
    .res-card.healthy { border-color: rgba(52,211,153,.45); }
    .bar { height: 5px; background: #0c1222; border-radius: 4px; overflow: hidden; margin-top: 6px; }
    .bar > div { height: 100%; background: var(--blue); }
    svg { width: 100%; min-height: 220px; background: #090f1f; border: 1px solid var(--border); border-radius: 10px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    button { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
    button:hover { border-color: var(--blue); }
    button.primary { background: #2563eb; border-color: #3b82f6; font-weight: 600; }
    .audit { font-family: ui-monospace, Consolas, monospace; font-size: 11px; max-height: 210px; overflow: auto; background: #090f1f; border: 1px solid var(--border); border-radius: 9px; padding: 10px; }
    .audit-row { padding: 3px 0; border-bottom: 1px dashed rgba(40,56,98,.5); }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>CHORUS Live Capability Lease Dashboard</h1>
      <div class="sub">Real-time Option-Set Reservation Monitor · SPOF Radar · Online Safe Binding</div>
    </div>
    <div style="display:flex;gap:10px;align-items:center;">
      <span id="connPill" class="pill warn">CONNECTING</span>
      <span id="safePill" class="pill ok">SAFE</span>
    </div>
  </header>

  <div class="grid">
    <div class="panel">
      <h2><span>Cluster Health &amp; SPOF Radar</span><span id="verLabel">v0</span></h2>
      <div class="stats">
        <div class="stat"><div class="k">Exact Slack</div><div id="sSlack" class="v">-</div></div>
        <div class="stat"><div class="k">Critical SPOFs</div><div id="sSpofs" class="v">-</div></div>
        <div class="stat"><div class="k">Active Leases</div><div id="sActive" class="v">-</div></div>
        <div class="stat"><div class="k">Bound Slots</div><div id="sBound" class="v">-</div></div>
      </div>
      <div id="resGrid" class="res-list"></div>

      <h2 style="margin-top:16px;"><span>Live Agent ↔ Resource Graph</span></h2>
      <svg id="graphSvg" viewBox="0 0 680 240"></svg>
    </div>

    <div class="panel">
      <h2>
        <span>Active Capability Leases</span>
        <button id="settleBtn" class="primary">Settle All (Min-Cost)</button>
      </h2>
      <table>
        <thead><tr><th>Agent</th><th>Status</th><th>Options / Bound</th><th>TTL</th><th>Action</th></tr></thead>
        <tbody id="leaseBody"></tbody>
      </table>

      <h2 style="margin-top:16px;"><span>Audit Stream</span></h2>
      <div id="auditBox" class="audit"></div>
    </div>
  </div>

  <script>
    function esc(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

    async function api(path, body) {
      const res = await fetch(path, body ? { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) } : undefined);
      return res.json();
    }

    async function doCommit(leaseId, optionName) {
      const r = await api('/api/commit', { leaseId, optionName });
      if (r.error) alert(r.error);
    }
    async function doComplete(leaseId) {
      const r = await api('/api/complete', { leaseId });
      if (r.error) alert(r.error);
    }
    async function doSettle() {
      const r = await api('/api/settle', { preview: false, optimizeCost: true });
      if (r.error) alert(r.error);
    }

    function renderGraph(analysis) {
      const svg = document.getElementById('graphSvg');
      const leases = (analysis.activeLeases || []).slice(0, 10);
      const resources = (analysis.resources || []).slice(0, 12);
      const h = Math.max(220, Math.max(leases.length, resources.length) * 34 + 36);
      svg.setAttribute('viewBox', '0 0 680 ' + h);

      const uPos = new Map();
      const rPos = new Map();
      let parts = [];

      leases.forEach((l, i) => {
        const y = 30 + i * 32;
        uPos.set(l.agentId, { x: 145, y });
      });
      resources.forEach((r, i) => {
        const y = 30 + i * 32;
        rPos.set(r.id, { x: 525, y });
      });

      // Edges
      for (const l of leases) {
        const p1 = uPos.get(l.agentId);
        if (l.status === 'BOUND' && l.boundResource && rPos.has(l.boundResource)) {
          const p2 = rPos.get(l.boundResource);
          parts.push('<line x1="' + p1.x + '" y1="' + p1.y + '" x2="' + p2.x + '" y2="' + p2.y + '" stroke="#34d399" stroke-width="2.5" />');
        } else {
          const seen = new Set();
          const opts = l.status === 'CHOSEN' ? l.options.filter(o => o.name === l.chosenOption) : l.options;
          for (const o of opts) {
            for (const rid of o.resources) {
              if (seen.has(rid) || !rPos.has(rid)) continue;
              seen.add(rid);
              const p2 = rPos.get(rid);
              const stroke = l.status === 'CHOSEN' ? '#fbbf24' : '#60a5fa';
              const dash = l.status === 'CHOSEN' ? '' : 'stroke-dasharray="5,4"';
              parts.push('<line x1="' + p1.x + '" y1="' + p1.y + '" x2="' + p2.x + '" y2="' + p2.y + '" stroke="' + stroke + '" stroke-opacity="0.7" stroke-width="1.5" ' + dash + ' />');
            }
          }
        }
      }

      // Nodes
      for (const l of leases) {
        const p = uPos.get(l.agentId);
        const col = l.status === 'BOUND' ? '#34d399' : (l.status === 'CHOSEN' ? '#fbbf24' : '#60a5fa');
        parts.push('<rect x="14" y="' + (p.y - 12) + '" width="132" height="24" rx="6" fill="#18223d" stroke="' + col + '" />');
        parts.push('<text x="22" y="' + (p.y + 4) + '" fill="#eaf0ff" font-size="11">' + esc(l.agentId.slice(0, 18)) + '</text>');
      }
      for (const r of resources) {
        const p = rPos.get(r.id);
        parts.push('<rect x="525" y="' + (p.y - 12) + '" width="142" height="24" rx="6" fill="#18223d" stroke="#283862" />');
        parts.push('<text x="533" y="' + (p.y + 4) + '" fill="#eaf0ff" font-size="11">' + esc(r.id.slice(0, 16)) + ' (' + r.capacity + ')</text>');
      }
      svg.innerHTML = parts.join('');
    }

    function render(data) {
      const { analysis, sensitivity, audit } = data;
      document.getElementById('verLabel').textContent = 'state v' + analysis.stateVersion;
      const sp = document.getElementById('safePill');
      sp.textContent = analysis.safe ? 'SAFE' : 'UNSAFE';
      sp.className = 'pill ' + (analysis.safe ? 'ok' : 'bad');

      document.getElementById('sSlack').textContent = analysis.slack === null ? 'N/A' : String(analysis.slack);
      document.getElementById('sSpofs').textContent = String(sensitivity.criticalSpofs.length);
      document.getElementById('sActive').textContent = String(analysis.activeLeases.length);
      document.getElementById('sBound').textContent = String(analysis.leaseCounts.BOUND || 0);

      document.getElementById('resGrid').innerHTML = sensitivity.resources.slice(0, 24).map(r => {
        const cls = r.isSpof ? 'spof' : (r.maxTolerableLoss === 1 ? 'tight' : 'healthy');
        const pct = r.totalCapacity > 0 ? Math.round((r.boundCount / r.totalCapacity) * 100) : 0;
        return '<div class="res-card ' + cls + '"><div style="display:flex;justify-content:space-between;"><strong>' + esc(r.id) + '</strong><span>' + r.boundCount + '/' + r.totalCapacity + '</span></div>' +
          '<div style="color:var(--muted);margin-top:3px;">tolerable loss: <b>' + r.maxTolerableLoss + '</b>' + (r.isSpof ? ' · <span style="color:var(--red)">SPOF</span>' : '') + '</div>' +
          '<div class="bar"><div style="width:' + pct + '%"></div></div></div>';
      }).join('') || '<div style="color:var(--muted);font-size:12px;">No managed resources registered yet.</div>';

      const now = Date.now();
      document.getElementById('leaseBody').innerHTML = analysis.activeLeases.map(l => {
        const remSec = Math.max(0, Math.round((l.expiresAt - now) / 1000));
        const optHtml = l.status === 'BOUND'
          ? '<span style="color:var(--green)">→ ' + esc(l.boundResource) + '</span>'
          : l.options.map(o => '<button style="margin:1px;" data-action="commit" data-lease="' + esc(l.leaseId) + '" data-opt="' + esc(o.name) + '">' + esc(o.name) + '</button>').join('');
        return '<tr><td><strong>' + esc(l.agentId) + '</strong></td><td><span class="pill ' + (l.status === 'BOUND' ? 'ok' : 'warn') + '">' + esc(l.status) + '</span></td><td>' + optHtml + '</td><td>' + remSec + 's</td><td><button data-action="complete" data-lease="' + esc(l.leaseId) + '">Done</button></td></tr>';
      }).join('') || '<tr><td colspan="5" style="color:var(--muted);">No active leases.</td></tr>';

      document.getElementById('auditBox').innerHTML = (audit || []).slice().reverse().map(ev =>
        '<div class="audit-row"><span style="color:var(--muted)">' + new Date(ev.at).toLocaleTimeString() + '</span> <strong style="color:var(--blue)">' + esc(ev.type) + '</strong> ' + esc(JSON.stringify(ev)) + '</div>'
      ).join('') || '<div style="color:var(--muted);">No audit events yet.</div>';

      renderGraph(analysis);
    }

    function connect() {
      const es = new EventSource('/api/events');
      es.onopen = () => { const p = document.getElementById('connPill'); p.textContent = 'LIVE SSE'; p.className = 'pill ok'; };
      es.onmessage = (e) => { try { render(JSON.parse(e.data)); } catch {} };
      es.onerror = () => { const p = document.getElementById('connPill'); p.textContent = 'RECONNECTING'; p.className = 'pill warn'; };
    }
    document.getElementById('settleBtn').addEventListener('click', doSettle);
    document.getElementById('leaseBody').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'commit') doCommit(btn.dataset.lease, btn.dataset.opt);
      else if (btn.dataset.action === 'complete') doComplete(btn.dataset.lease);
    });
    api('/api/state').then(render);
    connect();
  </script>
</body>
</html>
`;

export function startDashboardServer(broker, { host = "127.0.0.1", port = 4173, statePath = null } = {}) {
  const clients = new Set();

  function buildPayload() {
    return broker.getDashboardSnapshot({ delta: 1, auditLimit: 50 });
  }

  let debounceTimer = null;
  function scheduleBroadcast() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      broadcast();
    }, 25);
  }

  function broadcast() {
    if (clients.size === 0) return;
    let frame;
    try {
      frame = `data: ${JSON.stringify(buildPayload())}\n\n`;
    } catch {
      return;
    }
    for (const res of clients) {
      try { res.write(frame); } catch { clients.delete(res); }
    }
  }

  let watcher = null;
  if (statePath && existsSync(dirname(statePath))) {
    const targetName = basename(statePath);
    try {
      watcher = watch(dirname(statePath), (_ev, filename) => {
        if (!filename || filename === targetName) scheduleBroadcast();
      });
    } catch {}
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`);

    try {
      validateLocalRequest(req);

      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
        });
        res.end(DASHBOARD_HTML);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        sendJson(res, 200, buildPayload());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        clients.add(res);
        res.write(`data: ${JSON.stringify(buildPayload())}\n\n`);
        req.on("close", () => clients.delete(res));
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        const body = await readJsonBody(req);
        let out;
        if (url.pathname === "/api/register") out = broker.registerResources(body.resources);
        else if (url.pathname === "/api/reserve") out = broker.reserveLease(body.agentId, body.options, body);
        else if (url.pathname === "/api/commit") out = broker.commitChoice(body);
        else if (url.pathname === "/api/delegate") out = broker.delegateLease(body);
        else if (url.pathname === "/api/complete") out = broker.completeLease(body);
        else if (url.pathname === "/api/settle") out = broker.settle(body);
        else if (url.pathname === "/api/simulate-loss") out = broker.simulateResourceLoss(body.resourceId, body.delta ?? 1);
        else {
          sendJson(res, 404, { error: `Unknown endpoint: ${url.pathname}` });
          return;
        }
        sendJson(res, 200, out);
        broadcast();
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const code = err && typeof err.statusCode === "number" ? err.statusCode : 400;
      sendJson(res, code, { error: err ? err.message : "Bad request" });
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolvePromise({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        broadcast,
        close() {
          if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
          if (watcher) { try { watcher.close(); } catch {} }
          for (const c of clients) { try { c.end(); } catch {} }
          clients.clear();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}
