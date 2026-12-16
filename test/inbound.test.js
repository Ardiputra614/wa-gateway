import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { handleInbound } from '../src/inbound.js'
import { testConfig, fakeWa, fakeWebhook } from './helpers.js'

const base = { id: 'M1', jid: '628555@s.whatsapp.net', phone: '628555', isGroup: false, pushName: 'Budi', type: 'text', timestamp: 1000 }

test('STOP menambah opt-out dan MULAI menghapusnya', async () => {
  const db = openDb(':memory:')
  const wa = fakeWa()
  const webhook = fakeWebhook()
  const config = testConfig()
  await handleInbound({ msg: { ...base, text: ' stop ' }, db, wa, webhook, config })
  assert.equal(db.isOptedOut('628555'), true)
  assert.equal(wa.replies.length, 1)
  assert.ok(webhook.events.some((e) => e.event === 'optout.added'))
  assert.ok(webhook.events.some((e) => e.event === 'message.received'))

  await handleInbound({ msg: { ...base, id: 'M2', text: 'Mulai' }, db, wa, webhook, config })
  assert.equal(db.isOptedOut('628555'), false)
  assert.equal(db.listInbound().length, 2)
})

test('pesan grup tidak memicu opt-out', async () => {
  const db = openDb(':memory:')
  await handleInbound({ msg: { ...base, isGroup: true, jid: '123@g.us', text: 'STOP' }, db, wa: fakeWa(), webhook: fakeWebhook(), config: testConfig() })
  assert.equal(db.isOptedOut('628555'), false)
})
