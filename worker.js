const PRIMARY_ONLY = /^\/(admin|api\/|login|logout|static\/|record|builder|info|docs|redoc|openapi)/;
const health = new Map();
const inflight = new Map();

function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function parseBackends(env) {
  return String(env.BACKENDS || "")
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const cut = entry.indexOf("|");
      const raw = cut < 0 ? entry : entry.slice(0, cut);
      const url = new URL(raw.includes("://") ? raw : "https://" + raw);
      const path = url.pathname.replace(/\/+$/, "");
      const base = url.origin + path;
      return {
        base,
        host: url.host,
        path,
        id: hash(base).toString(16).padStart(8, "0"),
        password: cut < 0 ? env.BACKEND_PASSWORD || env.API_PASSWORD || "" : entry.slice(cut + 1),
      };
    });
}

function hookFor(env, backend) {
  const key = backend.host + backend.path;
  for (const line of String(env.DEPLOY_HOOKS || "").split(/[\n,]+/)) {
    const cut = line.indexOf("|");
    if (cut > 0 && line.slice(0, cut).trim() === key) return line.slice(cut + 1).trim();
  }
  return null;
}

const order = (backends, key) =>
  [...backends].sort((a, b) => hash(key + b.id) - hash(key + a.id));

function probe(backend) {
  if (!inflight.has(backend.id)) {
    const headers = backend.password ? { "x-api-password": backend.password } : {};
    const get = (path) => fetch(backend.base + path, { headers, signal: AbortSignal.timeout(1500) });
    const run = Promise.all([
      get("/health").then((res) => (res.body?.cancel(), res.ok), () => false),
      get("/api/info")
        .then((res) => res.json())
        .then((info) => info.diagnostics?.active_stream_sessions ?? null, () => null),
    ])
      .then(([ok, streams]) => {
        const prev = health.get(backend.id);
        const state = { ok, streams: ok ? streams ?? prev?.streams ?? null : null, at: Date.now() };
        health.set(backend.id, state);
        return state;
      })
      .finally(() => inflight.delete(backend.id));
    inflight.set(backend.id, run);
  }
  return inflight.get(backend.id);
}

function stateOf(backend, ctx) {
  const h = health.get(backend.id);
  if (!h) return probe(backend); // cold: no data yet, must wait
  const age = Date.now() - h.at;
  if (age >= 10000) ctx.waitUntil(probe(backend)); // refresh in background, don't block
  return h; // return stale data immediately
}

const recent = new Map();
const affinity = new Map();

function pending(id) {
  const now = Date.now();
  const list = (recent.get(id) || []).filter((t) => now - t < 15000);
  recent.set(id, list);
  return list;
}

async function pick(candidates, ctx, env, who) {
  const states = await Promise.all(candidates.map((b) => stateOf(b, ctx)));
  const up = candidates
    .map((backend, i) => ({
      backend,
      load: (states[i].streams ?? 0) + pending(backend.id).length,
      ok: states[i].ok,
    }))
    .filter((c) => c.ok);
  if (!up.length) return null;

  const sticky = affinity.get(who);
  if (sticky && Date.now() - sticky.at < 300000) {
    const same = up.find((c) => c.backend.id === sticky.id);
    if (same) return same.backend;
  }

  const cap = Number(env.MAX_STREAMS) || Infinity;
  const m = Number(env.LOAD_MARGIN ?? 0);
  const margin = Number.isNaN(m) ? 0 : m;

  const free = up.filter((c) => c.load < cap);
  const pool = free.length ? free : up;
  const min = Math.min(...pool.map((c) => c.load));
  const chosen = pool.find((c) => c.load <= min + margin);

  pending(chosen.backend.id).push(Date.now());
  if (affinity.size > 5000) affinity.clear();
  affinity.set(who, { id: chosen.backend.id, at: Date.now() });
  return chosen.backend;
}

const PAGE = `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>EasyProxy Hub</title>
<style>
:root{color-scheme:dark;--bg:#000;--fg:#f2f2f2;--card:#0a0a0a;--line:#1f1f1f;--mut:#8a8a8a}
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:auto;padding:48px 20px}
header{display:flex;justify-content:space-between;align-items:end;gap:16px;margin-bottom:32px}
h1{font-size:28px;letter-spacing:-.03em}
p{color:var(--mut)}
input,button{font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:9px 14px}
button{cursor:pointer}button:hover{border-color:var(--fg)}
button:disabled{cursor:default;color:var(--mut)}
:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
form{display:flex;gap:8px}input{flex:1;min-width:0}
[hidden]{display:none!important}
li{list-style:none;display:grid;grid-template-columns:10px 1fr auto;gap:4px 14px;align-items:center;padding:14px 16px;background:var(--card);border-radius:8px;margin-bottom:8px}
ul{padding:0}#note{margin-top:16px}
i{width:10px;height:10px;border-radius:50%;border:1px solid var(--mut)}
.up i{background:var(--fg);border-color:var(--fg)}
.down{color:var(--mut)}.down i{border-style:dashed}
b{font-weight:600;overflow-wrap:anywhere}
small{grid-column:2/-1;color:var(--mut);font-variant-numeric:tabular-nums}
li button{grid-column:2/-1;justify-self:start;padding:4px 10px;font-size:13px}
span{font-variant-numeric:tabular-nums;text-align:right}
</style></head><body>
<header><div><h1>EasyProxy Hub</h1><p id="sum" aria-live="polite">Inserisci la password</p></div>
<button id="go" hidden>Aggiorna</button></header>
<form id="login"><input id="pw" type="password" placeholder="Password del Worker" aria-label="Password del Worker" required><button>Entra</button></form>
<ul id="list" hidden></ul>
<p id="note">Latenza misurata da Cloudflare verso ogni istanza. Il traffico va direttamente all’istanza scelta, quelle offline vengono saltate e i nuovi utenti vanno verso le istanze con meno stream attivi.</p>
<script>
const $ = (id) => document.getElementById(id);
let pw = "", busy = false;
try { pw = sessionStorage.getItem("pw") || ""; } catch {}
const api = async (q) => {
  const r = await fetch("/_hub/status" + q, { headers: { "x-api-password": pw } });
  if (!r.ok) throw r.status;
  return r.json();
};
const rows = new Map();
function row(b) {
  if (!rows.has(b.id)) {
    const li = document.createElement("li");
    for (const t of ["i", "b", "span", "small"]) li.append(document.createElement(t));
    li.children[1].textContent = b.host;
    li.children[2].textContent = "Controllo";
    if (b.hook) {
      const btn = document.createElement("button");
      btn.textContent = "Aggiorna istanza";
      btn.onclick = async () => {
        if (!confirm("Rifare build e deploy di " + b.host + "? Potrebbe restare offline per qualche minuto.")) return;
        btn.disabled = true;
        try {
          const r = await fetch("/_hub/redeploy?id=" + b.id, { method: "POST", headers: { "x-api-password": pw } });
          const j = await r.json();
          btn.textContent = j.ok ? "Deploy avviato" : "Errore " + (j.status || r.status);
        } catch { btn.textContent = "Errore"; }
        setTimeout(() => { btn.disabled = false; btn.textContent = "Aggiorna istanza"; }, 8000);
      };
      li.append(btn);
    }
    $("list").append(li);
    rows.set(b.id, li);
  }
  return rows.get(b.id);
}
async function refresh() {
  if (!pw || busy) return;
  busy = true;
  try {
    const { backends } = await api("");
    $("login").hidden = true; $("list").hidden = $("go").hidden = false;
    let up = 0;
    await Promise.all(backends.map(async (b, n) => {
      const li = row(b);
      const s = await api("?id=" + b.id).catch(() => ({ ok: false, error: "non verificabile" }));
      if (s.ok) up++;
      li.className = s.ok ? "up" : "down";
      li.children[2].textContent = s.ok ? s.ms + " ms" : "Offline";
      li.children[3].textContent = (n ? "" : "Primario (admin e DVR). ") + (s.ok
        ? "Versione " + (s.version || "sconosciuta") + (s.streams == null ? "" : ", stream attivi: " + s.streams)
        : s.error);
    }));
    $("sum").textContent = up + " di " + backends.length + " online, aggiornato alle " + new Date().toLocaleTimeString("it-IT");
  } catch (e) {
    if (e === 401) { pw = ""; $("login").hidden = false; $("list").hidden = $("go").hidden = true; }
    $("sum").textContent = e === 401 ? "Password errata" : "Stato non disponibile. Controlla BACKENDS e API_PASSWORD.";
  }
  busy = false;
}
$("login").onsubmit = (e) => {
  e.preventDefault(); pw = $("pw").value;
  try { sessionStorage.setItem("pw", pw); } catch {}
  refresh();
};
$("go").onclick = refresh;
setInterval(() => document.hidden || refresh(), 30000);
refresh();
</script></body></html>`;

async function check(backend) {
  const started = Date.now();
  const opts = () => ({
    headers: backend.password ? { "x-api-password": backend.password } : {},
    signal: AbortSignal.timeout(5000),
  });
  try {
    const res = await fetch(backend.base + "/health", opts());
    if (!res.ok) return { ok: false, error: "HTTP " + res.status };
    const { version } = await res.json();
    const ms = Date.now() - started;
    let streams = null;
    try {
      const info = await (await fetch(backend.base + "/api/info", opts())).json();
      streams = info.diagnostics?.active_stream_sessions ?? null;
    } catch {}
    return { ok: true, ms, version, streams };
  } catch (err) {
    return { ok: false, error: err.name === "TimeoutError" ? "Nessuna risposta entro 5 s" : "Irraggiungibile" };
  }
}

async function status(request, env, url, backends) {
  if (!env.API_PASSWORD || request.headers.get("x-api-password") !== env.API_PASSWORD) {
    return new Response("Non autorizzato", { status: 401 });
  }
  const id = url.searchParams.get("id");
  let data;
  if (id) {
    const backend = backends.find((b) => b.id === id);
    data = await check(backend || { base: "" });
    if (backend) health.set(id, { ok: data.ok, streams: data.streams ?? null, at: Date.now() });
  } else {
    data = { backends: backends.map((b) => ({ id: b.id, host: b.host + b.path, hook: !!hookFor(env, b) })) };
  }
  return Response.json(data, { headers: { "cache-control": "no-store" } });
}

async function redeploy(request, env, url, backends) {
  if (request.method !== "POST") return new Response("Metodo non consentito", { status: 405 });
  if (!env.API_PASSWORD || request.headers.get("x-api-password") !== env.API_PASSWORD) {
    return new Response("Non autorizzato", { status: 401 });
  }
  const backend = backends.find((b) => b.id === url.searchParams.get("id"));
  const hook = backend && hookFor(env, backend);
  if (!hook) return Response.json({ ok: false, error: "Hook non configurato" }, { status: 404 });
  const res = await fetch(hook, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => null);
  return Response.json(
    { ok: !!res?.ok, status: res?.status ?? 0 },
    { headers: { "cache-control": "no-store" } },
  );
}

export default {
  async fetch(request, env, ctx) {
    let backends;
    try {
      backends = parseBackends(env);
    } catch {
      return new Response("BACKENDS contiene un URL non valido", { status: 500 });
    }
    if (!backends.length) return new Response("BACKENDS non configurata", { status: 500 });

    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/_hub/status") return status(request, env, url, backends);
    if (url.pathname === "/_hub/redeploy") return redeploy(request, env, url, backends);
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "cache-control": "no-store",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const queryPass = url.searchParams.get("api_password");
    const given = queryPass ?? request.headers.get("x-api-password");
    if (env.API_PASSWORD && given !== null && given !== env.API_PASSWORD) {
      return new Response("Password errata", { status: 401, headers: cors });
    }

    const key = url.searchParams.get("d") || url.searchParams.get("url") || url.pathname;
    const backend = PRIMARY_ONLY.test(url.pathname)
      ? backends[0]
      : await pick(order(backends, key), ctx, env, (request.headers.get("cf-connecting-ip") || "") + "|" + key);
    if (!backend) return new Response("Nessun backend online", { status: 503, headers: cors });

    const target = new URL(backend.base + url.pathname);
    target.search = url.search;
    if (env.API_PASSWORD && given === env.API_PASSWORD && backend.password) {
      target.searchParams.set("api_password", backend.password);
    }
    return new Response(null, { status: 307, headers: { ...cors, location: target.href } });
  },
};
