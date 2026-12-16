# WA Gateway

Gateway WhatsApp ringan berbasis [Baileys](https://github.com/WhiskeySockets/Baileys) (Node.js). Menautkan satu nomor WhatsApp sebagai perangkat tertaut, lalu menyediakan REST API untuk aplikasi lain (misalnya notifikasi resi dari logistik-web), antrean dengan batas kirim, webhook pesan masuk dan status, serta daftar berhenti langganan (opt-out).

Dependensi hanya tiga: `baileys`, `pino`, `qrcode`. HTTP server dan database memakai modul bawaan Node (`node:http`, `node:sqlite`), jadi tidak ada build native.

## Baca dulu: risiko blokir

- **Baileys bukan API resmi WhatsApp.** Ia memakai protokol WhatsApp Web. Memakai klien tidak resmi bertentangan dengan Ketentuan Layanan WhatsApp, dan WhatsApp bisa memblokir nomor yang dipakai kapan saja.
- **Gateway ini tidak punya fitur mengakali deteksi** (rotasi nomor, jeda acak untuk menyamarkan pola, pemalsuan perangkat, dan sejenisnya), dan tidak akan ditambah. Yang ada adalah batas kirim, opt-out, dan cek nomor, yang mengurangi laporan spam dari penerima.
- Nomor paling aman kalau hanya mengirim pesan yang **ditunggu penerima**: konfirmasi pesanan, resi, status kiriman, balasan chat. Pesan massal atau promosi ke orang yang tidak pernah bertransaksi tetap bisa membuat nomor diblokir, berapa pun batas kirimnya.
- Untuk volume besar atau kebutuhan yang tidak boleh berhenti, pakai [WhatsApp Business Platform (Cloud API)](https://developers.facebook.com/docs/whatsapp/cloud-api) resmi dari Meta.
- Pakai nomor khusus untuk gateway, bukan nomor pribadi.

## Fitur

- Login dengan scan QR (terminal atau `GET /api/qr`) atau pairing code.
- Sesi tersimpan di `DATA_DIR/session`; menyambung ulang sendiri saat koneksi putus.
- Kirim teks, gambar, video, audio, dan dokumen (dari URL).
- Antrean SQLite: satu pesan per giliran dengan jarak tetap sesuai `RATE_PER_MINUTE`, batas 24 jam `RATE_PER_DAY`, coba ulang dengan jeda bertambah (`MAX_ATTEMPTS`, `RETRY_BASE_SECONDS`). Pesan yang tertinggal saat proses mati dikirim ulang saat start.
- `ref` untuk mencegah pesan dobel (misalnya nomor resi).
- Cek nomor terdaftar di WhatsApp sebelum mengirim (`CHECK_NUMBER`).
- Antrean berhenti sendiri kalau WhatsApp sedang membatasi akun menghubungi chat baru.
- Opt-out: penerima membalas `STOP`/`BERHENTI` dan tidak dikirimi lagi; `MULAI` untuk berlangganan kembali. Bisa juga dikelola lewat API.
- Webhook `message.received`, `message.status` (sent, delivered, read, failed), `connection.update`, `optout.added`, `optout.removed`, ditandatangani HMAC-SHA256 dan dicoba ulang kalau gagal.
- Log pesan keluar dan masuk, dihapus otomatis setelah `LOG_RETENTION_DAYS`.
- API key (bisa lebih dari satu), contoh service systemd, bisa dipasang lewat ARVEDEPLOY, Dockerfile opsional, tes.

## Kebutuhan

- Node.js 22.13 atau lebih baru: Node 22, 24, 26, dan seterusnya (butuh `node:sqlite`, yang tersedia tanpa flag sejak 22.13). Sudah diuji di Node 22, 24, dan 26. `.nvmrc` memilih Node 22. Docker tidak wajib.
- Satu nomor WhatsApp (sebaiknya WhatsApp Business) di HP yang aktif untuk menautkan perangkat.

## Menjalankan di VPS dengan Node (cara utama)

Contoh untuk Ubuntu/Debian, dipasang di `/opt/wa-gateway` dan dijalankan oleh user khusus `wagateway`.

1. Pasang Node 22 kalau belum ada (cek dengan `node -v`; versi 22.13 ke atas, termasuk 24, juga bisa):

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
   openssl rand -hex 24          # salin hasilnya ke API_KEYS
   sudo -u wagateway nano .env   # isi API_KEYS, dan PAIRING_PHONE kalau mau login dengan kode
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

5. Tautkan nomor (lihat bagian berikut), lalu cek:

   ```bash
   curl -H "x-api-key: <API_KEY>" http://127.0.0.1:3000/api/status
   ```

Perintah sehari-hari:

```bash
sudo journalctl -u wa-gateway -f        # lihat log (QR juga muncul di sini)
sudo systemctl restart wa-gateway       # start ulang setelah mengubah .env
cd /opt/wa-gateway && sudo -u wagateway git pull && sudo -u wagateway npm ci --omit=dev && sudo systemctl restart wa-gateway   # update
```

Sesi WhatsApp dan database ada di `/opt/wa-gateway/data`; update dengan `git pull` tidak menyentuhnya. Kalau API diakses dari server lain, pasang reverse proxy (Nginx/Caddy) dengan HTTPS, atau isi `HOST=127.0.0.1` kalau hanya dipakai dari server yang sama.

### Memasang lewat ARVEDEPLOY

ARVEDEPLOY belum punya preset "Node biasa", tetapi preset **Next.js (SSR)** menjalankan `.next/standalone/server.js` dengan Node. `npm run build` di repo ini (`scripts/build-standalone.mjs`) menyiapkan folder itu, jadi gateway bisa dipasang tanpa perubahan di ARVEDEPLOY.

1. Di panel ARVEDEPLOY, buat project baru dari repo `wa-gateway`, branch `main`, preset **Next.js (SSR)**.
2. Di Environment, isi minimal `API_KEYS` (setiap kunci minimal 24 karakter; tanpa ini gateway langsung berhenti dan health check gagal). Sebaiknya isi juga `PAIRING_PHONE=628xxx`, karena kode pairing lebih mudah dibaca di log daripada QR. Tambahkan `WEBHOOK_URL` dan `WEBHOOK_SECRET` kalau perlu.
3. Jangan isi `PORT`, `HOST`, dan `DATA_DIR`, dan jangan menyalin isi `.env.example` ke Environment apa adanya. `PORT` diberikan ARVEDEPLOY untuk setiap rilis; kalau diisi sendiri (misalnya `PORT=3000`), gateway mendengar di port yang salah dan health check gagal dengan `connection refused`. `server.js` otomatis menyimpan sesi WhatsApp dan database di folder data permanen project (`$HOME/data`, terlihat di tab **File**) dan hanya mendengar di `127.0.0.1`; Nginx ARVEDEPLOY yang meneruskan domain dengan HTTPS.
4. Health check: `/health`. Versi Node mengikuti `.nvmrc` (22); kalau ingin versi lain, ubah di Pengaturan build project.
5. Deploy, lalu buka log aplikasi di panel untuk mengambil pairing code (atau QR), dan masukkan di WhatsApp > Perangkat tertaut.
6. Cek: `curl -H "x-api-key: <API_KEY>" https://<domain-project>/api/status`.

Catatan:

- Sesi dan database ada di folder data project, jadi tidak hilang saat deploy ulang atau rollback, dan ikut `arvedeploy backup`.
- Saat deploy ulang tanpa downtime, rilis baru sebentar berjalan bersama rilis lama. Rilis baru mengambil alih sesi WhatsApp, rilis lama berhenti menyambung (status `replaced`) lalu dimatikan ARVEDEPLOY. Antrean mengambil pesan secara atomik, jadi satu pesan tidak dikirim oleh dua rilis.
- Jangan jalankan gateway dengan sesi yang sama di tempat lain (misalnya systemd di atas) bersamaan dengan versi ARVEDEPLOY.
- Kalau health check gagal (`connection refused`), buka log deploy dan lihat baris di bawah **Application output**. Baris pertama selalu `[wa-gateway] mulai: node …, host …, port …, data …`, lalu pesan kesalahannya. Penyebab yang umum:
  - **Port bukan 30000–39999** (ada baris `PERINGATAN: PORT=…`): `PORT` masih diisi di Environment dan menimpa port dari ARVEDEPLOY. Hapus `PORT` dari Environment, lalu deploy ulang.
  - **`attempt to write a readonly database`** atau **`file tidak bisa ditulis oleh proses ini`**: file database dibuat oleh versi gateway lama dengan izin yang hanya bisa ditulis rilis pembuatnya, sedangkan setiap rilis ARVEDEPLOY berjalan sebagai user berbeda dalam satu grup. Versi sekarang membuat file dengan izin tulis untuk grup, dan saat mulai otomatis menyalin file lama menjadi file baru yang bisa ditulis (isi antrean tetap ada), selama tidak ada rilis lain yang masih memakainya. Kalau log tetap menampilkan pesan ini, jalankan sekali di VPS perintah yang tertulis di log, misalnya `sudo chgrp -R arvedeploy-app-<id> /var/lib/arvedeploy/apps/<id>/data && sudo chmod -R g+rwX /var/lib/arvedeploy/apps/<id>/data`, lalu deploy ulang.
  - **`API_KEYS wajib diisi`** atau **`minimal 24 karakter`**: lengkapi di Environment.
  - **`Node … terlalu lama`**: pilih Node 22 atau lebih baru di Pengaturan build.
  - **`gagal membuka database`** karena hal lain: hapus `DATA_DIR` dari Environment.
- Kalau build gagal dengan baris terakhir hanya `Node.js v2x.x.x`, pastikan commit terbaru sudah terambil. Versi awal skrip build memakai `fs.cpSync`, yang ditolak sandbox build ARVEDEPLOY karena menyalin bit setgid folder.

### Menjalankan sementara (tanpa systemd)

```bash
cp .env.example .env   # isi API_KEYS
npm ci --omit=dev
node --env-file=.env --disable-warning=ExperimentalWarning src/index.js
```

### Opsi: Docker

```bash
cp .env.example .env   # isi API_KEYS
docker compose up -d --build
docker compose logs -f wa-gateway   # QR muncul di sini
```

`docker-compose.yml` hanya membuka port di `127.0.0.1`.

### Menautkan nomor

**QR:** buka WhatsApp di HP > Perangkat tertaut > Tautkan perangkat, lalu scan QR di log, atau buka:

```bash
curl -H "x-api-key: $API_KEY" http://localhost:3000/api/qr -o qr.png
```

**Pairing code (paling mudah di VPS):** isi `PAIRING_PHONE=628xxxx` di `.env`, jalankan `sudo systemctl restart wa-gateway`, lalu ambil kodenya dari `sudo journalctl -u wa-gateway -n 50`. Bisa juga lewat API:

```bash
curl -X POST -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{"phone":"081234567890"}' http://localhost:3000/api/pairing-code
```

Masukkan kode itu di WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon.

Setelah terhubung, `GET /api/status` menunjukkan `"state": "open"`. Isi folder `DATA_DIR` setara login WhatsApp: jangan dibagikan, dan backup kalau perlu. Jangan jalankan dua proses dengan sesi yang sama.

## Konfigurasi

Semua lewat environment variable. Lihat `.env.example` untuk daftar lengkap dan nilai bawaan.

| Variabel | Bawaan | Keterangan |
| --- | --- | --- |
| `API_KEYS` | (wajib) | Satu atau lebih kunci, min. 24 karakter, dipisah koma |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | Alamat HTTP |
| `DATA_DIR` | `./data` | Sesi WhatsApp dan `gateway.db` |
| `WEBHOOK_URL`, `WEBHOOK_SECRET` | kosong | Tujuan webhook dan kunci tanda tangan |
| `RATE_PER_MINUTE` | `20` | Jarak tetap antar pesan = 60 / nilai ini (detik) |
| `RATE_PER_DAY` | `1000` | Maksimal pesan terkirim per 24 jam; `0` = tanpa batas |
| `MAX_ATTEMPTS` | `3` | Percobaan kirim sebelum dianggap gagal |
| `RETRY_BASE_SECONDS` | `30` | Jeda coba ulang: 30 dtk, 60 dtk, 120 dtk, ... |
| `CHECK_NUMBER` | `true` | Cek nomor terdaftar di WhatsApp sebelum kirim |
| `DEFAULT_COUNTRY_CODE` | `62` | Pengganti awalan `0` |
| `OPTOUT_KEYWORDS`, `OPTIN_KEYWORDS` | `STOP,BERHENTI,UNSUBSCRIBE` / `MULAI,START` | Kata kunci dari penerima |
| `OPTOUT_REPLY`, `OPTIN_REPLY` | teks bawaan | Balasan konfirmasi; kosongkan untuk tidak membalas |
| `PAIRING_PHONE` | kosong | Login dengan pairing code |
| `LOG_RETENTION_DAYS` | `30` | Umur log; `0` = simpan selamanya |
| `LOG_LEVEL` | `info` | Level log pino |

## API

Semua rute `/api/*` butuh header `x-api-key: <kunci>` atau `Authorization: Bearer <kunci>`. Nomor boleh ditulis `0812...`, `+62 812...`, atau `62812...`.

| Metode | Rute | Keterangan |
| --- | --- | --- |
| GET | `/health` | Tanpa API key. `{ ok, whatsapp }` |
| GET | `/api/status` | Status koneksi, batas WhatsApp, isi antrean |
| GET | `/api/qr` | QR sebagai PNG; `?format=text` untuk string |
| POST | `/api/pairing-code` | `{ "phone": "08..." }` → `{ code }` |
| POST | `/api/logout` | Keluar dan hapus sesi |
| POST | `/api/messages` | Masukkan pesan ke antrean |
| GET | `/api/messages` | Daftar pesan; filter `status`, `to`, `limit`, `offset` |
| GET | `/api/messages/:id` | Detail dan status satu pesan |
| DELETE | `/api/messages/:id` | Batalkan pesan yang masih antre |
| GET | `/api/inbound` | Pesan masuk; filter `from`, `limit`, `offset` |
| GET | `/api/optouts` | Daftar opt-out |
| POST | `/api/optouts` | `{ "phone": "08..." }` tambah opt-out |
| DELETE | `/api/optouts/:phone` | Hapus dari opt-out |

### Kirim pesan

Isi tepat satu dari `text`, `image`, `video`, `audio`, `document`. `ref` opsional; permintaan kedua dengan `ref` yang sama mengembalikan pesan pertama (`200`, `duplicate: true`) dan tidak mengirim ulang.

```bash
curl -X POST http://localhost:3000/api/messages \
  -H "x-api-key: $API_KEY" -H "content-type: application/json" \
  -d '{"to":"081234567890","text":"Paket RL123 sudah dikirim.","ref":"resi-RL123"}'
```

```json
{ "to": "081234567890", "image": { "url": "https://contoh.com/foto.jpg", "caption": "Bukti terima" } }
{ "to": "081234567890", "document": { "url": "https://contoh.com/resi.pdf", "filename": "resi.pdf", "mimetype": "application/pdf" } }
```

Jawaban `202`:

```json
{ "message": { "id": "8f0c...", "ref": "resi-RL123", "to": "6281234567890", "type": "text", "status": "queued", "attempts": 0, ... }, "duplicate": false }
```

Status pesan: `queued` → `sending` → `sent` → `delivered` → `read`, atau `failed` / `cancelled`. Penerima yang sudah opt-out ditolak dengan `422`. URL media diunduh oleh gateway, jadi hanya pakai URL dari sistem Anda sendiri.

### Webhook

Setiap event dikirim sebagai `POST` JSON ke `WEBHOOK_URL`:

```json
{ "event": "message.received", "data": { "id": "3EB0...", "from": "6281234567890", "jid": "6281234567890@s.whatsapp.net", "isGroup": false, "pushName": "Budi", "type": "text", "text": "Halo", "timestamp": "2026-12-16T03:00:00.000Z" }, "sentAt": "..." }
{ "event": "message.status", "data": { "id": "8f0c...", "ref": "resi-RL123", "to": "6281234567890", "status": "delivered", "waMessageId": "3EB0...", "error": null }, "sentAt": "..." }
```

Event lain: `connection.update` (`state`: `qr`, `pairing`, `open`, `closed`, `logged_out`, `replaced`), `optout.added`, `optout.removed`. `from` bisa `null` kalau WhatsApp hanya memberi ID privasi (`@lid`); balas memakai `jid`.

Header: `x-wa-gateway-event`, `x-wa-gateway-timestamp`, `x-wa-gateway-signature: sha256=<hex>`, dengan tanda tangan `HMAC-SHA256(WEBHOOK_SECRET, timestamp + "." + body)`. Balas `2xx`; `5xx`, `408`, `429`, atau timeout dicoba ulang 3 kali, `4xx` lain tidak.

Verifikasi di Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'
const expected = 'sha256=' + createHmac('sha256', SECRET).update(`${req.headers['x-wa-gateway-timestamp']}.${rawBody}`).digest('hex')
const valid = timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-wa-gateway-signature'] || ''))
```

Verifikasi di PHP/Laravel:

```php
$expected = 'sha256=' . hash_hmac('sha256', $request->header('x-wa-gateway-timestamp') . '.' . $request->getContent(), env('WA_WEBHOOK_SECRET'));
$valid = hash_equals($expected, (string) $request->header('x-wa-gateway-signature'));
```

Tolak juga timestamp yang terlalu lama (misalnya lebih dari 5 menit) supaya permintaan lama tidak bisa diputar ulang.

## Cara kerja batas kirim

- Antrean mengirim satu pesan, lalu menunggu `60 / RATE_PER_MINUTE` detik sebelum pesan berikutnya. Jaraknya tetap dan tidak diacak.
- Kalau sudah `RATE_PER_DAY` pesan terkirim dalam 24 jam terakhir, antrean menunggu sampai kuota terbuka lagi. Pesan tidak hilang.
- Saat WhatsApp terputus atau sedang membatasi akun, antrean berhenti dan lanjut sendiri setelahnya. Alasannya terlihat di `queue.pausedReason` pada `GET /api/status`.
- Nomor yang tidak terdaftar di WhatsApp langsung `failed` tanpa dicoba ulang.

## Contoh integrasi notifikasi resi

Dari aplikasi lain (misalnya logistik-web), kirim satu permintaan saat status kiriman berubah, dengan `ref` unik per kejadian:

```bash
curl -X POST https://wa.domain-anda.com/api/messages \
  -H "Authorization: Bearer $WA_GATEWAY_KEY" -H "content-type: application/json" \
  -d '{"to":"081234567890","text":"Halo Budi, paket RL123 sedang diantar kurir.","ref":"RL123-diantar"}'
```

Simpan `message.id` yang dikembalikan, lalu perbarui status dari webhook `message.status`. Sebutkan di pesan pertama bahwa penerima bisa membalas STOP.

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
  server.js     REST API
  db.js         SQLite (node:sqlite)
  phone.js      normalisasi nomor
test/           tes node:test (tanpa koneksi WhatsApp sungguhan)
deploy/         contoh service systemd
scripts/        build-standalone.mjs untuk ARVEDEPLOY (npm run build)
```

## Keamanan

- Gunakan API key panjang dan acak; ganti kalau bocor (bisa beberapa kunci sekaligus selama rotasi).
- Jangan buka port langsung ke internet tanpa HTTPS.
- Folder `data/` berisi sesi login WhatsApp dan log pesan; jaga hak aksesnya.
- `POST /api/logout` memutus perangkat tertaut dan menghapus sesi.
