// ASUMSI:
// 1. Nomor WhatsApp anggota di .env harus sudah dalam format internasional (62xxx) tanpa tanda +.
// 2. Jika QRIS_STRING tidak valid saat start, bot akan memberikan peringatan tapi tetap jalan.
// 3. Node.js yang digunakan mendukung native ESM.
// 4. Libur hanya berlaku per hari kalender.

import 'dotenv/config';
import { unlinkSync } from 'node:fs';
import pino from 'pino';
import moment from 'moment-timezone';
import cron from 'node-cron';
import QRCode from 'qrcode';
import Database from 'better-sqlite3';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, jidNormalizedUser, Browsers } from '@whiskeysockets/baileys';

const { BOT_NUMBER, PAIRING_CODE, ADMIN, PREFIX = '.', TZ = 'Asia/Jakarta', JUMLAH_ANGGOTA, TARGET_PER_ORANG, KAS_PER_HARI, START_DATE, HARI_KAS, QRIS_EXPIRE_JAM = 24, QRIS_STRING, REMINDER_CRON, BACKUP_OTOMATIS } = process.env;

const logger = pino({ level: 'warn' });
const ADMINS = ADMIN?.split(',').map(n => n.trim()) || [];
const HARI_KAS_ARR = HARI_KAS?.split(',').map(Number) || [1, 2, 3, 4, 5];
const TOTAL_UNIT = Math.floor(Number(TARGET_PER_ORANG) / Number(KAS_PER_HARI));

if (!BOT_NUMBER || !PAIRING_CODE || !ADMIN || !JUMLAH_ANGGOTA || !TARGET_PER_ORANG || !KAS_PER_HARI || !START_DATE || !QRIS_STRING) {
    console.error('❌ Konfigurasi .env tidak lengkap!');
    process.exit(1);
}
if (Number(TARGET_PER_ORANG) % Number(KAS_PER_HARI) !== 0) {
    console.error('❌ TARGET_PER_ORANG harus habis dibagi KAS_PER_HARI');
    process.exit(1);
}

const ANGGOTA = [];
for (let i = 1; i <= Number(JUMLAH_ANGGOTA); i++) {
    const val = process.env[`ANGGOTA_${i}`];
    if (!val) { console.error(`❌ ANGGOTA_${i} tidak ditemukan`); process.exit(1); }
    const [nama, nomor] = val.split('|');
    ANGGOTA[i] = { no: i, nama, nomor: nomor.replace(/\D/g, '').replace(/^0/, '62') };
}

const db = new Database(process.argv.includes('--selftest') ? ':memory:' : 'kas.db');
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE IF NOT EXISTS anggota (no INTEGER PRIMARY KEY, progres INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS transaksi (id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, dari INTEGER NOT NULL, ke INTEGER NOT NULL, pokok INTEGER NOT NULL, kode INTEGER NOT NULL, nominal INTEGER NOT NULL, metode TEXT NOT NULL, status TEXT NOT NULL, dibuat_at TEXT NOT NULL, expire_at TEXT, bukti_key TEXT, bukti_oleh TEXT, diproses_oleh TEXT, diproses_at TEXT, catatan TEXT);
CREATE TABLE IF NOT EXISTS libur (tanggal TEXT PRIMARY KEY, oleh TEXT, dibuat_at TEXT);
CREATE TABLE IF NOT EXISTS grup (jid TEXT PRIMARY KEY, ditambah_oleh TEXT, ditambuh_at TEXT);
CREATE TABLE IF NOT EXISTS pengaturan (kunci TEXT PRIMARY KEY, nilai TEXT);`);

for (let i = 1; i <= Number(JUMLAH_ANGGOTA); i++) db.prepare('INSERT OR IGNORE INTO anggota (no, progres) VALUES (?, 0)').run(i);

const formatIDR = (n) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(n);
const getWIB = (d = new Date()) => moment(d).tz(TZ);
const getProgressBar = (p, total) => {
    const pct = Math.min(100, Math.floor((p / total) * 100));
    const fill = Math.floor(pct / 10);
    const bar = '█'.repeat(fill) + '░'.repeat(10 - fill);
    return `[${bar}] ${pct}%`;
};

function getCRC16(data) {
    let crc = 0xFFFF;
    for (let i = 0; i < data.length; i++) {
        crc ^= data.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) {
            if (crc & 0x8000) crc = (crc << 1) ^ 0x1021;
            else crc <<= 1;
        }
    }
    return (crc & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

function validateQRIS(str) {
    if (!str.startsWith('000201')) return false;
    return getCRC16(str.slice(0, -4)) === str.slice(-4);
}

if (!validateQRIS(QRIS_STRING)) console.warn('⚠️ WARNING: QRIS_STRING tidak valid');

function getUnitJatuhTempo() {
    const start = moment.tz(START_DATE, TZ).startOf('day');
    const now = getWIB().startOf('day');
    if (now.isBefore(start)) return 0;
    const liburSet = new Set(db.prepare('SELECT tanggal FROM libur').all().map(r => r.tanggal));
    let count = 0, curr = start.clone();
    while (curr.isSameOrBefore(now)) {
        if (HARI_KAS_ARR.includes(curr.day()) && !liburSet.has(curr.format('YYYY-MM-DD'))) count++;
        curr.add(1, 'day');
    }
    return Math.min(TOTAL_UNIT, count);
}

async function buatQrisDinamis(nominal) {
    let qris = QRIS_STRING.slice(0, -4).replace('010211', '010212');
    const tag54 = `54${String(nominal).length.toString().padStart(2, '0')}${nominal}`;
    const idx = qris.indexOf('5802ID');
    qris = qris.includes('54') ? qris.replace(/54\d{2}\d+/, tag54) : qris.slice(0, idx) + tag54 + qris.slice(idx);
    qris += '6304' + getCRC16(qris + '6304');
    return await QRCode.toBuffer(qris, { margin: 2, scale: 10 });
}

async function handleCommand(sock, m, text, sender, isGroup, groupJid) {
    const isAdmin = ADMINS.includes(sender) || m.key.fromMe;
    const lowerText = text.toLowerCase();
    const isRegistered = db.prepare('SELECT 1 FROM grup WHERE jid = ?').get(groupJid);
    if (isGroup && !isRegistered && !lowerText.startsWith(PREFIX + 'grupadd') && !lowerText.startsWith(PREFIX + 'idgrup')) return;
    if (!isGroup && !isAdmin) return;
    if (!global.cooldowns) global.cooldowns = new Map();
    if ((global.cooldowns.get(sender) || 0) > Date.now()) return;
    global.cooldowns.set(sender, Date.now() + 2000);

    const reply = async (txt, quoted = m) => sock.sendMessage(m.key.remoteJid, { text: txt }, { quoted });
    const match = text.slice(PREFIX.length).match(/^([a-zA-Z]+)(\d+)?(?:_(\d+))?(?:\s+(.+))?$/i);
    if (!match) return;
    const [_, cmd, num1, num2, arg] = match.map(v => v?.trim());
    const n1 = num1 ? parseInt(num1) : null, n2 = num2 ? parseInt(num2) : null;

    try {
        switch (cmd.toLowerCase()) {
            case 'menu':
                let menu = `*KAS BOT MENU*\n\n.member\n.totalkas\n.kas[no]\n.riwayat[no]\n.qris[no]_[jumlah]\n.cek[no]`;
                if (isAdmin) menu += `\n\n*ADMIN*\n.acc[no]\n.noacc[no]\n.pending\n.progres[ke]_[no]\n.libur [tgl]\n.grupadd\n.grupdel\n.idgrup\n.backup`;
                await reply(menu);
                break;
            case 'member':
                const members = db.prepare('SELECT * FROM anggota ORDER BY no ASC').all();
                const mList = members.map(m => `${m.no}. ${ANGGOTA[m.no].nama} (${m.progres}/${TOTAL_UNIT})${m.progres >= TOTAL_UNIT ? ' ✅' : ''}`).join('\n');
                await reply(`*DAFTAR ANGGOTA*\n\n${mList}`);
                break;
            case 'totalkas':
                const res = db.prepare('SELECT SUM(progres) as tp FROM anggota').get();
                const totalPokok = res.tp * Number(KAS_PER_HARI);
                const totalTarget = Number(JUMLAH_ANGGOTA) * Number(TARGET_PER_ORANG);
                const lunasCount = db.prepare('SELECT COUNT(*) as cnt FROM anggota WHERE progres >= ?').get(TOTAL_UNIT).cnt;
                await reply(`*TOTAL KAS*\n\nTerkumpul: ${formatIDR(totalPokok)}\nTarget: ${formatIDR(totalTarget)}\nProgres: ${getProgressBar(totalPokok, totalTarget)}\nLunas: ${lunasCount}/${JUMLAH_ANGGOTA}`);
                break;
            case 'kas':
                if (!n1 || n1 < 1 || n1 > Number(JUMLAH_ANGGOTA)) return reply(`Nomor 1-${JUMLAH_ANGGOTA}`);
                const row = db.prepare('SELECT * FROM anggota WHERE no = ?').get(n1);
                const jt = getUnitJatuhTempo();
                const tag = Math.max(0, jt - row.progres);
                await reply(`*DATA KAS: ${ANGGOTA[n1].nama}*\n\nProgres: ${row.progres}/${TOTAL_UNIT}\nTerkumpul: ${formatIDR(row.progres * Number(KAS_PER_HARI))}\nTagihan: ${tag} unit (${formatIDR(tag * Number(KAS_PER_HARI))})\n${getProgressBar(row.progres, TOTAL_UNIT)}`);
                break;
            case 'riwayat':
                if (!n1 || n1 < 1 || n1 > Number(JUMLAH_ANGGOTA)) return reply(`Nomor 1-${JUMLAH_ANGGOTA}`);
                const logs = db.prepare('SELECT * FROM transaksi WHERE no = ? ORDER BY id DESC LIMIT 10').all(n1);
                if (!logs.length) return reply('Belum ada riwayat.');
                const logText = logs.map(l => `${l.dibuat_at.slice(0, 10)} | ${formatIDR(l.nominal)} | ${l.metode} | ${l.status}`).join('\n');
                await reply(`*RIWAYAT: ${ANGGOTA[n1].nama}*\n\n${logText}`);
                break;


            case 'qris':
                if (!n1 || n1 < 1 || n1 > Number(JUMLAH_ANGGOTA)) return reply('Nomor tidak valid');
                const a = db.prepare('SELECT * FROM anggota WHERE no = ?').get(n1);
                if (a.progres >= TOTAL_UNIT) return reply('Sudah lunas 🎉');
                let uPay = n2 || Math.max(1, getUnitJatuhTempo() - a.progres);
                if (a.progres + uPay > TOTAL_UNIT) uPay = TOTAL_UNIT - a.progres;
                const ke = a.progres + uPay;
                const nom = uPay * Number(KAS_PER_HARI) + ke;
                db.transaction(() => {
                    db.prepare('UPDATE transaksi SET status = "batal" WHERE no = ? AND status IN ("pending", "menunggu_acc")').run(n1);
                    db.prepare('INSERT INTO transaksi (no, dari, ke, pokok, kode, nominal, metode, status, dibuat_at, expire_at) VALUES (?, ?, ?, ?, ?, ?, "qris", "pending", ?, ?)')
                        .run(n1, a.progres, ke, uPay * Number(KAS_PER_HARI), ke, nom, getWIB().format('YYYY-MM-DD HH:mm:ss'), getWIB().add(Number(QRIS_EXPIRE_JAM), 'h').format('YYYY-MM-DD HH:mm:ss'));
                })();
                const qImg = await buatQrisDinamis(nom);
                await sock.sendMessage(m.key.remoteJid, {
                    image: qImg,
                    caption: `*BAYAR KAS: ${ANGGOTA[n1].nama}*\nNominal: *${formatIDR(nom)}*\nKas Ke: ${a.progres + 1}${uPay > 1 ? '-' + ke : ''}\n\nBayar *persis*, lalu kirim bukti dengan caption \`.cek${n1}\``
                }, { quoted: m });
                break;
            case 'cek':
                if (!n1 || n1 < 1 || n1 > Number(JUMLAH_ANGGOTA)) return reply('Nomor tidak valid');
                const tx = db.prepare('SELECT * FROM transaksi WHERE no = ? AND status IN ("pending", "menunggu_acc")').get(n1);
                if (!tx) return reply('Gak ada QRIS aktif.');
                if (tx.status === 'menunggu_acc') return reply('Sabar, lagi dicek admin.');
                const img = m.message?.imageMessage || m.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage;
                if (!img) return reply('Mana fotonya?');
                db.prepare('UPDATE transaksi SET status = "menunggu_acc", bukti_key = ?, bukti_oleh = ? WHERE id = ?').run(JSON.stringify(m.key), sender, tx.id);
                const adminMentions = ADMINS.map(n => n + '@s.whatsapp.net');
                await sock.sendMessage(m.key.remoteJid, {
                    text: `📢 *CEK BUKTI: ${ANGGOTA[n1].nama}* (${formatIDR(tx.nominal)})\nAdmin ${ADMINS.map(n => '@' + n).join(' ')}, balas \`.acc\` atau \`.noacc\``,
                    mentions: adminMentions
                }, { quoted: m });
                break;
            case 'acc':
                if (!isAdmin) return;
                let tAcc = n1 ? db.prepare('SELECT * FROM transaksi WHERE no = ? AND status = "menunggu_acc"').get(n1) : db.prepare('SELECT * FROM transaksi WHERE status = "menunggu_acc"').all()[0];
                if (!tAcc) return reply('Gak ada yang perlu di-acc.');
                const curProg = db.prepare('SELECT progres FROM anggota WHERE no = ?').get(tAcc.no).progres;
                if (curProg !== tAcc.dari) {
                    db.prepare('UPDATE transaksi SET status = "batal" WHERE id = ?').run(tAcc.id);
                    return reply('Progres berubah, batal.');
                }
                db.transaction(() => {
                    db.prepare('UPDATE transaksi SET status = "lunas", diproses_oleh = ?, diproses_at = ? WHERE id = ?').run(sender, getWIB().format('YYYY-MM-DD HH:mm:ss'), tAcc.id);
                    db.prepare('UPDATE anggota SET progres = ? WHERE no = ?').run(tAcc.ke, tAcc.no);
                })();
                await reply(`✅ Kas ${ANGGOTA[tAcc.no].nama} diterima! Progres ${tAcc.ke}/${TOTAL_UNIT}`);
                const blm = db.prepare('SELECT COUNT(*) as cnt FROM anggota WHERE progres < ?').get(TOTAL_UNIT).cnt;
                if (blm === 0 && !db.prepare('SELECT 1 FROM pengaturan WHERE kunci = "lunas_semua"').get()) {
                    await reply('🎉 *KAS KELAS LUNAS SEMUA!* 🎉');
                    db.prepare('INSERT INTO pengaturan (kunci, nilai) VALUES ("lunas_semua", "1")').run();
                }
                break;
            case 'noacc':
                if (!isAdmin) return;
                let tNo = n1 ? db.prepare('SELECT * FROM transaksi WHERE no = ? AND status = "menunggu_acc"').get(n1) : db.prepare('SELECT * FROM transaksi WHERE status = "menunggu_acc"').all()[0];
                if (!tNo) return reply('Gak ada.');
                db.prepare('UPDATE transaksi SET status = "ditolak", catatan = ? WHERE id = ?').run(arg || 'Ditolak', tNo.id);
            case 'pending':
                if (!isAdmin) return;
                const pnd = db.prepare('SELECT * FROM transaksi WHERE status IN ("pending", "menunggu_acc")').all();
                await reply(pnd.length ? pnd.map(p => `${p.no}. ${ANGGOTA[p.no].nama} (${p.status})`).join('\n') : 'Kosong.');
                break;
            case 'progres':
                if (!isAdmin || n1 === null || !n2 || n1 < 0 || n1 > TOTAL_UNIT || n2 < 1 || n2 > Number(JUMLAH_ANGGOTA)) return;
                const ang = db.prepare('SELECT progres FROM anggota WHERE no = ?').get(n2);
                db.transaction(() => {
                    const diff = n1 - ang.progres;
                    db.prepare('INSERT INTO transaksi (no, dari, ke, pokok, kode, nominal, metode, status, dibuat_at, diproses_oleh) VALUES (?, ?, ?, ?, 0, ?, ?, "lunas", ?, ?)')
                        .run(n2, ang.progres, n1, diff * Number(KAS_PER_HARI), diff * Number(KAS_PER_HARI), diff > 0 ? 'tunai' : 'koreksi', getWIB().format('YYYY-MM-DD HH:mm:ss'), sender);
                    db.prepare('UPDATE anggota SET progres = ? WHERE no = ?').run(n1, n2);
                    db.prepare('UPDATE transaksi SET status = "batal" WHERE no = ? AND status IN ("pending", "menunggu_acc") AND ke <= ?').run(n2, n1);
                })();
                await reply(`✅ Progres ${ANGGOTA[n2].nama} → ${n1}/${TOTAL_UNIT}`);
                break;
            case 'libur':
                if (!isAdmin) return;
                if (lowerText.includes('batal')) {
                    const tgl = arg?.split(' ').pop() || getWIB().format('YYYY-MM-DD');
                    db.prepare('DELETE FROM libur WHERE tanggal = ?').run(tgl);
                    return reply(`✅ Libur ${tgl} dibatalkan.`);
                }
                const tgl = arg || getWIB().format('YYYY-MM-DD');
                db.prepare('INSERT OR IGNORE INTO libur (tanggal, oleh, dibuat_at) VALUES (?, ?, ?)').run(tgl, sender, getWIB().format('YYYY-MM-DD HH:mm:ss'));
                await reply(`✅ Libur ${tgl} dicatat.`);
                break;
            case 'grupadd':
                if (!isAdmin) return;
                const gJid = arg || groupJid;
                if (!gJid) return reply('ID Grup tidak ditemukan.');
                db.prepare('INSERT OR IGNORE INTO grup (jid, ditambah_oleh, ditambuh_at) VALUES (?, ?, ?)').run(gJid, sender, getWIB().format('YYYY-MM-DD HH:mm:ss'));
                await reply(`✅ Grup ${gJid} terdaftar.`);
                break;
            case 'grupdel':
                if (!isAdmin) return;
                db.prepare('DELETE FROM grup WHERE jid = ?').run(groupJid);
                await reply('✅ Grup dihapus.');
                break;
            case 'grup':
                if (!isAdmin) return;
                const grups = db.prepare('SELECT jid FROM grup').all();
                await reply(grups.length ? grups.map(g => g.jid).join('\n') : 'Belum ada grup.');
                break;
            case 'idgrup':
                await reply(`ID Grup: ${groupJid}`);
                break;
            case 'backup':
                if (!isAdmin) return;
                const f = `kas-backup-${getWIB().format('YYYYMMDD-HHmm')}.db`;
                await db.backup(f);
                await sock.sendMessage(ADMINS[0] + '@s.whatsapp.net', { document: { url: f }, fileName: f, mimetype: 'application/x-sqlite3' });
                unlinkSync(f);
                if (isGroup) await reply('Backup dikirim ke DM admin.');
                break;
        }
    } catch (e) {
        console.error(e);
        await reply('Error.');
    }
}

async function sendReminder(sock) {
    if (db.prepare('SELECT nilai FROM pengaturan WHERE kunci = "lunas_semua"').get()) return;
    const jt = getUnitJatuhTempo();
    const tagih = db.prepare('SELECT * FROM anggota').all().filter(a => a.progres < jt);
    if (!tagih.length) return;
    const grups = db.prepare('SELECT jid FROM grup').all();
    if (!grups.length) return;
    
    const dayName = getWIB().format('dddd, D MMM YYYY');
    let msg = `🔔 *Pengingat Kas — ${dayName}*\nTarget ${formatIDR(Number(TARGET_PER_ORANG))}/orang • Kas ${formatIDR(Number(KAS_PER_HARI))}/hari\n\n`;
    const mens = [];
    tagih.forEach(a => {
        const u = jt - a.progres;
        const nom = u * Number(KAS_PER_HARI) + (a.progres + u);
        msg += `@${ANGGOTA[a.no].nomor} ${ANGGOTA[a.no].nama} — tagihan *${formatIDR(nom)}*\n`;
        mens.push(ANGGOTA[a.no].nomor + '@s.whatsapp.net');
    });
    msg += `\nBayar: ketik \`.qris[no]\`, lalu kirim bukti dengan \`.cek[no]\``;
    
    for (const g of grups) {
        await sock.sendMessage(g.jid, { text: msg, mentions: mens }).catch(e => console.error('Gagal kirim reminder', e));
    }
    db.prepare('INSERT OR REPLACE INTO pengaturan (kunci, nilai) VALUES ("last_reminder", ?)').run(getWIB().format('YYYY-MM-DD'));
}

if (process.argv.includes('--selftest')) {
    console.log('🧪 Self-test...');
    const calc = (p, u) => u * 10000 + (p + u);
    if (calc(0, 1) !== 10001 || calc(5, 1) !== 10006 || calc(0, 2) !== 20002) throw 'Logic error';
    const qr = await buatQrisDinamis(10001);
    if (!qr || qr.length === 0) throw 'QRIS error';
    console.log('✅ All tests passed');
    process.exit(0);
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth');
    const { version } = await fetchLatestBaileysVersion();
    
    const sock = makeWASocket({
        version, logger,
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        printQRInTerminal: true,
        browser: Browsers.windows('Desktop'),
        markOnlineOnConnect: true,
        getMessage: async () => ({ conversation: '' })
    });
    
    if (!state.creds.registered) {
        console.log(`\n🔗 Pilih metode login:`);
        console.log(`1. QR Code (otomatis muncul di terminal)`);
        console.log(`2. Pairing Code untuk nomor ${BOT_NUMBER}`);
        console.log(`\nGunakan QR Code jika lebih mudah (scan dari nomor admin manapun)\n`);
        
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(BOT_NUMBER);
                console.log(`\n🔗 Pairing Code: ${code}`);
                console.log(`📱 Di nomor ${BOT_NUMBER}: Settings > Linked Devices > Link with phone number`);
                console.log(`📱 Masukkan kode: ${code}\n`);
            } catch (e) {
                console.error('Info: Gunakan QR code jika pairing code tidak tersedia');
            }
        }, 3000);
    }
    
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => {
        const { connection, lastDisconnect } = u;
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('Connection closed:', lastDisconnect?.error?.output?.statusCode);
            if (shouldReconnect) {
                console.log('Reconnecting...');
                startBot();
            } else {
                console.error('\n❌ Session ended. Hapus folder auth/ dan restart bot.\n');
                process.exit(1);
            }
        } else if (connection === 'open') {
            console.log('✅ Bot connected!');
            sendReminder(sock);
        } else if (connection === 'connecting') {
            console.log('⏳ Connecting...');
        }
    });
    
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        const m = messages[0];
        if (!m.message || m.key.fromMe) return;
        
        const timestamp = m.messageTimestamp;
        if (timestamp < Math.floor(Date.now() / 1000) - 60) return;
        
        const sender = jidNormalizedUser(m.key.participant || m.key.remoteJid);
        const isGroup = m.key.remoteJid.endsWith('@g.us');
        const text = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || '';
        
        if (text.startsWith(PREFIX)) {
            await handleCommand(sock, m, text, sender, isGroup, m.key.remoteJid);
        }
    });
    
    cron.schedule(REMINDER_CRON || '1 0 * * *', () => sendReminder(sock), { timezone: TZ });
    
    if (BACKUP_OTOMATIS === 'true') {
        cron.schedule('59 23 * * *', async () => {
            const f = `kas-backup-${getWIB().format('YYYYMMDD')}.db`;
            await db.backup(f);
            await sock.sendMessage(ADMINS[0] + '@s.whatsapp.net', { document: { url: f }, fileName: f, mimetype: 'application/x-sqlite3' }).catch(() => {});
            unlinkSync(f);
        }, { timezone: TZ });
    }
    
    setInterval(() => {
        db.prepare('UPDATE transaksi SET status = "kedaluwarsa" WHERE status = "pending" AND expire_at < ?')
            .run(getWIB().format('YYYY-MM-DD HH:mm:ss'));
    }, 10 * 60 * 1000);
}

startBot();

