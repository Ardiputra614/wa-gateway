import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fetchMedia, isPublicAddress, parseMediaUrl } from '../src/media.js'
import { PermanentError } from '../src/queue.js'

let server, port
const hits = []
before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/foto') return res.end('isi-foto')
    if (req.url === '/pindah') { res.writeHead(302, { location: '/foto' }); return res.end() }
    if (req.url === '/ke-internal') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }); return res.end() }
    if (req.url === '/putar') { res.writeHead(302, { location: '/putar' }); return res.end() }
    if (req.url === '/besar') { res.writeHead(200, { 'content-length': 5000 }); return res.end(Buffer.alloc(5000)) }
    if (req.url === '/besar-tanpa-panjang') { res.write(Buffer.alloc(3000)); return res.end(Buffer.alloc(3000)) }
    if (req.url === '/gantung') return res.write('x')
    if (req.url === '/503') { res.writeHead(503); return res.end() }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  port = server.address().port
})
after(() => { server.closeAllConnections(); server.close() })

// Server tes ada di 127.0.0.1, jadi alamat itu saja yang diizinkan di sini.
const testOpts = { maxBytes: 4000, anyPort: true, isAllowed: (ip) => ip === '127.0.0.1' }
const get = (path, opts) => fetchMedia(`http://127.0.0.1:${port}${path}`, { ...testOpts, ...opts })

test('alamat privat, loopback, metadata, dan IPv6 khusus bukan alamat publik', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1',
    '2002:7f00:1::', '2001:db8::1', 'bukan-ip', '']) {
    assert.equal(isPublicAddress(ip), false, ip)
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '203.194.113.33', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip)
})

test('URL yang jelas internal ditolak sebelum masuk antrean', () => {
  for (const url of ['file:///etc/passwd', 'ftp://contoh.com/a', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/',
    'http://[::ffff:10.0.0.1]/', 'https://contoh.com:5432/', 'http://contoh.com:443/', 'bukan url', undefined]) {
    assert.equal(parseMediaUrl(url), null, String(url))
  }
  assert.ok(parseMediaUrl('https://contoh.com/foto.jpg'))
  assert.ok(parseMediaUrl('https://contoh.com:443/foto.jpg'))
})

test('nama domain yang mengarah ke alamat internal ditolak saat mengunduh', async () => {
  const before = hits.length
  await assert.rejects(fetchMedia(`http://localhost:${port}/foto`, { maxBytes: 4000, anyPort: true }), PermanentError)
  // Satu saja jawaban DNS yang internal cukup untuk menolak.
  const lookup = (host, opts, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }])
  await assert.rejects(fetchMedia('http://contoh.test/foto', { maxBytes: 4000, lookup }), { code: 'media_not_allowed' })
  assert.equal(hits.length, before, 'tidak ada koneksi yang sampai ke server internal')
})

test('unduhan biasa dan redirect', async () => {
  assert.equal((await get('/foto')).toString(), 'isi-foto')
  assert.equal((await get('/pindah')).toString(), 'isi-foto')
  const lookup = (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }])
  assert.equal((await fetchMedia(`http://contoh.test:${port}/foto`, { ...testOpts, lookup })).toString(), 'isi-foto')
})

test('redirect ke alamat internal dan redirect berputar ditolak', async () => {
  await assert.rejects(get('/ke-internal'), { code: 'media_not_allowed' })
  await assert.rejects(get('/putar'), PermanentError)
})

test('batas ukuran, dengan atau tanpa content-length', async () => {
  await assert.rejects(get('/besar'), { code: 'media_too_large' })
  await assert.rejects(get('/besar-tanpa-panjang'), { code: 'media_too_large' })
})

test('404 tidak dicoba ulang; 503 dan waktu habis boleh dicoba ulang', async () => {
  await assert.rejects(get('/tidak-ada'), PermanentError)
  await assert.rejects(get('/503'), (err) => !(err instanceof PermanentError))
  await assert.rejects(get('/gantung', { timeoutMs: 100 }), (err) => !(err instanceof PermanentError) && /waktu/.test(err.message))
})
