// Semua konfigurasi dibaca dari environment variable (lihat .env.example).

import { SCOPES } from './auth.js'
import { normalizePhone } from './phone.js'

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) ? n : fallback
}

function list(value, fallback = []) {
  if (!value) return fallback
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

// APP_KEYS=nama:hak+hak:kunci,... Entri yang formatnya salah ditandai dan ditolak validateConfig.
function appKeys(value) {
  return list(value).map((entry, i) => {
    const m = /^([\w-]{1,32}):([a-z+]+):(.+)$/.exec(entry)
    if (!m) return { invalid: i + 1, scopes: [] }
    return { name: m[1], scopes: m[2].split('+').filter(Boolean), key: m[3] }
  })
}

// APP_RECIPIENTS=nama:nomor+nomor,... Daftar penerima yang disetujui per aplikasi.
function appRecipients(value, countryCode) {
  const map = new Map()
  const invalid = []
  list(value).forEach((entry, i) => {
    const m = /^([\w-]{1,32}):(.+)$/.exec(entry)
    const raw = m ? m[2].split('+').map((s) => s.trim()).filter(Boolean) : []
    const phones = raw.map((s) => (/^[\d\s().-]+$/.test(s) ? normalizePhone(s, countryCode) : null))
    if (!m || !phones.length || phones.includes(null)) return invalid.push(i + 1)
    const set = map.get(m[1]) ?? new Set()
    for (const phone of phones) set.add(phone)
    map.set(m[1], set)
  })
  return { map, invalid }
}

// APP_DAILY_LIMIT=nama:jumlah,... Jatah pesan per 24 jam per aplikasi.
function appDailyLimits(value) {
  const map = new Map()
  const invalid = []
  list(value).forEach((entry, i) => {
    const m = /^([\w-]{1,32}):([1-9]\d{0,8})$/.exec(entry)
    if (!m) return invalid.push(i + 1)
    map.set(m[1], Number(m[2]))
  })
  return { map, invalid }
}

export function loadConfig(env = process.env) {
  const recipients = appRecipients(env.APP_RECIPIENTS, env.DEFAULT_COUNTRY_CODE || '62')
  const limits = appDailyLimits(env.APP_DAILY_LIMIT)
  const config = {
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    apiKeys: list(env.API_KEYS),
    appKeys: appKeys(env.APP_KEYS),
    appRecipients: recipients.map,
    appDailyLimits: limits.map,
    invalidEntries: { APP_RECIPIENTS: recipients.invalid, APP_DAILY_LIMIT: limits.invalid },
    authFailLimit: Math.max(0, int(env.AUTH_FAIL_LIMIT, 20)),
    dataDir: env.DATA_DIR || './data',
    webhookUrl: env.WEBHOOK_URL || '',
    webhookSecret: env.WEBHOOK_SECRET || '',
    // Batas kirim. Default sengaja rendah; naikkan hanya kalau penerima memang menunggu pesan Anda.
    ratePerMinute: Math.max(1, int(env.RATE_PER_MINUTE, 20)),
    ratePerDay: Math.max(0, int(env.RATE_PER_DAY, 1000)),
    maxAttempts: Math.max(1, int(env.MAX_ATTEMPTS, 3)),
    retryBaseSeconds: Math.max(1, int(env.RETRY_BASE_SECONDS, 30)),
    checkNumber: (env.CHECK_NUMBER ?? 'true') !== 'false',
    defaultCountryCode: env.DEFAULT_COUNTRY_CODE || '62',
    optOutKeywords: list(env.OPTOUT_KEYWORDS, ['STOP', 'BERHENTI', 'UNSUBSCRIBE']).map((s) => s.toUpperCase()),
    optInKeywords: list(env.OPTIN_KEYWORDS, ['MULAI', 'START']).map((s) => s.toUpperCase()),
    optOutReply: env.OPTOUT_REPLY ?? 'Anda tidak akan menerima pesan otomatis lagi. Balas MULAI untuk berlangganan kembali.',
    optInReply: env.OPTIN_REPLY ?? 'Anda berlangganan kembali. Balas STOP kapan saja untuk berhenti.',
    pairingPhone: env.PAIRING_PHONE || '',
    // QR dan pairing code setara kunci login WhatsApp, jadi tidak ditulis ke log kecuali diminta.
    logLoginCodes: env.LOG_LOGIN_CODES === 'true',
    logLevel: env.LOG_LEVEL || 'info',
    maxMediaBytes: Math.max(1, int(env.MAX_MEDIA_MB, 16)) * 1024 * 1024,
    logRetentionDays: Math.max(0, int(env.LOG_RETENTION_DAYS, 30)),
    auditRetentionDays: Math.max(0, int(env.AUDIT_RETENTION_DAYS, 365)),
  }
  return config
}

export function validateConfig(config) {
  const problems = []
  if (config.apiKeys.length + config.appKeys.length === 0) problems.push('API_KEYS wajib diisi (minimal satu kunci, pisahkan dengan koma), atau isi APP_KEYS.')
  // Kunci tidak pernah ikut ditulis di pesan, karena pesan ini masuk log.
  for (const { invalid, name, scopes } of config.appKeys) {
    if (invalid) problems.push(`APP_KEYS entri ke-${invalid} salah format; tulis nama:hak+hak:kunci.`)
    const unknown = scopes.filter((s) => !SCOPES.includes(s))
    if (unknown.length || (!invalid && !scopes.length)) problems.push(`APP_KEYS "${name}": hak tidak dikenal; pilih dari ${SCOPES.join(', ')}.`)
  }
  const keys = [...config.apiKeys, ...config.appKeys.filter((a) => !a.invalid).map((a) => a.key)]
  if (keys.some((key) => key.length < 24)) problems.push('Setiap API key minimal 24 karakter.')
  if (new Set(keys).size !== keys.length) problems.push('Kunci yang sama tidak boleh ditulis dua kali di API_KEYS dan APP_KEYS.')
  // Nomor tidak ikut ditulis di pesan. Salah ketik harus menghentikan gateway, karena kalau
  // diabaikan aplikasinya jadi tidak dibatasi.
  for (const [variable, entries] of Object.entries(config.invalidEntries ?? {})) {
    for (const i of entries) problems.push(`${variable} entri ke-${i} salah format (lihat README).`)
  }
  const names = new Set(config.appKeys.map((a) => a.name))
  for (const [variable, map] of [['APP_RECIPIENTS', config.appRecipients], ['APP_DAILY_LIMIT', config.appDailyLimits]]) {
    for (const name of map?.keys() ?? []) {
      if (!names.has(name)) problems.push(`${variable} "${name}": nama itu tidak ada di APP_KEYS.`)
    }
  }
  for (const { name, scopes } of config.appKeys) {
    if (!scopes.includes('mcp')) continue
    if (!scopes.includes('send') || scopes.some((s) => s !== 'send' && s !== 'mcp')) {
      problems.push(`APP_KEYS "${name}": kunci MCP harus berhak send+mcp saja.`)
    }
    if (!config.appRecipients?.get(name)?.size) problems.push(`APP_KEYS "${name}": kunci MCP wajib punya APP_RECIPIENTS.`)
    if (!config.appDailyLimits?.get(name)) problems.push(`APP_KEYS "${name}": kunci MCP wajib punya APP_DAILY_LIMIT.`)
  }
  if (config.webhookUrl && !config.webhookSecret) problems.push('WEBHOOK_SECRET wajib diisi kalau WEBHOOK_URL dipakai.')
  return [...new Set(problems)]
}
