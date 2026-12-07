# Bot WhatsApp Kas Kelas

Bot WhatsApp otomatis untuk mengumpulkan kas kelas dengan QRIS dinamis.

**✧ Powered by VaaaStore ✧**

## Fitur

### 💰 Kas Kelas
- Pembayaran via QRIS dengan nominal unik
- 📊 Tracking progres per anggota
- ✅ Verifikasi pembayaran oleh admin
- 🔔 Pengingat otomatis harian
- 📅 Libur dan hari kas kustom
- 💾 Backup database otomatis

### 🎨 Stiker Multi-Purpose
- 🔊 **Audio Sticker** - Stiker bersuara native (dengan ikon speaker)
- 🎬 **Video Sticker** - Video langsung jadi stiker bersuara
- 🖼️ **Stiker Biasa** - Gambar/video jadi stiker
- 📝 **Text Sticker** - Teks jadi stiker (style brat)

### 🛠️ Sistem
- Branding VaaaStore dengan simbol unik (╔═╗ ║ ◆ ◈ ✦)
- Auto cleanup folder auth (setiap 6 jam)
- Rate limiting per user
- Self-test comprehensive

## Requirement

- Node.js ≥ 20
- **FFmpeg** (untuk fitur stiker video/audio)
- Windows (atau Linux/Mac dengan modifikasi path)
- Nomor WhatsApp untuk bot

### Install FFmpeg di Windows

**Cara Otomatis:**
```powershell
winget install Gyan.FFmpeg
```

Setelah install, restart terminal dan cek:
```bash
ffmpeg -version
```

## Instalasi

1. Clone/download repository ini
2. Install dependencies:
   ```bash
   npm install
   ```

3. Copy `.env.example` ke `.env` dan isi sesuai kebutuhan:
   - `BOT_NUMBER`: Nomor WhatsApp bot (format 62xxx)
   - `ADMIN`: Nomor admin, pisahkan dengan koma
   - `JUMLAH_ANGGOTA`: Jumlah anggota kelas
   - `TARGET_PER_ORANG`: Target kas per orang (Rp)
   - `KAS_PER_HARI`: Kas per hari (Rp)
   - `START_DATE`: Tanggal mulai kas (YYYY-MM-DD)
   - `QRIS_STRING`: String QRIS statis dari e-wallet
   - `ANGGOTA_1`, `ANGGOTA_2`, dst: Format `Nama|62xxx`

4. Jalankan bot:
   ```bash
   npm start
   ```

5. Scan QR atau masukkan pairing code di WhatsApp

## Perintah

### Umum
- `.menu` - Daftar perintah
- `.member` - Daftar anggota
- `.totalkas` - Total kas terkumpul
- `.kas[no]` - Info kas anggota (misal `.kas3`)
- `.riwayat[no]` - Riwayat transaksi anggota
- `.qris[no]` - Buat QRIS pembayaran
- `.qris[no]_[jumlah]` - Bayar sejumlah unit (misal `.qris3_2`)
- `.cek[no]` - Kirim bukti pembayaran

### Stiker
- `.as` - Audio sticker (kirim audio → simpan, lalu kirim gambar)
- `.sa` - Video to sticker bersuara (kirim/reply video)
- `.stiker` / `.s` - Gambar/video jadi stiker biasa
- `.brat_[teks]` - Text to sticker (misal `.brat_hello world`)

### Admin
- `.acc[no]` - Setujui pembayaran
- `.noacc[no] [alasan]` - Tolak pembayaran
- `.pending` - Daftar transaksi pending
- `.progres[ke]_[no]` - Set progres manual (misal `.progres5_3`)
- `.libur [tanggal]` - Tandai hari libur
- `.libur batal [tanggal]` - Batalkan libur
- `.grupadd` - Daftarkan grup saat ini
- `.grupdel` - Hapus grup dari daftar
- `.idgrup` - Lihat ID grup
- `.backup` - Backup database

## Cara Kerja

### Kas Kelas
1. Anggota ketik `.qris3` untuk membuat QRIS
2. Bot kirim QR code dengan nominal unik (misal Rp10.001)
3. Anggota bayar sesuai nominal lalu kirim screenshot dengan `.cek3`
4. Admin verifikasi dengan `.acc` atau `.noacc`
5. Progres otomatis terupdate

### Audio Sticker
1. Kirim audio + ketik `.as` → audio disimpan (5 menit)
2. Kirim gambar/video/stiker → jadi stiker bersuara 🔊
3. Atau kirim video + ketik `.sa` → langsung jadi stiker bersuara

## Kode Unik

Nominal = (unit × kas_per_hari) + progres_target

Contoh:
- Progres 0, bayar 1 unit → Rp10.001
- Progres 0, bayar 2 unit → Rp20.002
- Progres 5, bayar 1 unit → Rp10.006

## Teknologi

- **WhatsApp**: Baileys 7.1.1
- **Database**: better-sqlite3 (WAL mode)
- **Image Processing**: Sharp
- **Video/Audio**: FFmpeg
- **Sticker**: node-webpmux (EXIF)
- **QR Code**: qrcode
- **Scheduler**: node-cron

## Troubleshooting

- **QRIS tidak valid**: Pastikan `QRIS_STRING` di `.env` adalah QRIS statis yang valid
- **Bot tidak respon**: Pastikan grup sudah didaftarkan dengan `.grupadd`
- **Pairing code gagal**: Coba restart bot dan tunggu 5 detik
- **Stiker error**: Pastikan FFmpeg sudah terinstall (`ffmpeg -version`)
- **Audio sticker tidak muncul**: Cek log error, pastikan file audio valid

## Changelog

### v2.0.0 (2026-12-07)
- ✨ **Fitur Baru:**
  - Audio sticker native dengan ikon speaker 🔊
  - Video to sticker bersuara (`.sa`)
  - Text to sticker (`.brat_[teks]`)
  - Auto cleanup folder auth (setiap 6 jam, simpan 20 file terbaru)
  
- 🎨 **UI/UX:**
  - Branding VaaaStore di semua respons
  - Simbol unik: ╔═╗ ║ ◆ ◈ ✦ ○ ✓ ◷ ◉
  - Menu terstruktur dengan box drawing
  - Progress bar dan status icon lebih jelas
  
- 🔧 **Dependencies:**
  - Tambah `sharp` untuk image processing
  - Tambah `node-webpmux` untuk EXIF metadata
  - Require FFmpeg untuk video/audio processing

### v1.0.0 (Initial)
- Kas kelas dengan QRIS dinamis
- Tracking progres per anggota
- Verifikasi admin
- Reminder otomatis
- Backup database

## Lisensi

Bebas dipakai untuk keperluan non-komersial.

---

**Developed with ❤️ by VaaaStore**
