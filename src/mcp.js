// Server MCP minimal (Streamable HTTP, tanpa sesi) supaya agen AI bisa mengirim teks lewat
// POST /mcp. Memakai revisi protokol dengan jabat tangan initialize; klien yang lebih baru
// mundur ke sini setelah mendapat 400 biasa untuk versinya.
//
// Header Origin tidak diperiksa: setiap permintaan wajib membawa API key di header, yang
// tidak bisa ditempelkan halaman web lain tanpa izin CORS (gateway tidak memberi izin itu).
import { HttpError, parseMessageBody } from './send.js'

export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const DAY = 24 * 60 * 60 * 1000

const TOOLS = [
  {
    name: 'kirim_pesan',
    description: 'Kirim satu pesan teks WhatsApp ke nomor yang sudah disetujui pemilik. Pesan tidak bisa ditarik setelah terkirim. Isi ref unik supaya permintaan ulang tidak mengirim dua kali.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Nomor tujuan, misalnya 0812... atau 62812...' },
        text: { type: 'string', description: 'Isi pesan, maksimal 4096 karakter' },
        ref: { type: 'string', description: 'Penanda unik untuk pesan ini, maksimal 128 karakter' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'status_pesan',
    description: 'Lihat status satu pesan yang dikirim dengan kunci ini.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'info_kirim',
    description: 'Lihat apakah WhatsApp terhubung, sisa jatah 24 jam, dan jumlah penerima yang disetujui.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
]

// Mengembalikan [status, body, header]. body null = jawaban tanpa isi.
export async function handleMcp({ req, method, client, db, wa, config, submit, readBody }) {
  if (method !== 'POST') return [405, { error: 'hanya POST' }, { allow: 'POST' }]
  const version = req.headers['mcp-protocol-version']
  if (version && !MCP_VERSIONS.includes(version)) {
    return [400, { error: 'versi protokol MCP tidak didukung', supported: MCP_VERSIONS }]
  }

  const msg = await readBody()
  const id = msg?.id ?? null
  const fail = (code, message, status = 200) => [status, { jsonrpc: '2.0', id, error: { code, message } }]
  const ok = (result) => [200, { jsonrpc: '2.0', id, result }]

  if (msg?.jsonrpc !== '2.0') return fail(-32600, 'permintaan JSON-RPC tidak valid', 400)
  // Notifikasi dan jawaban dari klien tidak perlu dibalas, dan tidak boleh menjalankan alat.
  if (msg.id === undefined || msg.method === undefined) return [202, null]

  const params = msg.params ?? {}
  if (msg.method === 'initialize') {
    return ok({
      protocolVersion: MCP_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'wa-gateway', version: '1.0.0' },
      instructions: 'Kirim pesan hanya atas permintaan pemilik gateway.',
    })
  }
  if (msg.method === 'ping') return ok({})
  if (msg.method === 'tools/list') return ok({ tools: TOOLS })
  if (msg.method !== 'tools/call') return fail(-32601, 'metode tidak didukung')

  const args = params.arguments ?? {}
  const result = (data, isError = false) => ok({
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    isError,
  })
  const limit = config.appDailyLimits.get(client.app)
  const remaining = () => Math.max(0, limit - db.countByApp(client.app, Date.now() - DAY))

  if (params.name === 'kirim_pesan') {
    try {
      const { message, duplicate } = submit({
        via: 'mcp',
        to: args.to,
        ref: args.ref,
        requireReady: true,
        parse: () => parseMessageBody({ text: args.text ?? '' }),
      })
      return result({ id: message.id, status: message.status, duplicate, sisaJatah: remaining() })
    } catch (err) {
      if (!(err instanceof HttpError)) throw err
      return result(err.message, true)
    }
  }
  if (params.name === 'status_pesan') {
    const m = db.getMessage(String(args.id ?? ''), client.app)
    if (!m) return result('pesan tidak ditemukan', true)
    return result({ id: m.id, to: m.to, status: m.status, error: m.error, sentAt: m.sentAt, deliveredAt: m.deliveredAt, readAt: m.readAt })
  }
  if (params.name === 'info_kirim') {
    return result({
      whatsappTerhubung: wa.isReady(),
      jatahHarian: limit,
      sisaJatah: remaining(),
      penerimaDisetujui: config.appRecipients.get(client.app).size,
    })
  }
  return fail(-32602, 'alat tidak dikenal')
}
