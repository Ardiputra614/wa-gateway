// Satu pintu untuk semua permintaan kirim (/api, /v1, dan MCP): pemeriksaan batas, antrean,
// dan catatan. Yang ditolak ikut dicatat.
import { normalizePhone } from './phone.js'
import { parseMediaUrl } from './media.js'

const MEDIA_TYPES = ['image', 'video', 'audio', 'document']
const MAX_TEXT = 4096
const DAY = 24 * 60 * 60 * 1000

export class HttpError extends Error {
  constructor(status, message, headers) {
    super(message)
    this.status = status
    this.headers = headers
  }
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

// Memasukkan satu pesan ke antrean atas nama client. requireReady = tolak kalau WhatsApp
// belum terhubung, supaya pesan tidak menunggu lalu terkirim jauh belakangan.
export function submitMessage({ db, wa, queue, config }, { client, via, to, parse, ref, requireReady = false }) {
  const { app } = client
  const agent = client.scopes.has('mcp')
  const entry = { app, via }
  const reject = (status, reason) => {
    db.addAudit({ ...entry, outcome: 'ditolak', reason })
    throw new HttpError(status, reason)
  }

  const phone = normalizePhone(to, config.defaultCountryCode)
  if (!phone) reject(400, 'to (nomor tujuan) tidak valid')
  entry.phone = phone

  let parsed
  try {
    parsed = parse()
  } catch (err) {
    if (!(err instanceof HttpError)) throw err
    reject(err.status, err.message)
  }
  const { type, content } = parsed
  entry.type = type
  // Isi pesan agen AI disimpan di catatan supaya bisa ditinjau setelah log pesan dihapus.
  if (agent) entry.content = content
  if (agent && type !== 'text') reject(403, 'kunci MCP hanya boleh mengirim teks')

  const allowed = app ? config.appRecipients?.get(app) : undefined
  if (allowed && !allowed.has(phone)) reject(403, 'nomor tujuan tidak ada di daftar penerima yang disetujui')

  const key = typeof ref === 'string' && ref ? ref.slice(0, 128) : null
  const existing = key ? db.getMessageByRef(key, app) : null
  if (existing) {
    db.addAudit({ ...entry, outcome: 'duplikat', messageId: existing.id })
    return { message: existing, duplicate: true }
  }
  if (requireReady && !wa.isReady()) reject(409, 'WhatsApp belum terhubung')
  if (db.isOptedOut(phone)) reject(422, 'penerima sudah berhenti berlangganan (opt-out)')
  const limit = app ? config.appDailyLimits?.get(app) : undefined
  if (limit && db.countByApp(app, Date.now() - DAY) >= limit) reject(429, `jatah harian kunci ini habis (${limit} pesan per 24 jam)`)

  const result = db.enqueue({ phone, type, content, ref: key, app })
  db.addAudit({ ...entry, outcome: result.duplicate ? 'duplikat' : 'diterima', messageId: result.message.id })
  if (!result.duplicate) queue.notify()
  return result
}
