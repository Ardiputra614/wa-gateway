import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractText, messageType, senderPhone, buildContent } from '../src/whatsapp.js'

test('membaca teks dan tipe pesan masuk', () => {
  assert.equal(extractText({ conversation: 'halo' }), 'halo')
  assert.equal(extractText({ extendedTextMessage: { text: 'hai' } }), 'hai')
  assert.equal(extractText({ ephemeralMessage: { message: { conversation: 'sementara' } } }), 'sementara')
  assert.equal(extractText({ imageMessage: { caption: 'foto' } }), 'foto')
  assert.equal(messageType({ conversation: 'x' }), 'text')
  assert.equal(messageType({ imageMessage: {}, messageContextInfo: {} }), 'image')
})

test('nomor pengirim dari LID memakai remoteJidAlt', () => {
  assert.equal(senderPhone({ remoteJid: '6281234@s.whatsapp.net' }), '6281234')
  assert.equal(senderPhone({ remoteJid: '1234567@lid', remoteJidAlt: '6289999@s.whatsapp.net' }), '6289999')
  assert.equal(senderPhone({ remoteJid: '1234567@lid' }), null)
})

test('isi pesan untuk Baileys', () => {
  assert.deepEqual(buildContent('text', { text: 'a' }), { text: 'a' })
  assert.deepEqual(buildContent('image', { url: 'https://x/y.jpg', caption: 'c' }), { image: { url: 'https://x/y.jpg' }, caption: 'c' })
  const doc = buildContent('document', { url: 'https://x/a.pdf', filename: 'resi.pdf', mimetype: 'application/pdf' })
  assert.equal(doc.fileName, 'resi.pdf')
  assert.throws(() => buildContent('sticker', {}))
})

test('disconnect menghapus sesi dan menahan sambung ulang sampai connect', async () => {
  const { WhatsApp } = await import('../src/whatsapp.js')
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'wagw-'))
  const sessionDir = join(dir, 'session')
  mkdirSync(sessionDir)
  writeFileSync(join(sessionDir, 'creds.json'), '{}')
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this } }
  const wa = new WhatsApp({ sessionDir, logger })
  let starts = 0
  // start() asli membuka koneksi ke WhatsApp; di tes cukup dicatat, dengan penjagaan yang sama.
  wa.start = async () => { if (wa.held) return; starts += 1 }
  try {
    await wa.disconnect()
    assert.equal(wa.state, 'logged_out')
    assert.equal(existsSync(sessionDir), false)
    await wa.start() // misalnya jadwal sambung ulang yang tertinggal
    assert.equal(starts, 0)
    wa.connect()
    await wa.starting
    assert.equal(starts, 1)
    assert.equal(wa.held, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('masa berlaku QR: QR pertama lebih lama dari QR berikutnya', async () => {
  const { WhatsApp } = await import('../src/whatsapp.js')
  const wa = new WhatsApp({ sessionDir: '/tmp/tidak-dipakai', logger: { child() { return this } } })
  assert.equal(wa.qrExpiresAt(), null)
  wa.qr = 'x'; wa.qrAt = 1000; wa.qrCount = 1
  assert.equal(wa.qrExpiresAt(), 56000)
  wa.qrCount = 2
  assert.equal(wa.qrExpiresAt(), 19000)
})
