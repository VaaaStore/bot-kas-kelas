// ASUMSI:
// 1. Nomor di .env boleh format 08xxx atau 62xxx (dinormalisasi otomatis).
// 2. Bot memproses perintah dari akun bot sendiri (fromMe) sebagai admin.
// 3. Pengirim bertipe @lid diterjemahkan ke nomor telepon lewat participantAlt / lidMapping Baileys.
// 4. Saldo dihitung dari pokok (unit x KAS_PER_HARI); kode unik hanya penanda pembayaran.
// 6. Rate limit per anggota per perintah (RATE_LIMIT_DETIK, default 30 dtk), tersimpan di DB, admin dikecualikan.
// 7. .qris[no] dan .cek[no] hanya untuk pemilik nomor anggota tsb atau admin.
// 5. Kolom grup.ditambuh_at (typo lama) dipertahankan supaya kas.db lama tetap kompatibel.
// 6. Rate limit 30 detik per perintah per anggota (admin exempt), persistent di database.
// 7. Perintah .qris dan .cek hanya boleh dijalankan pemilik nomor anggota atau admin.

import 'dotenv/config';
import { unlinkSync, writeFileSync } from 'node:fs';
import pino from 'pino';
import moment from 'moment-timezone';
import cron from 'node-cron';
import QRCode from 'qrcode';
import Database from 'better-sqlite3';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, Browsers, normalizeMessageContent } from '@whiskeysockets/baileys';
import { handleStickerCommand, findMedia } from './features/sticker.js';

const SELFTEST = process.argv.includes('--selftest');

// ============================== QRIS ==============================
function crc16(data) {
    let crc = 0xFFFF;
    for (let i = 0; i < data.length; i++) {
        crc ^= data.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
        crc &= 0xFFFF;
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
}
function parseTLV(str) {
    const out = [];
    let i = 0;
    while (i < str.length) {
        const tag = str.substr(i, 2), lenStr = str.substr(i + 2, 2);
        if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) throw new Error('QRIS rusak (TLV)');
        const len = parseInt(lenStr, 10), val = str.substr(i + 4, len);
        if (val.length !== len) throw new Error('QRIS rusak (panjang)');
        out.push({ tag, val });
        i += 4 + len;
    }
    return out;
}
const tlv = (tag, val) => tag + String(val.length).padStart(2, '0') + val;
function validateQRIS(str) {
    try {
        if (!str || !str.startsWith('000201') || str.slice(-8, -4) !== '6304') return false;
        parseTLV(str);
        return crc16(str.slice(0, -4)) === str.slice(-4).toUpperCase();
    } catch { return false; }
}
function buatStringQrisDinamis(staticStr, nominal) {
    if (!Number.isInteger(nominal) || nominal <= 0) throw new Error('Nominal tidak valid');
    const items = parseTLV(staticStr).filter(t => t.tag !== '63' && t.tag !== '54');
    const out = [];
    let inserted = false;
    for (const t of items) {
        const item = { ...t };
        if (item.tag === '01') item.val = '12';
        if (!inserted && Number(item.tag) >= 58) { out.push({ tag: '54', val: String(nominal) }); inserted = true; }
        out.push(item);
    }
    if (!inserted) out.push({ tag: '54', val: String(nominal) });
    const body = out.map(t => tlv(t.tag, t.val)).join('') + '6304';
    return body + crc16(body);
}


// ============================== KONFIGURASI ==============================
if (SELFTEST) {
    const hariIni = moment().tz('Asia/Jakarta').format('YYYY-MM-DD');
    const body = '00020101021126560011ID.DANA.WWW01189360091535432100000208543210000303UMI51440014ID.CO.QRIS.WWW0215ID10254321000010303UMI5204581253033605802ID5909TOKO TEST6009SURAKARTA61055713362070703A016304';
    Object.assign(process.env, {
        BOT_NUMBER: '6281000000009', PAIRING_CODE: 'BOTKASTI', ADMIN: '6281000000001,6281000000002', PREFIX: '.', TZ: 'Asia/Jakarta',
        JUMLAH_ANGGOTA: '3', TARGET_PER_ORANG: '250000', KAS_PER_HARI: '10000', START_DATE: hariIni, HARI_KAS: '0,1,2,3,4,5,6',
        QRIS_EXPIRE_JAM: '24', RATE_LIMIT_DETIK: '0', QRIS_STRING: body + crc16(body), BACKUP_OTOMATIS: 'false',
        ANGGOTA_1: 'Budi|6281111111111', ANGGOTA_2: 'Sari|6282222222222', ANGGOTA_3: 'Iwan|6283333333333'
    });
}

const { BOT_NUMBER, PAIRING_CODE, ADMIN, PREFIX = '.', TZ = 'Asia/Jakarta', JUMLAH_ANGGOTA, TARGET_PER_ORANG, KAS_PER_HARI, START_DATE, HARI_KAS, QRIS_EXPIRE_JAM = '24', QRIS_STRING: QRIS_RAW, REMINDER_CRON, BACKUP_OTOMATIS, RATE_LIMIT_DETIK = '30' } = process.env;

const logger = pino({ level: 'silent' });
const fatal = (msg) => { console.error('❌ ' + msg); process.exit(1); };
const normNomor = (n) => String(n || '').replace(/\D/g, '').replace(/^0/, '62');

if (!BOT_NUMBER || !PAIRING_CODE || !ADMIN || !JUMLAH_ANGGOTA || !TARGET_PER_ORANG || !KAS_PER_HARI || !START_DATE || !QRIS_RAW) fatal('Konfigurasi .env tidak lengkap!');
if (!/^[A-Za-z0-9]{8}$/.test(PAIRING_CODE)) fatal('PAIRING_CODE harus tepat 8 karakter huruf/angka');

const QRIS_STRING = QRIS_RAW.trim();
let RATE_LIMIT = Number(RATE_LIMIT_DETIK); // detik, 0 = nonaktif
if (!Number.isFinite(RATE_LIMIT) || RATE_LIMIT < 0) fatal('RATE_LIMIT_DETIK harus angka >= 0');
const KAS = Number(KAS_PER_HARI);
const N_ANGGOTA = Number(JUMLAH_ANGGOTA);
const TARGET = Number(TARGET_PER_ORANG);
const ADMINS = ADMIN.split(',').map(normNomor).filter(Boolean);
const HARI_KAS_ARR = (HARI_KAS || '1,2,3,4,5').split(',').map(Number);
const TOTAL_UNIT = Math.floor(TARGET / KAS);
if (TARGET % KAS !== 0) fatal('TARGET_PER_ORANG harus habis dibagi KAS_PER_HARI');
if (TOTAL_UNIT > 999) fatal('TOTAL_UNIT maksimal 999');
if (!moment(START_DATE, 'YYYY-MM-DD', true).isValid()) fatal('START_DATE harus format YYYY-MM-DD');

const ANGGOTA = [];
for (let i = 1; i <= N_ANGGOTA; i++) {
    const val = process.env[`ANGGOTA_${i}`];
    if (!val || !val.includes('|')) fatal(`ANGGOTA_${i} tidak ada / format salah (Nama|nomor)`);
    const [nama, nomor] = val.split('|');
    ANGGOTA[i] = { no: i, nama: nama.trim(), nomor: normNomor(nomor) };
}

// ============================== DATABASE ==============================
const db = new Database(SELFTEST ? ':memory:' : 'kas.db');
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE IF NOT EXISTS anggota (no INTEGER PRIMARY KEY, progres INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS transaksi (id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, dari INTEGER NOT NULL, ke INTEGER NOT NULL, pokok INTEGER NOT NULL, kode INTEGER NOT NULL, nominal INTEGER NOT NULL, metode TEXT NOT NULL, status TEXT NOT NULL, dibuat_at TEXT NOT NULL, expire_at TEXT, bukti_key TEXT, bukti_oleh TEXT, diproses_oleh TEXT, diproses_at TEXT, catatan TEXT);
CREATE TABLE IF NOT EXISTS libur (tanggal TEXT PRIMARY KEY, oleh TEXT, dibuat_at TEXT);
CREATE TABLE IF NOT EXISTS grup (jid TEXT PRIMARY KEY, ditambah_oleh TEXT, ditambuh_at TEXT);
CREATE TABLE IF NOT EXISTS pengaturan (kunci TEXT PRIMARY KEY, nilai TEXT);
CREATE TABLE IF NOT EXISTS ratelimit (kunci TEXT PRIMARY KEY, sampai INTEGER NOT NULL, warned INTEGER NOT NULL DEFAULT 0);`);
for (let i = 1; i <= N_ANGGOTA; i++) db.prepare(`INSERT OR IGNORE INTO anggota (no, progres) VALUES (?, 0)`).run(i);

// ============================== UTIL ==============================
const formatIDR = (n) => 'Rp' + new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 }).format(n);
const getWIB = (d = new Date()) => moment(d).tz(TZ);
const nowStr = () => getWIB().format('YYYY-MM-DD HH:mm:ss');
const getProgressBar = (p, total) => {
    const pct = total > 0 ? Math.min(100, Math.floor((p / total) * 100)) : 0;
    const fill = Math.floor(pct / 10);
    return `[${'█'.repeat(fill)}${'░'.repeat(10 - fill)}] ${pct}%`;
};
const numOf = (jid) => (jid ? String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') : '');
const validNo = (n) => Number.isInteger(n) && n >= 1 && n <= N_ANGGOTA;
const hitungNominal = (progres, unit) => ({ ke: progres + unit, pokok: unit * KAS, nominal: unit * KAS + progres + unit });
const getSetting = (k) => db.prepare(`SELECT nilai FROM pengaturan WHERE kunci = ?`).get(k)?.nilai;
const setSetting = (k, v) => db.prepare(`INSERT OR REPLACE INTO pengaturan (kunci, nilai) VALUES (?, ?)`).run(k, v);

function getUnitJatuhTempo() {
    const start = moment.tz(START_DATE, 'YYYY-MM-DD', TZ).startOf('day');
    const now = getWIB().startOf('day');
    if (now.isBefore(start)) return 0;
    const liburSet = new Set(db.prepare(`SELECT tanggal FROM libur`).all().map(r => r.tanggal));
    let count = 0;
    const curr = start.clone();
    while (curr.isSameOrBefore(now)) {
        if (HARI_KAS_ARR.includes(curr.day()) && !liburSet.has(curr.format('YYYY-MM-DD'))) count++;
        curr.add(1, 'day');
    }
    return Math.min(TOTAL_UNIT, count);
}
const expireTx = () => db.prepare(`UPDATE transaksi SET status = 'kedaluwarsa' WHERE status = 'pending' AND expire_at < ?`).run(nowStr());

async function resolveSenderNumber(sock, m) {
    const k = m.key;
    for (const j of [k.participant, k.participantAlt, k.remoteJidAlt, k.remoteJid]) {
        if (j && j.endsWith('@s.whatsapp.net')) return numOf(j);
    }
    const lid = [k.participant, k.remoteJid].find(j => j && j.endsWith('@lid'));
    if (lid) {
        try {
            const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid);
            if (pn) return numOf(pn);
        } catch { /* abaikan */ }
    }
    return numOf(lid);
}

function cekRateLimit(senderNum, cmd) {
    if (RATE_LIMIT <= 0) return { blocked: false };
    const kunci = senderNum + ':' + cmd;
    const now = Date.now();
    const row = db.prepare(`SELECT sampai, warned FROM ratelimit WHERE kunci = ?`).get(kunci);
    if (row && row.sampai > now) {
        const firstWarn = !row.warned;
        if (firstWarn) db.prepare(`UPDATE ratelimit SET warned = 1 WHERE kunci = ?`).run(kunci);
        return { blocked: true, sisa: Math.ceil((row.sampai - now) / 1000), firstWarn };
    }
    db.prepare(`INSERT OR REPLACE INTO ratelimit (kunci, sampai, warned) VALUES (?, ?, 0)`).run(kunci, now + RATE_LIMIT * 1000);
    return { blocked: false };
}

function cariMenunggu(n1, quotedId) {
    if (quotedId) {
        const t = db.prepare(`SELECT * FROM transaksi WHERE status = 'menunggu_acc' AND catatan = ?`).get('notif:' + quotedId);
        if (t) return { tx: t };
    }
    if (n1) {
        const t = db.prepare(`SELECT * FROM transaksi WHERE no = ? AND status = 'menunggu_acc' ORDER BY id DESC`).get(n1);
        return t ? { tx: t } : { list: [] };
    }
    const all = db.prepare(`SELECT * FROM transaksi WHERE status = 'menunggu_acc' AND no <= ? ORDER BY id`).all(N_ANGGOTA);
    return all.length === 1 ? { tx: all[0] } : { list: all };
}

// ============================== PERINTAH ==============================
const KNOWN = ['menu', 'member', 'totalkas', 'kas', 'riwayat', 'qris', 'cek', 'acc', 'noacc', 'pending', 'progres', 'libur', 'grupadd', 'grupdel', 'grup', 'idgrup', 'backup', 'as', 'sa', 'stiker', 's', 'brat'];

async function handleCommand(sock, m, text) {
    const chat = m.key.remoteJid;
    const isGroup = chat.endsWith('@g.us');
    const senderNum = m.key.fromMe ? (numOf(sock.user?.id) || normNomor(BOT_NUMBER)) : await resolveSenderNumber(sock, m);
    const isAdmin = !!m.key.fromMe || ADMINS.includes(senderNum);
    const body = text.slice(PREFIX.length).trim();

    let cmd, num1, num2, arg;
    let mt = body.match(/^(grupadd)\s*(\d[\d-]*@g\.us)$/i);
    const mb = body.match(/^(brat)[_\s]+([\s\S]+)$/i);
    if (mt) { cmd = 'grupadd'; arg = mt[2]; } else if (mb) { cmd = 'brat'; arg = mb[2]; } else {
        mt = body.match(/^([a-zA-Z]+)\s*(\d+)?(?:_(\d+))?(?:\s+([\s\S]+))?$/);
        if (!mt) return;
        [, cmd, num1, num2, arg] = mt;
    }
    cmd = cmd.toLowerCase();
    const n1 = num1 ? parseInt(num1, 10) : null;
    const n2 = num2 ? parseInt(num2, 10) : null;

    const isRegistered = !!db.prepare(`SELECT 1 FROM grup WHERE jid = ?`).get(chat);
    if (isGroup && !isRegistered && !(isAdmin && (cmd === 'grupadd' || cmd === 'idgrup'))) return;
    if (!isGroup && !isAdmin) return;
    const reply = (txt, extra = {}) => sock.sendMessage(chat, { text: txt, ...extra }, { quoted: m });
    const adminOnly = ['acc', 'noacc', 'pending', 'progres', 'libur', 'grupadd', 'grupdel', 'grup', 'idgrup', 'backup'];
    if (!KNOWN.includes(cmd)) return;
    if (adminOnly.includes(cmd) && !isAdmin) return reply('⚠️ Perintah ini khusus admin');
    if (!isAdmin) {
        const rl = cekRateLimit(senderNum, cmd);
        if (rl.blocked) {
            if (rl.firstWarn) await reply(`⏳ Tunggu ${rl.sisa} detik lagi sebelum memakai \`${PREFIX}${cmd}\` lagi.`);
            return;
        }
    }
    const bukanPemilik = (n) => !isAdmin && ANGGOTA[n].nomor !== senderNum;
    const tolakPemilik = (n) => reply(`⚠️ Perintah ini hanya untuk pemilik nomor ${ANGGOTA[n].nama} (no ${n}) atau admin.\nNomor pengirim terbaca: ${senderNum || '-'}`);

    try {
        expireTx();
        switch (cmd) {
            case 'menu': {
                let menu = `╔═══════════════════╗\n║   ✦ KAS BOT MENU ✦   ║\n╚═══════════════════╝\n\n◆ .member\n◆ .totalkas\n◆ .kas[no]\n◆ .riwayat[no]\n◆ .qris[no]\n◆ .qris[no]_[jumlah_kali]\n◆ .cek[no]\n\n╭━━━『 STIKER 』━━━╮\n◈ .as - Audio sticker 🔊\n◈ .sa - Video sticker bersuara\n◈ .stiker / .s - Stiker biasa\n◈ .brat_[teks] - Text sticker\n╰━━━━━━━━━━━━━╯`;
                if (isAdmin) menu += `\n\n╭━━━『 ADMIN 』━━━╮\n◈ .acc / .acc[no]\n◈ .noacc / .noacc[no] [alasan]\n◈ .pending\n◈ .progres[N]_[no]\n◈ .libur [tanggal]\n◈ .libur batal [tanggal]\n◈ .grupadd\n◈ .grupdel\n◈ .grup\n◈ .idgrup\n◈ .backup\n╰━━━━━━━━━━━━━╯`;
                menu += `\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`;
                return reply(menu);
            }
            case 'member': {
                const rows = db.prepare(`SELECT * FROM anggota WHERE no <= ? ORDER BY no ASC`).all(N_ANGGOTA);
                const list = rows.map(r => `${r.progres >= TOTAL_UNIT ? '✓' : '○'} ${r.no}. ${ANGGOTA[r.no].nama} 『${r.progres}/${TOTAL_UNIT}』${r.progres >= TOTAL_UNIT ? ' ✦' : ''}`).join('\n');
                return reply(`╔═══════════════════╗\n║  ✦ DAFTAR ANGGOTA ✦  ║\n╚═══════════════════╝\n\n${list}\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
            }
            case 'totalkas': {
                const tp = db.prepare(`SELECT SUM(progres) AS tp FROM anggota WHERE no <= ?`).get(N_ANGGOTA).tp || 0;
                const terkumpul = tp * KAS, totalTarget = N_ANGGOTA * TARGET;
                const lunas = db.prepare(`SELECT COUNT(*) AS c FROM anggota WHERE no <= ? AND progres >= ?`).get(N_ANGGOTA, TOTAL_UNIT).c;
                return reply(`╔═══════════════════╗\n║    ✦ TOTAL KAS ✦    ║\n╚═══════════════════╝\n\n◆ Terkumpul: *${formatIDR(terkumpul)}*\n◆ Target: ${formatIDR(totalTarget)}\n◆ Progres: ${getProgressBar(terkumpul, totalTarget)}\n◆ Lunas: ${lunas}/${N_ANGGOTA} anggota\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
            }
            case 'kas': {
                if (!validNo(n1)) return reply(`❌ Nomor anggota tidak valid (1-${N_ANGGOTA})`);
                const row = db.prepare(`SELECT * FROM anggota WHERE no = ?`).get(n1);
                const tag = Math.max(0, getUnitJatuhTempo() - row.progres);
                return reply(`╔═══════════════════╗\n║   ✦ DATA KAS ✦   ║\n╚═══════════════════╝\n\n◈ Nama: *${ANGGOTA[n1].nama}*\n◈ Progres: 『${row.progres}/${TOTAL_UNIT}』\n◈ Terkumpul: *${formatIDR(row.progres * KAS)}*\n◈ Sisa target: ${formatIDR((TOTAL_UNIT - row.progres) * KAS)}\n◈ Tagihan: *${tag} unit* (${formatIDR(tag * KAS)})\n\n${getProgressBar(row.progres, TOTAL_UNIT)}\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
            }
            case 'riwayat': {
                if (!validNo(n1)) return reply(`❌ Nomor anggota tidak valid (1-${N_ANGGOTA})`);
                const logs = db.prepare(`SELECT * FROM transaksi WHERE no = ? ORDER BY id DESC LIMIT 10`).all(n1);
                if (!logs.length) return reply('⚠️ Belum ada riwayat transaksi.');
                const statusIcons = { lunas: '✓', ditolak: '✗', batal: '◌', pending: '◷', menunggu_acc: '◉', kedaluwarsa: '⊗' };
                const t = logs.map(l => `◆ ${l.dibuat_at.slice(0, 10)} │ ${formatIDR(l.nominal)}\n   Kas ${l.dari + 1}-${l.ke} │ ${l.metode} │ ${statusIcons[l.status] || ''} ${l.status}`).join('\n');
                return reply(`╔═══════════════════╗\n║   ✦ RIWAYAT KAS ✦   ║\n╚═══════════════════╝\n\n*${ANGGOTA[n1].nama}*\n\n${t}\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
            }
            case 'qris': {
                if (!validNo(n1)) return reply(`❌ Nomor anggota tidak valid (1-${N_ANGGOTA})`);
                if (bukanPemilik(n1)) return tolakPemilik(n1);
                const a = db.prepare(`SELECT * FROM anggota WHERE no = ?`).get(n1);
                if (a.progres >= TOTAL_UNIT) return reply('✦ Sudah lunas! 🎉');
                let uPay = n2 || Math.max(1, getUnitJatuhTempo() - a.progres);
                if (a.progres + uPay > TOTAL_UNIT) uPay = TOTAL_UNIT - a.progres;
                const { ke, pokok, nominal } = hitungNominal(a.progres, uPay);
                const str = buatStringQrisDinamis(QRIS_STRING, nominal);
                const img = await QRCode.toBuffer(str, { margin: 2, scale: 10, errorCorrectionLevel: 'M' });
                db.transaction(() => {
                    db.prepare(`UPDATE transaksi SET status = 'batal' WHERE no = ? AND status IN ('pending', 'menunggu_acc')`).run(n1);
                    db.prepare(`INSERT INTO transaksi (no, dari, ke, pokok, kode, nominal, metode, status, dibuat_at, expire_at) VALUES (?, ?, ?, ?, ?, ?, 'qris', 'pending', ?, ?)`)
                        .run(n1, a.progres, ke, pokok, ke, nominal, nowStr(), getWIB().add(Number(QRIS_EXPIRE_JAM), 'h').format('YYYY-MM-DD HH:mm:ss'));
                })();
                return sock.sendMessage(chat, {
                    image: img,
                    caption: `╔═══════════════════╗\n║  ✦ PEMBAYARAN KAS ✦  ║\n╚═══════════════════╝\n\n◈ Nama: *${ANGGOTA[n1].nama}*\n◈ Nominal: *${formatIDR(nominal)}*\n◈ Kas ke-${a.progres + 1}${uPay > 1 ? ' s/d ' + ke : ''}\n◈ Berlaku: ${QRIS_EXPIRE_JAM} jam\n\n⚡ Bayar *PERSIS* sesuai nominal!\n⚡ Kirim screenshot bukti:\n   \`${PREFIX}cek${n1}\`\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`
                }, { quoted: m });
            }
            case 'cek': {
                if (!validNo(n1)) return reply(`❌ Nomor anggota tidak valid (1-${N_ANGGOTA})`);
                if (bukanPemilik(n1)) return tolakPemilik(n1);
                const tx = db.prepare(`SELECT * FROM transaksi WHERE no = ? AND status IN ('pending', 'menunggu_acc') ORDER BY id DESC`).get(n1);
                if (!tx) return reply(`⚠️ Belum ada QRIS aktif!\nKetik \`${PREFIX}qris${n1}\` dulu.`);
                if (tx.status === 'menunggu_acc') return reply('◉ Bukti sudah diajukan\n⏳ Menunggu verifikasi admin...');
                const c = normalizeMessageContent(m.message);
                const hasImg = c?.imageMessage || normalizeMessageContent(c?.extendedTextMessage?.contextInfo?.quotedMessage)?.imageMessage;
                if (!hasImg) return reply('⚠️ Kirim screenshot bukti pembayaran!\n\nCaranya:\n◆ Kirim gambar dengan caption `' + PREFIX + 'cek' + n1 + '`\n◆ Atau reply ke gambar bukti dengan `' + PREFIX + 'cek' + n1 + '`');
                db.prepare(`UPDATE transaksi SET status = 'menunggu_acc', bukti_key = ?, bukti_oleh = ? WHERE id = ?`).run(JSON.stringify(m.key), senderNum, tx.id);
                const sent = await reply(`╔═══════════════════╗\n║  ◉ VERIFIKASI BUKTI ◉  ║\n╚═══════════════════╝\n\n◈ Anggota: *${ANGGOTA[n1].nama}* (no ${n1})\n◈ Nominal: *${formatIDR(tx.nominal)}*\n◈ Kas ke-${tx.dari + 1} s/d ${tx.ke}\n\n${ADMINS.map(n => '@' + n).join(' ')}\n➤ Balas \`${PREFIX}acc\` atau \`${PREFIX}noacc [alasan]\``,
                    { mentions: ADMINS.map(n => n + '@s.whatsapp.net') });
                if (sent?.key?.id) db.prepare(`UPDATE transaksi SET catatan = ? WHERE id = ?`).run('notif:' + sent.key.id, tx.id);
                return;
            }
            case 'acc':
            case 'noacc': {
                const quotedId = normalizeMessageContent(m.message)?.extendedTextMessage?.contextInfo?.stanzaId;
                const found = cariMenunggu(n1, quotedId);
                if (!found.tx) {
                    if (found.list?.length > 1) return reply(`⚠️ Ada ${found.list.length} bukti menunggu!\nPakai \`${PREFIX}${cmd}[no]\`:\n\n` + found.list.map(t => `◆ ${t.no}. ${ANGGOTA[t.no].nama} — ${formatIDR(t.nominal)}`).join('\n'));
                    return reply('⚠️ Tidak ada bukti yang menunggu verifikasi.');
                }
                const tx = found.tx;
                if (cmd === 'noacc') {
                    db.prepare(`UPDATE transaksi SET status = 'ditolak', catatan = ?, diproses_oleh = ?, diproses_at = ? WHERE id = ?`).run(arg || 'Ditolak', senderNum, nowStr(), tx.id);
                    return reply(`╔═══════════════════╗\n║  ✗ BUKTI DITOLAK ✗  ║\n╚═══════════════════╝\n\n◈ Anggota: ${ANGGOTA[tx.no].nama} (no ${tx.no})\n◈ Alasan: ${arg || 'Tidak disebutkan'}\n\n➤ Silakan \`${PREFIX}qris${tx.no}\` lagi`);
                }
                const cur = db.prepare(`SELECT progres FROM anggota WHERE no = ?`).get(tx.no).progres;
                if (cur !== tx.dari) {
                    db.prepare(`UPDATE transaksi SET status = 'batal', diproses_oleh = ?, diproses_at = ? WHERE id = ?`).run(senderNum, nowStr(), tx.id);
                    return reply(`⚠️ Progres ${ANGGOTA[tx.no].nama} sudah berubah (sekarang ${cur}).\n\nTransaksi dibatalkan.\n➤ Buat \`${PREFIX}qris${tx.no}\` ulang atau catat lewat \`${PREFIX}progres\`.`);
                }
                db.transaction(() => {
                    db.prepare(`UPDATE transaksi SET status = 'lunas', diproses_oleh = ?, diproses_at = ? WHERE id = ?`).run(senderNum, nowStr(), tx.id);
                    db.prepare(`UPDATE anggota SET progres = ? WHERE no = ?`).run(tx.ke, tx.no);
                })();
                await reply(`╔═══════════════════╗\n║  ✓ PEMBAYARAN LUNAS ✓  ║\n╚═══════════════════╝\n\n◈ Anggota: *${ANGGOTA[tx.no].nama}* (no ${tx.no})\n◈ Nominal: *${formatIDR(tx.nominal)}*\n◈ Progres: 『${tx.ke}/${TOTAL_UNIT}』\n◈ Terkumpul: *${formatIDR(tx.ke * KAS)}*\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
                const belum = db.prepare(`SELECT COUNT(*) AS c FROM anggota WHERE no <= ? AND progres < ?`).get(N_ANGGOTA, TOTAL_UNIT).c;
                if (belum === 0 && !getSetting('lunas_semua')) {
                    setSetting('lunas_semua', '1');
                    await reply('╔═══════════════════╗\n║  ✦ SELAMAT! ✦  ║\n╚═══════════════════╝\n\n🎉 *KAS KELAS LUNAS SEMUA!* 🎉\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧');
                }
                return;
            }
            case 'pending': {
                const p = db.prepare(`SELECT * FROM transaksi WHERE status IN ('pending', 'menunggu_acc') AND no <= ? ORDER BY id`).all(N_ANGGOTA);
                if (!p.length) return reply('✓ Tidak ada transaksi pending');
                const list = p.map(x => {
                    const icon = x.status === 'pending' ? '◷' : '◉';
                    return `${icon} ${x.no}. ${ANGGOTA[x.no].nama}\n   ${formatIDR(x.nominal)} │ ${x.status}`;
                }).join('\n\n');
                return reply(`╔═══════════════════╗\n║  ◷ TRANSAKSI PENDING ◷  ║\n╚═══════════════════╝\n\n${list}\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
            }
            case 'progres': {
                if (n1 === null || !validNo(n2) || n1 < 0 || n1 > TOTAL_UNIT) return reply(`⚠️ Format: \`${PREFIX}progres[0-${TOTAL_UNIT}]_[no]\`\n\nContoh: \`${PREFIX}progres1_3\``);
                const ang = db.prepare(`SELECT progres FROM anggota WHERE no = ?`).get(n2);
                if (n1 === ang.progres) return reply('⚠️ Progres sudah sama, tidak ada perubahan.');
                const diff = n1 - ang.progres;
                db.transaction(() => {
                    db.prepare(`INSERT INTO transaksi (no, dari, ke, pokok, kode, nominal, metode, status, dibuat_at, diproses_oleh, diproses_at) VALUES (?, ?, ?, ?, 0, ?, ?, 'lunas', ?, ?, ?)`)
                        .run(n2, ang.progres, n1, Math.abs(diff) * KAS, Math.abs(diff) * KAS, diff > 0 ? 'tunai' : 'koreksi', nowStr(), senderNum, nowStr());
                    db.prepare(`UPDATE anggota SET progres = ? WHERE no = ?`).run(n1, n2);
                    db.prepare(`UPDATE transaksi SET status = 'batal' WHERE no = ? AND status IN ('pending', 'menunggu_acc') AND ke <= ?`).run(n2, n1);
                })();
                const icon = diff > 0 ? '✓' : '◌';
                return reply(`${icon} Progres diupdate!\n\n◈ Anggota: ${ANGGOTA[n2].nama}\n◈ Progres: ${n1}/${TOTAL_UNIT}\n◈ Metode: ${diff > 0 ? 'tunai' : 'koreksi'}\n◈ Nominal: ${formatIDR(Math.abs(diff) * KAS)}`);
            }
            case 'libur': {
                const parts = (arg || '').trim().split(/\s+/).filter(Boolean);
                const batal = parts[0]?.toLowerCase() === 'batal';
                const tgl = (batal ? parts[1] : parts[0]) || getWIB().format('YYYY-MM-DD');
                if (!moment(tgl, 'YYYY-MM-DD', true).isValid()) return reply('⚠️ Format tanggal: YYYY-MM-DD');
                if (batal) {
                    db.prepare(`DELETE FROM libur WHERE tanggal = ?`).run(tgl);
                    return reply(`✓ Libur ${tgl} dibatalkan`);
                }
                db.prepare(`INSERT OR IGNORE INTO libur (tanggal, oleh, dibuat_at) VALUES (?, ?, ?)`).run(tgl, senderNum, nowStr());
                const jt = getUnitJatuhTempo();
                const tg = db.prepare(`SELECT * FROM anggota WHERE no <= ?`).all(N_ANGGOTA).filter(x => x.progres < jt);
                let t = `╔═══════════════════╗\n║  ✦ HARI LIBUR ✦  ║\n╚═══════════════════╝\n\n✓ Tanggal: ${tgl}\n✓ Kas hari itu dikosongkan`;
                if (tg.length) t += `\n\n━━ Yang Masih Punya Tanggungan ━━\n\n` + tg.map(x => { const h = hitungNominal(x.progres, jt - x.progres); return `◆ @${ANGGOTA[x.no].nomor} ${ANGGOTA[x.no].nama}\n   ${formatIDR(h.nominal)}`; }).join('\n');
                t += `\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`;
                return reply(t, { mentions: tg.map(x => ANGGOTA[x.no].nomor + '@s.whatsapp.net') });
            }
            case 'grupadd': {
                const gJid = arg || (isGroup ? chat : null);
                if (!gJid) return reply('⚠️ Ketik `' + PREFIX + 'grupadd` di dalam grup\natau `' + PREFIX + 'grupadd[id]`');
                db.prepare(`INSERT OR IGNORE INTO grup (jid, ditambah_oleh, ditambuh_at) VALUES (?, ?, ?)`).run(gJid, senderNum, nowStr());
                return reply(`✓ Grup berhasil terdaftar!\n\n◈ ID: ${gJid}`);
            }
            case 'grupdel': {
                if (!isGroup) return reply('⚠️ Ketik di dalam grup yang mau dihapus');
                db.prepare(`DELETE FROM grup WHERE jid = ?`).run(chat);
                return reply('✓ Grup dihapus dari daftar');
            }
            case 'grup': {
                const g = db.prepare(`SELECT jid FROM grup`).all();
                if (!g.length) return reply('⚠️ Belum ada grup terdaftar');
                return reply(`╔═══════════════════╗\n║  ✦ GRUP TERDAFTAR ✦  ║\n╚═══════════════════╝\n\n` + g.map((x, i) => `${i + 1}. ${x.jid}`).join('\n') + `\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`);
            }
            case 'idgrup':
                return reply(isGroup ? `╔═══════════════════╗\n║  ✦ ID GRUP ✦  ║\n╚═══════════════════╝\n\n${chat}\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧` : '⚠️ Perintah ini dipakai di dalam grup');
            case 'backup': {
                const f = `kas-backup-${getWIB().format('YYYYMMDD-HHmm')}.db`;
                await db.backup(f);
                try {
                    const tujuan = (senderNum && ADMINS.includes(senderNum) ? senderNum : ADMINS[0]) + '@s.whatsapp.net';
                    await sock.sendMessage(tujuan, { document: { url: f }, fileName: f, mimetype: 'application/x-sqlite3' });
                } finally { unlinkSync(f); }
                return isGroup ? reply('✓ Backup dikirim ke chat pribadi admin\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧') : undefined;
            }
            case 'as':
            case 'sa':
            case 'stiker':
            case 's':
            case 'brat':
                return handleStickerCommand(sock, m, cmd, arg, senderNum);
        }
    } catch (e) {
        console.error(e);
        await reply('⚠️ Terjadi kesalahan, coba lagi dalam beberapa saat.').catch(() => {});
    }
}

// ============================== PENGINGAT ==============================
async function sendReminder(sock) {
    if (getSetting('lunas_semua')) return;
    const today = getWIB().format('YYYY-MM-DD');
    if (getSetting('last_reminder') === today) return;
    const jt = getUnitJatuhTempo();
    const tagih = db.prepare(`SELECT * FROM anggota WHERE no <= ? ORDER BY no`).all(N_ANGGOTA).filter(a => a.progres < jt);
    const grups = db.prepare(`SELECT jid FROM grup`).all();
    if (!tagih.length || !grups.length) return;
    const mens = [];
    let msg = `╔═══════════════════╗\n║  🔔 PENGINGAT KAS 🔔  ║\n╚═══════════════════╝\n\n📅 ${getWIB().locale('id').format('dddd, D MMM YYYY')}\n\n◈ Target: ${formatIDR(TARGET)}/orang\n◈ Kas: ${formatIDR(KAS)}/hari\n\n━━ Daftar Tagihan ━━\n\n`;
    for (const a of tagih) {
        const u = jt - a.progres;
        const { nominal } = hitungNominal(a.progres, u);
        msg += `◆ @${ANGGOTA[a.no].nomor} ${ANGGOTA[a.no].nama}\n   Tagihan: *${formatIDR(nominal)}*${u > 1 ? `\n   ⚠️ Nunggak ${u - 1} hari` : ''}\n\n`;
        mens.push(ANGGOTA[a.no].nomor + '@s.whatsapp.net');
    }
    msg += `━━ Cara Bayar ━━\n\n1️⃣ Ketik \`${PREFIX}qris[no_urut]\`\n2️⃣ Bayar sesuai nominal\n3️⃣ Kirim bukti: \`${PREFIX}cek[no_urut]\`\n\n━━━━━━━━━━━━━━━━\n✧ Bot by VaaaStore ✧`;
    setSetting('last_reminder', today);
    for (const g of grups) await sock.sendMessage(g.jid, { text: msg, mentions: mens }).catch(e => console.error('Gagal kirim pengingat', e.message));
}

// ============================== SELF-TEST ==============================
if (SELFTEST) {
    const assert = (cond, msg) => { if (!cond) { console.error('❌ GAGAL: ' + msg); process.exit(1); } else console.log('  ✓ ' + msg); };
    console.log('🧪 Self-test...');
    // QRIS
    assert(validateQRIS(QRIS_STRING), 'QRIS statis valid (CRC)');
    const dyn = buatStringQrisDinamis(QRIS_STRING, 20002);
    assert(validateQRIS(dyn), 'QRIS dinamis lolos CRC');
    assert(dyn.includes('010212') && dyn.includes('540520002' + '5802ID'), 'QRIS dinamis: tag 01=12 dan tag 54 tepat sebelum 5802ID');
    assert(dyn.includes('0118936009153543210000'), 'QRIS dinamis: data merchant tidak rusak');
    assert(buatStringQrisDinamis(dyn, 10001).includes('540510001'), 'QRIS dinamis dari string dinamis mengganti tag 54 lama');
    // Kode unik
    assert(hitungNominal(0, 1).nominal === 10001 && hitungNominal(0, 2).nominal === 20002 && hitungNominal(5, 1).nominal === 10006 && hitungNominal(0, 3).nominal === 30003, 'Kode unik 10001/20002/10006/30003');
    assert(formatIDR(10001) === 'Rp10.001', 'Format rupiah');

    // Simulasi WhatsApp
    const outbox = [];
    const sock = { sendMessage: async (jid, content) => { outbox.push({ jid, content }); return { key: { id: 'NOTIF' + outbox.length } }; } };
    const G = '120363000000000001@g.us';
    let seq = 0;
    const kirim = async (from, text, opt = {}) => {
        outbox.length = 0;
        const key = { remoteJid: opt.chat || G, id: 'M' + (++seq), fromMe: !!opt.fromMe };
        if ((opt.chat || G).endsWith('@g.us')) key.participant = from;
        if (opt.alt) key.participantAlt = opt.alt;
        const message = opt.image ? { imageMessage: { caption: text } } : { conversation: text };
        if (opt.quotedId) { delete message.conversation; message.extendedTextMessage = { text, contextInfo: { stanzaId: opt.quotedId } }; }
        await handleCommand(sock, { key, message }, text);
        return outbox.map(o => o.content.text || o.content.caption || '[media]').join('\n');
    };
    const ADM = '6281000000001@s.whatsapp.net', USR = '6281111111111@s.whatsapp.net', USR2 = '6282222222222@s.whatsapp.net', USR3 = '6283333333333@s.whatsapp.net';
    const prog = (n) => db.prepare(`SELECT progres FROM anggota WHERE no = ?`).get(n).progres;

    assert((await kirim(USR, '.menu')) === '', 'Grup belum terdaftar: bot diam');
    assert((await kirim(USR, '.grupadd')) === '', 'Non-admin .grupadd diabaikan');
    assert((await kirim(ADM, '.grupadd')).includes('terdaftar'), 'Admin .grupadd di dalam grup berhasil');
    assert((await kirim(USR, '.menu')).includes('.qris'), '.menu tampil');
    assert(!(await kirim(USR, '.menu')).includes('ADMIN'), '.menu anggota tidak memuat bagian ADMIN');
    assert((await kirim(USR, '.member')).includes('1. Budi 『0/25』'), '.member');
    assert((await kirim(USR, '.kas 1')).includes('Progres: 『0/25』') && (await kirim(USR, '.kas1')).includes('Tagihan: *1 unit*'), '.kas dengan/tanpa spasi + tagihan hari ini');
    assert((await kirim(USR, '.kas99')).includes('tidak valid'), '.kas nomor di luar rentang');

    // Alur qris -> cek -> acc
    let r = await kirim(USR, '.qris1');
    assert(r.includes('Rp10.001'), '.qris1 menghasilkan Rp10.001');
    assert(outbox[0].content.image?.length > 1000, '.qris1 mengirim gambar QR');
    assert((await kirim(USR, '.cek1')).includes('screenshot'), '.cek tanpa gambar ditolak');
    r = await kirim(USR, '.cek1', { image: true });
    assert(r.includes('VERIFIKASI BUKTI') && outbox[0].content.mentions.length === 2, '.cek dengan gambar menandai admin');
    assert((await kirim(USR, '.cek1', { image: true })).includes('Menunggu verifikasi'), '.cek ganda ditolak');
    assert((await kirim(USR, '.acc1')).includes('khusus admin'), 'Non-admin .acc ditolak');
    assert(prog(1) === 0, 'Progres belum berubah sebelum ACC');
    assert((await kirim(ADM, '.acc')).includes('Rp10.001'), 'Admin .acc (satu-satunya pending) berhasil');
    assert(prog(1) === 1, 'Progres anggota 1 jadi 1');

    // Bayar di muka + noacc + reply-based acc
    assert((await kirim(USR2, '.qris 2_3')).includes('Rp30.003'), '.qris 2_3 = Rp30.003');
    await kirim(USR2, '.cek2', { image: true });
    assert((await kirim(ADM, '.noacc2 foto buram')).includes('foto buram') && prog(2) === 0, '.noacc menolak + alasan');
    await kirim(USR2, '.qris2');
    await kirim(USR2, '.cek2', { image: true });
    const notifId = db.prepare(`SELECT catatan FROM transaksi WHERE no = 2 AND status = 'menunggu_acc'`).get().catatan.replace('notif:', '');
    await kirim(USR3, '.qris3');
    await kirim(USR3, '.cek3', { image: true });
    assert((await kirim(ADM, '.acc')).includes('Ada 2 bukti'), '.acc ambigu meminta nomor');
    assert((await kirim(ADM, '.acc', { quotedId: notifId })).includes('Sari'), '.acc via reply ke notifikasi bot');
    assert(prog(2) === 1 && prog(3) === 0, 'Hanya anggota 2 yang ter-ACC');

    // Progres tunai / koreksi
    assert((await kirim(ADM, '.progres5_3')).includes('tunai') && prog(3) === 5, '.progres5_3 tunai');
    assert(db.prepare(`SELECT status FROM transaksi WHERE no = 3 AND metode = 'qris'`).get().status === 'batal', '.progres membatalkan QRIS pending anggota itu');
    assert((await kirim(ADM, '.progres2_3')).includes('koreksi') && prog(3) === 2, '.progres2_3 koreksi turun');
    assert((await kirim(ADM, '.progres99_3')).includes('Format'), '.progres di luar rentang ditolak');
    assert((await kirim(USR, '.riwayat3')).includes('tunai'), '.riwayat');
    assert((await kirim(USR, '.totalkas')).includes('Rp40.000'), '.totalkas = (1+1+2) x 10.000');

    // Libur + LID + fromMe
    const jtSebelum = getUnitJatuhTempo();
    const rl = await kirim('1234567890@lid', '.libur', { alt: ADM });
    assert(rl.includes('HARI LIBUR') && getUnitJatuhTempo() === jtSebelum - 1, 'Admin bertipe @lid (via participantAlt) bisa .libur & tagihan berkurang');
    assert((await kirim(ADM, '.libur batal')).includes('dibatalkan') && getUnitJatuhTempo() === jtSebelum, '.libur batal');
    assert((await kirim('x', '.libur', { fromMe: true })).includes('HARI LIBUR'), 'Perintah dari akun bot sendiri (fromMe) dianggap admin');
    await kirim(ADM, '.libur batal');
    assert((await kirim(ADM, '.libur 2026-13-45')).includes('Format tanggal'), '.libur tanggal tidak valid');
    assert((await kirim(ADM, `.grupadd120363111111111111@g.us`)).includes('120363111111111111@g.us'), '.grupadd[id] tanpa spasi');
    assert((await kirim(ADM, '.idgrup')).includes(G), '.idgrup');

    // Validasi pemilik
    assert((await kirim(USR, '.qris2')).includes('hanya untuk pemilik'), '.qris anggota lain ditolak untuk non-pemilik');
    assert((await kirim(USR, '.cek2', { image: true })).includes('hanya untuk pemilik'), '.cek anggota lain ditolak untuk non-pemilik');
    assert(db.prepare(`SELECT COUNT(*) AS c FROM transaksi WHERE no = 2 AND status = 'pending'`).get().c === 0, 'Penolakan pemilik tidak membuat transaksi');
    assert((await kirim('1234567890@lid', '.qris1', { alt: USR })).includes('Rp'), 'Pemilik bertipe @lid (via participantAlt) boleh .qris');
    assert((await kirim(ADM, '.qris2')).includes('Rp'), 'Admin boleh .qris untuk anggota lain');
    db.prepare(`UPDATE transaksi SET status = 'batal' WHERE status = 'pending'`).run();

    // Rate limit
    RATE_LIMIT = 30;
    assert((await kirim(USR, '.totalkas')).includes('TOTAL KAS'), 'Rate limit: pemakaian pertama lolos');
    assert((await kirim(USR, '.totalkas')).includes('Tunggu'), 'Rate limit: pemakaian kedua diberi peringatan');
    assert((await kirim(USR, '.totalkas')) === '', 'Rate limit: pemakaian ketiga diabaikan tanpa spam balasan');
    assert((await kirim(USR, '.member')).includes('DAFTAR ANGGOTA'), 'Rate limit: per perintah (perintah lain tidak terblokir)');
    assert((await kirim(USR2, '.totalkas')).includes('TOTAL KAS'), 'Rate limit: per anggota (anggota lain tidak terblokir)');
    assert((await kirim(ADM, '.totalkas')).includes('TOTAL KAS') && (await kirim(ADM, '.totalkas')).includes('TOTAL KAS'), 'Rate limit: admin dikecualikan');
    db.prepare(`UPDATE ratelimit SET sampai = 0`).run();
    assert((await kirim(USR, '.totalkas')).includes('TOTAL KAS'), 'Rate limit: lolos lagi setelah jeda berakhir');
    RATE_LIMIT = 0;

    // Baris anggota sisa di DB di luar JUMLAH_ANGGOTA
    db.prepare(`INSERT OR IGNORE INTO anggota (no, progres) VALUES (13, 7)`).run();
    assert(!(await kirim(USR, '.member')).includes('13.') && (await kirim(USR, '.totalkas')).includes('Rp40.000'), 'Baris anggota sisa di DB tidak bikin crash / tidak ikut dihitung');
    db.prepare(`DELETE FROM anggota WHERE no = 13`).run();

    // Stiker
    await kirim(USR, '.brat_halo & dunia <3 "ok"');
    assert(outbox.some(o => o.content.sticker), '.brat_teks (dengan & < " ) menghasilkan stiker');
    await kirim(USR, '.brat satu dua tiga empat lima enam tujuh delapan sembilan sepuluh sebelas duabelas tigabelas empatbelas');
    assert(outbox.some(o => o.content.sticker), '.brat teks panjang di-wrap, tetap jadi stiker');
    await kirim(USR, '.brat');
    assert(outbox.some(o => (o.content.text || '').includes('Cara pakai')) && !outbox.some(o => o.content.sticker), '.brat tanpa teks menampilkan cara pakai');
    assert(findMedia({ message: { extendedTextMessage: { text: '.stiker', contextInfo: { quotedMessage: { imageMessage: { mimetype: 'image/jpeg' } } } } } }, ['imageMessage'])?.type === 'image', 'findMedia menemukan gambar yang di-reply');
    assert(findMedia({ message: { imageMessage: { caption: '.stiker' } } }, ['imageMessage'])?.type === 'image', 'findMedia menemukan gambar langsung');
    assert(findMedia({ message: { extendedTextMessage: { text: '.as', contextInfo: { quotedMessage: { audioMessage: {} } } } } }, ['audioMessage'])?.type === 'audio', 'findMedia menemukan audio yang di-reply');
    assert(findMedia({ message: { conversation: '.stiker' } }, ['imageMessage']) === null, 'findMedia mengembalikan null bila tidak ada media');

    // Pengingat
    await kirim(ADM, '.progres0_1');
    outbox.length = 0;
    await sendReminder(sock);
    const rem = outbox.find(o => o.jid === G);
    assert(rem && rem.content.text.includes('@6281111111111 Budi') && rem.content.text.includes('Rp10.001'), 'Pengingat memuat tag anggota + nominal berkode unik');
    assert(rem.content.mentions.length === 1 && !rem.content.text.includes('Sari'), 'Pengingat hanya men-tag yang punya tagihan');
    outbox.length = 0;
    await sendReminder(sock);
    assert(outbox.length === 0, 'Pengingat tidak terkirim dua kali di hari yang sama');
    console.log('✅ All tests passed');
    process.exit(0);
}

// ============================== KONEKSI ==============================
let sockRef = null;
let reconnectTimer = null;

if (!validateQRIS(QRIS_STRING)) console.warn('⚠️ WARNING: QRIS_STRING tidak valid (CRC salah / format salah). QRIS yang dibuat tidak akan bisa dibayar.');

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth');
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
        version, logger,
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        getMessage: async () => undefined
    });
    sockRef = sock;

    let pairingRequested = false;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (u) => {
        const { connection, lastDisconnect, qr } = u;
        if (qr && !state.creds.registered && !pairingRequested) {
            pairingRequested = true;
            try {
                const code = await sock.requestPairingCode(normNomor(BOT_NUMBER), PAIRING_CODE);
                console.log(`\n🔗 Kode pairing: ${code}`);
                console.log(`📱 Di HP nomor ${BOT_NUMBER}: WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon > masukkan kode di atas\n`);
            } catch (e) {
                pairingRequested = false;
                console.error('Gagal meminta kode pairing:', e.message);
            }
        }
        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            console.log('Koneksi terputus, kode:', code);
            if (code === DisconnectReason.loggedOut) {
                console.error('\n❌ Sesi berakhir. Hapus folder auth/ lalu jalankan ulang bot.\n');
                process.exit(1);
            }
            clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => startBot().catch(e => console.error(e)), 3000);
        } else if (connection === 'open') {
            console.log('✅ Bot tersambung!');
            sendReminder(sock).catch(e => console.error(e));
        } else if (connection === 'connecting') console.log('⏳ Menyambung...');
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const m of messages) {
            try {
                if (!m.message || !m.key.remoteJid || m.key.remoteJid === 'status@broadcast') continue;
                if (Number(m.messageTimestamp) < Math.floor(Date.now() / 1000) - 120) continue;
                const c = normalizeMessageContent(m.message);
                const text = (c?.conversation || c?.extendedTextMessage?.text || c?.imageMessage?.caption || c?.videoMessage?.caption || '').trim();
                if (text.startsWith(PREFIX)) await handleCommand(sock, m, text);
            } catch (e) { console.error('Error memproses pesan:', e); }
        }
    });
}

// Penjadwalan dibuat SEKALI (bukan di dalam startBot) agar tidak dobel saat reconnect.
cron.schedule(REMINDER_CRON || '1 0 * * *', () => { if (sockRef) sendReminder(sockRef).catch(e => console.error(e)); }, { timezone: TZ });
if (BACKUP_OTOMATIS === 'true') {
    cron.schedule('59 23 * * *', async () => {
        const f = `kas-backup-${getWIB().format('YYYYMMDD')}.db`;
        try {
            await db.backup(f);
            await sockRef?.sendMessage(ADMINS[0] + '@s.whatsapp.net', { document: { url: f }, fileName: f, mimetype: 'application/x-sqlite3' });
        } catch (e) { console.error('Backup otomatis gagal:', e.message); } finally { try { unlinkSync(f); } catch { /* sudah tidak ada */ } }
    }, { timezone: TZ });
}

// Cleanup auth folder: hapus file lama yang tidak diperlukan (jalankan setiap 6 jam)
cron.schedule('0 */6 * * *', async () => {
    try {
        const { readdirSync, statSync, unlinkSync: delFile } = await import('node:fs');
        const authPath = 'auth';
        const files = readdirSync(authPath).filter(f => f.startsWith('app-state-sync-'));
        if (files.length <= 20) return; // simpan 20 file terakhir
        const sorted = files.map(f => ({ name: f, time: statSync(`${authPath}/${f}`).mtimeMs })).sort((a, b) => b.time - a.time);
        const toDelete = sorted.slice(20); // hapus selain 20 terbaru
        toDelete.forEach(f => { try { delFile(`${authPath}/${f.name}`); } catch {} });
        if (toDelete.length > 0) console.log(`✓ Cleanup auth: ${toDelete.length} file lama dihapus`);
    } catch (e) { console.error('Cleanup auth error:', e.message); }
}, { timezone: TZ });

setInterval(() => { expireTx(); db.prepare(`DELETE FROM ratelimit WHERE sampai < ?`).run(Date.now()); }, 10 * 60 * 1000);

startBot().catch(e => { console.error(e); process.exit(1); });