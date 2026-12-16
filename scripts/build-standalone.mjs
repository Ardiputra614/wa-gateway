// Menyiapkan folder .next/standalone supaya gateway bisa dipasang lewat ARVEDEPLOY
// memakai preset "Next.js (SSR)". Ini bukan aplikasi Next.js: ARVEDEPLOY hanya butuh
// .next/standalone/server.js yang dijalankan dengan Node, dan preset itulah yang
// saat ini menjalankan aplikasi Node di ARVEDEPLOY.
// Dipanggil oleh `npm run build`. Tidak dibutuhkan kalau gateway dijalankan langsung dengan Node.
import { cpSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, '.next', 'standalone')

if (!existsSync(join(root, 'node_modules', 'baileys'))) {
  console.error('node_modules belum ada; jalankan npm ci dulu')
  process.exit(1)
}

rmSync(join(root, '.next'), { recursive: true, force: true })
mkdirSync(out, { recursive: true })
for (const item of ['src', 'package.json', 'node_modules']) {
  cpSync(join(root, item), join(out, item), { recursive: true, dereference: true })
}
rmSync(join(out, 'node_modules', '.bin'), { recursive: true, force: true })

writeFileSync(join(out, 'server.js'), `// Titik masuk untuk ARVEDEPLOY (dibuat oleh scripts/build-standalone.mjs).
// Folder rilis ARVEDEPLOY hanya-baca, jadi data disimpan di HOME aplikasi yang permanen,
// dan server hanya mendengar di 127.0.0.1 karena Nginx ARVEDEPLOY yang meneruskan domain.
import { join } from 'node:path'
process.env.HOST ||= '127.0.0.1'
process.env.DATA_DIR ||= join(process.env.HOME || '.', 'data')
await import('./src/index.js')
`)
console.log('siap: .next/standalone/server.js')
