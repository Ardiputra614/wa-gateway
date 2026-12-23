import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createClients, findClient, createAuthGuard, clientIp } from '../src/auth.js'
import { loadConfig, validateConfig } from '../src/config.js'

const FULL = 'kunci-penuh-untuk-tes-1234567'
const SEND = 'kunci-kirim-untuk-tes-1234567'
const clients = createClients({ apiKeys: [FULL], appKeys: [{ name: 'toko', scopes: ['send'], key: SEND }] })

test('findClient', () => {
  assert.equal(findClient(FULL, clients).app, null)
  assert.equal(findClient(SEND, clients).app, 'toko')
  assert.equal(findClient('lain', clients), null)
  assert.equal(findClient(undefined, clients), null)
})

test('kunci salah dibatasi per IP, kunci yang sudah dikenal tetap jalan', () => {
  let time = 0
  const auth = createAuthGuard({ clients, limit: 3, windowMs: 1000, now: () => time })
  assert.equal(auth(SEND, 'A').client.app, 'toko')
  for (let i = 0; i < 3; i++) assert.deepEqual(auth('salah', 'A'), {})
  assert.equal(auth('salah', 'A').retryAfter, 1)
  assert.ok(auth(SEND, 'A').client, 'aplikasi yang sudah dikenal dari IP ini tidak ikut terblokir')
  assert.ok(auth(FULL, 'A').retryAfter, 'tebakan yang kebetulan benar tidak bocor selama diblokir')
  assert.ok(auth(FULL, 'B').client, 'IP lain tidak terpengaruh')
  time = 1001
  assert.ok(auth(FULL, 'A').client)
})

test('permintaan tanpa kunci tidak dihitung, limit 0 mematikan pembatasan', () => {
  const auth = createAuthGuard({ clients, limit: 1 })
  for (let i = 0; i < 5; i++) assert.deepEqual(auth(undefined, 'A'), {})
  const off = createAuthGuard({ clients, limit: 0 })
  for (let i = 0; i < 50; i++) assert.deepEqual(off('salah', 'A'), {})
})

test('IP dari X-Forwarded-For hanya dipercaya dari proxy sendiri', () => {
  const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} })
  assert.equal(clientIp(req('127.0.0.1', '1.1.1.1, 8.8.8.8')), '8.8.8.8')
  assert.equal(clientIp(req('::ffff:127.0.0.1', '8.8.8.8')), '8.8.8.8')
  assert.equal(clientIp(req('9.9.9.9', '8.8.8.8')), '9.9.9.9')
  assert.equal(clientIp(req('127.0.0.1', 'ngawur')), '127.0.0.1')
  assert.equal(clientIp(req('127.0.0.1')), '127.0.0.1')
})

test('APP_KEYS dibaca dan diperiksa', () => {
  const load = (APP_KEYS, API_KEYS) => loadConfig({ APP_KEYS, API_KEYS })
  const ok = load(`toko:send:${SEND}, lms:send+session:${FULL}`)
  assert.deepEqual(ok.appKeys[1], { name: 'lms', scopes: ['send', 'session'], key: FULL })
  assert.deepEqual(validateConfig(ok), [])
  assert.deepEqual(validateConfig(loadConfig({ API_KEYS: FULL })), [])

  assert.equal(validateConfig(loadConfig({})).length, 1)
  const bad = [load(`toko:${SEND}`), load(`toko:kirim:${SEND}`), load(`toko:+:${SEND}`), load('toko:send:pendek'), load(`toko:send:${FULL}`, FULL)]
  for (const config of bad) {
    const problems = validateConfig(config)
    assert.equal(problems.length, 1, JSON.stringify(problems))
    assert.ok(!problems[0].includes(SEND) && !problems[0].includes(FULL), 'kunci tidak ikut tertulis')
  }
})
