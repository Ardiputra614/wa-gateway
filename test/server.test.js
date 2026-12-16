import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createApp, parseMessageBody, checkApiKey } from '../src/server.js'
import { createQueue } from '../src/queue.js'
import { testConfig, fakeWa, fakeWebhook } from './helpers.js'

const KEY = 'kunci-rahasia-untuk-tes-123456'
let server, base, db

before(async () => {
  const config = testConfig()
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
  assert.equal((await res.json()).ok, true)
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

test('checkApiKey', () => {
  assert.equal(checkApiKey(KEY, [KEY]), true)
  assert.equal(checkApiKey('lain', [KEY]), false)
  assert.equal(checkApiKey(undefined, [KEY]), false)
})
