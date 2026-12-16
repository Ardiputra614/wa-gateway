// Mengirim event ke WEBHOOK_URL dengan tanda tangan HMAC-SHA256 supaya penerima bisa memastikan asalnya.
import { createHmac } from 'node:crypto'

export function sign(secret, timestamp, body) {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

export function createWebhook({ url, secret, logger, fetchImpl = globalThis.fetch, retryDelaysMs = [2000, 10000, 30000] }) {
  async function deliver(event, data) {
    if (!url) return false
    const body = JSON.stringify({ event, data, sentAt: new Date().toISOString() })
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      const timestamp = Math.floor(Date.now() / 1000).toString()
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-wa-gateway-event': event,
            'x-wa-gateway-timestamp': timestamp,
            'x-wa-gateway-signature': sign(secret, timestamp, body),
          },
          body,
          signal: AbortSignal.timeout(10000),
        })
        if (res.ok) return true
        // 4xx selain 408/429 berarti penerima menolak; tidak perlu dicoba ulang.
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          logger?.warn({ event, status: res.status }, 'webhook ditolak penerima')
          return false
        }
        logger?.warn({ event, status: res.status, attempt }, 'webhook gagal, dicoba ulang')
      } catch (err) {
        logger?.warn({ event, err: err.message, attempt }, 'webhook error, dicoba ulang')
      }
      if (attempt < retryDelaysMs.length) await wait(retryDelaysMs[attempt])
    }
    logger?.error({ event }, 'webhook gagal setelah semua percobaan')
    return false
  }

  return {
    // Tidak menunggu: pengiriman webhook tidak boleh menghambat antrean.
    emit(event, data) {
      deliver(event, data).catch((err) => logger?.error({ err: err.message }, 'webhook error'))
    },
    deliver,
  }
}
