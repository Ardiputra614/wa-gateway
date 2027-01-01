import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createApp } from '../src/server.js'
import { createQueue } from '../src/queue.js'
import { loadConfig, validateConfig } from '../src/config.js'
import { fakeWa, fakeWebhook } from './helpers.js'

const FULL = 'kunci-penuh-untuk-tes-1234567'
const AGEN = 'kunci-agen-untuk-tes-12345678'
const ENV = {
  API_KEYS: FULL,
  APP_KEYS: `claude:send+mcp:${AGEN}`,
  APP_RECIPIENTS: 'claude:0811111111+62 822-2222-222',
  APP_DAILY_LIMIT: 'claude:2',
}
let server, base, db, wa, queue, config

before(async () => {
  config = { ...loadConfig(ENV), authFailLimit: 0 }
  assert.deepEqual(validateConfig(config), [])
  db = openDb(':memory:')
  wa = fakeWa()
  const webhook = fakeWebhook()
  queue = createQueue({ db, wa, webhook, config })
  server = createApp({ config, db, wa, queue, webhook })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const call = (path, { key = AGEN, headers, body, method = body ? 'POST' : 'GET' } = {}) => fetch(base + path, {
  method,
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
  body: body ? JSON.stringify(body) : undefined,
})
const rpc = async (method, params, opts) => (await call('/mcp', { ...opts, body: { jsonrpc: '2.0', id: 1, method, params } })).json()
const tool = async (name, args) => {
  const { result } = await rpc('tools/call', { name, arguments: args })
  return { error: result.isError, text: result.content[0].text }
}

test('konfigurasi kunci MCP wajib dibatasi dan salah ketik ditolak', () => {
  const problems = (env) => validateConfig(loadConfig({ ...ENV, ...env }))
  assert.equal(problems({ APP_RECIPIENTS: '' }).length, 1)
  assert.equal(problems({ APP_DAILY_LIMIT: '' }).length, 1)
  assert.equal(problems({ APP_KEYS: `claude:send+session+mcp:${AGEN}` }).length, 1)
  for (const env of [
    { APP_RECIPIENTS: `${ENV.APP_RECIPIENTS},toko:0811111111` },
    { APP_RECIPIENTS: `${ENV.APP_RECIPIENTS},claude:abc` },
    { APP_DAILY_LIMIT: 'claude:2,claude:0' },
  ]) assert.equal(problems(env).length, 1, JSON.stringify(env))
})

test('MCP hanya untuk kunci berhak mcp', async () => {
  assert.equal((await call('/mcp', { key: FULL, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 403)
  assert.equal((await call('/mcp', { key: 'salah', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401)
  assert.equal((await call('/mcp')).status, 405)
})

test('jabat tangan MCP dan daftar alat', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal((await call('/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202)
  assert.deepEqual((await rpc('tools/list')).result.tools.map((t) => t.name), ['kirim_pesan', 'status_pesan', 'info_kirim'])
  const baru = await call('/mcp', { headers: { 'mcp-protocol-version': '2026-07-28' }, body: { jsonrpc: '2.0', id: 1, method: 'server/discover' } })
  assert.equal(baru.status, 400)
})

test('daftar penerima, jatah harian, dan catatan', async () => {
  assert.equal((await tool('kirim_pesan', { to: '0899999999', text: 'x' })).error, true)
  wa.ready = false
  assert.equal((await tool('kirim_pesan', { to: '0811111111', text: 'x' })).error, true)
  wa.ready = true
  const satu = await tool('kirim_pesan', { to: '0811111111', text: 'halo', ref: 'a' })
  assert.equal(satu.error, false)
  const ulang = await tool('kirim_pesan', { to: '0811111111', text: 'halo', ref: 'a' })
  assert.equal(JSON.parse(ulang.text).duplicate, true)
  // Kunci yang sama lewat REST kena batas yang sama.
  assert.equal((await call('/api/messages', { body: { to: '0899999999', text: 'x' } })).status, 403)
  assert.equal((await call('/api/messages', { body: { to: '0811111111', image: { url: 'https://contoh.com/a.jpg' } } })).status, 403)
  assert.equal((await call('/v1/branches/1/messages', { body: { to: '0822 2222 222', text: 'dua' } })).status, 202)
  assert.equal((await call('/api/messages', { body: { to: '0811111111', text: 'tiga' } })).status, 429)
  assert.deepEqual(JSON.parse((await tool('info_kirim', {})).text), { whatsappTerhubung: true, jatahHarian: 2, sisaJatah: 0, penerimaDisetujui: 2 })
  assert.equal(JSON.parse((await tool('status_pesan', { id: JSON.parse(satu.text).id })).text).status, 'queued')

  assert.equal((await call('/api/audit')).status, 403)
  const { audit } = await (await call('/api/audit', { key: FULL })).json()
  assert.equal(audit.filter((e) => e.outcome === 'diterima').length, 2)
  // 5 dari tes ini, 1 dari kunci penuh yang mencoba /mcp di tes sebelumnya.
  assert.equal(audit.filter((e) => e.outcome === 'ditolak').length, 6)
  assert.equal(audit.filter((e) => e.outcome === 'duplikat').length, 1)
  assert.deepEqual(audit.find((e) => e.via === 'mcp' && e.outcome === 'diterima').content, { text: 'halo' })
})

test('antrean memeriksa ulang batas, lalu mencatat hasil kirim', async () => {
  assert.equal((await queue.processOne()).action, 'sent')
  config.appRecipients.get('claude').delete('628222222222')
  assert.equal((await queue.processOne()).action, 'skipped')
  assert.equal(db.listAudit({ outcome: 'terkirim' }).length, 1)
  assert.match(db.listAudit({ outcome: 'gagal' })[0].reason, /daftar penerima/)

  db.enqueue({ phone: '62811111111', type: 'text', content: { text: 'x' }, app: 'dicabut' })
  assert.equal((await queue.processOne()).action, 'skipped')
  assert.equal(wa.sent.length, 1)
})
