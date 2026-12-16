import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { createQueue, PermanentError } from '../src/queue.js'
import { testConfig, fakeWa, fakeWebhook } from './helpers.js'

function setup({ wa = fakeWa(), config = {} } = {}) {
  let clock = 1_000_000
  const db = openDb(':memory:')
  const webhook = fakeWebhook()
  const queue = createQueue({ db, wa, webhook, config: testConfig(config), now: () => clock })
  return { db, wa, webhook, queue, tick: (ms) => { clock += ms }, now: () => clock }
}

test('jarak kirim mengikuti RATE_PER_MINUTE', () => {
  const { queue } = setup({ config: { ratePerMinute: 20 } })
  assert.equal(queue.intervalMs, 3000)
})

test('mengirim pesan dan memanggil webhook', async () => {
  const { db, wa, webhook, queue, now } = setup()
  const { message } = db.enqueue({ phone: '628111', type: 'text', content: { text: 'halo' }, now: now() })
  assert.deepEqual(await queue.processOne(), { action: 'sent', id: message.id })
  assert.equal(wa.sent[0].content.text, 'halo')
  assert.equal(db.getMessage(message.id).status, 'sent')
  assert.equal(webhook.events[0].data.status, 'sent')
  assert.deepEqual(await queue.processOne(), { action: 'idle' })
})

test('tidak mengirim saat WhatsApp belum terhubung', async () => {
  const { db, queue, now } = setup({ wa: fakeWa({ ready: false }) })
  db.enqueue({ phone: '628111', type: 'text', content: { text: 'halo' }, now: now() })
  assert.deepEqual(await queue.processOne(), { action: 'blocked', reason: 'whatsapp_not_connected' })
})

test('berhenti saat WhatsApp membatasi akun', async () => {
  const wa = fakeWa()
  wa.lock = { isActive: true, endsAt: null }
  const { db, queue, now } = setup({ wa })
  db.enqueue({ phone: '628111', type: 'text', content: { text: 'halo' }, now: now() })
  assert.equal((await queue.processOne()).reason, 'whatsapp_reachout_limited')
})

test('batas harian', async () => {
  const { db, queue, now } = setup({ config: { ratePerDay: 1 } })
  db.enqueue({ phone: '628111', type: 'text', content: { text: '1' }, now: now() })
  db.enqueue({ phone: '628111', type: 'text', content: { text: '2' }, now: now() })
  assert.equal((await queue.processOne()).action, 'sent')
  assert.deepEqual(await queue.processOne(), { action: 'blocked', reason: 'daily_limit_reached' })
})

test('penerima opt-out tidak dikirimi', async () => {
  const { db, wa, queue, now } = setup()
  const { message } = db.enqueue({ phone: '628111', type: 'text', content: { text: 'halo' }, now: now() })
  db.addOptOut('628111')
  assert.equal((await queue.processOne()).action, 'skipped')
  assert.equal(wa.sent.length, 0)
  assert.equal(db.getMessage(message.id).status, 'failed')
})

test('error sementara dicoba ulang dengan jeda, lalu gagal setelah batas percobaan', async () => {
  const wa = fakeWa({ send: async () => { throw new Error('timeout') } })
  const { db, queue, tick, now } = setup({ wa, config: { maxAttempts: 2, retryBaseSeconds: 10 } })
  const { message } = db.enqueue({ phone: '628111', type: 'text', content: { text: 'halo' }, now: now() })
  assert.equal((await queue.processOne()).action, 'retry')
  assert.equal((await queue.processOne()).action, 'idle', 'belum waktunya dicoba ulang')
  tick(10_000)
  assert.equal((await queue.processOne()).action, 'failed')
  const m = db.getMessage(message.id)
  assert.equal(m.status, 'failed')
  assert.equal(m.attempts, 2)
})

test('error permanen langsung gagal', async () => {
  const wa = fakeWa({ send: async () => { throw new PermanentError('nomor tidak terdaftar di WhatsApp') } })
  const { db, queue, now } = setup({ wa })
  const { message } = db.enqueue({ phone: '628111', type: 'text', content: { text: 'halo' }, now: now() })
  assert.equal((await queue.processOne()).action, 'failed')
  assert.equal(db.getMessage(message.id).error, 'nomor tidak terdaftar di WhatsApp')
})
