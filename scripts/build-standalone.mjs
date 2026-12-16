// Menyiapkan folder .next/standalone supaya gateway bisa dipasang lewat ARVEDEPLOY
// memakai preset "Next.js (SSR)". Ini bukan aplikasi Next.js: ARVEDEPLOY hanya butuh
// .next/standalone/server.js yang dijalankan dengan Node, dan preset itulah yang
// saat ini menjalankan aplikasi Node di ARVEDEPLOY.
// Dipanggil oleh `npm run build`. Tidak dibutuhkan kalau gateway dijalankan langsung dengan Node.
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, '.next', 'standalone')

if (!existsSync(join(root, 'node_modules', 'baileys'))) {
  console.error('node_modules belum ada; jalankan npm ci dulu')
  process.exit(1)
}

// Salin tanpa membawa bit setuid/setgid. Folder kerja build ARVEDEPLOY memakai setgid,
// dan sandbox build (RestrictSUIDSGID) menolak mkdir/chmod dengan bit itu, sehingga
// fs.cpSync gagal dengan EPERM. Folder dibuat dengan mode bawaan, file ditulis dengan
// mode asli tanpa bit khusus, dan symlink diikuti (ARVEDEPLOY menolak symlink di output).
function copy(src, dest) {
  const st = statSync(src)
  if (st.isDirectory()) {
    mkdirSync(dest, { recursive: true })
    for (const name of readdirSync(src)) {
      if (name === '.bin' || name === '.cache') continue
      copy(join(src, name), join(dest, name))
    }
  } else if (st.isFile()) {
    writeFileSync(dest, readFileSync(src), { mode: st.mode & 0o777 })
  }
}

rmSync(join(root, '.next'), { recursive: true, force: true })
mkdirSync(out, { recursive: true })
for (const item of ['src', 'package.json', 'node_modules']) {
  copy(join(root, item), join(out, item))
}

writeFileSync(join(out, 'server.js'), `// Titik masuk untuk ARVEDEPLOY (dibuat oleh scripts/build-standalone.mjs).
// Folder rilis ARVEDEPLOY hanya-baca, jadi data disimpan di HOME aplikasi yang permanen,
// dan server hanya mendengar di 127.0.0.1 karena Nginx ARVEDEPLOY yang meneruskan domain.
// PORT diberikan ARVEDEPLOY; jangan diisi sendiri di Environment panel.
import { join, isAbsolute } from 'node:path'
const home = process.env.HOME || '.'
process.env.HOST ||= '127.0.0.1'
const dataDir = process.env.DATA_DIR
if (!dataDir) process.env.DATA_DIR = join(home, 'data')
else if (!isAbsolute(dataDir)) process.env.DATA_DIR = join(home, dataDir)
// ARVEDEPLOY memberi port 30000-39999 lewat PORT. Port lain berarti PORT ikut diisi di
// Environment panel dan menimpa port dari ARVEDEPLOY, sehingga health check gagal.
const port = Number(process.env.PORT)
if (process.env.NEXT_TELEMETRY_DISABLED === '1' && port && (port < 30000 || port > 39999)) {
  console.error('[wa-gateway] PERINGATAN: PORT=' + port + ' bukan port dari ARVEDEPLOY. Hapus PORT dari Environment project lalu deploy ulang.')
}
console.log('[wa-gateway] mulai: node ' + process.versions.node + ', host ' + process.env.HOST + ', port ' + (process.env.PORT || '3000') + ', data ' + process.env.DATA_DIR)
await import('./src/index.js')
`)
console.log('siap: .next/standalone/server.js')
