#!/usr/bin/env node
/**
 * WhatsApp number filter with local ML (face-api.js) profile enrichment.
 *
 * Usage:
 *   node ws-filter.js <input.txt> [options]
 *
 * Options:
 *   --delay <ms>       Delay between checks (default: 1500ms)
 *   --out <dir>        Output directory (default: ./results)
 *   --session <id>     Session name for QR auth (default: ws-session)
 *   --no-ai            Skip face/name analysis (faster)
 *   --no-headless      Show browser window (debug mode)
 */

const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// ── CLI args ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const inputFile = args.find(a => !a.startsWith('--'));
const getArg = (flag, def) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : def; };
const DELAY     = parseInt(getArg('--delay', '1500'));
const OUT_DIR   = getArg('--out', './results');
const SESSION   = getArg('--session', 'ws-session');
const USE_AI    = !args.includes('--no-ai');
const HEADLESS  = !args.includes('--no-headless');

if (!inputFile) {
    console.error('Usage: node ws-filter.js <input.txt> [--delay ms] [--out dir] [--no-ai] [--no-headless]');
    process.exit(1);
}

// ── face-api lazy-load (skipped when --no-ai) ─────────────────────────────────
let faceapi, loadImage, createCanvas, genderDetection;
const MODELS_DIR = path.join(__dirname, 'models');

function ageToRange(age) {
    if (age < 18) return 'teen';
    if (age < 25) return '20s';
    if (age < 35) return '30s';
    if (age < 45) return '40s';
    if (age < 55) return '50s';
    return '50s+';
}

async function initML() {
    if (!USE_AI) return;
    // require here so --no-ai skips native deps entirely
    require('@tensorflow/tfjs-node');
    faceapi = require('@vladmandic/face-api');
    const canvasMod = require('canvas');
    loadImage   = canvasMod.loadImage;
    createCanvas = canvasMod.createCanvas;
    genderDetection = require('gender-detection');

    faceapi.env.monkeyPatch({
        Canvas:    canvasMod.Canvas,
        Image:     canvasMod.Image,
        ImageData: canvasMod.ImageData,
    });

    process.stdout.write('Loading ML models...');
    await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODELS_DIR);
    await faceapi.nets.ageGenderNet.loadFromDisk(MODELS_DIR);
    process.stdout.write(' done\n');
}

// ── Helpers ───────────────────────────────────────────────────────────────────
async function downloadImageBuffer(url) {
    return new Promise((resolve, reject) => {
        const mod = url.startsWith('https') ? https : http;
        const chunks = [];
        mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
            if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
        }).on('error', reject);
    });
}

async function analyzeFace(name, picUrl) {
    const result = {
        gender: 'unknown',
        age: null,
        age_range: 'unknown',
        face_found: false,
        gender_from_name: null,
    };

    if (name) {
        const firstName = (name || '').split(/\s+/)[0];
        const g = genderDetection.detect(firstName);
        result.gender_from_name = g !== 'unknown' ? g : null;
    }

    if (picUrl) {
        try {
            const buf    = await downloadImageBuffer(picUrl);
            const img    = await loadImage(buf);
            const canvas = createCanvas(img.width, img.height);
            canvas.getContext('2d').drawImage(img, 0, 0);
            const det = await faceapi.detectSingleFace(canvas).withAgeAndGender();
            if (det) {
                result.face_found        = true;
                result.gender            = det.gender === 'male' ? 'M' : det.gender === 'female' ? 'F' : 'unknown';
                result.gender_confidence = Math.round(det.genderProbability * 100);
                result.age               = Math.round(det.age);
                result.age_range         = ageToRange(det.age);
            }
        } catch (_) { /* no pic or face detection failed */ }
    }

    // Fall back to name-based gender if no face detected
    if (!result.face_found && result.gender_from_name) {
        result.gender = result.gender_from_name === 'male' ? 'M' : result.gender_from_name === 'female' ? 'F' : 'unknown';
    }

    return result;
}

// ── Load numbers ──────────────────────────────────────────────────────────────
const rawLines = fs.readFileSync(inputFile, 'utf8')
    .split('\n').map(l => l.trim().replace(/\D/g, '')).filter(l => l.length >= 7);

console.log(`Loaded ${rawLines.length} numbers from ${inputFile}`);
console.log(`AI enrichment: ${USE_AI ? 'ON (local face-api.js + gender-detection)' : 'OFF'}\n`);
fs.mkdirSync(OUT_DIR, { recursive: true });

// ── Results state ─────────────────────────────────────────────────────────────
const results = { active: [], inactive: [], unknown: [], profiles: {} };
let checked = 0;

function saveResults() {
    fs.writeFileSync(path.join(OUT_DIR, 'active.txt'),   results.active.join('\n') + '\n');
    fs.writeFileSync(path.join(OUT_DIR, 'inactive.txt'), results.inactive.join('\n') + '\n');
    fs.writeFileSync(path.join(OUT_DIR, 'unknown.txt'),  results.unknown.join('\n') + '\n');
    fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify({
        total: rawLines.length, checked,
        active: results.active.length,
        inactive: results.inactive.length,
        unknown: results.unknown.length,
        profiles: results.profiles,
        updated_at: new Date().toISOString(),
    }, null, 2));
}

process.on('SIGINT', () => { console.log('\nInterrupted — saving...'); saveResults(); process.exit(0); });

// ── WhatsApp client ───────────────────────────────────────────────────────────
const client = new Client({
    authStrategy: new LocalAuth({ clientId: SESSION }),
    puppeteer: {
        headless: HEADLESS,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',   // prevent /dev/shm OOM in Docker
            '--disable-gpu',
            '--no-first-run',
            '--no-zygote',
            '--single-process',          // avoids profile-lock conflicts in containers
        ],
    },
});

client.on('qr', qr => {
    console.log('\n=== Scan this QR with WhatsApp → Linked Devices ===');
    qrcode.generate(qr, { small: true });
    console.log('Waiting for scan...\n');
});

client.on('authenticated', () => console.log('Authenticated ✓  (waiting for ready...)'));
client.on('auth_failure', msg => { console.error('Auth failed:', msg); process.exit(1); });

client.on('ready', async () => {
    console.log('WhatsApp client ready!\n');

    if (USE_AI) {
        await initML();
    }

    console.log('Starting number checks...\n');

    for (const number of rawLines) {
        checked++;
        const pct = ((checked / rawLines.length) * 100).toFixed(1);

        try {
            const id = await client.getNumberId(`${number}@c.us`);

            if (id) {
                results.active.push(number);

                const contact = await client.getContactById(id._serialized).catch(() => null);
                const picUrl  = await client.getProfilePicUrl(id._serialized).catch(() => null);

                const waInfo = {
                    number,
                    wa_id:         id._serialized,
                    pushname:      contact?.pushname    || null,
                    name:          contact?.name        || null,
                    short_name:    contact?.shortName   || null,
                    is_business:   contact?.isBusiness  ?? false,
                    is_enterprise: contact?.isEnterprise ?? false,
                    verified_name: contact?.verifiedName || null,
                    type:          contact?.type         || null,
                    is_wa_contact: contact?.isWAContact  ?? null,
                    pic_url:       picUrl || null,
                };

                let ml = null;
                if (USE_AI) {
                    ml = await analyzeFace(waInfo.pushname || waInfo.name, picUrl);
                }

                results.profiles[number] = { ...waInfo, ml };

                console.log(`\n[${checked}/${rawLines.length} ${pct}%] ✅ ACTIVE  ${number}`);
                console.log(`   Name        : ${waInfo.pushname || waInfo.name || '—'}`);
                console.log(`   Business    : ${waInfo.is_business}${waInfo.verified_name ? ' (' + waInfo.verified_name + ')' : ''}`);
                console.log(`   Pic         : ${picUrl ? '✓ ' + picUrl.slice(0, 60) + '...' : '✗ private/none'}`);
                if (ml) {
                    const conf = ml.gender_confidence ? ` (${ml.gender_confidence}%)` : '';
                    console.log(`   Gender      : ${ml.gender}${conf}${ml.face_found ? '' : ' [name guess]'}`);
                    console.log(`   Age         : ${ml.age || '—'}  range: ${ml.age_range}`);
                    console.log(`   Face found  : ${ml.face_found ? '✓' : '✗'}`);
                }
                console.log();

            } else {
                results.inactive.push(number);
                console.log(`[${checked}/${rawLines.length} ${pct}%] ✗ inactive  ${number}`);
            }
        } catch (err) {
            results.unknown.push(number);
            console.log(`[${checked}/${rawLines.length} ${pct}%] ? unknown   ${number}  (${err.message})`);
        }

        if (checked % 50 === 0) saveResults();
        if (checked < rawLines.length) await new Promise(r => setTimeout(r, DELAY));
    }

    console.log('\n════════════════════════════════');
    console.log(`Active:   ${results.active.length}`);
    console.log(`Inactive: ${results.inactive.length}`);
    console.log(`Unknown:  ${results.unknown.length}`);
    saveResults();
    console.log(`\nFull profiles → ${path.resolve(OUT_DIR)}/results.json`);
    await client.destroy();
    process.exit(0);
});

client.initialize();
