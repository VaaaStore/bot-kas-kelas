// ═══════════════════════════════════════════
//  FITUR: STICKER MULTI-PURPOSE
//  .as - Audio Sticker (gambar + audio → stiker bersuara 🔊)
//  .sa - Video → Stiker Bersuara
//  .stiker - Gambar/Video → Stiker biasa
//  .brat_[teks] - Teks → Stiker (style brat)
// ═══════════════════════════════════════════
import { proto, prepareWAMessageMedia, downloadContentFromMessage, normalizeMessageContent } from '@whiskeysockets/baileys';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import webpmux from 'node-webpmux';

const execFileAsync = promisify(execFile);

// Sesi audio per user
export const audioSession = new Map();

const STICKER_CONFIG = {
    pack: 'VaaaStore',
    author: 'Bot Kas Kelas',
    maxAudioDuration: 25,
};

// Lokasi FFmpeg: FFMPEG_PATH / FFPROBE_PATH di .env > lokasi winget (jika ada) > PATH sistem
const WINGET_BIN = 'C:\\Users\\acer\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.1-full_build\\bin\\';
const pilihBin = (envVal, nama) => {
    if (envVal) return envVal;
    if (process.platform === 'win32' && existsSync(WINGET_BIN + nama + '.exe')) return WINGET_BIN + nama + '.exe';
    return nama;
};
const FFMPEG_PATH = pilihBin(process.env.FFMPEG_PATH, 'ffmpeg');
const FFPROBE_PATH = pilihBin(process.env.FFPROBE_PATH, 'ffprobe');

const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // batas unduhan media (15 MB)
const SESSION_TTL = 5 * 60 * 1000;

// ponytail: tanpa validation mendalam, upgrade: tambah rate limit per user

async function addExif(webpBuf) {
    try {
        const img = new webpmux.Image();
        await img.load(webpBuf);
        const json = {
            'sticker-pack-id': randomBytes(32).toString('hex'),
            'sticker-pack-name': STICKER_CONFIG.pack,
            'sticker-pack-publisher': STICKER_CONFIG.author,
            emojis: [''],
        };
        const exifAttr = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
        const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
        const exif = Buffer.concat([exifAttr, jsonBuffer]);
        exif.writeUIntLE(jsonBuffer.length, 14, 4);
        img.exif = exif;
        return await img.save(null);
    } catch { return webpBuf; }
}

function patchMessageProto(M) {
    if (!M || M.__audioStickerPatchedV4) return;
    if (M.StickerMessage && typeof M.StickerMessage.encode === 'function') {
        const prevEnc = M.StickerMessage.encode;
        M.StickerMessage.encode = function (message, writer) {
            const audio = message?.audioMessage;
            if (audio && Object.prototype.hasOwnProperty.call(message, 'audioMessage')) delete message.audioMessage;
            const w = prevEnc.call(this, message, writer);
            if (audio && M.AudioMessage) { message.audioMessage = audio; M.AudioMessage.encode(audio, w.uint32(210).fork()).ldelim(); }
            return w;
        };
    }
    const prevMsgEnc = M.encode;
    M.encode = function (message, writer) {
        const asm = message?.audioStickerMessage;
        if (asm) { delete message.stickerMessage; delete message.audioStickerMessage; }
        const w = prevMsgEnc.call(this, message, writer);
        if (asm && M.FutureProofMessage) { message.audioStickerMessage = asm; M.FutureProofMessage.encode(asm, w.uint32(1074).fork()).ldelim(); }
        return w;
    };
    M.__audioStickerPatchedV4 = true;
}

function ensureAllProtosPatched(protoConstructor) {
    let M = protoConstructor;
    while (M && typeof M === 'function') { patchMessageProto(M); M = Object.getPrototypeOf(M); if (!M || M === Object || M === Function.prototype) break; }
    if (proto?.Message) patchMessageProto(proto.Message);
}

async function convertAudioToOggOpus(audioBuf) {
    const tmpId = randomBytes(6).toString('hex');
    const inPath = path.join(os.tmpdir(), `as_in_${tmpId}`);
    const outPath = path.join(os.tmpdir(), `as_out_${tmpId}.ogg`);
    try {
        await fs.writeFile(inPath, audioBuf);
        await execFileAsync(FFMPEG_PATH, ['-y', '-i', inPath, '-map', '0:a:0', '-ar', '48000', '-ac', '1', '-c:a', 'libopus', '-b:a', '128k', '-vbr', 'on', '-t', String(STICKER_CONFIG.maxAudioDuration), outPath]);
        const oggBuffer = await fs.readFile(outPath);
        const { stdout } = await execFileAsync(FFPROBE_PATH, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', outPath]);
        const seconds = Math.min(STICKER_CONFIG.maxAudioDuration, Math.ceil(parseFloat(stdout) || 1));
        return { oggBuffer, seconds };
    } finally { await fs.unlink(inPath).catch(() => {}); await fs.unlink(outPath).catch(() => {}); }
}

function generateWaveform(oggBuf) {
    const count = 60, wf = new Uint8Array(count), step = Math.floor(oggBuf.length / count);
    for (let i = 0; i < count; i++) { const idx = i * step; wf[i] = idx < oggBuf.length ? Math.min(100, Math.abs(oggBuf[idx]) % 101) : 0; }
    return Buffer.from(wf);
}

async function videoToAnimatedWebp(videoBuf) {
    const tmpId = randomBytes(6).toString('hex');
    const inPath = path.join(os.tmpdir(), `vstk_${tmpId}.mp4`);
    const outPath = path.join(os.tmpdir(), `vstk_${tmpId}.webp`);
    try {
        await fs.writeFile(inPath, videoBuf);
        // Optimize video sticker: crop center 256x256, reduce framerate to 15fps
        await execFileAsync(FFMPEG_PATH, ['-y', '-i', inPath, '-vf', 'fps=15,scale=256:256:force_original_aspect_ratio=increase,crop=256:256:(iw-ow)/2:(ih-oh)/2', '-t', '5', '-loop', '0', '-preset', 'default', '-an', outPath]);
        return await fs.readFile(outPath);
    } finally { await fs.unlink(inPath).catch(() => {}); await fs.unlink(outPath).catch(() => {}); }
}

function isWebpAnimated(buf) {
    if (buf.length < 12) return false;
    return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.includes(Buffer.from('ANMF'));
}

function isVideoBuffer(buf) {
    if (buf.length < 12) return false;
    const header = buf.toString('hex', 4, 12);
    return /6674797069736f6d|66747970|6d703432|6d346120|33677035/.test(header);
}

async function extractAudioFromVideo(videoBuf) {
    const tmpId = randomBytes(6).toString('hex');
    const inPath = path.join(os.tmpdir(), `extr_${tmpId}.mp4`);
    const outPath = path.join(os.tmpdir(), `extr_${tmpId}.m4a`);
    try {
        await fs.writeFile(inPath, videoBuf);
        await execFileAsync(FFMPEG_PATH, ['-y', '-i', inPath, '-vn', '-map', '0:a:0', '-t', String(STICKER_CONFIG.maxAudioDuration), outPath]);
        return await fs.readFile(outPath);
    } finally { await fs.unlink(inPath).catch(() => {}); await fs.unlink(outPath).catch(() => {}); }
}

const MEDIA_TYPES = [['audioMessage', 'audio'], ['stickerMessage', 'sticker'], ['imageMessage', 'image'], ['videoMessage', 'video'], ['documentMessage', 'document']];

function quotedOf(content) {
    const c = normalizeMessageContent(content);
    const ctx = c?.extendedTextMessage?.contextInfo || c?.imageMessage?.contextInfo || c?.videoMessage?.contextInfo || c?.audioMessage?.contextInfo;
    return ctx?.quotedMessage ? normalizeMessageContent(ctx.quotedMessage) : null;
}
function pickMedia(c, kinds) {
    if (!c) return null;
    for (const [key, type] of MEDIA_TYPES) if (kinds.includes(key) && c[key]) return { obj: c[key], type };
    return null;
}
// Cari media di pesan itu sendiri; kalau tidak ada, cari di pesan yang di-reply.
export function findMedia(msg, kinds) {
    return pickMedia(normalizeMessageContent(msg.message), kinds) || pickMedia(quotedOf(msg.message), kinds);
}
async function downloadMedia(media) {
    if (!media) return null;
    if (Number(media.obj.fileLength || 0) > MAX_MEDIA_BYTES) throw new Error('FILE_TERLALU_BESAR');
    const stream = await downloadContentFromMessage(media.obj, media.type);
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > MAX_MEDIA_BYTES) throw new Error('FILE_TERLALU_BESAR');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

export async function sendAudioSticker(sock, jid, msg, audioBuf, imgBuf) {
    const react = (e) => sock.sendMessage(jid, { react: { text: e, key: msg.key } }).catch(() => {});
    await react('⏳');
    try {
        const isWebp = imgBuf.length > 12 && imgBuf.toString('ascii', 0, 4) === 'RIFF';
        let stickerBuf = imgBuf;
        if (isVideoBuffer(imgBuf)) stickerBuf = await videoToAnimatedWebp(imgBuf);
        else if (!isWebp) stickerBuf = await sharp(imgBuf).rotate().resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp({ quality: 82 }).toBuffer();
        stickerBuf = await addExif(stickerBuf);
        const conv = await convertAudioToOggOpus(audioBuf);
        const uploadOpts = { upload: sock.waUploadToServer, logger: sock.logger };
        const [audioMedia, stickerMedia] = await Promise.all([prepareWAMessageMedia({ audio: conv.oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true }, uploadOpts), prepareWAMessageMedia({ sticker: stickerBuf }, uploadOpts)]);
        if (!stickerMedia?.stickerMessage) throw new Error('Gagal menyiapkan media stiker');
        ensureAllProtosPatched(stickerMedia.constructor);
        const innerStickerMsg = { ...stickerMedia.stickerMessage, isAnimated: isWebpAnimated(stickerBuf), audioMessage: { ...audioMedia.audioMessage, mimetype: 'audio/ogg; codecs=opus', seconds: conv.seconds, ptt: true, waveform: generateWaveform(conv.oggBuffer) } };
        await sock.relayMessage(jid, { audioStickerMessage: { message: { stickerMessage: innerStickerMsg } }, messageContextInfo: { messageSecret: randomBytes(32) } }, {});
        await react('✅');
    } catch (e) { await react('❌'); throw e; }
}

export async function sendNormalSticker(sock, jid, msg, mediaBuf) {
    const react = (e) => sock.sendMessage(jid, { react: { text: e, key: msg.key } }).catch(() => {});
    await react('⏳');
    try {
        const isWebp = mediaBuf.length > 12 && mediaBuf.toString('ascii', 0, 4) === 'RIFF';
        let stickerBuf = mediaBuf;
        if (isVideoBuffer(mediaBuf)) stickerBuf = await videoToAnimatedWebp(mediaBuf);
        else if (!isWebp) stickerBuf = await sharp(mediaBuf).rotate().resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp({ quality: 85 }).toBuffer();
        stickerBuf = await addExif(stickerBuf);
        await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
        await react('✅');
    } catch (e) { await react('❌'); throw e; }
}

function escapeXml(unsafe) {
    return unsafe.replace(/[<>&'"]/g, (c) => {
        switch (c) {
            case '<': return '&lt;';
            case '>': return '&gt;';
            case '&': return '&amp;';
            case '\'': return '&apos;';
            case '"': return '&quot;';
        }
    });
}

// ===== Stiker brat: latar putih, teks hitam, otomatis dienter / dikecilkan agar muat =====
const BRAT_AREA_W = 432;   // lebar area teks (kanvas 512 - margin 40 kiri/kanan)
const BRAT_AREA_H = 432;   // tinggi area teks
const BRAT_FONT_SIZES = [120, 104, 92, 80, 72, 64, 56, 50, 44, 40, 36, 32, 28, 24];

// Perkiraan lebar karakter (Arial Bold) dalam satuan "em", dengan sedikit cadangan agar tidak terpotong
const NARROW_CHARS = new Set("iljtfI.,:;'!|()[]`".split(''));
function charWidthEm(ch) {
    if (ch === ' ') return 0.30;
    if (NARROW_CHARS.has(ch)) return 0.32;
    if (ch === 'm') return 0.95;
    if (ch === 'w') return 0.82;
    if (ch === 'M') return 0.98;
    if (ch === 'W') return 1.02;
    if (ch === '@' || ch === '%') return 1.0;
    if (ch >= 'A' && ch <= 'Z') return 0.78;
    if (ch >= '0' && ch <= '9') return 0.60;
    if (ch.codePointAt(0) > 0x2000) return 1.1;   // emoji / simbol lebar
    return 0.62;
}
const textWidth = (str, fs) => [...str].reduce((sum, ch) => sum + charWidthEm(ch), 0) * fs;

// Bungkus satu paragraf menjadi beberapa baris selebar maxW; kata yang kepanjangan dipotong
function wrapParagraph(par, fs, maxW) {
    const lines = [];
    let cur = '';
    for (const kata of par.split(/\s+/).filter(Boolean)) {
        let w = kata;
        while (textWidth(w, fs) > maxW) {
            if (cur) { lines.push(cur); cur = ''; }
            let n = [...w].length;
            while (n > 1 && textWidth([...w].slice(0, n).join(''), fs) > maxW) n--;
            lines.push([...w].slice(0, n).join(''));
            w = [...w].slice(n).join('');
        }
        if (!w) continue;
        if (!cur) cur = w;
        else if (textWidth(cur + ' ' + w, fs) <= maxW) cur += ' ' + w;
        else { lines.push(cur); cur = w; }
    }
    if (cur) lines.push(cur);
    return lines;
}

// Pilih font terbesar yang membuat seluruh teks muat di kanvas
function wrapBratText(text) {
    const paragraf = text.split('\n').map(l => l.trim()).filter(Boolean);
    let hasil = null;
    for (const fs of BRAT_FONT_SIZES) {
        const lines = paragraf.flatMap(p => wrapParagraph(p, fs, BRAT_AREA_W));
        hasil = { fontSize: fs, lines };
        if (lines.length * fs * 1.15 <= BRAT_AREA_H) return hasil;
    }
    const muat = Math.max(1, Math.floor(BRAT_AREA_H / (hasil.fontSize * 1.15)));
    return { fontSize: hasil.fontSize, lines: hasil.lines.slice(0, muat) };
}

export async function textToSticker(sock, jid, msg, text) {
    const react = (e) => sock.sendMessage(jid, { react: { text: e, key: msg.key } }).catch(() => {});
    await react('⏳');
    try {
        const { fontSize, lines } = wrapBratText(text);
        const lineHeight = Math.floor(fontSize * 1.15);
        const startY = 40 + fontSize * 0.82;
        const svgText = lines.map((line, i) =>
            `<text x="40" y="${startY + i * lineHeight}" text-anchor="start" font-size="${fontSize}" font-weight="bold" fill="#000000" font-family="Arial, Helvetica, sans-serif">${escapeXml(line)}</text>`
        ).join('');
        const svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect width="512" height="512" fill="#ffffff"/>${svgText}</svg>`;
        let stickerBuf = await sharp(Buffer.from(svg)).flatten({ background: '#ffffff' }).webp({ quality: 90 }).toBuffer();
        stickerBuf = await addExif(stickerBuf);
        await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
        await react('✅');
    } catch (e) { await react('❌'); throw e; }
}

export async function handleStickerCommand(sock, msg, cmd, args, senderNum) {
    const jid = msg.key.remoteJid;
    const sessionKey = `${jid}|${senderNum}`;
    const say = (text) => sock.sendMessage(jid, { text }, { quoted: msg });
    const now = Date.now();
    for (const [k, v] of audioSession) if (now - v.timestamp > SESSION_TTL) audioSession.delete(k);
    try {
        if (cmd === 'as') {
            const audio = findMedia(msg, ['audioMessage']);
            const visual = findMedia(msg, ['imageMessage', 'stickerMessage', 'videoMessage']);
            if (audio && !visual) {
                const audioBuf = await downloadMedia(audio);
                if (!audioBuf) throw new Error('Gagal download audio');
                audioSession.set(sessionKey, { audioBuf, timestamp: Date.now() });
                return say('✓ Audio disimpan!\nSekarang kirim gambar/video/stiker dengan caption `.as` (atau reply-nya dengan `.as`) untuk dijadikan audio sticker 🔊');
            }
            if (visual && !audio) {
                const session = audioSession.get(sessionKey);
                if (!session) return say('⚠️ Audio belum disimpan atau sudah kadaluarsa\nReply audio/voice note dengan `.as` dulu.');
                const imgBuf = await downloadMedia(visual);
                if (!imgBuf) throw new Error('Gagal download gambar');
                await sendAudioSticker(sock, jid, msg, session.audioBuf, imgBuf);
                audioSession.delete(sessionKey);
                return;
            }
            if (audio && visual) {
                const [audioBuf, imgBuf] = await Promise.all([downloadMedia(audio), downloadMedia(visual)]);
                if (!audioBuf || !imgBuf) throw new Error('Gagal download media');
                await sendAudioSticker(sock, jid, msg, audioBuf, imgBuf);
                return;
            }
            return say('⚠️ Cara pakai:\n◆ Reply audio/voice note dengan `.as` → audio disimpan\n◆ Kirim/reply gambar dengan `.as` → jadi stiker bersuara 🔊');
        }
        if (cmd === 'sa') {
            const video = findMedia(msg, ['videoMessage']);
            if (!video) return say('⚠️ Kirim video atau reply video dengan `.sa`');
            const videoBuf = await downloadMedia(video);
            if (!videoBuf) throw new Error('Gagal download video');
            const audioBuf = await extractAudioFromVideo(videoBuf);
            await sendAudioSticker(sock, jid, msg, audioBuf, videoBuf);
            return;
        }
        if (cmd === 'stiker' || cmd === 's') {
            const media = findMedia(msg, ['imageMessage', 'videoMessage']);
            if (!media) return say('⚠️ Kirim gambar/video atau reply dengan `.stiker`');
            const mediaBuf = await downloadMedia(media);
            if (!mediaBuf) throw new Error('Gagal download media');
            await sendNormalSticker(sock, jid, msg, mediaBuf);
            return;
        }
        if (cmd === 'brat') {
            const text = (args || '').trim();
            if (!text) return say('⚠️ Cara pakai: `.brat_teks anda`\n\nContoh: `.brat_hello world`');
            if (text.length > 200) return say('⚠️ Teks terlalu panjang (maks 200 karakter)');
            await textToSticker(sock, jid, msg, text);
            return;
        }
    } catch (error) {
        console.error('Error sticker command:', error);
        const m = String(error?.message || '');
        if (m === 'FILE_TERLALU_BESAR') return say(`⚠️ File terlalu besar (maks ${MAX_MEDIA_BYTES / 1024 / 1024} MB)`);
        if (error?.code === 'ENOENT' && /ffmpeg|ffprobe/i.test(m)) return say('❌ FFmpeg tidak ditemukan. Pasang ffmpeg (masuk PATH) atau isi FFMPEG_PATH dan FFPROBE_PATH di .env');
        await say('❌ Terjadi kesalahan saat membuat stiker');
    }
}