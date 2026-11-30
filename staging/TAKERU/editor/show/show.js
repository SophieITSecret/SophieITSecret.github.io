// ============================================================
// 組み場（くみば）の係：週刊MSニュースを組み立てて流す　2026-12-01 TAKERU担当（T）。名前は牧村さんの命名（12/02）
//   牧村さんの承認（R-20261201-S-22）：画面の型5つ・寸法の決まり。T への依頼：番組ページの試作。
//   開票ライブの係（editor/panel/live.js）と同じ形。番組ページ（show.html）を OBS のブラウザの部品で映す。
//
//   http://localhost:3200/              … 番組ページ（?ep=<回> で回を選ぶ。?scene=N&hold=1 でその場面に止める＝試し用）
//   http://localhost:3200/api/episode   … 回の 進行表.md を読んで、場面の一覧を返す（パネル・声の場所を解いて）
//   http://localhost:3200/api/state     … 停止.txt があるか
//   http://localhost:3200/files/<ep|sozai|voice>/… … 置き場の中のファイルだけ返す
//
//   置き場：TAKERU_共有\95_週刊MSニュース\
//     素材\        … 絵（1920×1080 の透明 PNG。名前の決まりは show.html の頭）と 素材.json（枠の位置などを替えるとき）
//     <放送日>\    … 進行表.md、パネル\、停止.txt
//   声：TAKERU_共有\90_声\出来上がり\<依頼名>\ の 全体.mp3 と 台本.json（声の工房が作ったもの）
//   試し：SHOW_DIR=<試しの95> SHOW_VOICE_DIR=<試しの出来上がり> SHOW_PORT=3201 node show.js
// ============================================================
const http = require('http')
const fs = require('fs')
const path = require('path')

const EDITOR = path.join(__dirname, '..')
let config = {}
try { config = JSON.parse(fs.readFileSync(path.join(EDITOR, 'config.json'), 'utf8')) } catch {}
const PORT = Number(process.env.SHOW_PORT || 3200)
const SHOW = path.resolve(process.env.SHOW_DIR || config.showDir || 'G:\\マイドライブ\\TAKERU_共有\\95_週刊MSニュース')
const VOICE = path.resolve(process.env.SHOW_VOICE_DIR || 'G:\\マイドライブ\\TAKERU_共有\\90_声\\出来上がり')
const SOZAI = path.join(SHOW, '素材')
const PAGE = path.join(__dirname, 'show.html')
const MIME = { '.html': 'text/html; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.css': 'text/css' }

const stamp = () => new Date().toLocaleTimeString('ja-JP', { hour12: false })
function send(res, code, type, body) { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body) }
const json = (res, obj) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(obj))
const files = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isFile()).map(d => d.name) } catch { return [] } }
const dirs = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return [] } }
const mtime = p => { try { return fs.statSync(p).mtimeMs } catch { return 0 } }

// どの回を流すか：?ep= → SHOW_EPISODE → 名前が日付（8桁）で一番新しいフォルダ → 素材 以外の最初のフォルダ
function pickEpisode(q) {
  const want = q || process.env.SHOW_EPISODE
  if (want && fs.existsSync(path.join(SHOW, want, '進行表.md'))) return want
  const all = dirs(SHOW).filter(d => d !== '素材' && fs.existsSync(path.join(SHOW, d, '進行表.md')))
  // 日付の回：20261205・2026-12-05・2026_12_05 の形（ソフィーの試し 12/01 はハイフン入り）
  const key = d => { const m = d.match(/^(\d{4})[-_]?(\d{2})[-_]?(\d{2})/); return m ? m[1] + m[2] + m[3] : '' }
  const dated = all.filter(key).sort((a, b) => key(a).localeCompare(key(b)) || a.localeCompare(b))
  return dated.length ? dated[dated.length - 1] : all[0] || ''
}

// 進行表.md の表を読む（見出しの名前で列を探す）
const TYPES = ['デスク', 'ひとり', 'パネル解説', '図表全画面', '二人と要点']
function parseRundown(text) {
  const rows = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => /^\s*\|/.test(l)).map(l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()))
  const hi = rows.findIndex(r => r.includes('型') && r.some(c => /場面/.test(c)))
  if (hi < 0) return { scenes: [], problems: ['進行表に「場面」「型」の見出しの表がありません'] }
  const head = rows[hi], col = n => head.findIndex(c => c.replace(/\s/g, '') === n)
  const C = { no: head.findIndex(c => /場面/.test(c)), type: col('型'), who: col('人'), panel: col('パネル'), voice: col('声'), cap: col('字幕'), sec: col('秒'), corner: col('コーナー') }
  const scenes = [], problems = []
  for (const r of rows.slice(hi + 1)) {
    if (r.every(c => /^:?-+:?$/.test(c) || !c)) continue
    const cell = i => (i >= 0 && r[i] && !/^([—\-－ー]|なし|無し)$/.test(r[i])) ? r[i] : ''   // 「—」「なし」は空
    const tRaw = cell(C.type), type = TYPES.find(t => tRaw.startsWith(t))
    if (!type) { problems.push(`場面 ${cell(C.no)}：型「${tRaw}」が分かりません（${TYPES.join('／')}）`); continue }
    scenes.push({ no: cell(C.no), type, mini: /小窓[:：]?\s*あり/.test(tRaw), who: cell(C.who).split(/[・、,\s]+/).filter(Boolean),
      panel: cell(C.panel), voice: cell(C.voice), caption: cell(C.cap), corner: cell(C.corner), sec: Number(cell(C.sec)) || 0 })
  }
  return { scenes, problems }
}

// パネル：名前どおりか、同じ番号（頭の「NN_」）で、一番新しく置いたもの
function findPanel(ep, name) {
  if (!name) return null
  const base = f => f.replace(/\.[^.]+$/, '').replace(/ \(\d+\)$/, '')
  const num = (name.match(/^(\d+)[_\-]/) || [])[1]
  const pick = d => files(d).filter(f => /\.(png|jpe?g|webp|svg|html|md)$/i.test(f) && f !== '進行表.md')
  const find = all => { let c = all.filter(f => base(f) === name || f === name); if (!c.length && num) c = all.filter(f => (f.match(/^(\d+)[_\-]/) || [])[1] === num); return c }
  // パネル\ を先に。無ければ回のフォルダの直下も探す（ソフィーは直下に置いた 12/01）
  let dir = path.join(SHOW, ep, 'パネル'), sub = 'パネル/', c = find(pick(dir))
  if (!c.length) { dir = path.join(SHOW, ep); sub = ''; c = find(pick(dir)) }
  if (!c.length) return null
  c.sort((a, b) => mtime(path.join(dir, b)) - mtime(path.join(dir, a)))
  const f = c[0], ext = path.extname(f).toLowerCase()
  return { file: f, url: `/files/ep/${encodeURIComponent(ep)}/${sub}${encodeURIComponent(f)}`, kind: ext === '.md' ? 'md' : ext === '.html' ? 'html' : 'img',
    text: ext === '.md' ? fs.readFileSync(path.join(dir, f), 'utf8') : undefined }
}
// 声：声の工房の出来上がりの <依頼名>（<依頼名>_2 なども）のうち、一番新しく作ったもの
function findVoice(name) {
  if (!name) return null
  const c = dirs(VOICE).filter(d => d === name || new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_\\d+$').test(d))
    .filter(d => fs.existsSync(path.join(VOICE, d, '全体.mp3')))
    .sort((a, b) => mtime(path.join(VOICE, b, '全体.mp3')) - mtime(path.join(VOICE, a, '全体.mp3')))
  if (!c.length) return null
  let script = null
  try { script = JSON.parse(fs.readFileSync(path.join(VOICE, c[0], '台本.json'), 'utf8')) } catch {}
  return { folder: c[0], url: `/files/voice/${encodeURIComponent(c[0])}/${encodeURIComponent('全体.mp3')}`, total: script ? script.total : 0,
    lines: script ? script.items.filter(x => x.kind === 'line').map(x => ({ speaker: x.speaker, start: x.start, duration: x.duration })) : [] }
}
function sozai() {
  let conf = {}
  try { conf = JSON.parse(fs.readFileSync(path.join(SOZAI, '素材.json'), 'utf8')) } catch {}
  const list = files(SOZAI).filter(f => /\.(png|webp)$/i.test(f)).concat(files(path.join(SOZAI, '人物')).filter(f => /\.(png|webp)$/i.test(f)).map(f => '人物/' + f))
  return { conf, files: list }
}

function episode(q) {
  const ep = pickEpisode(q)
  if (!ep) return { ok: false, error: '回のフォルダ（進行表.md のあるもの）がありません：' + SHOW }
  const { scenes, problems } = parseRundown(fs.readFileSync(path.join(SHOW, ep, '進行表.md'), 'utf8'))
  for (const s of scenes) {
    s.panelFile = findPanel(ep, s.panel); if (s.panel && !s.panelFile) problems.push(`場面 ${s.no}：パネル「${s.panel}」が パネル\\ にありません`)
    s.voiceFile = findVoice(s.voice); if (s.voice && !s.voiceFile) problems.push(`場面 ${s.no}：声「${s.voice}」が声の工房の出来上がりにありません`)
  }
  return { ok: true, ep, scenes, problems, sozai: sozai(), stopped: fs.existsSync(path.join(SHOW, ep, '停止.txt')) }
}

// 決まった置き場の中のファイルだけ返す
function serveFile(res, parts) {
  const root = { ep: SHOW, sozai: SOZAI, voice: VOICE }[parts[0]]
  if (!root) return send(res, 404, 'text/plain; charset=utf-8', 'ありません')
  const p = path.resolve(root, ...parts.slice(1))
  if (!p.startsWith(root + path.sep) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return send(res, 404, 'text/plain; charset=utf-8', 'ありません')
  send(res, 200, MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', fs.readFileSync(p))
}

let lastProblems = ''
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost')
  try {
    if (u.pathname === '/' || u.pathname === '/index.html') return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(PAGE))
    if (u.pathname === '/api/episode') {
      const e = episode(u.searchParams.get('ep'))
      const p = (e.problems || [e.error]).join(' ／ ')
      if (p && p !== lastProblems) console.log(stamp(), '⚠ ' + p)
      lastProblems = p
      return json(res, e)
    }
    if (u.pathname === '/api/state') { const ep = pickEpisode(u.searchParams.get('ep')); return json(res, { stopped: !!ep && fs.existsSync(path.join(SHOW, ep, '停止.txt')) }) }
    if (u.pathname.startsWith('/files/')) return serveFile(res, u.pathname.slice(7).split('/').map(decodeURIComponent))
    if (u.pathname === '/log') { console.log(stamp(), (u.searchParams.get('m') || '').slice(0, 200)); return send(res, 204, 'text/plain', '') }
    send(res, 404, 'text/plain; charset=utf-8', 'ありません')
  } catch (e) { console.log(stamp(), 'エラー：', e.message); send(res, 500, 'text/plain; charset=utf-8', 'エラー') }
})
server.on('error', e => {
  if (e.code === 'EADDRINUSE') { console.log('組み場の係は、もう動いています（ほかの窓）。この窓は閉じてかまいません。'); process.exit(3) }
  throw e
})
server.listen(PORT, '127.0.0.1', () => {
  console.log('組み場（週刊MSニュース）の係が動いています： http://localhost:' + PORT + '/')
  console.log('  番組の置き場：' + SHOW + (fs.existsSync(SHOW) ? '' : '（まだありません）'))
  console.log('  声の置き場　：' + VOICE)
  console.log('  流す回　　　：' + (pickEpisode() || '（まだありません）'))
  console.log('この窓を閉じると止まります。')
})
