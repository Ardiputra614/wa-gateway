// Lapisan kompatibel untuk logistik-web (RED Logistik / LMS), mengikuti kontrak
// "WhatsApp gateway API v1" di repo logistik-web (docs/decisions/WA-01-gateway-api.md).
//
// wa-gateway hanya memegang satu nomor WhatsApp. Setiap branchId dari logistik-web
// dipetakan ke nomor yang sama, jadi pakai mode WhatsApp Perusahaan di logistik-web
// (satu nomor untuk semua cabang). Di mode per-cabang semua cabang akan terlihat
// memakai nomor yang sama.
import QRCode from 'qrcode'
import { normalizePhone } from './phone.js'

const MAX_TEXT = 4096
const BRANCH = /^\/v1\/branches\/([^/]+)\/(session|session\/qr|messages)$/

export function parseBranchId(raw) {
  if (!/^[1-9]\d{0,9}$/.test(raw)) return null
  const n = Number(raw)
  return n <= 2147483647 ? n : null
}

// Status wa-gateway -> status kontrak: disconnected, connecting, qr, connected.
export function sessionView(branchId, wa) {
  const st = wa.status()
  const phone = st.me?.phone
  if (st.state === 'open' && phone && /^[1-9]\d{7,14}$/.test(phone)) {
    return { branchId, status: 'connected', phoneNumber: `+${phone}` }
  }
  if (st.state === 'logged_out' || st.state === 'replaced') {
    return { branchId, status: 'disconnected', phoneNumber: null }
  }
  if (st.state === 'qr' && wa.qr) return { branchId, status: 'qr', phoneNumber: null }
  return { branchId, status: 'connecting', phoneNumber: null }
}

export function matchLms(path) {
  return BRANCH.exec(path)
}

// Hak yang dibutuhkan. Membaca status sesi cukup dengan kunci yang benar.
export function lmsScope(match, method) {
  if (match[2] === 'messages') return 'send'
  return match[2] === 'session' && method === 'GET' ? null : 'session'
}

// Menjawab satu permintaan /v1/... Melempar error dengan .status untuk jawaban gagal.
export async function handleLms({ match, method, readBody, wa, db, queue, config, app, fail }) {
  const branchId = parseBranchId(match[1])
  if (!branchId) fail(400, 'branchId harus bilangan bulat positif')
  const route = match[2]

  if (route === 'session') {
    if (method === 'GET') return [200, sessionView(branchId, wa)]
    if (method === 'POST') {
      wa.connect()
      return [200, sessionView(branchId, wa)]
    }
    if (method === 'DELETE') {
      await wa.disconnect()
      return [200, sessionView(branchId, wa)]
    }
    fail(405, 'metode tidak didukung')
  }

  if (route === 'session/qr') {
    if (method !== 'GET') fail(405, 'metode tidak didukung')
    const expires = wa.qrExpiresAt()
    if (!wa.qr || !expires || expires - Date.now() < 1000 || wa.isReady()) fail(409, 'QR belum tersedia atau sudah kedaluwarsa')
    const qrDataUrl = await QRCode.toDataURL(wa.qr, { type: 'image/png', width: 320, margin: 2 })
    return [200, { branchId, qrDataUrl, expiresAt: new Date(expires).toISOString() }]
  }

  // messages
  if (method !== 'POST') fail(405, 'metode tidak didukung')
  const body = await readBody()
  const phone = normalizePhone(body.to, config.defaultCountryCode)
  if (!phone) fail(400, 'to (nomor tujuan) tidak valid')
  if (typeof body.text !== 'string' || !body.text.trim()) fail(400, 'text tidak boleh kosong')
  if (body.text.length > MAX_TEXT) fail(400, `text maksimal ${MAX_TEXT} karakter`)
  const ref = typeof body.idempotencyKey === 'string' && body.idempotencyKey ? body.idempotencyKey.slice(0, 128) : null
  if (ref) {
    const existing = db.getMessageByRef(ref, app)
    if (existing) return [202, { id: existing.id, status: existing.status, duplicate: true }]
  }
  if (!wa.isReady()) fail(409, 'WhatsApp belum terhubung')
  if (db.isOptedOut(phone)) fail(422, 'penerima sudah berhenti berlangganan (opt-out)')
  const { message, duplicate } = db.enqueue({ phone, type: 'text', content: { text: body.text }, ref, app })
  if (!duplicate) queue.notify()
  return [202, { id: message.id, status: message.status, duplicate }]
}
