import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWebhook, sign } from '../src/webhook.js'

test('webhook ditandatangani HMAC', async () => {
  const calls = []
  const webhook = createWebhook({
    url: 'https://contoh.test/hook',
    secret: 'rahasia',
    fetchImpl: async (url, opts) => { calls.push(opts); return { ok: true, status: 200 } },
  })
  assert.equal(await webhook.deliver('message.received', { id: 'x' }), true)
  const h = calls[0].headers
  assert.equal(h['x-wa-gateway-event'], 'message.received')
  assert.equal(h['x-wa-gateway-signature'], sign('rahasia', h['x-wa-gateway-timestamp'], calls[0].body))
})

test('webhook dicoba ulang saat 5xx, tidak saat 4xx', async () => {
  let n = 0
  const retrying = createWebhook({ url: 'https://x.test', secret: 's', retryDelaysMs: [1, 1], fetchImpl: async () => { n++; return { ok: n === 3, status: n === 3 ? 200 : 503 } } })
  assert.equal(await retrying.deliver('e', {}), true)
  assert.equal(n, 3)

  let m = 0
  const rejecting = createWebhook({ url: 'https://x.test', secret: 's', retryDelaysMs: [1, 1], fetchImpl: async () => { m++; return { ok: false, status: 400 } } })
  assert.equal(await rejecting.deliver('e', {}), false)
  assert.equal(m, 1)
})

test('tanpa WEBHOOK_URL tidak mengirim apa-apa', async () => {
  const webhook = createWebhook({ url: '', secret: '' })
  assert.equal(await webhook.deliver('e', {}), false)
})
