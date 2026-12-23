import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createApp, parseMessageBody } from '../src/server.js'
import { createQueue } from '../src/queue.js'
import { testConfig, fakeWa, fakeWebhook } from './helpers.js'

const KEY = 'kunci-rahasia-untuk-tes-123456'
const TOKO = 'kunci-toko-untuk-tes-1234567890'
const KASIR = 'kunci-kasir-untuk-tes-123456789'
let server, base, db

before(async () => {
  const config = testConfig({
    authFailLimit: 5,
    appKeys: [{ name: 'toko', scopes: ['send'], key: TOKO }, { name: 'kasir', scopes: ['send', 'inbound'], key: KASIR }],
  })
  db = openDb(':memory:')
  const wa = fakeWa()
  const webhook = fakeWebhook()
  const queue = createQueue({ db, wa, webhook, config })
  server = createApp({ config, db, wa, queue, webhook })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const api = (path, opts = {}) => fetch(base + path, { ...opts, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...opts.headers } })

test('health tanpa API key', async () => {
  const res = await fetch(base + '/health')
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true }, 'status WhatsApp tidak tampil untuk umum')
})

test('API menolak tanpa key yang benar', async () => {
  assert.equal((await fetch(base + '/api/status')).status, 401)
  assert.equal((await fetch(base + '/api/status', { headers: { 'x-api-key': 'salah' } })).status, 401)
  assert.equal((await fetch(base + '/api/status', { headers: { 'x-api-key': KEY } })).status, 200)
})

test('kirim pesan masuk antrean, ref ganda tidak dobel', async () => {
  const res = await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: '0812 3456 7890', text: 'Paket Anda sudah dikirim', ref: 'resi-99' }) })
  assert.equal(res.status, 202)
  const { message } = await res.json()
  assert.equal(message.to, '6281234567890')
  assert.equal(message.status, 'queued')

  const again = await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: '081234567890', text: 'x', ref: 'resi-99' }) })
  assert.equal(again.status, 200)
  assert.equal((await again.json()).message.id, message.id)

  const got = await api(`/api/messages/${message.id}`)
  assert.equal((await got.json()).message.id, message.id)
  assert.equal((await api(`/api/messages/${message.id}`, { method: 'DELETE' })).status, 200)
})

test('validasi isi pesan', async () => {
  assert.equal((await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: '0812345678', text: '' }) })).status, 400)
  assert.equal((await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: 'abc', text: 'x' }) })).status, 400)
  assert.equal((await api('/api/messages', { method: 'POST', body: '{rusak' })).status, 400)
  assert.equal((await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: '0812345678', image: { url: 'file:///etc/passwd' } }) })).status, 400)
  assert.equal((await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: '0812345678', image: { url: 'http://127.0.0.1/' } }) })).status, 400)
})

test('opt-out lewat API memblokir pengiriman', async () => {
  assert.equal((await api('/api/optouts', { method: 'POST', body: JSON.stringify({ phone: '0819999999' }) })).status, 200)
  const res = await api('/api/messages', { method: 'POST', body: JSON.stringify({ to: '0819999999', text: 'promo' }) })
  assert.equal(res.status, 422)
  assert.equal((await api('/api/optouts/0819999999', { method: 'DELETE' })).status, 200)
})

test('parseMessageBody', () => {
  assert.deepEqual(parseMessageBody({ document: { url: 'https://x/a.pdf', filename: 'a.pdf' } }), { type: 'document', content: { url: 'https://x/a.pdf', filename: 'a.pdf' } })
  assert.throws(() => parseMessageBody({ text: 'a', image: { url: 'https://x' } }))
})

const as = (key, path, opts = {}) => api(path, { ...opts, headers: { authorization: `Bearer ${key}` } })
const post = (key, path, body) => as(key, path, { method: 'POST', body: JSON.stringify(body) })

test('kunci aplikasi hanya punya hak yang diberikan', async () => {
  for (const [method, path] of [['GET', '/api/inbound'], ['GET', '/api/qr'], ['POST', '/api/pairing-code'], ['POST', '/api/logout'],
    ['GET', '/api/optouts'], ['DELETE', '/api/optouts/0812345678'], ['DELETE', '/v1/branches/1/session'], ['POST', '/v1/branches/1/session'],
    ['GET', '/v1/branches/1/session/qr']]) {
    assert.equal((await as(TOKO, path, { method })).status, 403, `${method} ${path}`)
  }
  assert.equal((await as(TOKO, '/api/status')).status, 200)
  assert.equal((await as(TOKO, '/v1/branches/1/session')).status, 200)
  assert.equal((await as(KASIR, '/api/inbound')).status, 200)
  assert.equal((await api('/api/inbound')).status, 200, 'API_KEYS tetap punya semua hak')
  assert.equal((await as(TOKO, '/api/tidak-ada')).status, 404)
})

test('kunci aplikasi hanya melihat pesannya sendiri, ref tidak bentrok', async () => {
  const kirim = async (key) => (await (await post(key, '/api/messages', { to: '081200000001', text: 'x', ref: 'sama' })).json())
  const toko = await kirim(TOKO)
  const kasir = await kirim(KASIR)
  assert.equal(kasir.duplicate, false)
  assert.notEqual(kasir.message.id, toko.message.id)
  assert.equal(kasir.message.ref, 'sama')
  assert.equal((await kirim(TOKO)).message.id, toko.message.id)

  const list = async (key) => (await (await as(key, '/api/messages')).json()).messages.map((m) => m.id)
  assert.deepEqual(await list(TOKO), [toko.message.id])
  assert.ok((await list(KEY)).includes(toko.message.id) && (await list(KEY)).includes(kasir.message.id))
  assert.equal((await as(TOKO, `/api/messages/${kasir.message.id}`)).status, 404)
  assert.equal((await as(TOKO, `/api/messages/${kasir.message.id}`, { method: 'DELETE' })).status, 409)
  assert.equal((await as(KASIR, `/api/messages/${kasir.message.id}`, { method: 'DELETE' })).status, 200)

  const lms = async (key) => (await (await post(key, '/v1/branches/1/messages', { to: '081200000001', text: 'x', idempotencyKey: 'lms-1' })).json())
  const a = await lms(TOKO)
  assert.equal((await lms(TOKO)).id, a.id)
  assert.notEqual((await lms(KASIR)).id, a.id)
})

// Terakhir, karena IP tes ikut terblokir.
test('terlalu banyak kunci salah dijawab 429, kunci yang sudah dipakai tetap jalan', async () => {
  let res
  for (let i = 0; i < 6; i++) res = await as('salah', '/api/status')
  assert.equal(res.status, 429)
  assert.ok(Number(res.headers.get('retry-after')) > 0)
  assert.equal((await api('/api/status')).status, 200)
})
