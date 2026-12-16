import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.js'

test('antrean, ref ganda, dan urutan status', () => {
  const db = openDb(':memory:')
  const a = db.enqueue({ phone: '628111', type: 'text', content: { text: 'hai' }, ref: 'resi-1', now: 1000 })
  assert.equal(a.duplicate, false)
  const b = db.enqueue({ phone: '628111', type: 'text', content: { text: 'hai' }, ref: 'resi-1', now: 2000 })
  assert.equal(b.duplicate, true)
  assert.equal(b.message.id, a.message.id)

  const due = db.nextDue(5000)
  assert.equal(due.id, a.message.id)
  db.claim(due.id)
  db.markSent(due.id, 'WA1', 6000)
  assert.equal(db.countSentSince(0), 1)

  assert.equal(db.updateStatusByWaId('WA1', 'read').status, 'read')
  assert.equal(db.updateStatusByWaId('WA1', 'delivered'), null, 'status lama tidak menimpa yang baru')
  assert.equal(db.updateStatusByWaId('tidak-ada', 'read'), null)
  assert.ok(db.getMessage(a.message.id).readAt)
})

test('opt-out dan pembersihan log', () => {
  const db = openDb(':memory:')
  db.addOptOut('628222', 'keyword')
  assert.equal(db.isOptedOut('628222'), true)
  assert.equal(db.listOptOuts().length, 1)
  assert.equal(db.removeOptOut('628222'), true)
  assert.equal(db.isOptedOut('628222'), false)

  const { message } = db.enqueue({ phone: '628333', type: 'text', content: { text: 'x' }, now: 1 })
  db.markFailed(message.id, 'gagal', 1)
  db.enqueue({ phone: '628333', type: 'text', content: { text: 'y' }, now: 1 })
  assert.equal(db.cleanup(100), 1, 'pesan yang masih antre tidak dihapus')
})

test('pesan yang tertinggal sending dikembalikan ke antrean', () => {
  const db = openDb(':memory:')
  const { message } = db.enqueue({ phone: '628444', type: 'text', content: { text: 'x' }, now: 1000 })
  assert.equal(db.claim(message.id, 1000), true)
  assert.equal(db.claim(message.id, 1000), false, 'pesan yang sama tidak bisa diambil dua kali')
  assert.equal(db.requeueStuck(60_000), 0, 'pesan yang baru diambil belum dianggap tertinggal')
  assert.equal(db.requeueStuck(200_000), 1)
  assert.equal(db.getMessage(message.id).status, 'queued')
  assert.equal(db.cancel(message.id), true)
  assert.equal(db.getMessage(message.id).status, 'cancelled')
})

test('file database dibuat dengan izin tulis grup (untuk rilis ARVEDEPLOY berikutnya)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wagw-'))
  const old = process.umask(0o007)
  try {
    const file = join(dir, 'data', 'gateway.db')
    const db = openDb(file)
    db.enqueue({ phone: '628111', type: 'text', content: { text: 'hai' }, now: 1 })
    assert.equal(statSync(file).mode & 0o777, 0o660)
    assert.equal(statSync(`${file}-wal`).mode & 0o777, 0o660)
  } finally {
    process.umask(old)
    rmSync(dir, { recursive: true, force: true })
  }
})
