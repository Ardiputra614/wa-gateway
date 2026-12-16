import { loadConfig } from '../src/config.js'

export function testConfig(overrides = {}) {
  return { ...loadConfig({ API_KEYS: 'kunci-rahasia-untuk-tes-123456' }), ...overrides }
}

export function fakeWa({ ready = true, send } = {}) {
  const sent = []
  const replies = []
  return {
    sent,
    replies,
    qr: null,
    ready,
    isReady() { return this.ready },
    reachoutTimelock() { return this.lock || null },
    status() { return { state: this.ready ? 'open' : 'closed' } },
    async send(phone, type, content) {
      if (send) return send(phone, type, content)
      sent.push({ phone, type, content })
      return `WAID${sent.length}`
    },
    async reply(jid, text) { replies.push({ jid, text }) },
    async requestPairingCode() { return 'ABCD1234' },
    async logout() {},
  }
}

export function fakeWebhook() {
  const events = []
  return { events, emit(event, data) { events.push({ event, data }) } }
}
