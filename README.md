# WA Gateway

Gateway WhatsApp ringan berbasis [Baileys](https://github.com/WhiskeySockets/Baileys) untuk Node.js. Gateway ini menautkan **satu nomor WhatsApp** sebagai perangkat tertaut (seperti WhatsApp Web), lalu menyediakan REST API supaya aplikasi lain bisa mengirim pesan, misalnya notifikasi resi dari logistik-web.

Isinya: antrean dengan batas kirim, cek nomor, opt-out (STOP/MULAI), webhook pesan masuk dan status kirim, serta lapisan API yang cocok langsung dengan logistik-web.

Dependensi hanya tiga: `baileys`, `pino`, `qrcode`. Server HTTP dan database memakai modul bawaan Node (`node:http`, `node:sqlite`), jadi tidak ada build native.

## Daftar isi

1. [Baca dulu: risiko blokir](#baca-dulu-risiko-blokir)
2. [Fitur dan batasan](#fitur-dan-batasan)
3. [Kebutuhan](#kebutuhan)
4. [Menjalankan](#menjalankan)
   - [VPS dengan Node dan systemd (cara utama)](#vps-dengan-node-dan-systemd-cara-utama)
   - [Lewat ARVEDEPLOY](#lewat-arvedeploy)
   - [Sementara, tanpa systemd](#sementara-tanpa-systemd)
   - [Docker (opsional)](#docker-opsional)
5. [Menautkan nomor](#menautkan-nomor)
6. [Konfigurasi](#konfigurasi)
7. [API utama (`/api`)](#api-utama-api)
8. [Integrasi logistik-web (`/v1`)](#integrasi-logistik-web-v1)
9. [Webhook](#webhook)
10. [Antrean dan batas kirim](#antrean-dan-batas-kirim)
11. [Opt-out: STOP dan MULAI](#opt-out-stop-dan-mulai)
12. [Akses untuk agen AI (MCP)](#akses-untuk-agen-ai-mcp)
13. [Daftar penerima, jatah, dan catatan kiriman](#daftar-penerima-jatah-dan-catatan-kiriman)
14. [Contoh integrasi dari aplikasi lain](#contoh-integrasi-dari-aplikasi-lain)
15. [Pemecahan masalah](#pemecahan-masalah)
16. [Keamanan](#keamanan)
17. [Pengembangan](#pengembangan)

## Baca dulu: risiko blokir

- **Baileys bukan API resmi WhatsApp.** Ia memakai protokol WhatsApp Web. Memakai klien tidak resmi bertentangan dengan Ketentuan Layanan WhatsApp, dan WhatsApp bisa memblokir nomor yang dipakai kapan saja.
- **Gateway ini tidak punya fitur mengakali deteksi** (rotasi nomor, jeda acak untuk menyamarkan pola, pemalsuan perangkat, dan sejenisnya), dan tidak akan ditambah. Yang ada adalah batas kirim, opt-out, dan cek nomor, yang mengurangi laporan spam dari penerima.
- Nomor paling aman kalau hanya mengirim pesan yang **ditunggu penerima**: konfirmasi pesanan, resi, status kiriman, balasan chat. Pesan massal atau promosi ke orang yang tidak pernah bertransaksi tetap bisa membuat nomor diblokir, berapa pun batas kirimnya.
- Untuk volume besar atau layanan yang tidak boleh berhenti, pakai [WhatsApp Business Platform (Cloud API)](https://developers.facebook.com/docs/whatsapp/cloud-api) resmi dari Meta.
- Pakai nomor khusus untuk gateway, bukan nomor pribadi.

## Fitur dan batasan

Fitur:

- Kunci terpisah per aplikasi dengan hak terbatas (`APP_KEYS`), dan batas percobaan kunci salah per IP.
- Login dengan scan QR (`GET /api/qr`, panel logistik-web, atau terminal) atau dengan pairing code.
- Sesi tersimpan di `DATA_DIR/session` dan menyambung ulang sendiri saat koneksi putus.
- Kirim teks, gambar, video, audio, dan dokumen (dari URL publik; alamat internal ditolak).
- Antrean SQLite: satu pesan per giliran dengan jarak tetap (`RATE_PER_MINUTE`), batas 24 jam (`RATE_PER_DAY`), coba ulang dengan jeda bertambah. Pesan yang tertinggal saat proses mati dikirim ulang saat start.
- `ref` / `idempotencyKey` mencegah pesan dobel.
- Cek nomor terdaftar di WhatsApp sebelum mengirim (`CHECK_NUMBER`).
- Antrean berhenti sendiri kalau WhatsApp sedang membatasi akun menghubungi chat baru.
- Opt-out: penerima membalas `STOP` dan tidak dikirimi lagi; `MULAI` untuk berlangganan kembali.
- Daftar penerima yang disetujui dan jatah harian per aplikasi, plus catatan semua permintaan kirim, termasuk yang ditolak.
- Pintu MCP (`POST /mcp`) supaya agen AI bisa mengirim teks dengan kunci yang dibatasi.
- Webhook `message.received`, `message.status`, `connection.update`, `optout.added`, `optout.removed`, ditandatangani HMAC-SHA256.
- Lapisan kompatibel logistik-web: `/v1/branches/{branchId}/session`, `/session/qr`, `/messages`.
- Log pesan dihapus otomatis setelah `LOG_RETENTION_DAYS`.

Batasan:

- **Satu nomor per gateway.** Semua permintaan memakai nomor yang sama. Untuk beberapa nomor, jalankan beberapa gateway dengan `DATA_DIR` dan port berbeda.
- Belum ada antarmuka web; semua lewat API, log, atau panel aplikasi yang memakainya.
- Satu sesi hanya boleh dipakai satu proses. Dua proses dengan sesi yang sama saling memutus.

## Kebutuhan

- Node.js 22.13 atau lebih baru (22, 24, 26, dan seterusnya), karena memakai `node:sqlite`. Sudah diuji di Node 22, 24, dan 26. `.nvmrc` memilih Node 22. Di Node yang lebih lama gateway berhenti dengan pesan `Node … terlalu lama`.
- Satu nomor WhatsApp (sebaiknya WhatsApp Business) di HP yang aktif untuk menautkan perangkat.
- Docker tidak wajib.

## Menjalankan

### VPS dengan Node dan systemd (cara utama)

Contoh untuk Ubuntu/Debian, dipasang di `/opt/wa-gateway` dan dijalankan oleh user khusus `wagateway`.

1. Pasang Node 22 kalau belum ada (cek dengan `node -v`):

   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs
   ```

2. Ambil kode dan pasang dependensi:

   ```bash
   sudo useradd --system --home-dir /opt/wa-gateway --shell /usr/sbin/nologin wagateway
   sudo mkdir -p /opt/wa-gateway && sudo chown wagateway:wagateway /opt/wa-gateway
   sudo -u wagateway git clone https://github.com/Ardiputra614/wa-gateway.git /opt/wa-gateway
   cd /opt/wa-gateway
   sudo -u wagateway npm ci --omit=dev
   sudo -u wagateway mkdir -p data
   ```

3. Isi konfigurasi:

   ```bash
   sudo -u wagateway cp .env.example .env
   openssl rand -hex 32          # salin hasilnya ke API_KEYS
   sudo -u wagateway nano .env
   sudo chmod 600 .env
   ```

4. Pasang service systemd supaya gateway jalan sendiri setelah server restart:

   ```bash
   sudo cp deploy/wa-gateway.service /etc/systemd/system/
   # kalau `which node` bukan /usr/bin/node, ubah ExecStart di file itu
   sudo systemctl daemon-reload
   sudo systemctl enable --now wa-gateway
   sudo systemctl status wa-gateway
   ```

5. Tautkan nomor (lihat [Menautkan nomor](#menautkan-nomor)), lalu cek:

   ```bash
   curl -H "Authorization: Bearer <API_KEY>" http://127.0.0.1:3000/api/status
   ```

Perintah sehari-hari:

```bash
sudo journalctl -u wa-gateway -f        # lihat log
sudo systemctl restart wa-gateway       # start ulang setelah mengubah .env
cd /opt/wa-gateway && sudo -u wagateway git pull && sudo -u wagateway npm ci --omit=dev && sudo systemctl restart wa-gateway   # update
```

Sesi WhatsApp dan database ada di `/opt/wa-gateway/data`; `git pull` tidak menyentuhnya. Kalau API diakses dari server lain, pasang reverse proxy (Nginx/Caddy) dengan HTTPS, atau isi `HOST=127.0.0.1` kalau hanya dipakai dari server yang sama.

### Lewat ARVEDEPLOY

ARVEDEPLOY belum punya preset "Node biasa", tetapi preset **Next.js (SSR)** menjalankan `.next/standalone/server.js` dengan Node. `npm run build` di repo ini (`scripts/build-standalone.mjs`) menyiapkan folder itu, jadi gateway bisa dipasang tanpa mengubah ARVEDEPLOY.

1. Di panel ARVEDEPLOY, buat project dari repo `wa-gateway`, branch `main`, preset **Next.js (SSR)**.
2. Di **Environment**, isi minimal `API_KEYS` (minimal 32 karakter kalau dipakai logistik-web). Tambahkan `WEBHOOK_URL` dan `WEBHOOK_SECRET` kalau perlu. Isi `PAIRING_PHONE=628xxx` hanya kalau ingin login dengan pairing code; kosongkan kalau nomor akan ditautkan dari panel logistik-web.
3. **Jangan isi `PORT`, `HOST`, dan `DATA_DIR`**, dan jangan menyalin isi `.env.example` ke Environment apa adanya. ARVEDEPLOY memberi port sendiri untuk setiap rilis (30000–39999); `PORT` yang diisi manual menimpa port itu dan health check gagal. `server.js` otomatis mendengar di `127.0.0.1` dan menyimpan sesi serta database di folder data permanen project (`$HOME/data`, terlihat di tab **File**).
4. Health check: `/health`. Versi Node mengikuti `.nvmrc` (22); ubah di Pengaturan build project kalau ingin versi lain.
5. Deploy, lalu tautkan nomor dari panel logistik-web, dari pairing code di `GET /api/status`, atau dari `GET /api/qr`.
6. Cek: `curl -H "Authorization: Bearer <API_KEY>" https://<domain-gateway>/api/status`.

Catatan:

- Sesi dan database ada di folder data project, jadi tidak hilang saat deploy ulang atau rollback, dan ikut `arvedeploy backup`.
- Setiap rilis ARVEDEPLOY berjalan sebagai user sistem yang berbeda dalam satu grup project. Gateway membuat file database dengan izin tulis untuk grup, dan saat mulai memulihkan sendiri file lama yang hanya bisa ditulis rilis sebelumnya (lihat [Pemecahan masalah](#pemecahan-masalah)).
- Saat deploy ulang tanpa downtime, rilis baru sebentar berjalan bersama rilis lama. Rilis baru mengambil alih sesi WhatsApp, rilis lama berhenti menyambung (status `replaced`) lalu dimatikan ARVEDEPLOY. Antrean mengambil pesan secara atomik, jadi satu pesan tidak dikirim dua kali.
- Jangan jalankan gateway dengan sesi yang sama di tempat lain (misalnya systemd di atas) bersamaan dengan versi ARVEDEPLOY.
- Saat start, log aplikasi selalu diawali `[wa-gateway] mulai: node …, host …, port …, data …`. Baris ini membantu kalau health check gagal.

### Sementara, tanpa systemd

```bash
cp .env.example .env   # isi API_KEYS
npm ci --omit=dev
node --env-file=.env --disable-warning=ExperimentalWarning src/index.js
```

### Docker (opsional)

```bash
cp .env.example .env   # isi API_KEYS
docker compose up -d --build
docker compose logs -f wa-gateway
```

`docker-compose.yml` hanya membuka port di `127.0.0.1`.

## Menautkan nomor

Pilih salah satu cara. Setelah tertaut, `GET /api/status` menunjukkan `"state": "open"`.

**Dari panel logistik-web:** buka pengaturan WhatsApp, pilih **Hubungkan**, lalu scan QR yang tampil dengan WhatsApp di HP > Perangkat tertaut > Tautkan perangkat. Kosongkan `PAIRING_PHONE` untuk cara ini.

**QR dari API:** ambil sebagai gambar:

```bash
curl -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/qr -o qr.png
```

QR berganti setiap sekitar 20 detik; ambil lagi kalau sudah kedaluwarsa. `GET /api/qr?format=text` memberi string QR mentah (`{"qr":"..."}`). Kalau QR belum ada atau nomor sudah tertaut, jawabannya `404`.

**Pairing code (paling mudah di VPS tanpa layar):** isi `PAIRING_PHONE=628xxxx`, start ulang gateway, lalu baca `whatsapp.pairingCode` di `GET /api/status`. Bisa juga diminta langsung:

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" -H "content-type: application/json" \
  -d '{"phone":"081234567890"}' http://localhost:3000/api/pairing-code
# {"code":"ABCD1234"}
```

Masukkan kode itu di WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon.

QR dan pairing code tidak ditulis ke log, karena siapa pun yang membacanya bisa ikut menautkan perangkat. Kalau memang ingin memakainya dari log, isi `LOG_LOGIN_CODES=true`, start ulang, lalu hapus lagi setelah nomor tertaut.

Isi folder `DATA_DIR` setara login WhatsApp: jangan dibagikan, dan backup kalau perlu.

## Konfigurasi

Semua lewat environment variable (`.env` untuk systemd/Node, Environment untuk ARVEDEPLOY). Contoh lengkap ada di `.env.example`.

| Variabel | Bawaan | Keterangan |
| --- | --- | --- |
| `API_KEYS` | (wajib, kecuali `APP_KEYS` diisi) | Kunci dengan **semua hak**, dipisah koma. Minimal 24 karakter; logistik-web butuh minimal 32. Buat dengan `openssl rand -hex 32`. |
| `APP_KEYS` | kosong | Kunci per aplikasi dengan hak terbatas: `nama:hak+hak:kunci`, dipisah koma. Lihat [Kunci per aplikasi](#kunci-per-aplikasi). |
| `AUTH_FAIL_LIMIT` | `20` | Percobaan kunci salah per IP dalam 10 menit sebelum dijawab `429`; `0` = tanpa batas. |
| `PORT` | `3000` | Port HTTP. **Kosongkan di ARVEDEPLOY.** |
| `HOST` | `0.0.0.0` | Alamat yang didengar; `127.0.0.1` kalau hanya diakses dari server yang sama. Di ARVEDEPLOY otomatis `127.0.0.1`. |
| `DATA_DIR` | `./data` | Folder sesi WhatsApp dan `gateway.db`. Di ARVEDEPLOY otomatis `$HOME/data`; jalur relatif ditaruh di bawah `$HOME`. |
| `WEBHOOK_URL` | kosong | Tujuan webhook. Kosong = webhook mati. |
| `WEBHOOK_SECRET` | kosong | Kunci tanda tangan webhook. Wajib kalau `WEBHOOK_URL` diisi. |
| `RATE_PER_MINUTE` | `20` | Jarak tetap antar pesan = 60 / nilai ini (detik). `20` berarti satu pesan tiap 3 detik. |
| `RATE_PER_DAY` | `1000` | Maksimal pesan terkirim per 24 jam; `0` = tanpa batas. |
| `MAX_ATTEMPTS` | `3` | Percobaan kirim sebelum pesan dianggap `failed`. |
| `RETRY_BASE_SECONDS` | `30` | Jeda coba ulang: 30, 60, 120 detik, dan seterusnya. |
| `CHECK_NUMBER` | `true` | Cek nomor terdaftar di WhatsApp sebelum kirim. `false` untuk melewati. |
| `DEFAULT_COUNTRY_CODE` | `62` | Pengganti awalan `0` pada nomor. |
| `MAX_MEDIA_MB` | `16` | Ukuran maksimal media yang diunduh dari URL. Lebih dari itu pesan `failed`. |
| `OPTOUT_KEYWORDS` | `STOP,BERHENTI,UNSUBSCRIBE` | Balasan penerima untuk berhenti. |
| `OPTIN_KEYWORDS` | `MULAI,START` | Balasan penerima untuk berlangganan kembali. |
| `OPTOUT_REPLY`, `OPTIN_REPLY` | teks bawaan | Balasan konfirmasi; isi kosong untuk tidak membalas. |
| `PAIRING_PHONE` | kosong | Nomor (628xxx) untuk login dengan pairing code. Kosongkan kalau menautkan dari logistik-web. |
| `LOG_RETENTION_DAYS` | `30` | Umur log pesan keluar dan masuk; `0` = simpan selamanya. |
| `APP_RECIPIENTS` | kosong | Daftar penerima yang disetujui per aplikasi: `nama:nomor+nomor`, dipisah koma. Aplikasi yang tidak ditulis tidak dibatasi (kecuali MCP, yang wajib diisi). |
| `APP_DAILY_LIMIT` | kosong | Jatah pesan per 24 jam per aplikasi: `nama:jumlah`, dipisah koma. Wajib untuk MCP. |
| `AUDIT_RETENTION_DAYS` | `365` | Umur catatan kiriman; `0` = tidak dihapus karena umur. Paling banyak 100.000 baris. |
| `LOG_LEVEL` | `info` | Level log: `debug`, `info`, `warn`, `error`. |
| `LOG_LOGIN_CODES` | `false` | `true` menulis QR dan pairing code ke log. |

Start ulang gateway setelah mengubah konfigurasi (ARVEDEPLOY: deploy ulang atau restart dari panel).

### Kunci per aplikasi

Beri setiap aplikasi kuncinya sendiri di `APP_KEYS`, hanya dengan hak yang dibutuhkan:

```dotenv
APP_KEYS=toko:send:<kunci1>,logistik:send+session:<kunci2>
```

| Hak | Boleh |
| --- | --- |
| `send` | Kirim, lihat, dan batalkan pesan **miliknya sendiri** (`/api/messages`, `/v1/.../messages`) |
| `inbound` | Baca pesan masuk (`/api/inbound`) |
| `optout` | Lihat dan ubah daftar opt-out (`/api/optouts`) |
| `session` | QR, pairing code, sambung, dan logout nomor (`/api/qr`, `/api/pairing-code`, `/api/logout`, `/v1/.../session`) |
| `mcp` | Pintu agen AI (`POST /mcp`). Hanya boleh digabung dengan `send`, lihat [Akses untuk agen AI](#akses-untuk-agen-ai-mcp) |

- `GET /api/status` dan `GET /v1/branches/{id}/session` boleh dibuka semua kunci yang benar. `pairingCode` hanya terisi untuk hak `session`.
- Rute di luar haknya dijawab `403`. Pesan aplikasi lain dijawab seolah tidak ada, dan `ref` yang sama di dua aplikasi tidak bentrok.
- logistik-web butuh `send+session`.
- Nama: huruf, angka, `_`, `-` (maks. 32). Nama yang sama boleh dipakai dua kunci, misalnya saat mengganti kunci.
- Memindahkan aplikasi dari `API_KEYS` ke `APP_KEYS`: pesan yang dulu dikirim dengan kunci lama tidak terlihat oleh kunci barunya dan `ref` lamanya tidak dikenali lagi, jadi pindahkan saat tidak ada pengiriman yang sedang diulang.

## API utama (`/api`)

Semua rute `/api/*` butuh header `Authorization: Bearer <API_KEY>` atau `x-api-key: <API_KEY>`. Jawaban berupa JSON; kesalahan berbentuk `{ "error": "pesan" }` dengan status `4xx`/`5xx`. Nomor boleh ditulis `0812...`, `+62 812...`, atau `62812...`.

| Metode | Rute | Keterangan |
| --- | --- | --- |
| GET | `/health` | Tanpa API key. `{ "ok": true }`; status WhatsApp ada di `/api/status` |
| GET | `/api/status` | Status koneksi, batas WhatsApp, isi antrean |
| GET | `/api/qr` | QR sebagai PNG; `?format=text` untuk string QR |
| POST | `/api/pairing-code` | Minta pairing code |
| POST | `/api/logout` | Keluar, hapus sesi, lalu siap ditautkan ulang |
| POST | `/api/messages` | Masukkan pesan ke antrean |
| GET | `/api/messages` | Daftar pesan; filter `status`, `to`, `limit` (maks. 200), `offset` |
| GET | `/api/messages/:id` | Detail dan status satu pesan |
| DELETE | `/api/messages/:id` | Batalkan pesan yang masih antre |
| GET | `/api/audit` | Catatan kiriman (hanya kunci `API_KEYS`); filter `app`, `to`, `outcome`, `limit`, `offset` |
| POST | `/mcp` | Server MCP untuk agen AI (kunci berhak `mcp`) |
| GET | `/api/inbound` | Pesan masuk; filter `from`, `limit`, `offset` |
| GET | `/api/optouts` | Daftar opt-out |
| POST | `/api/optouts` | Tambah nomor ke opt-out |
| DELETE | `/api/optouts/:phone` | Hapus nomor dari opt-out |

### Status

```bash
curl -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/status
```

```json
{
  "whatsapp": { "state": "open", "me": { "id": "6281111111111:12@s.whatsapp.net", "phone": "6281111111111", "name": "Toko" }, "hasQr": false, "pairingCode": null, "newChatCap": null, "reachoutTimelock": null },
  "queue": { "pausedReason": null, "ratePerMinute": 20, "ratePerDay": 1000, "sentLast24h": 12, "counts": { "sent": 10, "read": 2 } }
}
```

`whatsapp.state`: `starting`, `qr`, `pairing`, `open` (terhubung), `closed` (sedang menyambung ulang), `logged_out`, `replaced` (sesi dipakai proses lain). `queue.pausedReason`: `null`, `whatsapp_not_connected`, `whatsapp_reachout_limited`, atau `daily_limit_reached`.

### Kirim pesan

Isi `to` dan tepat satu dari `text`, `image`, `video`, `audio`, `document`. `ref` opsional (maks. 128 karakter): permintaan kedua dengan `ref` yang sama mengembalikan pesan pertama dengan status `200` dan `duplicate: true`, tanpa mengirim ulang.

```bash
curl -X POST http://localhost:3000/api/messages \
  -H "Authorization: Bearer $API_KEY" -H "content-type: application/json" \
  -d '{"to":"081234567890","text":"Paket RL123 sudah dikirim.","ref":"resi-RL123"}'
```

Jawaban `202`:

```json
{
  "message": {
    "id": "bdfc7983-8853-47f6-aa57-2ed0e9638761", "ref": "resi-RL123", "to": "6281234567890",
    "type": "text", "content": { "text": "Paket RL123 sudah dikirim." }, "status": "queued",
    "attempts": 0, "error": null, "waMessageId": null,
    "createdAt": "2026-12-16T04:49:36.188Z", "updatedAt": "2026-12-16T04:49:36.188Z",
    "sentAt": null, "deliveredAt": null, "readAt": null
  },
  "duplicate": false
}
```

Media diunduh oleh gateway. URL harus `http`/`https` di port bawaan (80/443) dan mengarah ke alamat internet publik; alamat internal (localhost, jaringan privat, metadata cloud) ditolak, juga lewat DNS atau redirect. Maksimal `MAX_MEDIA_MB`.

```json
{ "to": "081234567890", "image": { "url": "https://contoh.com/foto.jpg", "caption": "Bukti terima" } }
{ "to": "081234567890", "video": { "url": "https://contoh.com/video.mp4", "caption": "Unboxing" } }
{ "to": "081234567890", "audio": { "url": "https://contoh.com/pesan.ogg", "mimetype": "audio/ogg; codecs=opus" } }
{ "to": "081234567890", "document": { "url": "https://contoh.com/resi.pdf", "filename": "resi.pdf", "mimetype": "application/pdf" } }
```

Kesalahan yang mungkin: `400` (nomor atau isi tidak valid, teks lebih dari 4096 karakter), `401` (key salah), `403` (kunci tidak punya hak, atau nomor di luar `APP_RECIPIENTS`), `422` (penerima sudah opt-out), `429` (jatah `APP_DAILY_LIMIT` habis, atau terlalu banyak kunci salah dari IP ini; tunggu sesuai `Retry-After`).

Status pesan: `queued` → `sending` → `sent` → `delivered` → `read`, atau `failed` / `cancelled`. Alasan gagal ada di `error`, misalnya `nomor tidak terdaftar di WhatsApp` atau `alamat media tidak diizinkan`.

### Lihat dan batalkan pesan

```bash
curl -H "Authorization: Bearer $API_KEY" "http://localhost:3000/api/messages?status=failed&limit=20"
# {"messages":[{...}, ...]}

curl -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/messages/bdfc7983-8853-47f6-aa57-2ed0e9638761
# {"message":{...}}

curl -X DELETE -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/messages/bdfc7983-8853-47f6-aa57-2ed0e9638761
# {"message":{..., "status":"cancelled"}}   atau 409 kalau sudah tidak di antrean
```

### Pesan masuk

```bash
curl -H "Authorization: Bearer $API_KEY" "http://localhost:3000/api/inbound?from=081234567890"
```

```json
{ "messages": [ { "id": "3EB0...", "from": "6281234567890", "jid": "6281234567890@s.whatsapp.net", "isGroup": false, "pushName": "Budi", "type": "text", "text": "Halo", "timestamp": "2026-12-16T03:00:00.000Z" } ] }
```

### Opt-out lewat API

```bash
curl -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/optouts
# {"optouts":[{...}, ...]}

curl -X POST -H "Authorization: Bearer $API_KEY" -H "content-type: application/json" \
  -d '{"phone":"081234567890"}' http://localhost:3000/api/optouts
# {"phone":"6281234567890","optedOut":true}

curl -X DELETE -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/optouts/081234567890
# {"phone":"6281234567890","optedOut":false}   atau 404 kalau nomor tidak ada di daftar
```

### Logout

```bash
curl -X POST -H "Authorization: Bearer $API_KEY" http://localhost:3000/api/logout
# {"ok":true}
```

Perangkat tertaut diputus dan sesi dihapus. Gateway langsung menyiapkan QR baru untuk menautkan nomor lagi.

## Integrasi logistik-web (`/v1`)

logistik-web (RED Logistik) memanggil gateway dengan kontrak "WhatsApp gateway API v1" (`docs/decisions/WA-01-gateway-api.md` di repo logistik-web). wa-gateway menjawab kontrak itu langsung, berdampingan dengan `/api`, jadi tidak ada yang perlu diubah di logistik-web.

### Pengaturan di logistik-web

Isi di `.env` logistik-web (atau Environment server tempat logistik-web berjalan), lalu start ulang logistik-web:

```dotenv
WHATSAPP_GATEWAY_URL="https://wa.domain-anda.com"
WHATSAPP_GATEWAY_API_KEY="<kunci logistik di APP_KEYS gateway, hak send+session>"
```

- URL adalah alamat gateway **tanpa** `/api` atau `/v1`, harus `https` di production, tanpa user, password, `?`, atau `#`.
- Key minimal 32 karakter tanpa spasi, dan sama dengan kunci di `APP_KEYS` (hak `send+session`) atau `API_KEYS` gateway.
- Pakai **mode WhatsApp Perusahaan** (satu nomor untuk semua cabang, bawaan logistik-web). wa-gateway hanya memegang satu nomor; di mode per-cabang semua cabang akan terlihat memakai nomor yang sama.
- Kosongkan `PAIRING_PHONE` di gateway supaya QR tampil di panel logistik-web.
- Opsional: `WHATSAPP_DAILY_LIMIT` di logistik-web (bawaan 200 per 24 jam) membatasi dari sisi logistik-web; `RATE_PER_MINUTE` dan `RATE_PER_DAY` di gateway tetap berlaku. Isi `RATE_PER_MINUTE=6` di gateway kalau ingin jarak 10 detik antar pesan seperti yang diasumsikan logistik-web.

### Rute

Semua rute memakai `Authorization: Bearer <API_KEY>`, menjawab JSON dengan `Cache-Control: private, no-store`. `branchId` adalah bilangan bulat 1–2147483647 tanpa nol di depan (mode Perusahaan memakai `2147483647`); nilai lain dijawab `400`. Tanpa key yang benar dijawab `401`.

| Metode | Rute | Perilaku |
| --- | --- | --- |
| GET | `/v1/branches/{branchId}/session` | Status sesi |
| POST | `/v1/branches/{branchId}/session` | Memulai percobaan koneksi kalau belum ada, langsung menjawab status (tidak menunggu scan) |
| DELETE | `/v1/branches/{branchId}/session` | Logout dan hapus sesi; gateway lalu diam (status `disconnected`) sampai ada POST. Kalau sudah terputus tetap `200`. |
| GET | `/v1/branches/{branchId}/session/qr` | QR sebagai data URL PNG; `409` kalau belum ada, sudah kedaluwarsa, atau sudah terhubung |
| POST | `/v1/branches/{branchId}/messages` | Antrekan satu pesan teks; `202` kalau masuk antrean, `409` kalau WhatsApp belum terhubung |

Jawaban sesi (tepat tiga kolom):

```json
{ "branchId": 2147483647, "status": "connected", "phoneNumber": "+6281111111111" }
```

`status`: `disconnected` (sudah logout atau sesi dipakai proses lain), `connecting` (sedang menyambung atau menunggu pairing code), `qr` (QR siap di-scan), `connected`. `phoneNumber` hanya terisi saat `connected`.

Jawaban QR:

```json
{ "branchId": 2147483647, "qrDataUrl": "data:image/png;base64,iVBORw0KGgo...", "expiresAt": "2026-12-16T04:51:00.000Z" }
```

`expiresAt` sedikit lebih awal dari masa berlaku QR sebenarnya (QR pertama sekitar 60 detik, berikutnya sekitar 20 detik).

Kirim pesan:

```bash
curl -X POST https://wa.domain-anda.com/v1/branches/2147483647/messages \
  -H "Authorization: Bearer $API_KEY" -H "content-type: application/json" \
  -d '{"to":"+6281234567890","text":"Paket AWB123 sudah diterima.","idempotencyKey":"lms-wa-outbox-42"}'
# 202 {"id":"5a1c...","status":"queued","duplicate":false}
```

`idempotencyKey` disimpan sebagai `ref`, jadi permintaan ulang dengan kunci yang sama dijawab `202` dengan pesan yang sama dan tidak dikirim dua kali. Pesan ini juga terlihat di `GET /api/messages` dan memicu webhook `message.status`. Penerima yang sudah opt-out dijawab `422`.

Catatan perilaku:

- Semua `branchId` memakai nomor yang sama. `GET .../7/session` dan `GET .../2147483647/session` menunjukkan sesi yang sama.
- Setelah `DELETE`, gateway tidak menyambung sendiri sampai ada `POST .../session` (tombol Hubungkan di logistik-web). Kalau proses gateway di-restart, gateway mulai lagi seperti biasa dan menampilkan QR baru.

Kontrak ini dicek di `test/lms.test.js` dengan meniru panggilan klien logistik-web (`src/features/whatsapp/server/gateway.ts`) dan skema jawabannya (`contracts.ts`).

## Webhook

Kalau `WEBHOOK_URL` diisi, setiap event dikirim sebagai `POST` JSON:

```json
{ "event": "message.received", "data": { "id": "3EB0...", "from": "6281234567890", "jid": "6281234567890@s.whatsapp.net", "isGroup": false, "pushName": "Budi", "type": "text", "text": "Halo", "timestamp": "2026-12-16T03:00:00.000Z" }, "sentAt": "2026-12-16T03:00:00.500Z" }
{ "event": "message.status", "data": { "id": "8f0c...", "ref": "resi-RL123", "to": "6281234567890", "status": "delivered", "waMessageId": "3EB0...", "error": null }, "sentAt": "..." }
{ "event": "connection.update", "data": { "state": "open", "me": { "phone": "6281111111111" } }, "sentAt": "..." }
{ "event": "optout.added", "data": { "phone": "6281234567890", "source": "keyword" }, "sentAt": "..." }
```

Event lain: `optout.removed`. `source` bernilai `keyword` (penerima membalas) atau `api`. `from` bisa `null` kalau WhatsApp hanya memberi ID privasi (`@lid`); balas memakai `jid`.

Header yang dikirim:

- `x-wa-gateway-event`: nama event
- `x-wa-gateway-timestamp`: waktu kirim (detik Unix)
- `x-wa-gateway-signature`: `sha256=<hex>`, yaitu `HMAC-SHA256(WEBHOOK_SECRET, timestamp + "." + body)`

Balas dengan `2xx`. `5xx`, `408`, `429`, atau timeout dicoba ulang 3 kali (2, 10, 30 detik); `4xx` lain tidak dicoba ulang.

Verifikasi di Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'
const ts = req.headers['x-wa-gateway-timestamp']
const expected = 'sha256=' + createHmac('sha256', process.env.WA_WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex')
const given = String(req.headers['x-wa-gateway-signature'] || '')
const valid = given.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(given))
const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 5 * 60
```

Verifikasi di PHP/Laravel:

```php
$ts = $request->header('x-wa-gateway-timestamp');
$expected = 'sha256=' . hash_hmac('sha256', $ts . '.' . $request->getContent(), env('WA_WEBHOOK_SECRET'));
$valid = hash_equals($expected, (string) $request->header('x-wa-gateway-signature'));
$fresh = abs(now()->getTimestamp() - (int) $ts) < 5 * 60;
```

Pakai body mentah (bukan JSON yang sudah di-parse ulang) saat menghitung tanda tangan, dan tolak timestamp yang terlalu lama supaya permintaan lama tidak bisa diputar ulang.

## Antrean dan batas kirim

- Antrean mengirim satu pesan, lalu menunggu `60 / RATE_PER_MINUTE` detik sebelum pesan berikutnya. Jaraknya tetap dan tidak diacak.
- Kalau sudah `RATE_PER_DAY` pesan terkirim dalam 24 jam terakhir, antrean menunggu sampai kuota terbuka lagi. Pesan tidak hilang.
- Saat WhatsApp terputus atau sedang membatasi akun, antrean berhenti dan lanjut sendiri setelahnya. Alasannya ada di `queue.pausedReason` pada `GET /api/status`.
- Kegagalan sementara dicoba ulang sampai `MAX_ATTEMPTS` dengan jeda `RETRY_BASE_SECONDS` yang berlipat. Nomor yang tidak terdaftar di WhatsApp langsung `failed` tanpa dicoba ulang.
- Pesan yang sedang `sending` saat proses mati dikembalikan ke antrean setelah 2 menit.

## Opt-out: STOP dan MULAI

- Penerima yang membalas salah satu `OPTOUT_KEYWORDS` (bawaan `STOP`, `BERHENTI`, `UNSUBSCRIBE`; tidak peka huruf besar/kecil) masuk daftar opt-out dan menerima `OPTOUT_REPLY`.
- Membalas `OPTIN_KEYWORDS` (bawaan `MULAI`, `START`) menghapusnya dari daftar dan mengirim `OPTIN_REPLY`.
- Hanya berlaku untuk chat pribadi, bukan grup, dan hanya kalau seluruh isi pesan adalah kata kunci itu.
- Pesan baru ke nomor opt-out ditolak `422`; pesan yang sudah di antrean ditandai `failed`.
- Kelola juga lewat `GET/POST/DELETE /api/optouts`. Setiap perubahan memicu webhook `optout.added` / `optout.removed`.
- Sebutkan di pesan pertama ke penerima bahwa mereka bisa membalas STOP.

## Akses untuk agen AI (MCP)

Agen AI (misalnya Claude) bisa disambungkan ke `https://wa.domain-anda.com/mcp`. Beri kunci khusus, jangan pernah kunci `API_KEYS`:

```dotenv
APP_KEYS=claude:send+mcp:<kunci acak, buat dengan openssl rand -hex 32>
APP_RECIPIENTS=claude:081111111111+082222222222
APP_DAILY_LIMIT=claude:20
```

Gateway menolak start kalau kunci `mcp` tidak punya daftar penerima atau jatah harian, atau punya hak lain selain `send`.

Yang bisa dilakukan kunci ini:

- `kirim_pesan` (`to`, `text`, `ref` opsional): satu pesan teks ke nomor di daftar. Ditolak kalau WhatsApp belum terhubung.
- `status_pesan` (`id`): status pesan yang dikirim kunci ini.
- `info_kirim`: sambungan WhatsApp, sisa jatah, dan jumlah penerima yang disetujui.

Batas yang sama berlaku kalau kunci itu dipakai lewat `/api` atau `/v1`, dan media ditolak.

Sambungan memakai header `Authorization: Bearer <kunci>` (atau `x-api-key`), jadi klien harus bisa mengirim header tetap. Gateway tidak menyediakan OAuth. Protokol yang didukung: Streamable HTTP tanpa sesi, revisi `2025-03-26` sampai `2025-11-25`.

Simpan kunci hanya di pengaturan konektor, jangan ditempel di chat. **Mencabut akses:** hapus entri kunci itu beserta `APP_RECIPIENTS` dan `APP_DAILY_LIMIT`-nya, lalu start ulang. Pesan kunci itu yang masih antre ikut dibatalkan.

## Daftar penerima, jatah, dan catatan kiriman

- `APP_RECIPIENTS` dan `APP_DAILY_LIMIT` bisa dipakai aplikasi mana pun di `APP_KEYS`. Nama yang tidak ada di `APP_KEYS` atau format yang salah menghentikan gateway saat start, supaya salah ketik tidak membuka batas.
- Jatah dihitung dari pesan yang diterima dalam 24 jam terakhir, kecuali yang dibatalkan. `RATE_PER_DAY` tetap berlaku untuk gabungan semua aplikasi.
- Pesan antre dari nama aplikasi yang sudah tidak ada di `APP_KEYS`, atau ke nomor yang sudah dikeluarkan dari daftar, ditandai `failed`. Jadi mengganti nama aplikasi juga membatalkan antreannya.
- Catatan (`GET /api/audit`, hanya kunci `API_KEYS`) berisi `diterima`, `ditolak` beserta alasannya, `duplikat`, `dibatalkan`, `terkirim`, dan `gagal`. Isi pesan hanya disimpan untuk kunci `mcp`. Percobaan dengan API key yang salah ditulis ke log aplikasi, bukan ke catatan.

## Contoh integrasi dari aplikasi lain

**logistik-web:** cukup isi `WHATSAPP_GATEWAY_URL` dan `WHATSAPP_GATEWAY_API_KEY` seperti di [Integrasi logistik-web](#integrasi-logistik-web-v1).

**curl / aplikasi apa pun:** kirim satu permintaan saat status kiriman berubah, dengan `ref` unik per kejadian:

```bash
curl -X POST https://wa.domain-anda.com/api/messages \
  -H "Authorization: Bearer $WA_GATEWAY_KEY" -H "content-type: application/json" \
  -d '{"to":"081234567890","text":"Halo Budi, paket RL123 sedang diantar kurir.","ref":"RL123-diantar"}'
```

**Node.js:**

```js
const res = await fetch(`${process.env.WA_GATEWAY_URL}/api/messages`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${process.env.WA_GATEWAY_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({ to: '081234567890', text: 'Paket RL123 sudah tiba.', ref: 'RL123-tiba' }),
})
const { message } = await res.json() // simpan message.id
```

**PHP/Laravel:**

```php
$res = Http::withToken(env('WA_GATEWAY_KEY'))->post(env('WA_GATEWAY_URL') . '/api/messages', [
    'to' => '081234567890',
    'text' => 'Paket RL123 sudah tiba.',
    'ref' => 'RL123-tiba',
]);
$messageId = $res->json('message.id');
```

Simpan `message.id`, lalu perbarui status dari webhook `message.status` atau dari `GET /api/messages/:id`.

## Pemecahan masalah

| Gejala | Penyebab dan solusi |
| --- | --- |
| Build ARVEDEPLOY gagal, baris terakhir hanya `Node.js v2x.x.x` | Commit lama memakai `fs.cpSync`, yang ditolak sandbox build ARVEDEPLOY. Pastikan commit terbaru sudah terambil, lalu deploy ulang. |
| Health check ARVEDEPLOY gagal: `connection refused` | Buka log deploy, lihat baris di bawah **Application output**. Penyebabnya ada di baris-baris berikut. |
| `PERINGATAN: PORT=… bukan port dari ARVEDEPLOY`, atau port di baris `mulai` bukan 30000–39999 | `PORT` diisi di Environment dan menimpa port dari ARVEDEPLOY. Hapus `PORT` (juga `HOST`, `DATA_DIR`) dari Environment, lalu deploy ulang. |
| `attempt to write a readonly database` atau `file tidak bisa ditulis oleh proses ini` | File database dibuat versi lama dengan izin yang hanya bisa ditulis rilis pembuatnya. Versi sekarang memulihkannya sendiri saat start (log: `izin file database diperbaiki`), kecuali rilis lama masih berjalan (`masih dipakai rilis lain yang berjalan`). Kalau tetap muncul, jalankan sekali di VPS perintah yang tertulis di log, misalnya `sudo chgrp -R arvedeploy-app-<id> /var/lib/arvedeploy/apps/<id>/data && sudo chmod -R g+rwX /var/lib/arvedeploy/apps/<id>/data`, lalu deploy ulang. |
| `API_KEYS wajib diisi` atau `minimal 24 karakter` | Isi `API_KEYS` (logistik-web butuh minimal 32 karakter). |
| `WEBHOOK_SECRET wajib diisi` | `WEBHOOK_URL` diisi tanpa `WEBHOOK_SECRET`. Isi keduanya atau kosongkan keduanya. |
| `Node … terlalu lama` | Pakai Node 22.13 atau lebih baru (ARVEDEPLOY: Pengaturan build). |
| `gagal membuka database` (selain izin) | `DATA_DIR` menunjuk ke folder yang tidak bisa ditulis. Di ARVEDEPLOY hapus `DATA_DIR`. |
| `server HTTP gagal dibuka` | Port sudah dipakai proses lain, atau `HOST` salah. |
| logistik-web: server WhatsApp tidak dapat dihubungi, atau `404` | Cek `WHATSAPP_GATEWAY_URL` (tanpa `/api` atau `/v1`, `https`), key sama dengan salah satu `API_KEYS`, gateway versi terbaru sudah di-deploy, gateway bisa diakses dari server logistik-web, lalu start ulang logistik-web. |
| logistik-web: QR belum tersedia (`409`) | Gateway sedang menyambung atau QR sudah kedaluwarsa. Tunggu beberapa detik lalu muat ulang. Pastikan `PAIRING_PHONE` kosong. |
| `/api/status` menunjukkan `replaced` | Sesi yang sama dibuka proses lain (misalnya gateway kedua, atau rilis baru). Matikan salah satunya; gateway yang `replaced` berhenti menyambung. |
| `logged_out` | Perangkat diputus dari HP atau lewat logout. Tautkan ulang nomor. |
| Pesan `failed` dengan `not_on_whatsapp` | Nomor tujuan tidak terdaftar di WhatsApp. |
| Antrean tidak jalan, `pausedReason: daily_limit_reached` | Batas `RATE_PER_DAY` tercapai. Pesan dikirim saat kuota terbuka lagi. |
| `403` `API key ini tidak punya hak "..."` | Tambahkan hak itu ke kunci aplikasinya di `APP_KEYS`, lalu start ulang gateway. |
| `429` terlalu banyak percobaan | Ada aplikasi di IP itu yang memakai kunci salah. Perbaiki kuncinya; blokir hilang sendiri dalam 10 menit. Lewat proxy, pastikan `X-Forwarded-For` diteruskan supaya IP pemanggil terbaca. |
| Pesan media `failed` dengan `alamat media tidak diizinkan` | URL mengarah ke alamat internal atau port selain 80/443. Pakai URL publik. |

## Keamanan

- **Jangan bagikan API key** ke orang atau aplikasi yang tidak perlu, dan jangan taruh di kode frontend atau repo. Simpan di `.env` (izin `600`) atau Environment panel.
- **Ganti API key** kalau bocor, atau secara berkala, tanpa downtime: tambahkan kunci baru di samping yang lama (`API_KEYS=lama,baru`, atau entri `APP_KEYS` kedua dengan nama yang sama), start ulang gateway, pindahkan semua aplikasi (termasuk logistik-web) ke kunci baru, lalu hapus kunci lama dan start ulang lagi.
- Pakai kunci berbeda untuk setiap aplikasi lewat `APP_KEYS`, dengan hak sesedikit mungkin. Simpan kunci di `API_KEYS` (semua hak) hanya untuk Anda sendiri.
- Buka gateway ke internet hanya lewat HTTPS (reverse proxy atau ARVEDEPLOY).
- Untuk agen AI, pakai hanya kunci `send+mcp` dengan daftar penerima dan jatah kecil.
- Folder `DATA_DIR` berisi sesi login WhatsApp dan log pesan; jaga hak aksesnya dan jangan dibagikan.
- `WEBHOOK_SECRET` juga rahasia; verifikasi tanda tangan di penerima webhook.
- `POST /api/logout` atau `DELETE /v1/branches/{id}/session` memutus perangkat tertaut dan menghapus sesi.

## Pengembangan

```bash
npm install
npm test
```

Struktur:

```
src/
  index.js      titik masuk: cek versi Node lalu memuat main.js
  main.js       menyambungkan semua bagian dan menyalakan server
  config.js     membaca environment variable
  whatsapp.js   koneksi Baileys, login, kirim, event masuk dan status
  queue.js      antrean, batas kirim, coba ulang
  inbound.js    pesan masuk dan kata kunci opt-out
  webhook.js    pengiriman webhook bertanda tangan
  server.js     REST API /api
  send.js       batas penerima, jatah, dan catatan untuk semua jalur kirim
  mcp.js        server MCP untuk agen AI
  auth.js       API key, hak per aplikasi, batas percobaan kunci salah
  media.js      mengunduh media tanpa menjangkau alamat internal
  lms.js        lapisan kompatibel logistik-web /v1
  db.js         SQLite (node:sqlite) dan izin file database
  phone.js      normalisasi nomor
test/           tes node:test (tanpa koneksi WhatsApp sungguhan)
deploy/         contoh service systemd
scripts/        build-standalone.mjs untuk ARVEDEPLOY (npm run build)
```
