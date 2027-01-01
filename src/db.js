// Penyimpanan SQLite memakai modul bawaan Node (node:sqlite), tanpa dependensi native.
import { DatabaseSync } from 'node:sqlite'
import {
  mkdirSync, openSync, closeSync, accessSync, existsSync, constants, readdirSync, readFileSync,
  writeFileSync, renameSync, unlinkSync, statSync,
} from 'node:fs'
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

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  app TEXT,
  via TEXT NOT NULL,
  phone TEXT,
  type TEXT,
  outcome TEXT NOT NULL,
  reason TEXT,
  message_id TEXT,
  content TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit(at);
`

// Batas baris catatan, supaya kunci bocor yang terus ditolak tidak memenuhi disk.
const AUDIT_MAX_ROWS = 100000

// Pesan dari APP_KEYS menyimpan nama aplikasinya di kolom app (NULL untuk API_KEYS). Kolom
// ref unik untuk seluruh tabel, jadi ref-nya diberi awalan nama aplikasi supaya dua
// aplikasi boleh memakai ref yang sama tanpa saling melihat pesan.
const SEP = '\u001f'
const toDbRef = (ref, app) => (ref && app ? `${app}${SEP}${ref}` : ref)
const fromDbRef = (ref, app) => (ref && app ? ref.slice(app.length + SEP.length) : ref)

function migrate(db) {
  const hasApp = db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'app')
  if (!hasApp) db.exec('ALTER TABLE messages ADD COLUMN app TEXT')
}

// Urutan status supaya status lama (mis. "delivered" yang datang telat) tidak menimpa status baru ("read").
const RANK = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4, played: 5 }

function rowToMessage(row) {
  if (!row) return null
  return {
    id: row.id,
    ref: fromDbRef(row.ref, row.app),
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

const canAccess = (f, mode) => {
  try {
    accessSync(f, mode)
    return true
  } catch {
    return false
  }
}

// Apakah ada proses yang masih berjalan dengan UID tertentu (dibaca dari /proc).
function uidAlive(uids) {
  let entries
  try {
    entries = readdirSync('/proc')
  } catch {
    return false
  }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue
    try {
      const line = readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').find((l) => l.startsWith('Uid:'))
      const uid = Number(line?.split(/\s+/)[1])
      if (uids.has(uid)) return true
    } catch {
      // proses sudah selesai atau tidak bisa dibaca
    }
  }
  return false
}

// File database lama yang dibuat rilis lain (mode 0640) bisa dibaca tetapi tidak bisa
// ditulis. Folder datanya bisa ditulis, jadi file disalin menjadi file baru milik proses
// ini dengan mode 0660 lalu menggantikan yang lama. Ini hanya dilakukan kalau tidak ada
// proses lain dengan pemilik file itu yang masih berjalan, supaya dua rilis tidak
// menulis ke salinan berbeda.
export function prepareDbFile(file, { log = () => {}, isUidAlive = uidAlive } = {}) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  if (!existsSync(file)) closeSync(openSync(file, 'a', 0o660))
  const files = [file, `${file}-wal`, `${file}-shm`].filter((f) => existsSync(f))
  const blocked = files.filter((f) => !canAccess(f, constants.R_OK | constants.W_OK))
  if (!blocked.length) return

  const fail = (why) => {
    throw new ReadonlyDataError(`file tidak bisa ditulis oleh proses ini: ${blocked.join(', ')}${why ? ` (${why})` : ''}`)
  }
  if (!canAccess(dir, constants.W_OK | constants.X_OK)) fail('folder data juga tidak bisa ditulis')
  const toCopy = files.filter((f) => !f.endsWith('-shm'))
  if (!toCopy.every((f) => canAccess(f, constants.R_OK))) fail('file juga tidak bisa dibaca')
  const owners = new Set(blocked.map((f) => statSync(f).uid))
  if (isUidAlive(owners)) fail('masih dipakai rilis lain yang berjalan')

  for (const f of toCopy) {
    const tmp = `${f}.repair-${process.pid}`
    writeFileSync(tmp, readFileSync(f), { mode: 0o660 })
    renameSync(tmp, f)
  }
  // -shm dibuat ulang SQLite dari -wal.
  if (existsSync(`${file}-shm`)) unlinkSync(`${file}-shm`)
  log(`izin file database diperbaiki: ${blocked.join(', ')}`)
}

export function openDb(file, { log } = {}) {
  if (file !== ':memory:') prepareDbFile(file, { log })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  db.exec(SCHEMA)
  migrate(db)
  return createStore(db)
}

function createStore(db) {
  const stmt = (sql) => db.prepare(sql)

  const store = {
    close: () => db.close(),

    enqueue({ phone, type, content, ref = null, app = null, now = Date.now() }) {
      const dbRef = toDbRef(ref, app)
      if (dbRef) {
        const existing = stmt('SELECT * FROM messages WHERE ref = ?').get(dbRef)
        if (existing) return { message: rowToMessage(existing), duplicate: true }
      }
      const id = randomUUID()
      stmt(`INSERT INTO messages (id, ref, app, phone, type, content, status, next_attempt_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(id, dbRef, app, phone, type, JSON.stringify(content), now, now, now)
      return { message: store.getMessage(id), duplicate: false }
    },

    // app diisi = hanya pesan milik aplikasi itu; kosong = semua pesan.
    getMessage(id, app = null) {
      const row = stmt('SELECT * FROM messages WHERE id = ?').get(id)
      return row && (!app || row.app === app) ? rowToMessage(row) : null
    },

    getMessageByRef(ref, app = null) {
      const row = stmt('SELECT * FROM messages WHERE ref = ?').get(toDbRef(ref, app))
      return row ? rowToMessage(row) : null
    },

    listMessages({ app, status, phone, limit = 50, offset = 0 } = {}) {
      const where = []
      const args = []
      if (app) { where.push('app = ?'); args.push(app) }
      if (status) { where.push('status = ?'); args.push(status) }
      if (phone) { where.push('phone = ?'); args.push(phone) }
      const sql = `SELECT * FROM messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                   ORDER BY created_at DESC LIMIT ? OFFSET ?`
      return stmt(sql).all(...args, limit, offset).map(rowToMessage)
    },

    nextDue(now = Date.now()) {
      const row = stmt(`SELECT * FROM messages WHERE status = 'queued' AND next_attempt_at <= ?
                        ORDER BY next_attempt_at, created_at LIMIT 1`).get(now)
      // app ikut supaya antrean bisa memeriksa ulang batas aplikasinya sebelum mengirim.
      return row ? { ...rowToMessage(row), app: row.app } : null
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

    // Pesan milik satu aplikasi sejak waktu tertentu, untuk jatah harian. Yang dibatalkan
    // tidak dihitung karena tidak pernah terkirim.
    countByApp(app, since) {
      return stmt(`SELECT COUNT(*) AS n FROM messages WHERE app = ? AND created_at >= ? AND status != 'cancelled'`).get(app, since).n
    },

    addAudit({ app = null, via, phone = null, type = null, outcome, reason = null, messageId = null, content = null, at = Date.now() }) {
      stmt('INSERT INTO audit (at, app, via, phone, type, outcome, reason, message_id, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(at, app, via, phone, type, outcome, reason, messageId, content ? JSON.stringify(content) : null)
    },

    listAudit({ app, phone, outcome, limit = 50, offset = 0 } = {}) {
      const where = []
      const args = []
      if (app) { where.push('app = ?'); args.push(app) }
      if (phone) { where.push('phone = ?'); args.push(phone) }
      if (outcome) { where.push('outcome = ?'); args.push(outcome) }
      const sql = `SELECT * FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ? OFFSET ?`
      return stmt(sql).all(...args, limit, offset).map((r) => ({
        at: new Date(r.at).toISOString(), app: r.app, via: r.via, to: r.phone, type: r.type,
        outcome: r.outcome, reason: r.reason, messageId: r.message_id, content: r.content ? JSON.parse(r.content) : null,
      }))
    },

    cleanupAudit(olderThan, maxRows = AUDIT_MAX_ROWS) {
      const a = olderThan ? stmt('DELETE FROM audit WHERE at < ?').run(olderThan).changes : 0
      const b = stmt('DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?').run(maxRows).changes
      return a + b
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
