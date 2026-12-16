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
