// Penyimpanan SQLite memakai modul bawaan Node (node:sqlite), tanpa dependensi native.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, openSync, closeSync, accessSync, existsSync, constants } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  ref TEXT UNIQUE,
  phone TEXT NOT NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  wa_message_id TEXT,
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  delivered_at INTEGER,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_due ON messages(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_messages_wa ON messages(wa_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_sent ON messages(sent_at);

CREATE TABLE IF NOT EXISTS inbound (
  id TEXT PRIMARY KEY,
  phone TEXT,
  jid TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbound_time ON inbound(received_at);

CREATE TABLE IF NOT EXISTS optouts (
  phone TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`

// Urutan status supaya status lama (mis. "delivered" yang datang telat) tidak menimpa status baru ("read").
const RANK = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4, played: 5 }

function rowToMessage(row) {
  if (!row) return null
  return {
    id: row.id,
    ref: row.ref,
    to: row.phone,
    type: row.type,
    content: JSON.parse(row.content),
    status: row.status,
    attempts: row.attempts,
    error: row.last_error,
    waMessageId: row.wa_message_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
  }
}

// SQLite membuat file database dengan mode 0644, jadi hanya pemiliknya yang bisa menulis.
// Di ARVEDEPLOY setiap rilis berjalan sebagai user berbeda (DynamicUser) dalam satu grup,
// sehingga rilis berikutnya mendapat "attempt to write a readonly database". Karena itu
// file dibuat lebih dulu dengan mode 0660 (grup boleh menulis); file -wal dan -shm
// mengikuti mode file database.
export class ReadonlyDataError extends Error {}

export function prepareDbFile(file) {
  mkdirSync(dirname(file), { recursive: true })
  if (!existsSync(file)) closeSync(openSync(file, 'a', 0o660))
  const blocked = [file, `${file}-wal`, `${file}-shm`].filter((f) => {
    if (!existsSync(f)) return false
    try {
      accessSync(f, constants.R_OK | constants.W_OK)
      return false
    } catch {
      return true
    }
  })
  if (blocked.length) {
    throw new ReadonlyDataError(`file tidak bisa ditulis oleh proses ini: ${blocked.join(', ')}`)
  }
}

export function openDb(file) {
  if (file !== ':memory:') prepareDbFile(file)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  db.exec(SCHEMA)
  return createStore(db)
}

function createStore(db) {
  const stmt = (sql) => db.prepare(sql)

  const store = {
    close: () => db.close(),

    enqueue({ phone, type, content, ref = null, now = Date.now() }) {
      if (ref) {
        const existing = stmt('SELECT * FROM messages WHERE ref = ?').get(ref)
        if (existing) return { message: rowToMessage(existing), duplicate: true }
      }
      const id = randomUUID()
      stmt(`INSERT INTO messages (id, ref, phone, type, content, status, next_attempt_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(id, ref, phone, type, JSON.stringify(content), now, now, now)
      return { message: store.getMessage(id), duplicate: false }
    },

    getMessage(id) {
      return rowToMessage(stmt('SELECT * FROM messages WHERE id = ?').get(id))
    },

    listMessages({ status, phone, limit = 50, offset = 0 } = {}) {
      const where = []
      const args = []
      if (status) { where.push('status = ?'); args.push(status) }
      if (phone) { where.push('phone = ?'); args.push(phone) }
      const sql = `SELECT * FROM messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                   ORDER BY created_at DESC LIMIT ? OFFSET ?`
      return stmt(sql).all(...args, limit, offset).map(rowToMessage)
    },

    nextDue(now = Date.now()) {
      return rowToMessage(stmt(`SELECT * FROM messages WHERE status = 'queued' AND next_attempt_at <= ?
                                ORDER BY next_attempt_at, created_at LIMIT 1`).get(now))
    },

    // Mengambil pesan secara atomik: hanya satu proses yang bisa mengubah 'queued' menjadi 'sending'.
    // Penting saat dua proses sempat berjalan bersamaan (misalnya deploy tanpa downtime).
    claim(id, now = Date.now()) {
      return stmt(`UPDATE messages SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'`)
        .run(now, id).changes > 0
    },

    markSent(id, waMessageId, now = Date.now()) {
      stmt(`UPDATE messages SET status = 'sent', wa_message_id = ?, last_error = NULL, sent_at = ?, updated_at = ? WHERE id = ?`)
        .run(waMessageId, now, now, id)
    },

    markRetry(id, error, nextAttemptAt, now = Date.now()) {
      stmt(`UPDATE messages SET status = 'queued', last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?`)
        .run(error, nextAttemptAt, now, id)
    },

    markFailed(id, error, now = Date.now()) {
      stmt(`UPDATE messages SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`).run(error, now, id)
    },

    cancel(id, now = Date.now()) {
      const res = stmt(`UPDATE messages SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'`).run(now, id)
      return res.changes > 0
    },

    // Mengembalikan pesan yang statusnya berubah, atau null kalau tidak ada yang berubah.
    updateStatusByWaId(waMessageId, status, now = Date.now()) {
      const row = stmt('SELECT * FROM messages WHERE wa_message_id = ?').get(waMessageId)
      if (!row) return null
      if (status !== 'failed' && (RANK[status] ?? -1) <= (RANK[row.status] ?? -1)) return null
      const col = status === 'delivered' ? ', delivered_at = ?' : (status === 'read' || status === 'played') ? ', read_at = ?' : ''
      const args = col ? [status, now, now, row.id] : [status, now, row.id]
      stmt(`UPDATE messages SET status = ?, updated_at = ?${col} WHERE id = ?`).run(...args)
      return store.getMessage(row.id)
    },

    countSentSince(since) {
      return stmt('SELECT COUNT(*) AS n FROM messages WHERE sent_at >= ?').get(since).n
    },

    countByStatus() {
      const out = {}
      for (const r of stmt('SELECT status, COUNT(*) AS n FROM messages GROUP BY status').all()) out[r.status] = r.n
      return out
    },

    // Pesan yang tertinggal "sending" karena proses mati di tengah jalan dikembalikan ke antrean.
    // Hanya yang sudah lebih lama dari staleMs, supaya pesan yang sedang dikirim proses lain tidak terkirim dua kali.
    requeueStuck(now = Date.now(), staleMs = 120000) {
      return stmt(`UPDATE messages SET status = 'queued', next_attempt_at = ?, updated_at = ? WHERE status = 'sending' AND updated_at <= ?`)
        .run(now, now, now - staleMs).changes
    },

    addOptOut(phone, source = 'api', now = Date.now()) {
      stmt('INSERT OR IGNORE INTO optouts (phone, source, created_at) VALUES (?, ?, ?)').run(phone, source, now)
    },

    removeOptOut(phone) {
      return stmt('DELETE FROM optouts WHERE phone = ?').run(phone).changes > 0
    },

    isOptedOut(phone) {
      return !!stmt('SELECT 1 FROM optouts WHERE phone = ?').get(phone)
    },

    listOptOuts({ limit = 100, offset = 0 } = {}) {
      return stmt('SELECT * FROM optouts ORDER BY created_at DESC LIMIT ? OFFSET ?').all(limit, offset).map((r) => ({
        phone: r.phone, source: r.source, createdAt: new Date(r.created_at).toISOString(),
      }))
    },

    saveInbound({ id, phone, jid, type, text, receivedAt = Date.now() }) {
      stmt('INSERT OR IGNORE INTO inbound (id, phone, jid, type, text, received_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, phone, jid, type, text, receivedAt)
    },

    listInbound({ phone, limit = 50, offset = 0 } = {}) {
      const rows = phone
        ? stmt('SELECT * FROM inbound WHERE phone = ? ORDER BY received_at DESC LIMIT ? OFFSET ?').all(phone, limit, offset)
        : stmt('SELECT * FROM inbound ORDER BY received_at DESC LIMIT ? OFFSET ?').all(limit, offset)
      return rows.map((r) => ({ id: r.id, from: r.phone, jid: r.jid, type: r.type, text: r.text, receivedAt: new Date(r.received_at).toISOString() }))
    },

    // Hapus log lama. Pesan yang masih antre tidak ikut dihapus.
    cleanup(olderThan) {
      const a = stmt(`DELETE FROM messages WHERE updated_at < ? AND status NOT IN ('queued', 'sending')`).run(olderThan).changes
      const b = stmt('DELETE FROM inbound WHERE received_at < ?').run(olderThan).changes
      return a + b
    },
  }
  return store
}
