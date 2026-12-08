// ═══════════════════════════════════════════
//  FITUR: STICKER MULTI-PURPOSE
//  .as - Audio Sticker (gambar + audio → stiker bersuara 🔊)
//  .sa - Video → Stiker Bersuara
//  .stiker - Gambar/Video → Stiker biasa
//  .brat_[teks] - Teks → Stiker (style brat)
// ═══════════════════════════════════════════
import { proto, prepareWAMessageMedia, downloadContentFromMessage } from '@whiskeysockets/baileys';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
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

// Deteksi FFmpeg path (Windows winget install atau system PATH)
const FFMPEG_PATH = process.platform === 'win32' 
    ? 'C:\\Users\\acer\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.1-full_build\\bin\\ffmpeg.exe'
    : 'ffmpeg';
const FFPROBE_PATH = process.platform === 'win32'
    ? 'C:\\Users\\acer\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.1-full_build\\bin\\ffprobe.exe'
    : 'ffprobe';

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
        // Optimize video sticker: downscale to 256x256, reduce framerate to 15fps, CRF 30 for small file size (< 300KB)
        await execFileAsync(FFMPEG_PATH, ['-y', '-i', inPath, '-vf', 'fps=15,scale=256:256:force_original_aspect_ratio=decrease,pad=256:256:(ow-iw)/2:(oh-ih)/2:color=0x00000000', '-t', '5', '-loop', '0', '-preset', 'default', '-an', outPath]);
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

async function downloadMedia(msg) {
    const rawMsg = msg.message || {};
    const mediaObj = rawMsg.audioMessage || rawMsg.stickerMessage || rawMsg.imageMessage || rawMsg.documentMessage || rawMsg.videoMessage;
    if (!mediaObj) return null;
    const dlType = rawMsg.audioMessage ? 'audio' : rawMsg.stickerMessage ? 'sticker' : rawMsg.imageMessage ? 'image' : rawMsg.documentMessage ? 'document' : 'video';
    const stream = await downloadContentFromMessage(mediaObj, dlType);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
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

function wrapBratText(text) {
    const rawLines = text.split('\n');
    const finalLines = [];
    for (const rawLine of rawLines) {
        const words = rawLine.trim().split(/\s+/).filter(Boolean);
        if (words.length === 0) continue;
        let maxLen = 10;
        for (const w of words) {
            if (w.length > maxLen) maxLen = w.length;
        }
        let currentLine = words[0];
        for (let i = 1; i < words.length; i++) {
            const word = words[i];
            if ((currentLine + ' ' + word).length <= maxLen) {
                currentLine += ' ' + word;
            } else {
                finalLines.push(currentLine);
                currentLine = word;
            }
        }
        finalLines.push(currentLine);
    }
    return finalLines;
}

export async function textToSticker(sock, jid, msg, text) {
    const react = (e) => sock.sendMessage(jid, { react: { text: e, key: msg.key } }).catch(() => {});
    await react('⏳');
    try {
        const lines = wrapBratText(text);
        const maxLineCharCount = Math.max(...lines.map(l => l.length));
        const widthFontSize = 432 / (maxLineCharCount * 0.62);
        const heightFontSize = 412 / (lines.length * 1.15);
        const fontSize = Math.min(90, Math.max(30, Math.floor(Math.min(widthFontSize, heightFontSize))));
        const lineHeight = Math.floor(fontSize * 1.15);
        const startY = 70 + fontSize * 0.8;

        const svgText = lines.map((line, i) => 
            `<text x="40" y="${startY + i * lineHeight}" text-anchor="start" font-size="${fontSize}" font-weight="bold" fill="#000000" font-family="Arial, Helvetica, sans-serif">${escapeXml(line)}</text>`
        ).join('');
        const svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect width="512" height="512" fill="#ffffff"/>${svgText}</svg>`;

        let stickerBuf = await sharp(Buffer.from(svg)).resize(512, 512, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } }).webp({ quality: 85 }).toBuffer();
        stickerBuf = await addExif(stickerBuf);
        await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
        await react('✅');
    } catch (e) { await react('❌'); throw e; }
}

export async function handleStickerCommand(sock, msg, cmd, args, senderNum) {
    const jid = msg.key.remoteJid;
    const sessionKey = `${jid}|${senderNum}`;
    try {
        if (cmd === 'as') {
            const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const currentMsg = msg.message;
            const audioMsg = currentMsg?.audioMessage || quoted?.audioMessage;
            const imgMsg = currentMsg?.imageMessage || currentMsg?.stickerMessage || currentMsg?.videoMessage || quoted?.imageMessage || quoted?.stickerMessage || quoted?.videoMessage;
            if (audioMsg && !imgMsg) {
                const audioBuf = await downloadMedia(msg);
                if (!audioBuf) throw new Error('Gagal download audio');
                audioSession.set(sessionKey, { audioBuf, timestamp: Date.now() });
                return sock.sendMessage(jid, { text: '✓ Audio disimpan!\nSekarang kirim gambar/video/stiker untuk dijadikan audio sticker 🔊' }, { quoted: msg });
            }
            if (imgMsg && !audioMsg) {
                const session = audioSession.get(sessionKey);
                if (!session || Date.now() - session.timestamp > 5 * 60 * 1000) return sock.sendMessage(jid, { text: '⚠️ Audio belum disimpan atau sudah kadaluarsa\nKirim audio dulu dengan `.as`' }, { quoted: msg });
                const imgBuf = await downloadMedia(msg);
                if (!imgBuf) throw new Error('Gagal download gambar');
                await sendAudioSticker(sock, jid, msg, session.audioBuf, imgBuf);
                audioSession.delete(sessionKey);
                return;
            }
            if (audioMsg && imgMsg) {
                const audioBuf = await downloadMedia({ message: { audioMessage: audioMsg } });
                const imgBuf = await downloadMedia(msg);
                if (!audioBuf || !imgBuf) throw new Error('Gagal download media');
                await sendAudioSticker(sock, jid, msg, audioBuf, imgBuf);
                return;
            }
            return sock.sendMessage(jid, { text: '⚠️ Cara pakai:\n◆ `.as` + kirim audio → simpan\n◆ Kirim gambar → jadi stiker bersuara 🔊\n\nAtau reply gambar dengan `.as` + audio' }, { quoted: msg });
        }
        if (cmd === 'sa') {
            const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const videoMsg = msg.message?.videoMessage || quoted?.videoMessage;
            if (!videoMsg) return sock.sendMessage(jid, { text: '⚠️ Kirim video atau reply video dengan `.sa`' }, { quoted: msg });
            const videoBuf = await downloadMedia(msg);
            if (!videoBuf) throw new Error('Gagal download video');
            const audioBuf = await extractAudioFromVideo(videoBuf);
            await sendAudioSticker(sock, jid, msg, audioBuf, videoBuf);
            return;
        }
        if (cmd === 'stiker' || cmd === 's') {
            const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const mediaMsg = msg.message?.imageMessage || msg.message?.videoMessage || quoted?.imageMessage || quoted?.videoMessage;
            if (!mediaMsg) return sock.sendMessage(jid, { text: '⚠️ Kirim gambar/video atau reply dengan `.stiker`' }, { quoted: msg });
            const mediaBuf = await downloadMedia(msg);
            if (!mediaBuf) throw new Error('Gagal download media');
            await sendNormalSticker(sock, jid, msg, mediaBuf);
            return;
        }
        if (cmd === 'brat') {
            const rawText = args || msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
            const cleanText = rawText.replace(new RegExp(`^\\${process.env.PREFIX || '.'}brat(_)?`), '').trim();
            if (!cleanText || cleanText.length === 0) return sock.sendMessage(jid, { text: '⚠️ Cara pakai: `.brat_teks anda`\n\nContoh: `.brat_hello world`' }, { quoted: msg });
            await textToSticker(sock, jid, msg, cleanText);
            return;
        }
    } catch (error) {
        console.error('Error sticker command:', error);
        await sock.sendMessage(jid, { text: '❌ Terjadi kesalahan saat membuat stiker' }, { quoted: msg });
    }
}
