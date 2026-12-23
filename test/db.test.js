import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

test('file database lama yang tidak bisa ditulis diganti salinan baru, isinya tetap', async () => {
  const { prepareDbFile } = await import('../src/db.js')
  const { writeFileSync: w, readFileSync: r, chmodSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'wagw-'))
  try {
    const file = join(dir, 'gateway.db')
    w(file, 'isi-lama')
    w(`${file}-shm`, 'x')
    chmodSync(file, 0o440)
    chmodSync(dir, 0o770)
    // Tes berjalan sebagai root yang selalu boleh menulis, jadi pemeriksaan akses tidak
    // bisa diuji di sini; yang diuji: rilis lain yang hidup menolak, kalau tidak ada maka disalin.
    if (process.getuid?.() === 0) return
    assert.throws(() => prepareDbFile(file, { isUidAlive: () => true }), /masih dipakai rilis lain/)
    const logs = []
    prepareDbFile(file, { isUidAlive: () => false, log: (m) => logs.push(m) })
    assert.equal(r(file, 'utf8'), 'isi-lama')
    assert.equal(statSync(file).mode & 0o200, 0o200)
    assert.equal(logs.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('database lama mendapat kolom app tanpa kehilangan pesan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wagw-'))
  try {
    const file = join(dir, 'gateway.db')
    const first = openDb(file)
    const { message } = first.enqueue({ phone: '628111', type: 'text', content: { text: 'lama' }, ref: 'r1' })
    first.close()
    const raw = new DatabaseSync(file)
    raw.exec('ALTER TABLE messages DROP COLUMN app')
    raw.close()
    const db = openDb(file)
    assert.equal(db.getMessage(message.id).ref, 'r1')
    assert.equal(db.getMessage(message.id, 'toko'), null)
    assert.equal(db.enqueue({ phone: '628111', type: 'text', content: { text: 'baru' }, ref: 'r1', app: 'toko' }).duplicate, false)
    db.close()
    openDb(file).close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
