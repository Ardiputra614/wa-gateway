// Meniru panggilan logistik-web (src/features/whatsapp/server/gateway.ts) dan memeriksa
// jawaban terhadap skema di contracts.ts mereka (gatewaySessionSchema, gatewayQrSchema).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createApp } from '../src/server.js'
import { createQueue } from '../src/queue.js'
import { parseBranchId } from '../src/lms.js'
import { testConfig, fakeWebhook } from './helpers.js'

const KEY = 'kunci-rahasia-logistik-web-minimal-32-karakter'
const COMPANY = 2147483647
let server, base, db, wa

function fakeWa() {
  return {
    state: 'qr',
    qr: 'QR-ISI-CONTOH',
    qrAt: Date.now(),
    me: null,
    connects: 0,
    disconnects: 0,
    isReady() { return this.state === 'open' },
    reachoutTimelock() { return null },
    status() { return { state: this.state, me: this.me } },
    qrExpiresAt() { return this.qr ? this.qrAt + 55000 : null },
    connect() { this.connects += 1; if (this.state === 'logged_out') this.state = 'starting' },
    async disconnect() { this.disconnects += 1; this.state = 'logged_out'; this.qr = null; this.me = null },
    async send() { return 'WAID1' },
  }
}

before(async () => {
  const config = testConfig({ apiKeys: [KEY] })
  db = openDb(':memory:')
  wa = fakeWa()
  const queue = createQueue({ db, wa, webhook: fakeWebhook(), config })
  server = createApp({ config, db, wa, queue, webhook: fakeWebhook() })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

// Sama seperti logistik-web: Bearer, Accept JSON, tanpa body untuk POST/DELETE sesi.
const lms = (path, method = 'GET', body) => fetch(`${base}/v1/branches/${path}`, {
  method,
  redirect: 'error',
  headers: {
    Authorization: `Bearer ${KEY}`,
    Accept: 'application/json',
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  },
  body: body ? JSON.stringify(body) : undefined,
})

function assertSession(data, branchId) {
  assert.deepEqual(Object.keys(data).sort(), ['branchId', 'phoneNumber', 'status'])
  assert.equal(data.branchId, branchId)
  assert.ok(['disconnected', 'connecting', 'qr', 'connected'].includes(data.status))
  if (data.status === 'connected') assert.match(data.phoneNumber, /^\+[1-9]\d{7,14}$/)
  else assert.equal(data.phoneNumber, null)
}

test('branchId harus bilangan bulat kanonik 1..2147483647', () => {
  assert.equal(parseBranchId('7'), 7)
  assert.equal(parseBranchId(String(COMPANY)), COMPANY)
  assert.equal(parseBranchId('2147483648'), null)
  assert.equal(parseBranchId('07'), null)
  assert.equal(parseBranchId('0'), null)
  assert.equal(parseBranchId('abc'), null)
})

test('tanpa key atau key salah ditolak', async () => {
  const res = await fetch(`${base}/v1/branches/7/session`)
  assert.equal(res.status, 401)
  const bad = await fetch(`${base}/v1/branches/7/session`, { headers: { Authorization: 'Bearer salah' } })
  assert.equal(bad.status, 401)
})

test('status sesi, QR, kirim pesan, dan logout sesuai kontrak logistik-web', async () => {
  // QR sedang tampil
  let res = await lms(`${COMPANY}/session`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /application\/json/)
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  assertSession(await res.json(), COMPANY)

  res = await lms(`${COMPANY}/session/qr`)
  assert.equal(res.status, 200)
  const qr = await res.json()
  assert.deepEqual(Object.keys(qr).sort(), ['branchId', 'expiresAt', 'qrDataUrl'])
  assert.equal(qr.branchId, COMPANY)
  assert.match(qr.qrDataUrl, /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/)
  assert.ok(qr.qrDataUrl.length <= 180000)
  const exp = Date.parse(qr.expiresAt)
  assert.ok(exp > Date.now() && exp <= Date.now() + 5 * 60000)

  // Belum terhubung: kirim pesan dijawab 409 (logistik-web: not_connected)
  const msg = { to: '+6281234567890', text: 'Paket AWB123 sudah diterima', idempotencyKey: 'lms-wa-outbox-1' }
  res = await lms(`${COMPANY}/messages`, 'POST', msg)
  assert.equal(res.status, 409)

  // Terhubung
  wa.state = 'open'
  wa.qr = null
  wa.me = { phone: '6289876543210' }
  res = await lms(`${COMPANY}/session`, 'POST')
  assert.equal(res.status, 200)
  const s = await res.json()
  assertSession(s, COMPANY)
  assert.equal(s.status, 'connected')
  assert.equal(s.phoneNumber, '+6289876543210')

  res = await lms(`${COMPANY}/session/qr`)
  assert.equal(res.status, 409)

  res = await lms(`${COMPANY}/messages`, 'POST', msg)
  assert.equal(res.status, 202)
  const first = await res.json()
  res = await lms(`${COMPANY}/messages`, 'POST', msg)
  assert.equal(res.status, 202)
  assert.equal((await res.json()).id, first.id)
  const stored = db.getMessage(first.id)
  assert.equal(stored.to, '6281234567890')
  assert.equal(stored.ref, 'lms-wa-outbox-1')

  // Cabang lain memakai nomor yang sama
  res = await lms('7/session')
  assert.equal((await res.json()).phoneNumber, '+6289876543210')

  // Logout, lalu DELETE kedua tetap sukses (no-op)
  res = await lms(`${COMPANY}/session`, 'DELETE')
  assert.equal(res.status, 200)
  assert.equal((await res.json()).status, 'disconnected')
  res = await lms(`${COMPANY}/session`, 'DELETE')
  assert.equal(res.status, 200)
  assert.equal(wa.disconnects, 2)

  // POST memulai lagi percobaan koneksi dan langsung menjawab
  res = await lms(`${COMPANY}/session`, 'POST')
  assert.equal(res.status, 200)
  assert.equal((await res.json()).status, 'connecting')
})

test('branchId tidak valid dan pesan kosong ditolak', async () => {
  assert.equal((await lms('0/session')).status, 400)
  assert.equal((await lms('abc/session')).status, 400)
  wa.state = 'open'
  assert.equal((await lms('7/messages', 'POST', { to: '+6281234567890', text: '' })).status, 400)
  assert.equal((await lms('7/messages', 'POST', { to: '12', text: 'hai' })).status, 400)
})
