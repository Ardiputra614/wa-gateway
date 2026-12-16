// Pesan masuk: simpan, tangani kata kunci berhenti/berlangganan, lalu teruskan ke webhook.

export async function handleInbound({ msg, db, wa, webhook, config, logger }) {
  db.saveInbound({ id: msg.id, phone: msg.phone, jid: msg.jid, type: msg.type, text: msg.text, receivedAt: msg.timestamp })

  const keyword = (msg.text || '').trim().toUpperCase()
  if (!msg.isGroup && msg.phone && keyword) {
    if (config.optOutKeywords.includes(keyword)) {
      db.addOptOut(msg.phone, 'keyword')
      webhook.emit('optout.added', { phone: msg.phone, source: 'keyword' })
      logger?.info({ phone: msg.phone }, 'penerima berhenti berlangganan')
      if (config.optOutReply) await wa.reply(msg.jid, config.optOutReply)
    } else if (config.optInKeywords.includes(keyword) && db.isOptedOut(msg.phone)) {
      db.removeOptOut(msg.phone)
      webhook.emit('optout.removed', { phone: msg.phone, source: 'keyword' })
      if (config.optInReply) await wa.reply(msg.jid, config.optInReply)
    }
  }

  webhook.emit('message.received', {
    id: msg.id,
    from: msg.phone,
    jid: msg.jid,
    isGroup: msg.isGroup,
    pushName: msg.pushName,
    type: msg.type,
    text: msg.text,
    timestamp: new Date(msg.timestamp).toISOString(),
  })
}
