// API key, hak per kunci, dan pembatasan percobaan kunci yang salah.
import { timingSafeEqual, createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { isPublicAddress } from './media.js'

// 'mcp' menandai kunci untuk agen AI: hanya boleh dipakai bersama 'send', wajib punya daftar
// penerima dan jatah harian (lihat validateConfig), dan tidak dimiliki kunci API_KEYS.
export const SCOPES = ['send', 'inbound', 'optout', 'session', 'mcp']

const digest = (value) => createHash('sha256').update(String(value)).digest()

// Kunci di API_KEYS punya semua hak dan melihat semua pesan (app: null). Kunci di
// APP_KEYS hanya punya hak yang ditulis dan hanya melihat pesan milik aplikasinya.
export function createClients({ apiKeys = [], appKeys = [] }) {
  return [
    ...apiKeys.map((key) => ({ app: null, scopes: new Set(SCOPES.filter((s) => s !== 'mcp')), hash: digest(key) })),
    ...appKeys.map(({ name, scopes, key }) => ({ app: name, scopes: new Set(scopes), hash: digest(key) })),
  ]
}

export function findClient(provided, clients) {
  if (!provided) return null
  const p = digest(provided)
  let found = null
  for (const client of clients) if (timingSafeEqual(p, client.hash)) found ??= client
  return found
}

// IP pemanggil. X-Forwarded-For hanya dipercaya kalau koneksinya datang dari proxy di
// server/jaringan sendiri, dan hanya entri terakhir (yang ditambahkan proxy itu).
export function clientIp(req) {
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/i, '')
  if (isPublicAddress(peer)) return peer
  const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()
  return isIP(last) ? last : peer
}

// Setelah terlalu banyak kunci salah dari satu IP, IP itu ditolak sampai jendela waktunya
// habis. Kunci yang sebelumnya sudah berhasil dari IP yang sama tetap dilayani, supaya
// satu aplikasi yang salah kunci tidak mematikan aplikasi lain di server yang sama.
export function createAuthGuard({ clients, limit = 20, windowMs = 10 * 60 * 1000, maxIps = 10000, now = () => Date.now() }) {
  const failures = new Map()
  const known = new Map()

  // Map dibatasi supaya banyak IP berbeda tidak menghabiskan memori; yang paling lama dibuang.
  function put(map, key, value) {
    map.delete(key)
    map.set(key, value)
    if (map.size > maxIps) map.delete(map.keys().next().value)
  }

  // Mengembalikan { client } atau { retryAfter } (detik) atau {} kalau kunci salah/tidak ada.
  return function authenticate(provided, ip) {
    const client = findClient(provided, clients)
    let entry = failures.get(ip)
    if (entry && entry.until <= now()) { failures.delete(ip); entry = undefined }
    if (limit > 0 && entry?.count >= limit && !(client && known.get(ip)?.has(client))) {
      return { retryAfter: Math.ceil((entry.until - now()) / 1000) }
    }
    if (client) {
      const set = known.get(ip) ?? new Set()
      if (!set.has(client)) put(known, ip, set.add(client))
      return { client }
    }
    // Permintaan tanpa kunci bukan percobaan menebak, jadi tidak dihitung.
    if (provided) put(failures, ip, { count: (entry?.count ?? 0) + 1, until: entry?.until ?? now() + windowMs })
    return {}
  }
}
