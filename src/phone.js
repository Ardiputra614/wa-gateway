// Normalisasi nomor telepon ke format internasional tanpa tanda +, lalu ke JID WhatsApp.

export function normalizePhone(input, defaultCountryCode = '62') {
  if (input === undefined || input === null) return null
  let digits = String(input).replace(/@.*$/, '').replace(/[^\d]/g, '')
  if (!digits) return null
  if (digits.startsWith('00')) digits = digits.slice(2)
  else if (digits.startsWith('0')) digits = defaultCountryCode + digits.slice(1)
  if (digits.length < 8 || digits.length > 15) return null
  return digits
}

export function phoneToJid(phone) {
  return `${phone}@s.whatsapp.net`
}

export function jidToPhone(jid) {
  if (!jid) return null
  const user = String(jid).split('@')[0].split(':')[0]
  return /^\d+$/.test(user) ? user : null
}
