// Antrean kirim: satu pesan per giliran, jarak tetap sesuai RATE_PER_MINUTE, plus batas harian dan coba ulang.

export class PermanentError extends Error {
  constructor(message, code = 'permanent') {
    super(message)
    this.code = code
  }
}

const DAY = 24 * 60 * 60 * 1000

export function createQueue({ db, wa, webhook, config, logger, now = () => Date.now() }) {
  const intervalMs = Math.ceil(60000 / config.ratePerMinute)
  let timer = null
  let stuckTimer = null
  let running = false
  let pausedReason = null
  let wakeUp = null

  function statusPayload(msg) {
    return { id: msg.id, ref: msg.ref, to: msg.to, status: msg.status, waMessageId: msg.waMessageId, error: msg.error }
  }

  function blockedReason() {
    if (!wa.isReady()) return 'whatsapp_not_connected'
    const lock = wa.reachoutTimelock?.()
    if (lock?.isActive && (!lock.endsAt || lock.endsAt > now())) return 'whatsapp_reachout_limited'
    if (config.ratePerDay > 0 && db.countSentSince(now() - DAY) >= config.ratePerDay) return 'daily_limit_reached'
    return null
  }

  function record(msg, outcome, reason = null) {
    db.addAudit({ app: msg.app, via: 'antrean', phone: msg.to, type: msg.type, outcome, reason, messageId: msg.id, at: now() })
  }

  // Batas diperiksa lagi saat mengirim, supaya kunci atau nomor yang sudah dicabut tidak
  // tetap dikirim dari antrean.
  function refusal(msg) {
    if (db.isOptedOut(msg.to)) return 'penerima sudah berhenti berlangganan (opt-out)'
    if (!msg.app) return null
    if (!config.appKeys.some((a) => a.name === msg.app)) return 'kunci aplikasi pengirim sudah dicabut'
    const allowed = config.appRecipients?.get(msg.app)
    if (allowed && !allowed.has(msg.to)) return 'nomor tujuan tidak ada di daftar penerima yang disetujui'
    return null
  }

  // Memproses satu pesan. Mengembalikan apa yang terjadi supaya mudah dites.
  async function processOne() {
    const reason = blockedReason()
    pausedReason = reason
    if (reason) return { action: 'blocked', reason }

    const msg = db.nextDue(now())
    if (!msg) return { action: 'idle' }

    const refused = refusal(msg)
    if (refused) {
      db.markFailed(msg.id, refused, now())
      record(msg, 'gagal', refused)
      const failed = db.getMessage(msg.id)
      webhook.emit('message.status', statusPayload(failed))
      return { action: 'skipped', id: msg.id }
    }

    if (!db.claim(msg.id, now())) return { action: 'idle' }
    const attempts = msg.attempts + 1
    try {
      const waMessageId = await wa.send(msg.to, msg.type, msg.content)
      db.markSent(msg.id, waMessageId, now())
      record(msg, 'terkirim')
      const sent = db.getMessage(msg.id)
      webhook.emit('message.status', statusPayload(sent))
      logger?.info({ id: msg.id, to: msg.to }, 'pesan terkirim')
      return { action: 'sent', id: msg.id }
    } catch (err) {
      const permanent = err instanceof PermanentError
      if (permanent || attempts >= config.maxAttempts) {
        db.markFailed(msg.id, err.message, now())
        record(msg, 'gagal', err.message)
        webhook.emit('message.status', statusPayload(db.getMessage(msg.id)))
        logger?.warn({ id: msg.id, err: err.message }, 'pesan gagal')
        return { action: 'failed', id: msg.id }
      }
      const delay = config.retryBaseSeconds * 1000 * 2 ** (attempts - 1)
      db.markRetry(msg.id, err.message, now() + delay, now())
      logger?.warn({ id: msg.id, err: err.message, retryInMs: delay }, 'pesan dicoba ulang nanti')
      return { action: 'retry', id: msg.id }
    }
  }

  async function loop() {
    if (!running) return
    let next = 1000
    try {
      const result = await processOne()
      if (result.action === 'sent' || result.action === 'failed' || result.action === 'retry') next = intervalMs
      else if (result.action === 'skipped') next = 0
      else if (result.action === 'blocked') next = result.reason === 'daily_limit_reached' ? 60000 : 2000
    } catch (err) {
      logger?.error({ err: err.message }, 'error di antrean')
      next = 5000
    }
    if (!running) return
    await new Promise((resolve) => {
      wakeUp = next >= intervalMs ? null : resolve
      timer = setTimeout(resolve, next)
    })
    wakeUp = null
    loop()
  }

  return {
    intervalMs,
    processOne,
    start() {
      if (running) return
      running = true
      const requeue = () => {
        const n = db.requeueStuck(now())
        if (n) logger?.info({ count: n }, 'pesan yang tertinggal dikembalikan ke antrean')
      }
      requeue()
      stuckTimer = setInterval(requeue, 60000)
      loop()
    },
    stop() {
      running = false
      clearTimeout(timer)
      clearInterval(stuckTimer)
      wakeUp?.()
    },
    // Dipanggil setelah pesan baru masuk antrean supaya tidak menunggu giliran kosong.
    // Jarak antar pengiriman tetap dijaga karena saat itu wakeUp tidak dipasang.
    notify() {
      if (wakeUp) { clearTimeout(timer); wakeUp() }
    },
    state() {
      return {
        pausedReason,
        ratePerMinute: config.ratePerMinute,
        ratePerDay: config.ratePerDay,
        sentLast24h: db.countSentSince(now() - DAY),
        counts: db.countByStatus(),
      }
    },
  }
}
