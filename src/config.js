// Semua konfigurasi dibaca dari environment variable (lihat .env.example).

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) ? n : fallback
}

function list(value, fallback = []) {
  if (!value) return fallback
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

export function loadConfig(env = process.env) {
  const config = {
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    apiKeys: list(env.API_KEYS),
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
    logLevel: env.LOG_LEVEL || 'info',
    maxMediaBytes: int(env.MAX_MEDIA_MB, 16) * 1024 * 1024,
    logRetentionDays: Math.max(0, int(env.LOG_RETENTION_DAYS, 30)),
  }
  return config
}

export function validateConfig(config) {
  const problems = []
  if (config.apiKeys.length === 0) problems.push('API_KEYS wajib diisi (minimal satu kunci, pisahkan dengan koma).')
  for (const key of config.apiKeys) {
    if (key.length < 24) problems.push('Setiap API key minimal 24 karakter.')
  }
  if (config.webhookUrl && !config.webhookSecret) problems.push('WEBHOOK_SECRET wajib diisi kalau WEBHOOK_URL dipakai.')
  return [...new Set(problems)]
}
