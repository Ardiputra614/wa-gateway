// Mengunduh media dari URL yang diberikan pemanggil API, tanpa membiarkan URL itu
// menjangkau layanan internal (SSRF). Aturannya:
// - hanya http/https di port bawaan (80/443), jadi layanan lain di server ini tidak
//   bisa dijangkau lewat alamat publiknya sendiri;
// - alamat IP diperiksa SETELAH DNS dijawab, pada koneksi yang sama yang dipakai
//   mengunduh, sehingga jawaban DNS tidak bisa ditukar di antaranya;
// - setiap redirect diperiksa ulang;
// - ukuran dibatasi MAX_MEDIA_MB dan waktunya dibatasi.
import http from 'node:http'
import https from 'node:https'
import { lookup as dnsLookup } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { PermanentError } from './queue.js'

const MAX_REDIRECTS = 3
// Harus jauh di bawah 2 menit: setelah itu antrean menganggap pesan tertinggal (requeueStuck).
const TIMEOUT_MS = 45000

const special = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) special.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) special.addSubnet(net, prefix, 'ipv6')

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

// Hanya alamat internet publik. Loopback, jaringan privat, link-local (termasuk metadata
// cloud), dan bentuk IPv6 yang membungkus IPv4 ditolak.
export function isPublicAddress(ip) {
  const family = isIP(ip)
  if (family === 4) return !special.check(ip, 'ipv4')
  if (family === 6) return globalV6.check(ip, 'ipv6') && !special.check(ip, 'ipv6')
  return false
}

const blocked = () => new PermanentError('alamat media tidak diizinkan', 'media_not_allowed')

// Pemeriksaan yang tidak butuh DNS. Mengembalikan URL, atau null kalau tidak boleh.
export function parseMediaUrl(value, { isAllowed = isPublicAddress, anyPort = false } = {}) {
  let url
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  // URL menghapus port bawaan, jadi port yang tersisa pasti bukan port bawaan protokolnya.
  if (url.port && !anyPort) return null
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isAllowed(host)) return null
  return url
}

function request(url, { isAllowed, lookup, signal }) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, {
      agent: false, // selalu koneksi baru, supaya setiap koneksi melewati pemeriksaan di bawah
      signal,
      headers: { 'accept-encoding': 'identity', 'user-agent': 'wa-gateway' },
      lookup(hostname, options, cb) {
        lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return cb(err)
          if (!addresses.length || !addresses.every((a) => isAllowed(a.address))) return cb(blocked())
          if (options.all) return cb(null, addresses)
          cb(null, addresses[0].address, addresses[0].family)
        })
      },
    }, resolve)
    req.on('error', reject)
  })
}

async function readLimited(res, maxBytes) {
  const tooBig = () => new PermanentError(`media lebih besar dari ${Math.floor(maxBytes / 1024 / 1024)} MB`, 'media_too_large')
  if (Number(res.headers['content-length']) > maxBytes) throw tooBig()
  const chunks = []
  let size = 0
  for await (const chunk of res) {
    size += chunk.length
    if (size > maxBytes) throw tooBig()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// isAllowed, anyPort, dan lookup hanya diganti di tes.
export async function fetchMedia(value, {
  maxBytes, timeoutMs = TIMEOUT_MS, lookup = dnsLookup, isAllowed = isPublicAddress, anyPort = false,
}) {
  const signal = AbortSignal.timeout(timeoutMs)
  let target = value
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = parseMediaUrl(target, { isAllowed, anyPort })
    if (!url) throw blocked()
    let res
    try {
      res = await request(url, { isAllowed, lookup, signal })
      const status = res.statusCode
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        try { target = new URL(res.headers.location, url).href } catch { throw blocked() }
        continue
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new PermanentError(`media tidak bisa diunduh (HTTP ${status})`, 'media_unavailable')
      }
      if (status !== 200) throw new Error(`media tidak bisa diunduh (HTTP ${status})`)
      return await readLimited(res, maxBytes)
    } catch (err) {
      if (err instanceof PermanentError || /^media /.test(err.message)) throw err
      // Rincian koneksi (alamat, port) tidak ikut, karena pesan ini terlihat oleh pemegang API key.
      throw new Error(signal.aborted ? 'waktu unduh media habis' : 'media gagal diunduh')
    } finally {
      res?.destroy()
    }
  }
  throw new PermanentError('media terlalu banyak dialihkan (redirect)', 'media_unavailable')
}
