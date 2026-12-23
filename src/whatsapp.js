// Koneksi WhatsApp lewat Baileys (perangkat tertaut / linked device).
import { EventEmitter } from 'node:events'
import { rm } from 'node:fs/promises'
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys'
import { PermanentError } from './queue.js'
import { jidToPhone, phoneToJid } from './phone.js'
import { fetchMedia } from './media.js'

const STATUS_NAMES = { 0: 'failed', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'played' }

export function extractText(message) {
  if (!message) return null
  const m = message.ephemeralMessage?.message || message.viewOnceMessage?.message || message
  return m.conversation
    || m.extendedTextMessage?.text
    || m.imageMessage?.caption
    || m.videoMessage?.caption
    || m.documentMessage?.caption
    || m.buttonsResponseMessage?.selectedDisplayText
    || m.listResponseMessage?.title
    || null
}

export function messageType(message) {
  if (!message) return 'unknown'
  const m = message.ephemeralMessage?.message || message.viewOnceMessage?.message || message
  const key = Object.keys(m).find((k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage')
  if (!key) return 'unknown'
  if (key === 'conversation' || key === 'extendedTextMessage') return 'text'
  return key.replace(/Message$/, '')
}

// Nomor pengirim. Di Baileys 7 remoteJid bisa berupa LID (@lid); nomor aslinya ada di remoteJidAlt.
export function senderPhone(key) {
  for (const jid of [key.remoteJid, key.remoteJidAlt, key.participant, key.participantAlt]) {
    if (jid && jid.endsWith('@s.whatsapp.net')) return jidToPhone(jid)
  }
  return null
}

// media: isi file yang sudah diunduh fetchMedia. URL tidak pernah diteruskan ke Baileys,
// karena Baileys mengunduhnya tanpa memeriksa alamat atau ukuran.
export function buildContent(type, content, media) {
  switch (type) {
    case 'text': return { text: content.text }
    case 'image': return { image: media, caption: content.caption }
    case 'video': return { video: media, caption: content.caption }
    case 'audio': return { audio: media, mimetype: content.mimetype || 'audio/mpeg' }
    case 'document': return {
      document: media,
      fileName: content.filename || 'dokumen',
      mimetype: content.mimetype || 'application/octet-stream',
      caption: content.caption,
    }
    default: throw new PermanentError(`tipe pesan tidak dikenal: ${type}`)
  }
}

export class WhatsApp extends EventEmitter {
  constructor({ sessionDir, logger, pairingPhone = '', checkNumber = true, maxMediaBytes = 16 * 1024 * 1024, logLoginCodes = false }) {
    super()
    this.sessionDir = sessionDir
    this.logger = logger
    this.pairingPhone = pairingPhone
    this.checkNumber = checkNumber
    this.maxMediaBytes = maxMediaBytes
    this.logLoginCodes = logLoginCodes
    this.sock = null
    this.state = 'starting'
    this.qr = null
    this.pairingCode = null
    this.me = null
    this.capping = null
    this.timelock = null
    this.stopped = false
    this.held = false
    this.starting = null
    this.qrAt = null
    this.qrCount = 0
    this.reconnectDelay = 2000
  }

  isReady() {
    return this.state === 'open' && !!this.sock
  }

  reachoutTimelock() {
    return this.timelock
  }

  status() {
    return {
      state: this.state,
      me: this.me,
      hasQr: !!this.qr,
      pairingCode: this.pairingCode,
      newChatCap: this.capping,
      reachoutTimelock: this.timelock,
    }
  }

  setState(state) {
    if (this.state === state) return
    this.state = state
    this.emit('connection', this.status())
  }

  async start() {
    // Setelah disconnect() gateway diam sampai connect() dipanggil lagi, termasuk
    // percobaan sambung ulang yang sudah terjadwal.
    if (this.held) return
    this.stopped = false
    const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir)
    let version
    try {
      ({ version } = await fetchLatestBaileysVersion())
    } catch {
      version = undefined // pakai versi bawaan Baileys
    }
    const sock = makeWASocket({
      version,
      auth: state,
      logger: this.logger.child({ module: 'baileys' }, { level: 'warn' }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    })
    this.sock = sock
    this.pairingRequested = false
    this.qrCount = 0

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update
      if (qr) {
        if (this.pairingPhone && !sock.authState.creds.registered && !this.pairingRequested) {
          this.pairingRequested = true
          try {
            await this.requestPairingCode(this.pairingPhone)
          } catch (err) {
            this.logger.error({ err: err.message }, 'gagal meminta pairing code')
          }
        } else {
          this.qr = qr
          this.qrAt = Date.now()
          this.qrCount += 1
          this.setState('qr')
          this.emit('qr', qr)
        }
      }
      if (connection === 'open') {
        this.qr = null
        this.qrAt = null
        this.pairingCode = null
        this.reconnectDelay = 2000
        this.me = sock.user ? { id: sock.user.id, phone: jidToPhone(sock.user.id), name: sock.user.name || null } : null
        this.setState('open')
        this.logger.info({ me: this.me?.phone }, 'WhatsApp terhubung')
        this.refreshTimelock()
      }
      if (connection === 'close') {
        if (this.sock !== sock) return
        const code = lastDisconnect?.error?.output?.statusCode
        this.sock = null
        if (this.stopped) { this.setState('closed'); return }
        if (code === DisconnectReason.loggedOut) {
          this.logger.warn('sesi WhatsApp keluar (logged out); sesi dihapus, scan QR lagi')
          this.me = null
          this.setState('logged_out')
          await rm(this.sessionDir, { recursive: true, force: true })
          setTimeout(() => this.start().catch((e) => this.logger.error({ err: e.message }, 'gagal start ulang')), 1000)
          return
        }
        if (code === DisconnectReason.connectionReplaced) {
          // Sesi yang sama dibuka di tempat lain. Jangan berebut koneksi.
          this.logger.error('sesi dipakai proses lain; gateway berhenti menyambung ulang')
          this.setState('replaced')
          return
        }
        this.setState('closed')
        const delay = code === DisconnectReason.restartRequired ? 0 : this.reconnectDelay
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000)
        this.logger.warn({ code, delay }, 'koneksi WhatsApp terputus, menyambung ulang')
        setTimeout(() => this.start().catch((e) => this.logger.error({ err: e.message }, 'gagal menyambung ulang')), delay)
      }
    })

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue
        const jid = msg.key.remoteJid
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue
        this.emit('message', {
          id: msg.key.id,
          jid,
          phone: senderPhone(msg.key),
          isGroup: jid.endsWith('@g.us'),
          pushName: msg.pushName || null,
          type: messageType(msg.message),
          text: extractText(msg.message),
          timestamp: Number(msg.messageTimestamp || 0) * 1000 || Date.now(),
        })
      }
    })

    sock.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        if (!key.fromMe || update.status === undefined || update.status === null) continue
        const status = STATUS_NAMES[update.status]
        if (status) this.emit('status', { waMessageId: key.id, status })
      }
    })

    sock.ev.on('message-capping.update', (info) => {
      this.capping = info
    })
  }

  async refreshTimelock() {
    try {
      const lock = await this.sock?.fetchAccountReachoutTimelock?.()
      this.timelock = lock?.isActive
        ? { isActive: true, endsAt: lock.timeEnforcementEnds ? new Date(lock.timeEnforcementEnds).getTime() : null, type: lock.enforcementType || null }
        : { isActive: false }
      if (this.timelock.isActive) this.logger.warn(this.timelock, 'WhatsApp membatasi akun ini menghubungi chat baru; antrean dijeda')
    } catch (err) {
      this.logger.debug({ err: err.message }, 'tidak bisa membaca status pembatasan akun')
    }
  }

  async requestPairingCode(phone) {
    if (!this.sock) throw new Error('socket belum siap, coba lagi sebentar')
    if (this.sock.authState.creds.registered) throw new Error('perangkat sudah tertaut')
    const code = await this.sock.requestPairingCode(phone)
    this.pairingCode = code
    this.setState('pairing')
    this.logger.info(this.logLoginCodes ? { code } : {}, this.logLoginCodes
      ? 'masukkan pairing code ini di WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon'
      : 'pairing code siap; ambil dari GET /api/status, lalu masukkan di WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon')
    return code
  }

  async send(phone, type, content) {
    if (!this.isReady()) throw new Error('WhatsApp belum terhubung')
    let jid = phoneToJid(phone)
    if (this.checkNumber) {
      const [result] = (await this.sock.onWhatsApp(phone)) || []
      if (!result?.exists) throw new PermanentError('nomor tidak terdaftar di WhatsApp', 'not_on_whatsapp')
      jid = result.jid || jid
    }
    const media = type === 'text' ? undefined : await fetchMedia(content.url, { maxBytes: this.maxMediaBytes })
    if (!this.isReady()) throw new Error('WhatsApp terputus saat mengunduh media')
    const sent = await this.sock.sendMessage(jid, buildContent(type, content, media))
    if (!sent?.key?.id) throw new Error('WhatsApp tidak mengembalikan ID pesan')
    return sent.key.id
  }

  async reply(jid, text) {
    if (!this.isReady()) return
    await this.sock.sendMessage(jid, { text })
  }

  async logout() {
    if (!this.sock) throw new Error('WhatsApp belum terhubung')
    await this.sock.logout()
  }

  // Masa berlaku QR yang sedang tampil. Baileys memberi QR pertama sekitar 60 detik dan
  // QR berikutnya sekitar 20 detik; nilai di sini sedikit lebih pendek supaya aman.
  qrExpiresAt() {
    if (!this.qr || !this.qrAt) return null
    return this.qrAt + (this.qrCount <= 1 ? 55000 : 18000)
  }

  // Memastikan ada percobaan koneksi tanpa menunggu scan. Aman dipanggil berulang.
  connect() {
    this.held = false
    if (this.sock || this.starting) return
    this.setState('starting')
    this.starting = this.start()
      .catch((err) => {
        this.logger.error({ err: err.message }, 'gagal memulai koneksi WhatsApp')
        this.setState('closed')
      })
      .finally(() => { this.starting = null })
  }

  // Keluar dan menghapus sesi tersimpan, lalu diam sampai connect() dipanggil.
  // Kalau sudah tidak terhubung, cukup menghapus sesi (tidak gagal).
  async disconnect() {
    this.held = true
    this.stopped = true
    if (this.starting) await this.starting
    const sock = this.sock
    if (sock && this.state === 'open') {
      try {
        await sock.logout()
      } catch (err) {
        this.logger.warn({ err: err.message }, 'logout ke server WhatsApp gagal; sesi lokal tetap dihapus')
      }
    }
    try { sock?.end(undefined) } catch { /* sudah tertutup */ }
    this.sock = null
    this.qr = null
    this.qrAt = null
    this.pairingCode = null
    this.me = null
    await rm(this.sessionDir, { recursive: true, force: true })
    this.setState('logged_out')
  }

  async stop() {
    this.stopped = true
    this.sock?.end(undefined)
  }
}
