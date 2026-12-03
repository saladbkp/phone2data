#!/usr/bin/env node
'use strict';

const express      = require('express');
const session      = require('express-session');
const http         = require('http');
const { Server: IO } = require('socket.io');
const multer       = require('multer');
const ExcelJS      = require('exceljs');
const QRCode       = require('qrcode');
const path         = require('path');
const fs           = require('fs');
const https        = require('https');
const httpMod      = require('http');
const { Client, LocalAuth } = require('whatsapp-web.js');
const pptr = (() => { try { return require('puppeteer'); } catch(_) { try { return require('puppeteer-core'); } catch(_) {} } return null; })();
const PPTR_ARGS = ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-first-run','--no-zygote','--single-process'];

// ── Config ────────────────────────────────────────────────────────────────────
const PORT       = parseInt(process.env.PORT || '3030');
const CREDS      = { u: 'data', p: 'data@1234', c: '8888' };
const DATA_DIR   = process.env.DATA_DIR || path.join(__dirname, 'data');
const MODELS_DIR = path.join(__dirname, 'models');
const WA_DIR     = path.join(DATA_DIR, 'wa');
const TG_PROFILE = path.join(DATA_DIR, 'tg-profile');
const CACHE_FILE = path.join(DATA_DIR, 'cache.json');
fs.mkdirSync(WA_DIR,     { recursive: true });
fs.mkdirSync(TG_PROFILE, { recursive: true });

// ── Result cache (persist across scans) ──────────────────────────────────────
let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch(_) {}
function saveCache() { try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch(_) {} }
function getCached(plat, num) { return cache[plat]?.[num] || null; }
function setCached(plat, num, row) { (cache[plat] = cache[plat] || {})[num] = row; saveCache(); }

// ── Express + Socket.io ───────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const io     = new IO(server);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const sessionMw = session({
    secret: 'p2d-sec-k3y',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, maxAge: 86400000 },
});
app.use(sessionMw);
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
io.use((s, n) => sessionMw(s.request, s.request.res || {}, n));
io.use((s, n) => s.request.session?.auth ? n() : n(new Error('unauthorized')));
const guard = (q, r, n) => q.session?.auth ? n() : r.redirect('/login');

// ── State ─────────────────────────────────────────────────────────────────────
const S = {
    wa:   { client: null, status: 'disconnected', qr: null },
    tg:   { browser: null, page: null, status: 'disconnected', qr: null, pollTimer: null },
    scan: { running: false, numbers: [], results: [], checked: 0, total: 0, abort: false },
    ml:   { ready: false },
};

// ── face-api.js (lazy) ────────────────────────────────────────────────────────
let faceapi, canvasLoad, canvasMake, genderDet;

async function loadML() {
    if (S.ml.ready) return;
    try {
        await require('@tensorflow/tfjs-node').ready();
        faceapi    = require('@vladmandic/face-api');
        const cv   = require('canvas');
        canvasLoad = cv.loadImage;
        canvasMake = cv.createCanvas;
        genderDet  = require('gender-detection');
        faceapi.env.monkeyPatch({ Canvas: cv.Canvas, Image: cv.Image, ImageData: cv.ImageData });
        await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODELS_DIR);
        await faceapi.nets.ageGenderNet.loadFromDisk(MODELS_DIR);
        S.ml.ready = true;
        io.emit('ml_ready');
        console.log('ML ready');
    } catch (e) {
        console.warn('ML unavailable:', e.message);
    }
}

function ageRange(a) {
    return a < 18 ? 'teen' : a < 25 ? '20s' : a < 35 ? '30s' : a < 45 ? '40s' : '50s+';
}

async function getImgBuf(url) {
    return new Promise((ok, fail) => {
        const mod = url.startsWith('https') ? https : httpMod;
        const c = [];
        mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, r => {
            if (r.statusCode !== 200) return fail(new Error('HTTP ' + r.statusCode));
            r.on('data', d => c.push(d)).on('end', () => ok(Buffer.concat(c)));
        }).on('error', fail);
    });
}

async function enrich(name, picUrl) {
    const r = { gender: 'unknown', age: null, age_range: 'unknown', face_found: false };
    if (!S.ml.ready) return r;
    if (name) {
        const g = genderDet.detect((name || '').split(/\s+/)[0]);
        if (g !== 'unknown') r.gender_name = g;
    }
    if (picUrl) {
        try {
            const buf = await getImgBuf(picUrl);
            const img = await canvasLoad(buf);
            const cv  = canvasMake(img.width, img.height);
            cv.getContext('2d').drawImage(img, 0, 0);
            const det = await faceapi.detectSingleFace(cv).withAgeAndGender();
            if (det) {
                r.face_found = true;
                r.gender     = det.gender === 'male' ? 'M' : 'F';
                r.gconf      = Math.round(det.genderProbability * 100);
                r.age        = Math.round(det.age);
                r.age_range  = ageRange(det.age);
            }
        } catch (_) {}
    }
    if (!r.face_found && r.gender_name) r.gender = r.gender_name === 'male' ? 'M' : 'F';
    return r;
}

// ── WhatsApp ──────────────────────────────────────────────────────────────────
function waConnect() {
    if (S.wa.client) return;
    S.wa.status = 'connecting';
    io.emit('wa', { status: 'connecting' });

    S.wa.client = new Client({
        authStrategy: new LocalAuth({ clientId: 'p2d', dataPath: WA_DIR }),
        puppeteer: {
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
                   '--disable-gpu', '--no-first-run', '--no-zygote', '--single-process'],
        },
    });

    S.wa.client.on('qr', async qr => {
        try {
            S.wa.qr     = await QRCode.toDataURL(qr, { width: 220, margin: 1 });
            S.wa.status = 'qr';
            io.emit('wa', { status: 'qr', qr: S.wa.qr });
        } catch (e) { console.error('QR error', e); }
    });

    S.wa.client.on('authenticated', () => {
        S.wa.status = 'authenticated'; S.wa.qr = null;
        io.emit('wa', { status: 'authenticated' });
    });

    S.wa.client.on('ready', () => {
        S.wa.status = 'ready';
        io.emit('wa', { status: 'ready' });
        loadML();
    });

    S.wa.client.on('auth_failure', msg => {
        S.wa.status = 'disconnected'; S.wa.client = null;
        io.emit('wa', { status: 'error', msg });
    });

    S.wa.client.on('disconnected', () => {
        S.wa.status = 'disconnected'; S.wa.client = null;
        io.emit('wa', { status: 'disconnected' });
    });

    S.wa.client.initialize();
}

async function waDisconnect() {
    if (S.wa.client) { await S.wa.client.destroy().catch(() => {}); S.wa.client = null; }
    S.wa.status = 'disconnected'; S.wa.qr = null;
    io.emit('wa', { status: 'disconnected' });
}

// ── Telegram (Puppeteer on web.telegram.org — no API credentials needed) ─────
async function tgConnect() {
    if (S.tg.browser) return;
    if (!pptr) { io.emit('tg', { status: 'error', msg: 'puppeteer unavailable' }); return; }
    S.tg.status = 'connecting';
    io.emit('tg', { status: 'connecting' });
    try {
        S.tg.browser = await pptr.launch({
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
            headless: true, userDataDir: TG_PROFILE, args: PPTR_ARGS,
        });
        S.tg.page = await S.tg.browser.newPage();
        await S.tg.page.setViewport({ width: 1280, height: 800 });
        await S.tg.page.goto('https://web.telegram.org/k/', { waitUntil: 'networkidle2', timeout: 60000 });
    } catch(e) {
        S.tg.status = 'error'; S.tg.browser = null; S.tg.page = null;
        io.emit('tg', { status: 'error', msg: e.message }); return;
    }
    if (await tgLoggedIn()) { S.tg.status = 'ready'; io.emit('tg', { status: 'ready' }); return; }
    S.tg.status = 'qr';
    tgPollQR();
}

async function tgLoggedIn() {
    try { return !!(await S.tg.page.$('.chatlist-chat, .new-message-wrapper, .sidebar-left-section')); } catch(_) { return false; }
}

function tgPollQR() {
    clearTimeout(S.tg.pollTimer);
    if (S.tg.status !== 'qr' || !S.tg.page) return;
    S.tg.pollTimer = setTimeout(async () => {
        try {
            const qr = await S.tg.page.evaluate(() => { const c = document.querySelector('canvas'); return c ? c.toDataURL() : null; });
            if (qr && qr !== S.tg.qr) { S.tg.qr = qr; io.emit('tg', { status: 'qr', qr }); }
            if (await tgLoggedIn()) { S.tg.status = 'ready'; S.tg.qr = null; io.emit('tg', { status: 'ready' }); return; }
        } catch(_) {}
        tgPollQR();
    }, 3000);
}

async function tgDisconnect() {
    clearTimeout(S.tg.pollTimer);
    if (S.tg.browser) { await S.tg.browser.close().catch(() => {}); }
    S.tg.browser = null; S.tg.page = null; S.tg.status = 'disconnected'; S.tg.qr = null;
    io.emit('tg', { status: 'disconnected' });
}

async function tgCheck(number) {
    if (!S.tg.page || S.tg.status !== 'ready') return { active: false, error: 'Telegram not connected' };
    try {
        return await S.tg.page.evaluate(async (phone) => {
            try {
                let w = window, att = 0;
                while (!w.managers && att++ < 10) await new Promise(r => setTimeout(r, 1000));
                if (!w.managers) return { active: false, error: 'api_unavailable' };
                const user = await w.managers.appContactsManager.resolvePhone(phone);
                if (!user) return { active: false };
                return { active: true,
                    name: [user.first_name, user.last_name].filter(Boolean).join(' ') || null,
                    username: user.username || null,
                    is_bot: !!(user.pFlags?.bot), tg_id: String(user.id) };
            } catch(e) {
                if (e.type === 'PHONE_NOT_OCCUPIED' || (e.message||'').includes('PHONE_NOT_OCCUPIED')) return { active: false };
                return { active: false, error: e.message };
            }
        }, number.startsWith('+') ? number : '+' + number);
    } catch(e) { return { active: false, error: e.message }; }
}

// ── Scan ──────────────────────────────────────────────────────────────────────
async function runScan({ numbers, platform, delay }) {
    S.scan = { running: true, numbers, results: [], checked: 0, total: numbers.length, abort: false };
    io.emit('scan_start', { total: numbers.length });

    for (const number of numbers) {
        if (S.scan.abort) break;
        S.scan.checked++;

        // ── Cache hit: replay instantly, one-by-one ──────────────────────────
        const cached = getCached(platform, number);
        if (cached) {
            S.scan.results.push(cached);
            io.emit('scan_row', { row: cached, i: S.scan.checked, total: numbers.length });
            await new Promise(r => setTimeout(r, 80));
            continue;
        }

        const row = { n: number, platform, status: 'unknown', name: null, biz: false,
                      vname: null, pic: null, ml: null };

        try {
            if (platform === 'whatsapp') {
                if (S.wa.status !== 'ready') throw new Error('WhatsApp not ready — please connect first');
                const id = await S.wa.client.getNumberId(number + '@c.us');
                if (id) {
                    row.status = 'active';
                    const c    = await S.wa.client.getContactById(id._serialized).catch(() => null);
                    const pic  = await S.wa.client.getProfilePicUrl(id._serialized).catch(() => null);
                    row.name   = c?.pushname || c?.name || null;
                    row.biz    = c?.isBusiness  ?? false;
                    row.vname  = c?.verifiedName || null;
                    row.wa_id  = id._serialized;
                    row.pic    = pic || null;
                    if (S.ml.ready) row.ml = await enrich(row.name, pic);
                } else {
                    row.status = 'inactive';
                }
            } else if (platform === 'telegram') {
                const r = await tgCheck(number);
                row.status   = r.active ? 'active' : (r.error ? 'error' : 'inactive');
                row.name     = r.name     || null;
                row.username = r.username || null;
                row.error    = r.error    || null;
                if (r.tg_id) row.tg_id = r.tg_id;
            } else {
                row.status = 'unsupported';
                row.error  = platform + ' not yet supported';
            }
        } catch (e) {
            row.status = 'error';
            row.error  = e.message;
        }

        setCached(platform, number, row);
        S.scan.results.push(row);
        io.emit('scan_row', { row, i: S.scan.checked, total: numbers.length });

        if (!S.scan.abort && S.scan.checked < S.scan.total) {
            await new Promise(r => setTimeout(r, delay));
        }
    }

    S.scan.running = false;
    io.emit('scan_done', {
        total:    S.scan.total,
        active:   S.scan.results.filter(r => r.status === 'active').length,
        inactive: S.scan.results.filter(r => r.status === 'inactive').length,
        aborted:  S.scan.abort,
    });
}

// ── Routes ────────────────────────────────────────────────────────────────────
app.get('/login',   (q, r) => q.session?.auth ? r.redirect('/') : r.send(LOGIN_HTML));
app.get('/',        guard, (_, r) => r.send(APP_HTML));

app.post('/auth/login', (q, r) => {
    const { u, p, c } = q.body;
    if (u === CREDS.u && p === CREDS.p && c === CREDS.c) {
        q.session.auth = true;
        r.json({ ok: true });
    } else {
        r.status(401).json({ ok: false, error: 'Wrong credentials or code' });
    }
});

app.post('/auth/logout', (q, r) => q.session.destroy(() => r.json({ ok: true })));

// WA profile pic proxy (avoid CORS in browser)
app.get('/api/pic', guard, (q, r) => {
    const url = q.query.url;
    if (!url || !/^https?:\/\/pps\.whatsapp\.net\//.test(url)) return r.status(400).end();
    const mod = url.startsWith('https') ? https : httpMod;
    mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, rmt => {
        r.setHeader('Content-Type', rmt.headers['content-type'] || 'image/jpeg');
        rmt.pipe(r);
    }).on('error', () => r.status(500).end());
});

// Upload phone list (.txt / .csv / plain)
app.post('/api/upload', guard, upload.single('file'), (q, r) => {
    try {
        const text    = q.file.buffer.toString('utf8');
        const numbers = text.split(/[\n\r,;\t]+/)
                            .map(l => l.trim().replace(/\D/g, ''))
                            .filter(l => l.length >= 7);
        r.json({ ok: true, count: numbers.length, numbers });
    } catch (e) {
        r.status(400).json({ ok: false, error: e.message });
    }
});

// Export to Excel
app.get('/api/export', guard, async (q, r) => {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Phone2Data';
    const ws = wb.addWorksheet('Results');

    ws.columns = [
        { header: 'Number',    key: 'n',         width: 18 },
        { header: 'Platform',  key: 'platform',  width: 12 },
        { header: 'Status',    key: 'status',    width: 10 },
        { header: 'Name',      key: 'name',      width: 26 },
        { header: 'Business',  key: 'biz',       width: 10 },
        { header: 'Verified',  key: 'vname',     width: 20 },
        { header: 'Gender',    key: 'gender',    width: 8  },
        { header: 'Age',       key: 'age',       width: 7  },
        { header: 'Age Range', key: 'age_range', width: 10 },
        { header: 'Face Det.', key: 'face',      width: 10 },
        { header: 'Pic URL',   key: 'pic',       width: 60 },
    ];

    ws.getRow(1).eachCell(cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A5276' } };
        cell.font = { color: { argb: 'FFFFFFFF' }, bold: true };
        cell.alignment = { horizontal: 'center' };
    });

    S.scan.results.forEach(row => {
        const exRow = ws.addRow({
            n:         '+' + row.n,
            platform:  row.platform,
            status:    row.status,
            name:      row.name       || '',
            biz:       row.biz        ? 'Yes' : 'No',
            vname:     row.vname      || '',
            gender:    row.ml?.gender    || '',
            age:       row.ml?.age       || '',
            age_range: row.ml?.age_range || '',
            face:      row.ml?.face_found ? 'Yes' : '',
            pic:       row.pic        || '',
        });
        const col = row.status === 'active'   ? 'FFD5F5E3'
                  : row.status === 'inactive' ? 'FFFDE8E8' : 'FFFFF9C4';
        exRow.eachCell(c => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: col } }; });
    });

    r.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    r.setHeader('Content-Disposition', 'attachment; filename="phone2data-' + new Date().toISOString().slice(0, 10) + '.xlsx"');
    await wb.xlsx.write(r);
    r.end();
});

// ── Socket.io ─────────────────────────────────────────────────────────────────
io.on('connection', socket => {
    // Send current state on connect (supports page refresh mid-scan)
    socket.emit('init', {
        wa:   { status: S.wa.status, qr: S.wa.qr },
        tg:   { status: S.tg.status, qr: S.tg.qr },
        scan: { running: S.scan.running, checked: S.scan.checked, total: S.scan.total, results: S.scan.results },
        ml:   { ready: S.ml.ready },
    });

    socket.on('wa_connect',    ()   => waConnect());
    socket.on('wa_disconnect', ()   => waDisconnect());
    socket.on('tg_connect',    ()   => tgConnect());
    socket.on('tg_disconnect', ()   => tgDisconnect());
    socket.on('scan_start',    data => { if (!S.scan.running) runScan(data); });
    socket.on('scan_stop',     ()   => { S.scan.abort = true; });
});

// ── Boot ──────────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
    console.log('');
    console.log('  Phone2Data  →  http://localhost:' + PORT);
    console.log('  Login       →  ' + CREDS.u + '  /  ' + CREDS.p + '  /  code: ' + CREDS.c);
    console.log('');
    loadML(); // load face-api models in background at startup
});

// ═══════════════════════════════════════════════════════════════════════════════
// HTML Templates
// ═══════════════════════════════════════════════════════════════════════════════

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Phone2Data — Login</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0f1117;color:#e2e4f0;font-family:system-ui,-apple-system,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center}
.card{background:#1a1d27;border:1px solid #2a2d3a;border-radius:14px;padding:40px 36px;width:360px;text-align:center}
.icon{font-size:48px;margin-bottom:16px}
h1{font-size:22px;font-weight:700;margin-bottom:4px}
.sub{font-size:13px;color:#8b8fa8;margin-bottom:28px}
input{width:100%;background:#0f1117;border:1px solid #2a2d3a;border-radius:8px;padding:11px 14px;color:#e2e4f0;font-size:14px;margin-bottom:10px;outline:none;transition:border-color .2s}
input:focus{border-color:#3b82f6}
input::placeholder{color:#4a4d60}
button{width:100%;background:#3b82f6;border:none;border-radius:8px;padding:12px;color:#fff;font-size:15px;font-weight:600;cursor:pointer;margin-top:4px;transition:background .2s}
button:hover{background:#2563eb}
button:disabled{background:#1e3a5f;cursor:not-allowed}
.err{color:#ef4444;font-size:13px;margin-top:12px;min-height:18px}
.divider{border:none;border-top:1px solid #2a2d3a;margin:20px 0}
.hint{font-size:12px;color:#4a4d60}
</style>
</head>
<body>
<div class="card">
  <div class="icon">📱</div>
  <h1>Phone2Data</h1>
  <p class="sub">Multi-platform phone checker</p>
  <input id="u" type="text"     placeholder="Username / 用户名"       autocomplete="username">
  <input id="p" type="password" placeholder="Password / 密码"           autocomplete="current-password">
  <input id="c" type="text"     placeholder="Code / 验证码"  maxlength="10" autocomplete="one-time-code">
  <button id="btn" onclick="doLogin()">Login / 登录</button>
  <div id="err" class="err"></div>
  <hr class="divider">
  <div class="hint">WhatsApp &bull; Telegram &bull; Line</div>
</div>
<script>
async function doLogin() {
  var btn = document.getElementById('btn');
  btn.disabled = true; btn.textContent = 'Logging in...';
  document.getElementById('err').textContent = '';
  var resp = await fetch('/auth/login', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ u: document.getElementById('u').value,
                           p: document.getElementById('p').value,
                           c: document.getElementById('c').value })
  });
  var d = await resp.json();
  if (d.ok) { location.href = '/'; return; }
  document.getElementById('err').textContent = d.error || 'Login failed';
  btn.disabled = false; btn.textContent = 'Login';
}
document.querySelectorAll('input').forEach(function(el) {
  el.addEventListener('keydown', function(e) { if (e.key === 'Enter') doLogin(); });
});
</script>
</body>
</html>`;

const APP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Phone2Data</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#0f1117;--surf:#1a1d27;--bdr:#2a2d3a;
  --txt:#e2e4f0;--muted:#8b8fa8;
  --green:#25d366;--red:#ef4444;--yellow:#f59e0b;--blue:#3b82f6;--pink:#ec4899;
  --r:10px;
}
body{background:var(--bg);color:var(--txt);font-family:system-ui,-apple-system,sans-serif;height:100vh;display:flex;flex-direction:column;overflow:hidden}

/* Header */
header{background:var(--surf);border-bottom:1px solid var(--bdr);padding:0 20px;height:52px;display:flex;align-items:center;gap:12px;flex-shrink:0}
.hlogo{font-size:20px}
.htitle{font-size:16px;font-weight:700;margin-right:12px}
.tabs{display:flex;gap:4px}
.tab{background:transparent;border:1px solid var(--bdr);border-radius:6px;padding:5px 14px;color:var(--muted);font-size:13px;cursor:pointer;transition:all .15s}
.tab.active{background:var(--blue);border-color:var(--blue);color:#fff}
.tab.wa.active{background:#128c7e;border-color:#128c7e}
.tab.tg.active{background:#229ED9;border-color:#229ED9}
.tab.line.active{background:#06C755;border-color:#06C755}
.hright{margin-left:auto;display:flex;align-items:center;gap:10px}
.ml-pill{font-size:11px;background:rgba(16,185,129,.15);color:#10b981;padding:3px 8px;border-radius:999px}
.ml-pill.off{background:rgba(255,255,255,.05);color:var(--muted)}
.logout-btn{background:transparent;border:1px solid var(--bdr);border-radius:6px;padding:5px 12px;color:var(--muted);font-size:12px;cursor:pointer}
.logout-btn:hover{color:var(--txt)}

/* Layout */
.layout{display:flex;flex:1;overflow:hidden}

/* Sidebar */
aside{width:260px;background:var(--surf);border-right:1px solid var(--bdr);padding:16px;overflow-y:auto;flex-shrink:0}
.aside-title{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:12px}

/* Connection card */
.conn-card{background:var(--bg);border:1px solid var(--bdr);border-radius:var(--r);padding:16px;text-align:center}
.conn-status{font-size:13px;font-weight:600;margin-bottom:12px}
.qr-wrap{margin:0 auto 12px;width:220px;height:220px;display:flex;align-items:center;justify-content:center;background:#fff;border-radius:8px}
.qr-wrap img{width:220px;height:220px;border-radius:8px}
.qr-hint{font-size:11px;color:var(--muted);margin-bottom:12px;line-height:1.5}
.conn-btn{width:100%;padding:8px;border-radius:7px;border:none;font-size:13px;font-weight:600;cursor:pointer;transition:background .2s}
.btn-connect{background:var(--green);color:#fff}
.btn-connect:hover{background:#1da851}
.btn-disconnect{background:rgba(239,68,68,.15);color:var(--red);border:1px solid rgba(239,68,68,.3)}
.btn-disconnect:hover{background:rgba(239,68,68,.25)}
.status-row{display:flex;align-items:center;gap:8px;margin-bottom:12px}
.dot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
.dot-green{background:var(--green);box-shadow:0 0 6px #25d36688}
.dot-yellow{background:var(--yellow)}
.dot-red{background:var(--red)}
.dot-grey{background:#3a3d4a}
.coming-soon{font-size:12px;color:var(--muted);padding:16px 0;line-height:1.6}

/* Main content */
main{flex:1;overflow-y:auto;padding:20px}

/* Upload zone */
.upload-zone{border:2px dashed var(--bdr);border-radius:var(--r);padding:28px;text-align:center;cursor:pointer;transition:border-color .2s;margin-bottom:16px;position:relative}
.upload-zone:hover,.upload-zone.drag{border-color:var(--blue)}
.upload-zone input{position:absolute;inset:0;opacity:0;cursor:pointer}
.upload-icon{font-size:28px;margin-bottom:8px}
.upload-label{font-size:14px;color:var(--muted)}
.upload-label strong{color:var(--txt)}
.upload-hint{font-size:11px;color:var(--muted);margin-top:4px}
.upload-result{font-size:13px;color:var(--green);margin-top:8px}

/* Scan controls */
.scan-ctrl{display:flex;align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap}
.delay-wrap{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted)}
.delay-wrap input{width:70px;background:var(--surf);border:1px solid var(--bdr);border-radius:6px;padding:6px 8px;color:var(--txt);font-size:13px;text-align:center}
.btn{padding:8px 18px;border-radius:7px;border:none;font-size:13px;font-weight:600;cursor:pointer;transition:all .2s}
.btn-start{background:var(--blue);color:#fff}
.btn-start:hover{background:#2563eb}
.btn-start:disabled{background:#1e3a5f;cursor:not-allowed}
.btn-stop{background:rgba(239,68,68,.15);color:var(--red);border:1px solid rgba(239,68,68,.3)}
.btn-stop:hover{background:rgba(239,68,68,.25)}
.btn-export{background:rgba(16,185,129,.15);color:#10b981;border:1px solid rgba(16,185,129,.3)}
.btn-export:hover{background:rgba(16,185,129,.25)}
.btn-export:disabled{opacity:.4;cursor:not-allowed}

/* Stats */
.stats{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-bottom:16px}
.stat{background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:12px;text-align:center}
.stat .n{font-size:24px;font-weight:700;line-height:1}
.stat .l{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;margin-top:4px}
.n-g{color:var(--green)}.n-r{color:var(--red)}.n-y{color:var(--yellow)}.n-b{color:var(--blue)}

/* Progress */
.prog{background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:12px 14px;margin-bottom:16px}
.prog-lbl{font-size:12px;color:var(--muted);margin-bottom:6px}
.prog-bar{height:6px;background:var(--bdr);border-radius:3px;overflow:hidden}
.prog-fill{height:100%;background:linear-gradient(90deg,var(--green),#128c7e);border-radius:3px;transition:width .4s}

/* Table */
.tbl-wrap{background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);overflow:hidden}
table{width:100%;border-collapse:collapse;font-size:12px}
th{background:rgba(255,255,255,.04);padding:9px 12px;text-align:left;color:var(--muted);font-weight:500;font-size:10px;text-transform:uppercase;letter-spacing:.05em;border-bottom:1px solid var(--bdr);white-space:nowrap}
td{padding:9px 12px;border-bottom:1px solid rgba(255,255,255,.04);vertical-align:middle}
tr:last-child td{border-bottom:none}
tr:hover td{background:rgba(255,255,255,.025)}
.av{width:32px;height:32px;border-radius:50%;object-fit:cover;background:var(--bdr)}
.av-ph{width:32px;height:32px;border-radius:50%;background:var(--bdr);display:flex;align-items:center;justify-content:center;font-size:14px}
.num{font-family:monospace;font-size:12px}
.bdg{display:inline-block;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:600}
.bdg-active{background:rgba(37,211,102,.15);color:var(--green)}
.bdg-inactive{background:rgba(239,68,68,.15);color:var(--red)}
.bdg-err{background:rgba(245,158,11,.15);color:var(--yellow)}
.bdg-m{background:rgba(59,130,246,.2);color:var(--blue)}
.bdg-f{background:rgba(236,72,153,.2);color:var(--pink)}
.bdg-biz{background:rgba(37,211,102,.12);color:var(--green);font-size:9px}
.bdg-face{background:rgba(16,185,129,.12);color:#10b981;font-size:9px}
.empty-row{text-align:center;padding:40px;color:var(--muted)}
.lang-btn{background:transparent;border:1px solid #3b4260;border-radius:6px;color:var(--muted);font-size:12px;font-weight:600;padding:3px 9px;cursor:pointer;transition:all .2s;letter-spacing:.5px}
.lang-btn:hover{border-color:#3b82f6;color:#3b82f6}
</style>
</head>
<body>

<header>
  <span class="hlogo">📱</span>
  <span class="htitle">Phone2Data</span>
  <div class="tabs">
    <button class="tab wa active" onclick="setPlatform('whatsapp',this)">WhatsApp</button>
    <button class="tab tg"        onclick="setPlatform('telegram',this)">Telegram</button>
    <button class="tab line"      onclick="setPlatform('line',this)">LINE</button>
  </div>
  <div class="hright">
    <span class="ml-pill off" id="ml-pill" data-i18n="ml_off">ML off</span>
    <button class="lang-btn" id="lang-btn" onclick="toggleLang()">EN</button>
    <button class="logout-btn" onclick="doLogout()" data-i18n="logout">Logout</button>
  </div>
</header>

<div class="layout">
  <!-- ── Sidebar ── -->
  <aside>
    <div class="aside-title" data-i18n="connection">Connection</div>
    <div class="conn-card" id="conn-card">
      <div class="conn-status" id="conn-status" data-i18n="not_connected">Not connected</div>
      <div id="qr-wrap" class="qr-wrap" style="display:none"><img id="qr-img" src="" alt="QR"></div>
      <div id="qr-hint" class="qr-hint" style="display:none">Open WhatsApp → Linked Devices → Link a Device</div>
      <div class="status-row" id="status-row" style="display:none">
        <div class="dot" id="status-dot"></div>
        <span id="status-text" style="font-size:13px"></span>
      </div>
      <button class="conn-btn btn-connect" id="conn-btn" onclick="toggleConn()" data-i18n="connect">Connect</button>
    </div>
    <div id="platform-note" style="display:none" class="coming-soon"></div>
  </aside>

  <!-- ── Main ── -->
  <main>
    <!-- Upload -->
    <div class="upload-zone" id="drop-zone">
      <input type="file" id="file-input" accept=".txt,.csv,.xlsx,.xls" onchange="handleFile(this)">
      <div class="upload-icon">📂</div>
      <div class="upload-label"><strong data-i18n="click_upload">Click to upload</strong> <span data-i18n="or_drag">or drag &amp; drop</span></div>
      <div class="upload-hint" data-i18n="upload_hint">.txt / .csv — one number per line</div>
      <div class="upload-result" id="upload-result"></div>
    </div>

    <!-- Controls -->
    <div class="scan-ctrl">
      <button class="btn btn-start" id="btn-start" onclick="startScan()" disabled data-i18n="start_scan">▶ Start Scan</button>
      <button class="btn btn-stop"  id="btn-stop"  onclick="stopScan()" style="display:none" data-i18n="stop">■ Stop</button>
      <div class="delay-wrap">
        <span data-i18n="delay">Delay</span> <input type="number" id="delay-ms" value="1500" min="500" max="10000"> <span data-i18n="ms">ms</span>
      </div>
      <button class="btn btn-export" id="btn-export" onclick="doExport()" disabled data-i18n="export_excel">⬇ Export Excel</button>
    </div>

    <!-- Stats -->
    <div class="stats">
      <div class="stat"><div class="n"    id="s-total"   >0</div><div class="l" data-i18n="total">Total</div></div>
      <div class="stat"><div class="n n-b" id="s-checked">0</div><div class="l" data-i18n="checked">Checked</div></div>
      <div class="stat"><div class="n n-g" id="s-active" >0</div><div class="l" data-i18n="active">Active</div></div>
      <div class="stat"><div class="n n-r" id="s-inact"  >0</div><div class="l" data-i18n="inactive">Inactive</div></div>
      <div class="stat"><div class="n n-b" id="s-pct"    >0%</div><div class="l" data-i18n="progress">Progress</div></div>
    </div>

    <!-- Progress bar -->
    <div class="prog">
      <div class="prog-lbl" id="prog-lbl" data-i18n="ready">Ready</div>
      <div class="prog-bar"><div class="prog-fill" id="prog-fill" style="width:0%"></div></div>
    </div>

    <!-- Results table -->
    <div class="tbl-wrap">
      <table>
        <thead><tr>
          <th></th><th data-i18n="col_number">Number</th><th data-i18n="col_name">Name</th><th data-i18n="col_status">Status</th>
          <th data-i18n="col_gender">Gender</th><th data-i18n="col_age">Age</th><th data-i18n="col_type">Type</th><th data-i18n="col_face">Face</th>
        </tr></thead>
        <tbody id="tbody">
          <tr><td colspan="8" class="empty-row" data-i18n="upload_to_begin">Upload a number list to begin</td></tr>
        </tbody>
      </table>
    </div>
  </main>
</div>

<script src="/socket.io/socket.io.js"></script>
<script>
// ── i18n ──────────────────────────────────────────────────────────────────────
var lang = localStorage.getItem('p2d_lang') || 'zh';
var I18N = {
  en: {
    ml_on:'ML on', ml_off:'ML off', logout:'Logout', connection:'Connection',
    not_connected:'Not connected', connect:'Connect', disconnect:'Disconnect',
    click_upload:'Click to upload', or_drag:'or drag & drop',
    upload_hint:'.txt / .csv — one number per line',
    uploading:'Uploading...', numbers_loaded:'{n} numbers loaded',
    start_scan:'▶ Start Scan', stop:'■ Stop', delay:'Delay', ms:'ms',
    export_excel:'⬇ Export Excel',
    total:'Total', checked:'Checked', active:'Active', inactive:'Inactive', progress:'Progress',
    ready:'Ready', n_checked:'{c} / {t} checked',
    done_msg:'Done — Active: {a}  Inactive: {i}', stopped:'(stopped)',
    col_number:'Number', col_name:'Name', col_status:'Status',
    col_gender:'Gender', col_age:'Age', col_type:'Type', col_face:'Face',
    upload_to_begin:'Upload a number list to begin',
    auth_failed:'Auth failed', connecting:'Connecting...',
    starting_browser:'Starting browser...', opening_browser:'Opening browser...',
    scan_qr:'Scan QR Code', authenticated:'Authenticated', loading:'Loading...',
    connected:'Connected ✓', ready_scan:'Ready to scan',
    wa_qr_hint:'Open WhatsApp → Linked Devices → Link a Device',
    tg_qr_hint:'Open Telegram → Settings → Devices → Link Desktop Device',
    coming_soon:'Coming soon.',
    upload_error:'Error: {e}',
  },
  zh: {
    ml_on:'ML 已启用', ml_off:'ML 未启用', logout:'退出', connection:'连接',
    not_connected:'未连接', connect:'连接', disconnect:'断开',
    click_upload:'点击上传', or_drag:'或拖拽到此',
    upload_hint:'.txt / .csv — 每行一个号码',
    uploading:'上传中…', numbers_loaded:'已加载 {n} 个号码',
    start_scan:'▶ 开始扫描', stop:'■ 停止', delay:'延迟', ms:'毫秒',
    export_excel:'⬇ 导出 Excel',
    total:'总计', checked:'已检查', active:'有效', inactive:'无效', progress:'进度',
    ready:'准备就绪', n_checked:'{c} / {t} 已检查',
    done_msg:'完成 — 有效: {a}  无效: {i}', stopped:'（已停止）',
    col_number:'号码', col_name:'名称', col_status:'状态',
    col_gender:'性别', col_age:'年龄', col_type:'类型', col_face:'人脸',
    upload_to_begin:'上传号码列表以开始',
    auth_failed:'认证失败', connecting:'连接中…',
    starting_browser:'启动浏览器…', opening_browser:'打开浏览器…',
    scan_qr:'扫描二维码', authenticated:'已认证', loading:'加载中…',
    connected:'已连接 ✓', ready_scan:'准备扫描',
    wa_qr_hint:'打开 WhatsApp → 已链接设备 → 链接设备',
    tg_qr_hint:'打开 Telegram → 设置 → 设备 → 链接桌面设备',
    coming_soon:'即将推出',
    upload_error:'错误: {e}',
  }
};
function t(k, vars) {
  var s = (I18N[lang] || I18N.en)[k] || I18N.en[k] || k;
  if (vars) Object.keys(vars).forEach(function(p){ s = s.replace('{'+p+'}', vars[p]); });
  return s;
}
function applyLang() {
  document.querySelectorAll('[data-i18n]').forEach(function(el) {
    var k = el.getAttribute('data-i18n');
    if (k) el.textContent = t(k);
  });
  var mlEl = document.getElementById('ml-pill');
  if (mlEl) {
    var on = mlEl.classList.contains('ml-pill') && !mlEl.classList.contains('off');
    mlEl.textContent = t(on ? 'ml_on' : 'ml_off');
  }
  var btnLang = document.getElementById('lang-btn');
  if (btnLang) btnLang.textContent = lang === 'zh' ? 'EN' : '中';
}
function toggleLang() {
  lang = lang === 'zh' ? 'en' : 'zh';
  localStorage.setItem('p2d_lang', lang);
  applyLang();
}
applyLang();

var socket = io();
var currentPlatform = 'whatsapp';
var uploadedNumbers = [];
var activeCount = 0, inactiveCount = 0;
var waStatus = 'disconnected';
var tgStatus = 'disconnected', tgQr = null;

// ── Socket events ─────────────────────────────────────────────────────────────
socket.on('init', function(d) {
    if (d.ml && d.ml.ready) setMLBadge(true);
    if (d.wa) updateWA(d.wa);
    if (d.tg) updateTG(d.tg);
    if (d.scan && d.scan.results && d.scan.results.length) {
        document.getElementById('tbody').innerHTML = '';
        d.scan.results.forEach(addRow);
        updateStats(d.scan.checked, d.scan.total);
        document.getElementById('btn-export').disabled = false;
        if (d.scan.running) setScanRunning(true, d.scan.total);
    }
});

socket.on('wa', function(d) { updateWA(d); });
socket.on('tg', function(d) { updateTG(d); });

socket.on('ml_ready', function() { setMLBadge(true); });

socket.on('scan_start', function(d) {
    document.getElementById('tbody').innerHTML = '';
    activeCount = 0; inactiveCount = 0;
    setScanRunning(true, d.total);
    document.getElementById('s-total').textContent = d.total;
    document.getElementById('s-checked').textContent = '0';
    document.getElementById('s-active').textContent  = '0';
    document.getElementById('s-inact').textContent   = '0';
    document.getElementById('s-pct').textContent     = '0%';
    document.getElementById('prog-lbl').textContent  = t('n_checked', {c: 0, t: d.total});
    document.getElementById('prog-fill').style.width = '0%';
});

socket.on('scan_row', function(d) {
    addRow(d.row);
    updateStats(d.i, d.total);
});

socket.on('scan_done', function(d) {
    setScanRunning(false, 0);
    document.getElementById('btn-export').disabled = !S.scan.results.length;
    var msg = t('done_msg', {a: d.active, i: d.inactive});
    if (d.aborted) msg += '  ' + t('stopped');
    document.getElementById('prog-lbl').textContent = msg;
    document.getElementById('btn-export').disabled = false;
});

// ── WA state ──────────────────────────────────────────────────────────────────
function updateWA(d) {
    waStatus = d.status;
    if (currentPlatform !== 'whatsapp') return;
    var status   = d.status;
    var statusEl = document.getElementById('conn-status');
    var qrWrap   = document.getElementById('qr-wrap');
    var qrHint   = document.getElementById('qr-hint');
    var statusRow= document.getElementById('status-row');
    var dot      = document.getElementById('status-dot');
    var sText    = document.getElementById('status-text');
    var btn      = document.getElementById('conn-btn');
    var note     = document.getElementById('platform-note');
    note.style.display = 'none';

    qrWrap.style.display = 'none';
    qrHint.style.display = 'none';
    statusRow.style.display = 'none';

    if (status === 'disconnected' || status === 'error') {
        statusEl.textContent = status === 'error' ? t('auth_failed') : t('not_connected');
        btn.textContent = t('connect'); btn.className = 'conn-btn btn-connect';
    } else if (status === 'connecting') {
        statusEl.textContent = t('connecting');
        statusRow.style.display = 'flex';
        dot.className = 'dot dot-yellow'; sText.textContent = t('starting_browser');
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
    } else if (status === 'qr') {
        statusEl.textContent = t('scan_qr');
        if (d.qr) { document.getElementById('qr-img').src = d.qr; qrWrap.style.display = 'flex'; }
        qrHint.textContent = t('wa_qr_hint');
        qrHint.style.display = 'block';
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
    } else if (status === 'authenticated') {
        statusEl.textContent = t('authenticated');
        statusRow.style.display = 'flex';
        dot.className = 'dot dot-yellow'; sText.textContent = t('loading');
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
    } else if (status === 'ready') {
        statusEl.textContent = t('connected');
        statusRow.style.display = 'flex';
        dot.className = 'dot dot-green'; sText.textContent = t('ready_scan');
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
        maybeEnableScan();
    }
}

// ── TG state ──────────────────────────────────────────────────────────────────
function updateTG(d) {
    tgStatus = d.status; tgQr = d.qr || null;
    if (currentPlatform !== 'telegram') return;
    var status   = d.status;
    var statusEl = document.getElementById('conn-status');
    var qrWrap   = document.getElementById('qr-wrap');
    var qrHint   = document.getElementById('qr-hint');
    var statusRow= document.getElementById('status-row');
    var dot      = document.getElementById('status-dot');
    var sText    = document.getElementById('status-text');
    var btn      = document.getElementById('conn-btn');
    qrWrap.style.display = 'none'; qrHint.style.display = 'none'; statusRow.style.display = 'none';
    if (status === 'disconnected' || status === 'error') {
        statusEl.textContent = status === 'error' ? t('auth_failed') : t('not_connected');
        btn.textContent = t('connect'); btn.className = 'conn-btn btn-connect';
    } else if (status === 'connecting') {
        statusEl.textContent = t('connecting');
        statusRow.style.display = 'flex';
        dot.className = 'dot dot-yellow'; sText.textContent = t('opening_browser');
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
    } else if (status === 'qr') {
        statusEl.textContent = t('scan_qr');
        if (d.qr) { document.getElementById('qr-img').src = d.qr; qrWrap.style.display = 'flex'; }
        qrHint.textContent = t('tg_qr_hint');
        qrHint.style.display = 'block';
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
    } else if (status === 'ready') {
        statusEl.textContent = t('connected');
        statusRow.style.display = 'flex';
        dot.className = 'dot dot-green'; sText.textContent = t('ready_scan');
        btn.textContent = t('disconnect'); btn.className = 'conn-btn btn-disconnect';
        maybeEnableScan();
    }
}

function toggleConn() {
    var btn = document.getElementById('conn-btn');
    var connecting = btn.textContent.trim() === t('connect');
    if (currentPlatform === 'whatsapp') {
        if (connecting) socket.emit('wa_connect'); else socket.emit('wa_disconnect');
    } else if (currentPlatform === 'telegram') {
        if (connecting) socket.emit('tg_connect'); else socket.emit('tg_disconnect');
    }
}

function setPlatform(plat, el) {
    currentPlatform = plat;
    document.querySelectorAll('.tab').forEach(function(t){ t.classList.remove('active'); });
    el.classList.add('active');
    var note = document.getElementById('platform-note');
    var card = document.getElementById('conn-card');
    if (plat === 'whatsapp') {
        card.style.display = ''; note.style.display = 'none';
        updateWA({ status: waStatus, qr: null });
    } else if (plat === 'telegram') {
        card.style.display = ''; note.style.display = 'none';
        updateTG({ status: tgStatus, qr: tgQr });
    } else {
        card.style.display = 'none';
        note.style.display = 'block';
        note.innerHTML = '<b style="color:var(--txt)">LINE</b><br><br>' + t('coming_soon');
    }
    maybeEnableScan();
}

// ── Upload ────────────────────────────────────────────────────────────────────
function handleFile(input) {
    var file = input.files[0];
    if (!file) return;
    var fd = new FormData();
    fd.append('file', file);
    document.getElementById('upload-result').textContent = t('uploading');
    fetch('/api/upload', { method: 'POST', body: fd })
      .then(function(r){ return r.json(); })
      .then(function(d) {
        if (d.ok) {
            uploadedNumbers = d.numbers;
            document.getElementById('upload-result').textContent = t('numbers_loaded', {n: d.count});
            maybeEnableScan();
        } else {
            document.getElementById('upload-result').textContent = t('upload_error', {e: d.error});
        }
      });
}

var dropZone = document.getElementById('drop-zone');
dropZone.addEventListener('dragover', function(e){ e.preventDefault(); dropZone.classList.add('drag'); });
dropZone.addEventListener('dragleave', function(){ dropZone.classList.remove('drag'); });
dropZone.addEventListener('drop', function(e){
    e.preventDefault(); dropZone.classList.remove('drag');
    if (e.dataTransfer.files[0]) {
        document.getElementById('file-input').files = e.dataTransfer.files;
        handleFile(document.getElementById('file-input'));
    }
});

function maybeEnableScan() {
    var ready = uploadedNumbers.length > 0;
    if (currentPlatform === 'whatsapp')  ready = ready && waStatus === 'ready';
    if (currentPlatform === 'telegram')  ready = ready && tgStatus === 'ready';
    document.getElementById('btn-start').disabled = !ready;
}

// ── Scan ──────────────────────────────────────────────────────────────────────
function startScan() {
    if (!uploadedNumbers.length) return;
    var delay = parseInt(document.getElementById('delay-ms').value) || 1500;
    socket.emit('scan_start', { numbers: uploadedNumbers, platform: currentPlatform, delay: delay });
}

function stopScan() { socket.emit('scan_stop'); }

function setScanRunning(running, total) {
    document.getElementById('btn-start').style.display = running ? 'none' : '';
    document.getElementById('btn-stop').style.display  = running ? ''     : 'none';
    document.getElementById('s-total').textContent = total || uploadedNumbers.length;
}

// ── Table ─────────────────────────────────────────────────────────────────────
function addRow(row) {
    var tbody = document.getElementById('tbody');
    if (tbody.querySelector('.empty-row')) tbody.innerHTML = '';

    if (row.status === 'active') activeCount++;
    else if (row.status === 'inactive') inactiveCount++;
    document.getElementById('s-active').textContent   = activeCount;
    document.getElementById('s-inact').textContent    = inactiveCount;

    var tr = document.createElement('tr');

    // avatar
    var picTd = document.createElement('td');
    if (row.pic && row.status === 'active') {
        var img = document.createElement('img');
        img.className = 'av';
        img.src = '/api/pic?url=' + encodeURIComponent(row.pic);
        img.onerror = function(){ this.style.display='none'; };
        picTd.appendChild(img);
    } else {
        var ph = document.createElement('div');
        ph.className = 'av-ph'; ph.textContent = row.status === 'active' ? '👤' : '—';
        picTd.appendChild(ph);
    }

    var statusBdg = row.status === 'active'   ? '<span class="bdg bdg-active">active</span>'
                  : row.status === 'inactive' ? '<span class="bdg bdg-inactive">inactive</span>'
                  : '<span class="bdg bdg-err">' + row.status + '</span>';

    var ml = row.ml || {};
    var genderHtml = ml.gender === 'M' ? '<span class="bdg bdg-m">M</span>'
                   : ml.gender === 'F' ? '<span class="bdg bdg-f">F</span>' : '—';
    var confHtml   = ml.gconf ? ' <small style="color:var(--muted)">'+ml.gconf+'%</small>' : '';
    var ageHtml    = ml.age   ? ml.age + ' <small style="color:var(--muted)">('+ml.age_range+')</small>' : '—';
    var typeHtml   = row.biz  ? '<span class="bdg bdg-biz">Biz</span>' : 'Personal';
    var faceHtml   = ml.face_found ? '<span class="bdg bdg-face">✓</span>' : '—';

    tr.innerHTML = '<td></td>'
      + '<td class="num">+' + row.n + '</td>'
      + '<td>' + (row.name || (row.error ? '<span style="color:var(--muted);font-size:11px">'+row.error+'</span>' : '—')) + '</td>'
      + '<td>' + statusBdg + '</td>'
      + '<td>' + genderHtml + confHtml + '</td>'
      + '<td>' + ageHtml + '</td>'
      + '<td>' + typeHtml + '</td>'
      + '<td>' + faceHtml + '</td>';

    tr.firstElementChild.appendChild(picTd.firstChild || document.createTextNode(''));
    tr.cells[0].replaceWith(picTd);

    tbody.appendChild(tr);
    tbody.parentElement.parentElement.scrollTop = tbody.parentElement.parentElement.scrollHeight;
}

function updateStats(checked, total) {
    document.getElementById('s-checked').textContent = checked;
    document.getElementById('s-total').textContent   = total;
    var pct = total ? Math.round(checked / total * 100) : 0;
    document.getElementById('s-pct').textContent     = pct + '%';
    document.getElementById('prog-fill').style.width = pct + '%';
    document.getElementById('prog-lbl').textContent  = t('n_checked', {c: checked, t: total});
}

function setMLBadge(on) {
    var el = document.getElementById('ml-pill');
    if (on) { el.textContent = t('ml_on'); el.className = 'ml-pill'; }
    else     { el.textContent = t('ml_off'); el.className = 'ml-pill off'; }
}

// ── Export + Logout ───────────────────────────────────────────────────────────
function doExport() { window.location.href = '/api/export'; }

async function doLogout() {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/login';
}
</script>
</body>
</html>`;
