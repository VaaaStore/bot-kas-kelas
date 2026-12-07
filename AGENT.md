# AGENT.md — Bot WhatsApp Kas Kelas

## 1. Tujuan

Bangun bot WhatsApp (Node.js) untuk mengumpulkan **kas kelas**. Bot berjalan di sebuah grup WhatsApp khusus kas. Bot mencatat progres pembayaran tiap anggota, membuat QRIS dinamis dengan nominal unik, menerima bukti transfer lewat grup, meminta admin memverifikasi, dan mengirim pengingat tagihan harian otomatis.

Bahasa balasan bot: **Bahasa Indonesia** (santai tapi sopan). Komentar kode: Bahasa Indonesia.

## 2. Aturan kerja untuk agent

- Ikuti spesifikasi ini apa adanya. **Jangan menambah fitur** di luar dokumen ini.
- Tanya pengguna hanya jika benar-benar buntu. Untuk hal kecil, ambil asumsi paling masuk akal dan tulis di komentar di bagian atas `index.js` (blok `// ASUMSI`).
- Semua logika ada di **satu file `index.js`**, dipisah dengan header komentar per bagian (Konfigurasi, Database, Util, QRIS, Tagihan, Perintah, Pengingat, Koneksi).
- Jangan pernah meng-hardcode nomor, nama, atau string QRIS. Semuanya dari `.env`.
- Jangan pernah mencetak `QRIS_STRING` atau isi `auth/` ke log.
- Bot **tidak boleh** meng-ACC pembayaran sendiri. Hanya admin yang boleh.
- Setelah selesai, jalankan `node index.js --selftest` dan pastikan semua kasus di bagian 12 lulus sebelum melapor selesai.

## 3. Stack

- Node.js ≥ 20, **ESM** (`"type": "module"` di `package.json`). Dijalankan di laptop Windows.
- `@whiskeysockets/baileys` (versi stabil terbaru; baca README-nya untuk API pairing code dan penanganan LID).
- `better-sqlite3` (jika gagal dipasang di Windows, fallback ke `node:sqlite` bila Node ≥ 22.5).
- `qrcode` (membuat gambar QR), `node-cron`, `dotenv`, `pino` (level `silent`/`warn`).

## 4. Struktur file

```
.
├─ .env             # konfigurasi (jangan di-commit)
├─ index.js         # seluruh logika bot
├─ package.json     # dependensi + script "start" dan "selftest"
├─ .gitignore       # .env, auth/, kas.db, *.db-journal, node_modules/
├─ auth/            # dibuat otomatis (sesi WhatsApp)
└─ kas.db           # dibuat otomatis (SQLite)
```

File sumber hanya `.env` dan `index.js`. `package.json` dan `.gitignore` boleh ada karena memang dibutuhkan.

## 5. Konfigurasi `.env`

Buat juga isi contoh `.env` seperti berikut dan validasi saat start (jika ada yang kurang, tampilkan pesan error jelas lalu keluar).

```env
# --- Bot ---
BOT_NUMBER=628xxxxxxxxxx          # nomor bot (format 62, tanpa +)
PAIRING_CODE=BOTKASTI             # kode pairing kustom (8 karakter alfanumerik)
ADMIN=628xxxxxxxxxx,628yyyyyyyyyy # nomor admin, pisahkan koma
PREFIX=.
TZ=Asia/Jakarta

# --- Kas ---
JUMLAH_ANGGOTA=13
TARGET_PER_ORANG=250000
KAS_PER_HARI=10000                # 10000 atau 5000 (belum diputuskan kelas)
START_DATE=2026-12-08             # hari kas pertama (YYYY-MM-DD)
HARI_KAS=1,2,3,4,5                # 0=Minggu ... 6=Sabtu (default Senin-Jumat)
QRIS_EXPIRE_JAM=24                # QRIS yang belum dibayar hangus setelah N jam
QRIS_STRING=                      # string QRIS statis (mulai 000201...)

# --- Pengingat ---
REMINDER_CRON=1 0 * * *           # jam 00:01 WIB

# --- Opsional ---
BACKUP_OTOMATIS=false             # true = kirim kas.db ke admin pertama tiap 23:59

# --- Anggota: ANGGOTA_<no>=Nama|nomor ---
ANGGOTA_1=Nama Satu|628xxxxxxxxxx
ANGGOTA_2=Nama Dua|628xxxxxxxxxx
# ... sampai ANGGOTA_13
```

Turunan (hitung saat start): `TOTAL_UNIT = TARGET_PER_ORANG / KAS_PER_HARI` (25 untuk 10rb, 50 untuk 5rb). Validasi: `TARGET_PER_ORANG` harus habis dibagi `KAS_PER_HARI`, dan `TOTAL_UNIT ≤ 999`.

Nomor dinormalisasi: buang karakter non-digit, awalan `0` diganti `62`.

## 6. Konsep inti

- **Unit kas** = 1 kali bayar sebesar `KAS_PER_HARI`. Anggota lunas bila `progres = TOTAL_UNIT`.
- **progres** (per anggota) = jumlah unit yang sudah lunas, dari 0 sampai `TOTAL_UNIT`. Saldo anggota = `progres × KAS_PER_HARI`.
- **Unit jatuh tempo hari ini** (`unitJatuhTempo`) = jumlah tanggal dari `START_DATE` sampai hari ini (WIB, inklusif) yang weekday-nya ada di `HARI_KAS` dan tidak ada di tabel `libur`, dibatasi maksimal `TOTAL_UNIT`.
- **Tagihan anggota** = `max(0, unitJatuhTempo − progres)` unit.
- **Kode unik** = progres yang akan dicapai setelah pembayaran itu lunas, ditambahkan ke nominal. Contoh:
  - progres 0, tagihan 1 unit → `Rp10.001`
  - progres 0, tagihan 2 unit (ada tunggakan) → `Rp20.002`
  - progres 5, tagihan 1 unit → `Rp10.006`
  - progres 0, bayar di muka 3 unit → `Rp30.003`
  
  Rumus: `ke = progres + unit_dibayar`, `nominal = unit_dibayar × KAS_PER_HARI + ke`.
- Saldo dihitung dari **pokok** saja (`unit × KAS_PER_HARI`). Kode unik hanya penanda pembayaran dan dicatat di kolom terpisah, tidak menambah saldo.
- Semua tanggal dihitung dalam zona **Asia/Jakarta**, bukan zona server.

## 7. Database (SQLite, `kas.db`)

Aktifkan `PRAGMA journal_mode=WAL` dan `foreign_keys=ON`. Buat tabel jika belum ada:

```sql
CREATE TABLE IF NOT EXISTS anggota (
  no INTEGER PRIMARY KEY,
  progres INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS transaksi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  no INTEGER NOT NULL,
  dari INTEGER NOT NULL,          -- progres saat transaksi dibuat
  ke INTEGER NOT NULL,            -- progres target setelah lunas
  pokok INTEGER NOT NULL,         -- (ke - dari) * KAS_PER_HARI
  kode INTEGER NOT NULL,          -- kode unik (= ke) untuk qris, 0 untuk tunai/koreksi
  nominal INTEGER NOT NULL,       -- pokok + kode (yang harus dibayar)
  metode TEXT NOT NULL,           -- 'qris' | 'tunai' | 'koreksi'
  status TEXT NOT NULL,           -- 'pending' | 'menunggu_acc' | 'lunas' | 'ditolak' | 'batal' | 'kedaluwarsa'
  dibuat_at TEXT NOT NULL,
  expire_at TEXT,
  bukti_key TEXT,                 -- JSON message key pesan bukti (untuk quote)
  bukti_oleh TEXT,
  diproses_oleh TEXT,
  diproses_at TEXT,
  catatan TEXT
);

CREATE TABLE IF NOT EXISTS libur (
  tanggal TEXT PRIMARY KEY,       -- YYYY-MM-DD
  oleh TEXT,
  dibuat_at TEXT
);

CREATE TABLE IF NOT EXISTS grup (
  jid TEXT PRIMARY KEY,           -- xxxxxxxx@g.us
  ditambah_oleh TEXT,
  ditambah_at TEXT
);

CREATE TABLE IF NOT EXISTS pengaturan (
  kunci TEXT PRIMARY KEY,
  nilai TEXT
);
```

Aturan:

- Saat start, pastikan baris `anggota` ada untuk `1..JUMLAH_ANGGOTA`. Nama dan nomor anggota **selalu dibaca dari `.env`**, bukan disimpan di DB.
- Setiap perubahan `progres` dan status `transaksi` harus dalam **satu transaksi SQLite** (atomik).
- Tandai transaksi `pending` yang melewati `expire_at` sebagai `kedaluwarsa` (cek saat ada perintah terkait dan lewat interval 10 menit).

## 8. Hak akses dan lingkup respons

- **Admin** = nomor di `ADMIN`, atau pesan dari akun bot sendiri (`key.fromMe`). Pastikan balasan bot sendiri tidak memicu perintah (awal teks balasan tidak boleh diawali `PREFIX`).
- Bot hanya merespons perintah di **grup yang terdaftar** (tabel `grup`). Di grup lain, bot diam, kecuali `.grupadd` dan `.idgrup` dari admin.
- Di chat pribadi, bot hanya merespons admin. Anggota biasa tidak dilayani di chat pribadi.
- Perintah di bagian 9 yang bertanda *admin* ditolak sopan bila dikirim non-admin.
- Perintah tidak dikenal: diabaikan (tanpa balasan).
- Cooldown sederhana 2 detik per pengirim untuk mencegah spam.
- Abaikan pesan lama saat bot baru tersambung (hanya proses `messages.upsert` bertipe `notify` dan timestamp ≥ waktu start).
- **Penting (LID):** WhatsApp bisa mengirim pengirim grup sebagai `@lid`, bukan nomor telepon. Resolusikan ke nomor lewat field alternatif di message key dan/atau `groupMetadata(jid).participants` (cache hasilnya). Gunakan hasilnya untuk cek admin dan pencocokan anggota. Untuk tag/mention, pakai JID nomor telepon (`62xxx@s.whatsapp.net`).

## 9. Perintah

Format perintah **tanpa spasi** antara nama dan parameter, tetapi terima juga versi dengan spasi (`.kas3` = `.kas 3`). Tidak peka huruf besar/kecil. `[no]` = nomor urut anggota `1..JUMLAH_ANGGOTA`. Nomor di luar rentang → balasan "Nomor anggota tidak valid (1–13)".

| Perintah | Siapa | Fungsi |
|---|---|---|
| `.menu` | semua | Tampilkan semua perintah (bagian admin hanya tampil untuk admin). |
| `.member` | semua | Daftar anggota 1..N: nomor, nama, progres `x/TOTAL_UNIT`, tanda ✅ bila lunas. |
| `.totalkas` | semua | Total saldo terkumpul vs total target, persen, progress bar, jumlah anggota lunas. |
| `.kas[no]` | semua | Nama, progres, terkumpul, sisa target, tagihan hari ini, progress bar. |
| `.riwayat[no]` | semua | 10 transaksi terakhir anggota (tanggal, nominal, kas ke-a s/d b, metode, status). |
| `.qris[no]` atau `.qris[no]_[jumlah_kali]` | semua | Buat QRIS dinamis. Tanpa `jumlah_kali`: bayar seluruh tagihan; jika tagihan 0, default 1 unit (bayar di muka). Dengan `jumlah_kali`: bayar sebanyak itu (tidak boleh melebihi sisa unit). |
| `.cek[no]` | semua | Ajukan verifikasi bukti transfer (lihat alur 10.2). |
| `.acc` / `.acc[no]` | admin | Setujui bukti. |
| `.noacc` / `.noacc[no]` + alasan opsional | admin | Tolak bukti. |
| `.pending` | admin | Daftar transaksi `pending` dan `menunggu_acc`. |
| `.progres[N]_[no]` | admin | Catat pembayaran **tunai**: set progres anggota ke N. Contoh `.progres1_13` = anggota 13 lunas kas ke-1. N > progres → transaksi tunai sebesar `(N − progres) × KAS_PER_HARI`. N < progres → dicatat sebagai `koreksi`. N harus 0..TOTAL_UNIT. Batalkan transaksi `pending`/`menunggu_acc` anggota itu yang `ke ≤ N`. |
| `.libur` | admin | Hari ini libur. Varian: `.libur 2026-12-25` (tanggal tertentu), `.libur batal` / `.libur batal 2026-12-25` (hapus libur). |
| `.grupadd` atau `.grupadd[id]` | admin | Daftarkan grup. Tanpa id di dalam grup = daftarkan grup tempat perintah dikirim. |
| `.grupdel` | admin | Hapus grup tempat perintah dikirim dari daftar. |
| `.grup` | admin | Daftar grup terdaftar. |
| `.idgrup` | admin | Tampilkan ID grup tempat perintah dikirim (format `1203xxxxxxxxxxxx@g.us`). |
| `.backup` | admin | Kirim salinan `kas.db` sebagai dokumen ke chat pribadi admin pengirim. |

Catatan:

- ID grup WhatsApp tidak terlihat di aplikasi. Bot membacanya otomatis dari pesan, jadi cukup kirim `.grupadd` di dalam grup (bot harus sudah menjadi anggota grup). Varian `.grupadd[id]` tetap didukung untuk input manual.
- `.backup`: gunakan API backup SQLite (`db.backup(path)`) ke file sementara bernama `kas-backup-YYYYMMDD-HHmm.db`, kirim sebagai dokumen, lalu hapus file sementara. Jika dikirim dari grup, kirim ke DM admin dan balas di grup "Backup dikirim ke chat pribadi".

## 10. Alur penting

### 10.1 Pembuatan QRIS (`.qris[no]`)

1. Hitung `unit_dibayar` (lihat tabel perintah), `ke = progres + unit_dibayar`, `nominal = unit_dibayar × KAS_PER_HARI + ke`.
2. Jika anggota sudah punya transaksi `pending`/`menunggu_acc` sebelumnya → tandai transaksi lama `batal` (hanya satu transaksi aktif per anggota).
3. Simpan transaksi `pending` dengan `expire_at = sekarang + QRIS_EXPIRE_JAM`.
4. Kirim gambar QRIS dinamis dengan caption: nama, nominal tepat (`Rp20.002`), kas ke-berapa yang dibayar, batas waktu, dan petunjuk "Bayar **persis** sesuai nominal, lalu kirim screenshot ke grup dengan caption `.cek[no]`".
5. Jika anggota sudah lunas: balas "sudah lunas 🎉", jangan buat transaksi.

### 10.2 Verifikasi bukti (`.cek[no]` → `.acc` / `.noacc`)

1. `.cek[no]` valid bila pesannya **gambar dengan caption `.cek[no]`**, atau **balasan (reply) ke pesan gambar** dengan teks `.cek[no]`.
2. Jika tidak ada gambar → minta kirim screenshot bukti.
3. Jika anggota tidak punya transaksi `pending` → balas "belum ada QRIS aktif, ketik `.qris[no]` dulu". Jika sudah `menunggu_acc` → balas "bukti sudah diajukan, menunggu admin".
4. Ubah status menjadi `menunggu_acc`, simpan `bukti_key` dan pengirim.
5. Balas dengan **quote ke pesan screenshot**, tag semua admin (mentions) yang nomornya ada di `ADMIN`: nama anggota, nominal, kas ke-berapa, dan "Balas `.acc` atau `.noacc [alasan]`".
6. Admin mengirim `.acc`:
   - Target ditentukan dari: pesan yang di-reply (pesan notifikasi bot), atau `.acc[no]`, atau bila hanya ada satu `menunggu_acc` maka otomatis itu. Jika ambigu → tampilkan daftar dan minta pakai `.acc[no]`.
   - Validasi: `progres` anggota sekarang harus sama dengan `dari`. Jika sudah berubah (misal sudah dicatat tunai) → tolak otomatis, status `batal`, beri tahu admin dan anggota untuk membuat `.qris` ulang atau selesaikan lewat `.progres`.
   - Jika valid: status `lunas`, `progres = ke`, catat `diproses_oleh` dan waktu. Umumkan di grup, contoh: `✅ Kas Budi (no 3) diterima Rp10.001. Progres 5/25 (Rp50.000 terkumpul).`
7. Admin mengirim `.noacc [alasan]`: status `ditolak`, umumkan di grup dengan alasan (jika ada), dan beri tahu anggota bahwa boleh `.qris[no]` lagi.

### 10.3 Pengingat otomatis

- Jadwal: `REMINDER_CRON` (default `1 0 * * *`) dengan timezone `Asia/Jakarta`, kirim ke **semua grup terdaftar**.
- Hanya tag anggota yang tagihannya > 0. Satu pesan berisi daftar, setiap anggota di-**mention** satu per satu, dengan nominal yang sudah termasuk kode unik. Contoh:

  ```
  🔔 *Pengingat Kas — Senin, 7 Des 2026*
  Target Rp250.000/orang • Kas Rp10.000/hari

  @628111 Budi — tagihan *Rp10.001*
  @628222 Sari — tagihan *Rp20.002* (nunggak 1 hari)

  Bayar: ketik `.qris[no_urut]`, lalu kirim bukti dengan `.cek[no_urut]`
  ```

- Nominal di pengingat dihitung dengan rumus bagian 6 dengan `unit_dibayar = tagihan`.
- Jika hari itu bukan hari kas atau libur, hanya anggota yang masih punya tunggakan yang ditag. Jika tidak ada yang perlu ditag, jangan kirim apa-apa.
- Cegah kirim ganda: simpan tanggal pengingat terakhir di `pengaturan` (`last_reminder`). Saat bot baru menyala dan pengingat hari ini belum terkirim (lewat 00:01), kirim sekali sebagai susulan.
- Setelah semua anggota lunas, kirim sekali pesan "🎉 Kas kelas lunas semua" (tandai di `pengaturan`), lalu berhenti mengirim pengingat.

### 10.4 Libur (`.libur`)

- Menyisipkan tanggal ke tabel `libur`. Karena tagihan dihitung dari kalender, kas hari itu otomatis hilang dari tagihan semua orang. Yang masih punya tunggakan hari-hari sebelumnya tetap punya tagihan.
- Anggota yang sudah terlanjur membayar unit hari itu otomatis menjadi "bayar di muka" (progres lebih besar dari jatuh tempo). Tidak perlu penyesuaian manual.
- Balasan bot: konfirmasi tanggal libur dan daftar (mention) anggota yang masih punya tanggungan beserta nominalnya. Jika tidak ada, bilang tidak ada tagihan.

## 11. QRIS dinamis dari string statis

Input: `QRIS_STRING` (QRIS statis, mis. DANA Bisnis). Fungsi `buatQrisDinamis(nominalInt)`:

1. Buang CRC lama: hapus 4 karakter terakhir dan tag `6304` di ujung string.
2. Ubah tag inisiasi `010211` (statis) menjadi `010212` (dinamis).
3. Sisipkan tag nominal **sebelum** `5802ID`: `"54" + panjang(2 digit) + nominal` (nominal bilangan bulat tanpa titik/desimal). Contoh nominal `20002` → `540520002`. Jika string sudah punya tag `54`, ganti.
4. Tambahkan `6304`, hitung **CRC16-CCITT (poly 0x1021, init 0xFFFF)** atas seluruh string tersebut, tambahkan 4 digit hex huruf besar.
5. Render string akhir menjadi PNG dengan `qrcode` (error correction M, margin 2, lebar ~600 px).

Validasi saat start: hitung ulang CRC `QRIS_STRING` statis; jika tidak cocok, tampilkan peringatan jelas.

## 12. Self-test (`node index.js --selftest`)

Jalankan tanpa menyambung ke WhatsApp dan tanpa menyentuh `kas.db` asli (pakai DB memori). Kasus wajib lulus:

- Kode unik: (progres 0, tagihan 1) → `10001`; (0, 2) → `20002`; (5, 1) → `10006`; (0, bayar di muka 3) → `30003`.
- Jatuh tempo: `START_DATE` di masa depan → 0; hari non-`HARI_KAS` tidak dihitung; tanggal di tabel `libur` tidak dihitung; hasil tidak melebihi `TOTAL_UNIT`.
- `.libur` mengurangi tagihan semua orang tetapi tunggakan lama tetap ada.
- `.progres` N > progres → transaksi tunai; N < progres → koreksi; N di luar 0..TOTAL_UNIT ditolak.
- `.acc` ditolak otomatis bila `progres ≠ dari`.
- QRIS: hasil `buatQrisDinamis` lolos validasi CRC, memuat tag `54` dengan nominal yang benar, dan tag `010212`.
- Parser perintah: `.kas3`, `.kas 3`, `.QRIS3_2`, `.progres1_13`, `.acc3`, `.grupadd1203630xxxxxxxx@g.us`.
- Format rupiah: `10001` → `Rp10.001`.

## 13. Koneksi dan ketahanan

- Login memakai **pairing code**, bukan QR: `requestPairingCode(BOT_NUMBER, PAIRING_CODE)` dengan kode kustom `BOTKASTI` (8 karakter). Periksa dokumentasi Baileys versi yang terpasang; jika kode kustom tidak didukung, pakai kode acak bawaan yang dicetak di konsol dan beri catatan jelas ke pengguna.
- Simpan sesi dengan `useMultiFileAuthState('auth')`.
- Sambung ulang otomatis saat terputus, kecuali alasan `loggedOut` (hapus `auth/` dan beri instruksi login ulang).
- Tangkap semua error per perintah agar satu perintah gagal tidak mematikan bot; balas pengguna dengan pesan singkat "Terjadi kesalahan, coba lagi".
- Format pesan WhatsApp: `*tebal*`, `_miring_`. Progress bar 10 kotak: `[██████░░░░] 60%`.
- Format uang: `Intl.NumberFormat('id-ID')` dengan awalan `Rp`.

## 14. Di luar cakupan (jangan dibuat sekarang)

- Verifikasi otomatis lewat notifikasi HP (MacroDroid/webhook). Struktur kode sebaiknya memudahkan penambahan nanti (fungsi terpisah `tandaiLunas(transaksiId, oleh)`).
- Fitur pengeluaran kas, web dashboard, multi-kelas.

## 15. Definisi selesai

- `npm install` lalu `npm start` berjalan di Windows tanpa error.
- `node index.js --selftest` lulus semua.
- Bot tersambung lewat pairing code, `.grupadd` di grup berhasil, dan semua perintah di bagian 9 berfungsi.
- Alur lengkap teruji: `.qris3` → kirim gambar `.cek3` → `.acc` → `.kas3` menunjukkan progres naik, dan `.riwayat3` mencatatnya.
- Pengingat 00:01 dapat diuji dengan mengubah `REMINDER_CRON` sementara.
- Tidak ada rahasia (nomor, QRIS, sesi) yang ikut ter-commit atau tercetak di log.
