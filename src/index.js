// Titik masuk. Cek versi Node dulu sebelum memuat modul lain, karena gateway memakai
// node:sqlite yang baru ada tanpa flag sejak Node 22.13. Di Node yang lebih lama impor
// itu gagal dengan pesan yang membingungkan, jadi kita beri pesan yang jelas di sini.
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`[wa-gateway] Node ${process.versions.node} terlalu lama. Butuh Node 22.13 atau lebih baru (disarankan 22 LTS).`)
  process.exit(1)
}

await import('./main.js')
