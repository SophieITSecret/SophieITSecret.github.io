// ============================================================
// 開発の手順書の写しを TAKERU_共有\05_手順書 に作る　2026-11-29 TAKERU担当（T）
//   牧村さんの決定（11/29、R-20261129-事務局-01）：手順書は 05_手順書 に集める。
//   開発フォルダ（git）の手順書は、プログラムと一緒に直して履歴を残すため、正本は git のまま。
//   05 には「写し」を置き、事務局・ほかの担当がそこで読めるようにする。
//
//   使い方：手順書を直したら  node editor\export-docs.js
//     写し先を替えるとき（試し）：EXPORT_DOCS_DIR=<フォルダ> node editor\export-docs.js
//   写すもの：下の DOCS。写しの頭に「写し・正本の場所・写した日時」を1行足す。
//   写し先のほかのファイルには触らない。写しを直接直さない（次に写すと消える）。
// ============================================================
const fs = require('fs')
const path = require('path')

const ROOT = __dirname
const DEST = process.env.EXPORT_DOCS_DIR || 'G:\\マイドライブ\\TAKERU_共有\\05_手順書\\開発の手順書（写し）'
const REPO_URL = 'https://github.com/SophieITSecret/SophieITSecret.github.io/blob/main/staging/TAKERU/editor/'

// [git の中の場所, 写しのファイル名]
const DOCS = [
  ...fs.readdirSync(path.join(ROOT, 'manual')).filter(f => /\.md$/i.test(f)).sort()
    .map(f => ['manual/' + f, '作業台の使い方_' + f]),
  ['watch/設置手順.md', '見張り番の設置手順.md'],
  ['panel/設置手順.md', '速報パネルと開票ライブの設置手順.md'],
  ['show/取り扱い説明.md', '週刊MSニュースの番組ページの取り扱い説明.md'],
]

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

fs.mkdirSync(DEST, { recursive: true })
const when = stamp()
const lines = []
for (const [src, name] of DOCS) {
  const text = fs.readFileSync(path.join(ROOT, src), 'utf8').replace(/^\uFEFF/, '')
  const head = `> **写し**（${when} に T が写した）。正本は git の \`staging\\TAKERU\\editor\\${src.replace(/\//g, '\\')}\`（${REPO_URL}${encodeURI(src)}）。直すときは正本を直して写し直す。ここを直接直さない。\n\n`
  fs.writeFileSync(path.join(DEST, name), head + text, 'utf8')
  lines.push(`| ${name} | \`editor\\${src.replace(/\//g, '\\')}\` |`)
  console.log('写しました：' + name)
}
const index = [
  '# 開発の手順書（写し）', '',
  `T が \`editor\\export-docs.js\` で写したもの。最後に写した日時：${when}`,
  '正本は TAKERU の開発フォルダ（git）。直すときは正本を直して写し直す。ここのファイルは直接直さない。', '',
  '| 写し | 正本（staging\\TAKERU\\ の下） |', '|---|---|', ...lines, '',
]
fs.writeFileSync(path.join(DEST, '00_この中のもの.md'), index.join('\n'), 'utf8')
console.log(`${DOCS.length} 件を写しました：${DEST}`)
