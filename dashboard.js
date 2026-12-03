#!/usr/bin/env node
/**
 * WhatsApp Filter Dashboard — Express web UI.
 *
 * Usage:
 *   node dashboard.js [results-dir] [--port 3030]
 *
 * Default results dir: ./results
 * Open http://localhost:3030
 */

const express = require('express');
const fs      = require('fs');
const path    = require('path');
const https   = require('https');
const http    = require('http');

const args       = process.argv.slice(2);
const getArg     = (flag, def) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : def; };
const RESULTS_DIR = args.find(a => !a.startsWith('--')) || './results';
const PORT        = parseInt(getArg('--port', process.env.PORT || '3030'));

const app = express();

// ── API ───────────────────────────────────────────────────────────────────────
app.get('/api/results', (req, res) => {
    const f = path.join(RESULTS_DIR, 'results.json');
    try {
        const data = JSON.parse(fs.readFileSync(f, 'utf8'));
        res.json(data);
    } catch {
        res.json({ total: 0, checked: 0, active: 0, inactive: 0, unknown: 0, profiles: {}, updated_at: null });
    }
});

// Proxy WhatsApp profile pics to avoid CORS issues in the browser
app.get('/api/pic', (req, res) => {
    const url = req.query.url;
    if (!url || !/^https?:\/\/pps\.whatsapp\.net\//.test(url)) {
        return res.status(400).send('invalid');
    }
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, remote => {
        res.setHeader('Content-Type', remote.headers['content-type'] || 'image/jpeg');
        remote.pipe(res);
    }).on('error', () => res.status(500).send('fetch failed'));
});

// ── Frontend ──────────────────────────────────────────────────────────────────
app.get('/', (_, res) => res.send(HTML));

app.listen(PORT, () => {
    console.log(`Dashboard → http://localhost:${PORT}`);
    console.log(`Results   → ${path.resolve(RESULTS_DIR)}`);
});

// ── HTML ──────────────────────────────────────────────────────────────────────
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WA Filter Dashboard</title>
<style>
:root{
  --bg:#0f1117;--surface:#1a1d27;--border:#2a2d3a;
  --text:#e2e4f0;--muted:#8b8fa8;
  --green:#25d366;--red:#ef4444;--yellow:#f59e0b;--blue:#3b82f6;--pink:#ec4899;
  --r:10px;
}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;min-height:100vh}

/* header */
header{background:var(--surface);border-bottom:1px solid var(--border);padding:14px 24px;display:flex;align-items:center;gap:10px}
.logo{font-size:22px}
h1{font-size:17px;font-weight:600}
.live{margin-left:auto;font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px}
.dot{width:8px;height:8px;background:var(--green);border-radius:50%;animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}

/* stats grid */
main{max-width:1200px;margin:0 auto;padding:24px 16px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin-bottom:20px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);padding:16px;text-align:center}
.card .n{font-size:30px;font-weight:700;line-height:1}
.card .l{font-size:11px;color:var(--muted);margin-top:5px;text-transform:uppercase;letter-spacing:.06em}
.g{color:var(--green)}.r{color:var(--red)}.y{color:var(--yellow)}.b{color:var(--blue)}

/* progress */
.prog-wrap{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);padding:14px 16px;margin-bottom:24px}
.prog-lbl{font-size:12px;color:var(--muted);margin-bottom:8px}
.prog-bar{height:7px;background:var(--border);border-radius:4px;overflow:hidden}
.prog-fill{height:100%;background:linear-gradient(90deg,var(--green),#128c7e);border-radius:4px;transition:width .6s}

/* table */
.section{font-size:14px;font-weight:600;margin-bottom:10px}
.tbl-wrap{background:var(--surface);border:1px solid var(--border);border-radius:var(--r);overflow:hidden}
table{width:100%;border-collapse:collapse;font-size:13px}
th{background:rgba(255,255,255,.04);padding:9px 14px;text-align:left;color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.05em;border-bottom:1px solid var(--border)}
td{padding:10px 14px;border-bottom:1px solid rgba(255,255,255,.04);vertical-align:middle}
tr:last-child td{border-bottom:none}
tr:hover td{background:rgba(255,255,255,.025)}

/* cells */
.av{width:36px;height:36px;border-radius:50%;object-fit:cover;background:var(--border)}
.av-ph{width:36px;height:36px;border-radius:50%;background:var(--border);display:flex;align-items:center;justify-content:center;font-size:17px}
.num{font-family:monospace}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500}
.bm{background:rgba(59,130,246,.2);color:var(--blue)}
.bf{background:rgba(236,72,153,.2);color:var(--pink)}
.bu{background:var(--border);color:var(--muted)}
.bbiz{background:rgba(37,211,102,.15);color:var(--green)}
.bface{background:rgba(16,185,129,.15);color:#10b981}
.empty{text-align:center;padding:48px;color:var(--muted)}
</style>
</head>
<body>
<header>
  <span class="logo">📱</span>
  <h1>WhatsApp Filter Dashboard</h1>
  <span class="live"><span class="dot"></span>auto-refresh 5s</span>
</header>
<main>
  <div class="stats">
    <div class="card"><div class="n"    id="s-total"   >—</div><div class="l">Total</div></div>
    <div class="card"><div class="n"    id="s-checked" >—</div><div class="l">Checked</div></div>
    <div class="card"><div class="n g" id="s-active"  >—</div><div class="l">Active</div></div>
    <div class="card"><div class="n r" id="s-inactive">—</div><div class="l">Inactive</div></div>
    <div class="card"><div class="n y" id="s-unknown" >—</div><div class="l">Unknown</div></div>
    <div class="card"><div class="n b" id="s-pct"     >—</div><div class="l">Progress</div></div>
  </div>

  <div class="prog-wrap">
    <div class="prog-lbl" id="prog-lbl">Waiting for data…</div>
    <div class="prog-bar"><div class="prog-fill" id="prog-fill" style="width:0%"></div></div>
  </div>

  <div class="section">Active Numbers</div>
  <div class="tbl-wrap">
    <table>
      <thead><tr>
        <th></th>
        <th>Number</th>
        <th>Display Name</th>
        <th>Gender</th>
        <th>Age</th>
        <th>Type</th>
        <th>Face ML</th>
      </tr></thead>
      <tbody id="tbody">
        <tr><td colspan="7" class="empty">No results yet…</td></tr>
      </tbody>
    </table>
  </div>
</main>
<script>
async function refresh(){
  try{
    const d=await (await fetch('/api/results')).json();
    const set=(id,v)=>document.getElementById(id).textContent=v;
    set('s-total',   d.total    ?? 0);
    set('s-checked', d.checked  ?? 0);
    set('s-active',  d.active   ?? 0);
    set('s-inactive',d.inactive ?? 0);
    set('s-unknown', d.unknown  ?? 0);
    const pct=d.total?Math.round((d.checked/d.total)*100):0;
    set('s-pct', pct+'%');
    document.getElementById('prog-fill').style.width=pct+'%';
    document.getElementById('prog-lbl').textContent=
      d.checked+' / '+d.total+' checked  |  updated: '+(d.updated_at||'—');

    const rows=Object.values(d.profiles||{});
    const tb=document.getElementById('tbody');
    if(!rows.length){tb.innerHTML='<tr><td colspan="7" class="empty">No active numbers yet…</td></tr>';return;}

    tb.innerHTML=rows.map(p=>{
      const name=p.pushname||p.name||'—';
      const ml=p.ml||{};
      const gender=ml.gender==='M'?'<span class="badge bm">M</span>'
                  :ml.gender==='F'?'<span class="badge bf">F</span>'
                  :'<span class="badge bu">?</span>';
      const conf=ml.gender_confidence?' <span style="color:var(--muted);font-size:11px">('+ml.gender_confidence+'%)</span>':'';
      const age=ml.age?ml.age+' <span style="color:var(--muted);font-size:11px">('+ml.age_range+')</span>':'—';
      const type=p.is_business?'<span class="badge bbiz">Business</span>':'Personal';
      const face=ml.face_found?'<span class="badge bface">✓ detected</span>':'—';
      const pic=p.pic_url
        ?'<img class="av" src="/api/pic?url='+encodeURIComponent(p.pic_url)+'" onerror="this.style.display=\'none\'">'
        :'<div class="av-ph">👤</div>';
      return'<tr><td>'+pic+'</td>'
        +'<td class="num">+'+p.number+'</td>'
        +'<td>'+name+'</td>'
        +'<td>'+gender+conf+'</td>'
        +'<td>'+age+'</td>'
        +'<td>'+type+'</td>'
        +'<td>'+face+'</td></tr>';
    }).join('');
  }catch(e){console.error(e);}
}
refresh();
setInterval(refresh,5000);
</script>
</body>
</html>`;
