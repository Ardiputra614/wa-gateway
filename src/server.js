// HTTP API memakai modul http bawaan Node (tanpa framework).
import { createServer } from 'node:http'
import QRCode from 'qrcode'
import { normalizePhone } from './phone.js'
import { matchLms, handleLms, lmsScope } from './lms.js'
import { createClients, createAuthGuard, clientIp } from './auth.js'
import { parseMediaUrl } from './media.js'

const MEDIA_TYPES = ['image', 'video', 'audio', 'document']
const MAX_BODY = 1024 * 1024
const MAX_TEXT = 4096

class HttpError extends Error {
  constructor(status, message, headers) {
    super(message)
    this.status = status
    this.headers = headers
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(new HttpError(413, 'body terlalu besar')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new HttpError(400, 'body harus JSON yang valid')) }
    })
    req.on('error', reject)
  })
}

function send(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(data))
}

// Mengubah body permintaan menjadi { type, content }. Melempar HttpError kalau tidak valid.
export function parseMessageBody(body) {
  const keys = ['text', ...MEDIA_TYPES].filter((k) => body[k] !== undefined)
  if (keys.length !== 1) throw new HttpError(400, 'isi tepat satu dari: text, image, video, audio, document')
  const type = keys[0]
  if (type === 'text') {
    if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'text tidak boleh kosong')
    if (body.text.length > MAX_TEXT) throw new HttpError(400, `text maksimal ${MAX_TEXT} karakter`)
    return { type, content: { text: body.text } }
  }
  const media = body[type]
  if (!media || typeof media !== 'object' || typeof media.url !== 'string' || !parseMediaUrl(media.url)) throw new HttpError(400, `${type}.url wajib berupa URL http/https publik di port bawaan`)
  const content = { url: media.url }
  if (typeof media.caption === 'string') content.caption = media.caption.slice(0, 1024)
  if (typeof media.mimetype === 'string') content.mimetype = media.mimetype
  if (type === 'document' && typeof media.filename === 'string') content.filename = media.filename.slice(0, 255)
  return { type, content }
}

function intParam(url, name, fallback, max) {
  const n = Number.parseInt(url.searchParams.get(name) ?? '', 10)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(n, max)
}

// Hak yang dibutuhkan setiap rute /api. Rute yang tidak ada di sini ditolak (404).
function apiScope(path) {
  if (path === '/api/status') return null // cukup kunci yang benar
  if (path === '/api/qr' || path === '/api/pairing-code' || path === '/api/logout') return 'session'
  if (path === '/api/messages' || path.startsWith('/api/messages/')) return 'send'
  if (path === '/api/inbound') return 'inbound'
  if (path === '/api/optouts' || path.startsWith('/api/optouts/')) return 'optout'
  throw new HttpError(404, 'tidak ditemukan')
}

export function createApp({ config, db, wa, queue, webhook, logger }) {
  const authenticate = createAuthGuard({ clients: createClients(config), limit: config.authFailLimit })

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const method = req.method

    if (method === 'GET' && (path === '/health' || path === '/')) {
      return send(res, 200, { ok: true })
    }

    const lms = matchLms(path)
    if (!lms && !path.startsWith('/api/')) throw new HttpError(404, 'tidak ditemukan')

    const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers['x-api-key']
    const { client, retryAfter } = authenticate(auth, clientIp(req))
    if (retryAfter) throw new HttpError(429, 'terlalu banyak percobaan dengan API key yang salah, coba lagi nanti', { 'retry-after': String(retryAfter) })
    if (!client) throw new HttpError(401, 'API key tidak valid')
    const scope = lms ? lmsScope(lms, method) : apiScope(path)
    if (scope && !client.scopes.has(scope)) throw new HttpError(403, `API key ini tidak punya hak "${scope}"`)
    const { app } = client

    if (lms) {
      const [status, data] = await handleLms({
        match: lms, method, wa, db, queue, config, app,
        readBody: () => readBody(req),
        fail: (code, message) => { throw new HttpError(code, message) },
      })
      return send(res, status, data, { 'cache-control': 'private, no-store' })
    }

    if (method === 'GET' && path === '/api/status') {
      const whatsapp = wa.status()
      // Pairing code bisa dipakai menautkan perangkat, jadi hanya untuk kunci dengan hak session.
      if (!client.scopes.has('session')) whatsapp.pairingCode = null
      return send(res, 200, { whatsapp, queue: queue.state() })
    }

    if (method === 'GET' && path === '/api/qr') {
      const qr = wa.qr
      if (!qr) throw new HttpError(404, wa.isReady() ? 'sudah terhubung, QR tidak diperlukan' : 'QR belum tersedia, coba lagi beberapa detik')
      if (url.searchParams.get('format') === 'text') return send(res, 200, { qr })
      const png = await QRCode.toBuffer(qr, { width: 320, margin: 2 })
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      return res.end(png)
    }

    if (method === 'POST' && path === '/api/pairing-code') {
      const body = await readBody(req)
      const phone = normalizePhone(body.phone, config.defaultCountryCode)
      if (!phone) throw new HttpError(400, 'phone tidak valid')
      try {
        const code = await wa.requestPairingCode(phone)
        return send(res, 200, { code })
      } catch (err) {
        throw new HttpError(409, err.message)
      }
    }

    if (method === 'POST' && path === '/api/logout') {
      try {
        await wa.logout()
      } catch (err) {
        throw new HttpError(409, err.message)
      }
      return send(res, 200, { ok: true })
    }

    if (method === 'POST' && path === '/api/messages') {
      const body = await readBody(req)
      const phone = normalizePhone(body.to, config.defaultCountryCode)
      if (!phone) throw new HttpError(400, 'to (nomor tujuan) tidak valid')
      const { type, content } = parseMessageBody(body)
      if (db.isOptedOut(phone)) throw new HttpError(422, 'penerima sudah berhenti berlangganan (opt-out)')
      const ref = typeof body.ref === 'string' && body.ref ? body.ref.slice(0, 128) : null
      const { message, duplicate } = db.enqueue({ phone, type, content, ref, app })
      if (!duplicate) queue.notify()
      return send(res, duplicate ? 200 : 202, { message, duplicate })
    }

    if (method === 'GET' && path === '/api/messages') {
      const phone = url.searchParams.get('to') ? normalizePhone(url.searchParams.get('to'), config.defaultCountryCode) : undefined
      const messages = db.listMessages({
        app,
        status: url.searchParams.get('status') || undefined,
        phone,
        limit: intParam(url, 'limit', 50, 200),
        offset: intParam(url, 'offset', 0, 1e9),
      })
      return send(res, 200, { messages })
    }

    const msgMatch = path.match(/^\/api\/messages\/([\w-]+)$/)
    if (msgMatch && method === 'GET') {
      const message = db.getMessage(msgMatch[1], app)
      if (!message) throw new HttpError(404, 'pesan tidak ditemukan')
      return send(res, 200, { message })
    }
    if (msgMatch && method === 'DELETE') {
      if (!db.getMessage(msgMatch[1], app) || !db.cancel(msgMatch[1])) throw new HttpError(409, 'pesan tidak ada atau sudah tidak di antrean')
      return send(res, 200, { message: db.getMessage(msgMatch[1]) })
    }

    if (method === 'GET' && path === '/api/inbound') {
      const phone = url.searchParams.get('from') ? normalizePhone(url.searchParams.get('from'), config.defaultCountryCode) : undefined
      return send(res, 200, { messages: db.listInbound({ phone, limit: intParam(url, 'limit', 50, 200), offset: intParam(url, 'offset', 0, 1e9) }) })
    }

    if (method === 'GET' && path === '/api/optouts') {
      return send(res, 200, { optouts: db.listOptOuts({ limit: intParam(url, 'limit', 100, 1000), offset: intParam(url, 'offset', 0, 1e9) }) })
    }

    if (method === 'POST' && path === '/api/optouts') {
      const body = await readBody(req)
      const phone = normalizePhone(body.phone, config.defaultCountryCode)
      if (!phone) throw new HttpError(400, 'phone tidak valid')
      db.addOptOut(phone, 'api')
      webhook.emit('optout.added', { phone, source: 'api' })
      return send(res, 200, { phone, optedOut: true })
    }

    const optMatch = path.match(/^\/api\/optouts\/([^/]+)$/)
    if (optMatch && method === 'DELETE') {
      const phone = normalizePhone(decodeURIComponent(optMatch[1]), config.defaultCountryCode)
      if (!phone || !db.removeOptOut(phone)) throw new HttpError(404, 'nomor tidak ada di daftar opt-out')
      webhook.emit('optout.removed', { phone, source: 'api' })
      return send(res, 200, { phone, optedOut: false })
    }

    throw new HttpError(404, 'tidak ditemukan')
  }

  return createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500
      if (status === 500) logger?.error({ err: err.message }, 'error tak terduga')
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'kesalahan server' : err.message }, err.headers)
      else res.end()
    })
  })
}
