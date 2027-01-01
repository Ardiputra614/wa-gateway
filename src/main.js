import { join } from 'node:path'
import pino from 'pino'
import QRCode from 'qrcode'
import { loadConfig, validateConfig } from './config.js'
import { openDb, ReadonlyDataError } from './db.js'
import { WhatsApp } from './whatsapp.js'
import { createQueue } from './queue.js'
import { createWebhook } from './webhook.js'
import { createApp } from './server.js'
import { handleInbound } from './inbound.js'

const config = loadConfig()
const logger = pino({ level: config.logLevel })

const problems = validateConfig(config)
if (problems.length) {
  for (const p of problems) logger.error(p)
  logger.error('gateway berhenti karena konfigurasi belum lengkap; periksa variabel lingkungan (file .env atau Environment di panel)')
  process.exit(1)
}

let db
try {
  db = openDb(join(config.dataDir, 'gateway.db'), { log: (msg) => logger.warn(msg) })
} catch (err) {
  logger.error({ dataDir: config.dataDir, err: err.message }, 'gagal membuka database; pastikan DATA_DIR bisa ditulis')
  if (err instanceof ReadonlyDataError) {
    const m = /^\/var\/lib\/arvedeploy\/apps\/([^/]+)\//.exec(`${config.dataDir}/`)
    const fix = m
      ? `sudo chgrp -R arvedeploy-app-${m[1]} ${config.dataDir} && sudo chmod -R g+rwX ${config.dataDir}`
      : `sudo chmod -R g+rwX ${config.dataDir}`
    logger.error(`perbaiki sekali di server dengan: ${fix} (lihat README bagian ARVEDEPLOY)`)
  }
  process.exit(1)
}
const webhook = createWebhook({ url: config.webhookUrl, secret: config.webhookSecret, logger })
const wa = new WhatsApp({
  sessionDir: join(config.dataDir, 'session'),
  logger,
  pairingPhone: config.pairingPhone,
  checkNumber: config.checkNumber,
  maxMediaBytes: config.maxMediaBytes,
  logLoginCodes: config.logLoginCodes,
})
const queue = createQueue({ db, wa, webhook, config, logger })

wa.on('qr', async (qr) => {
  if (!config.logLoginCodes) return logger.info('QR siap; ambil dari GET /api/qr lalu scan di WhatsApp > Perangkat tertaut')
  logger.info('scan QR ini di WhatsApp > Perangkat tertaut, atau buka GET /api/qr')
  console.log(await QRCode.toString(qr, { type: 'terminal', small: true }))
})
wa.on('connection', (status) => webhook.emit('connection.update', { state: status.state, me: status.me }))
wa.on('message', (msg) => handleInbound({ msg, db, wa, webhook, config, logger }).catch((err) => logger.error({ err: err.message }, 'gagal memproses pesan masuk')))
wa.on('status', ({ waMessageId, status }) => {
  const updated = db.updateStatusByWaId(waMessageId, status)
  if (updated) {
    webhook.emit('message.status', {
      id: updated.id, ref: updated.ref, to: updated.to, status: updated.status, waMessageId: updated.waMessageId, error: updated.error,
    })
  }
})

const server = createApp({ config, db, wa, queue, webhook, logger })
server.on('error', (err) => {
  logger.error({ host: config.host, port: config.port, err: err.message }, 'server HTTP gagal dibuka')
  process.exit(1)
})
server.listen(config.port, config.host, () => {
  logger.info({ host: config.host, port: config.port, dataDir: config.dataDir, node: process.versions.node }, 'WA Gateway berjalan')
})

const daysAgo = (days) => (days ? Date.now() - days * 24 * 60 * 60 * 1000 : 0)
const cleanup = () => {
  try {
    const removed = config.logRetentionDays ? db.cleanup(daysAgo(config.logRetentionDays)) : 0
    const audit = db.cleanupAudit(daysAgo(config.auditRetentionDays))
    if (removed || audit) logger.info({ removed, audit }, 'log lama dihapus')
  } catch (err) {
    logger.error({ err: err.message }, 'gagal menghapus log lama')
  }
}
cleanup()
const cleanupTimer = setInterval(cleanup, 6 * 60 * 60 * 1000)

await wa.start()
queue.start()

async function shutdown(signal) {
  logger.info({ signal }, 'mematikan gateway')
  clearInterval(cleanupTimer)
  queue.stop()
  server.close()
  await wa.stop()
  db.close()
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
