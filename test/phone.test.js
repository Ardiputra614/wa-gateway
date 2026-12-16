import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizePhone, jidToPhone, phoneToJid } from '../src/phone.js'

test('normalisasi nomor Indonesia', () => {
  assert.equal(normalizePhone('0812-3456-7890'), '6281234567890')
  assert.equal(normalizePhone('+62 812 3456 7890'), '6281234567890')
  assert.equal(normalizePhone('6281234567890@s.whatsapp.net'), '6281234567890')
  assert.equal(normalizePhone('0061412345678'), '61412345678')
  assert.equal(normalizePhone('123'), null)
  assert.equal(normalizePhone(''), null)
  assert.equal(normalizePhone(undefined), null)
})

test('jid', () => {
  assert.equal(phoneToJid('628123'), '628123@s.whatsapp.net')
  assert.equal(jidToPhone('6281234567890:12@s.whatsapp.net'), '6281234567890')
  assert.equal(jidToPhone('abc@lid'), null)
})
