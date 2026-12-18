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
//     <放送日>\    … 進行表.md、パネル\、停止.txt、重ね.md（文字・矢印などを重ねる表。素材\重ね.md は毎回）
//     音楽\ … 進行表の「音楽」の列の曲（回の 音楽\ を先に、無ければ 素材\音楽\）。同じ曲が続く場面では止めずに流す（S-50）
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
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.css': 'text/css' }

const stamp = () => new Date().toLocaleTimeString('ja-JP', { hour12: false })
// 黒い窓の行を、ファイルにも書き足す（S-54 12/04：あとから T が読んで原因を追えるように）。日付の行で区切る。個人情報は出さない
const LOGFILE = process.env.SHOW_LOG || path.join(__dirname, '組み場の記録.txt')
let logDay = ''
const conLog = console.log.bind(console)
console.log = (...a) => {
  conLog(...a)
  try {
    const day = new Date().toLocaleDateString('ja-JP')
    if (day !== logDay) { logDay = day; fs.appendFileSync(LOGFILE, `\n==== ${day} ====\n`) }
    fs.appendFileSync(LOGFILE, a.join(' ') + '\n')
  } catch {}
}
function send(res, code, type, body) { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body) }
const json = (res, obj) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(obj))
const files = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isFile()).map(d => d.name) } catch { return [] } }
const dirs = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return [] } }
const mtime = p => { try { return fs.statSync(p).mtimeMs } catch { return 0 } }
// 住所に保存した時刻を付ける：中身を替えると住所が替わり、ブラウザが古い音・絵を使い回さない（S-54 12/04）
const ver = p => '?v=' + Math.floor(mtime(p))

// 進行表.md・重ね.md：Google ドライブに置き直すと「進行表 (1).md」になることがある（12/03 実際にあった）。
// 「進行表.md」と「進行表 (1).md」などのうち、一番新しく保存したものを使う。声の 全体.mp3・台本.json も同じ（S-54 12/04）
function named(dir, base, ext = 'md') {
  const re = new RegExp('^' + base + '(?: \\(\\d+\\))?\\.' + ext + '$')
  const c = files(dir).filter(f => re.test(f)).sort((a, b) => mtime(path.join(dir, b)) - mtime(path.join(dir, a)))
  return c.length ? path.join(dir, c[0]) : ''
}
// どの回を流すか：?ep= → SHOW_EPISODE → 名前が日付（8桁）で一番新しいフォルダ → 素材 以外の最初のフォルダ
function pickEpisode(q) {
  const want = q || process.env.SHOW_EPISODE
  if (want && named(path.join(SHOW, want), '進行表')) return want
  const all = dirs(SHOW).filter(d => d !== '素材' && named(path.join(SHOW, d), '進行表'))
  // 日付の回：20261205・2026-12-05・2026_12_05 の形（ソフィーの試し 12/01 はハイフン入り）
  const key = d => { const m = d.match(/^(\d{4})[-_]?(\d{2})[-_]?(\d{2})/); return m ? m[1] + m[2] + m[3] : '' }
  const dated = all.filter(key).sort((a, b) => key(a).localeCompare(key(b)) || a.localeCompare(b))
  return dated.length ? dated[dated.length - 1] : all[0] || ''
}

// 進行表.md の表を読む（見出しの名前で列を探す）
const TYPES = ['デスク', 'ひとり', 'パネル解説', '図表全画面', '二人と要点', '動画']   // 動画：パネル欄の mp4 を画面いっぱいに流す（S-149 12/18）
function parseRundown(text) {
  const rows = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => /^\s*\|/.test(l)).map(l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()))
  const hi = rows.findIndex(r => r.includes('型') && r.some(c => /場面/.test(c)))
  if (hi < 0) return { scenes: [], problems: ['進行表に「場面」「型」の見出しの表がありません'] }
  const head = rows[hi], col = n => head.findIndex(c => c.replace(/\s/g, '') === n)
  const C = { no: head.findIndex(c => /場面/.test(c)), type: col('型'), who: col('人'), panel: col('パネル'), voice: col('声'), cap: col('字幕'), sec: col('秒'), corner: col('コーナー'), music: col('音楽'), logo: col('ロゴ') }
  const scenes = [], problems = []
  let prevMusic = ''
  for (const r of rows.slice(hi + 1)) {
    if (r.every(c => /^:?-+:?$/.test(c) || !c)) continue
    const cell = i => (i >= 0 && r[i] && !/^([—\-－ー]|なし|無し)$/.test(r[i])) ? r[i] : ''   // 「—」「なし」は空
    const tRaw = cell(C.type), type = TYPES.find(t => tRaw.startsWith(t))
    if (!type) { problems.push(`場面 ${cell(C.no)}：型「${tRaw}」が分かりません（${TYPES.join('／')}）`); continue }
    const big = type === '図表全画面' && /[（(]大[）)]/.test(tRaw)   // 図表全画面（大）：パネルを画面いっぱいに（S-62）
    scenes.push({ no: cell(C.no), type, big, mini: !big && /小窓[:：]?\s*あり/.test(tRaw), who: cell(C.who).split(/[・、,\s]+/).filter(Boolean),
      panel: cell(C.panel), voice: cell(C.voice), caption: cell(C.cap), corner: cell(C.corner), sec: Number(cell(C.sec)) || 0,
      music: (prevMusic = /^(〃|”|"|同じ|続き)$/.test(cell(C.music)) ? prevMusic : cell(C.music)),   // 〃 は前の場面と同じ曲（S-50）
      noLogo: C.logo >= 0 && /^(消す|消|なし|無し|[—\-－ー×✕xX])$/.test(r[C.logo] || '') })   // ロゴの列に「消す」の場面だけロゴを出さない（S-60。「—」「なし」もここでは消す）
  }
  return { scenes, problems }
}

// パネル：名前どおりか、同じ番号（頭の「NN_」）で、一番新しく置いたもの
function findPanel(ep, name) {
  if (!name) return null
  const base = f => f.replace(/\.[^.]+$/, '').replace(/ \(\d+\)$/, '')
  const num = (name.match(/^(\d+)[_\-]/) || [])[1]
  const pick = d => files(d).filter(f => /\.(png|jpe?g|webp|svg|html|md|mp4)$/i.test(f) && !/^(進行表|重ね)( \(\d+\))?\.md$/.test(f))
  const find = all => { let c = all.filter(f => base(f) === name || f === name); if (!c.length && num) c = all.filter(f => (f.match(/^(\d+)[_\-]/) || [])[1] === num); return c }
  // パネル\ を先に。無ければ回のフォルダの直下も探す（ソフィーは直下に置いた 12/01）
  let dir = path.join(SHOW, ep, 'パネル'), sub = 'パネル/', c = find(pick(dir))
  if (!c.length) { dir = path.join(SHOW, ep); sub = ''; c = find(pick(dir)) }
  if (!c.length) return null
  c.sort((a, b) => mtime(path.join(dir, b)) - mtime(path.join(dir, a)))
  const f = c[0], ext = path.extname(f).toLowerCase()
  return { file: f, url: `/files/ep/${encodeURIComponent(ep)}/${sub}${encodeURIComponent(f)}` + ver(path.join(dir, f)), kind: ext === '.md' ? 'md' : ext === '.html' ? 'html' : ext === '.mp4' ? 'video' : 'img',
    text: ext === '.md' ? fs.readFileSync(path.join(dir, f), 'utf8') : undefined }
}
// 声：声の工房の出来上がりの <依頼名>（<依頼名>_2 なども）のうち、一番新しく作ったもの
//   置き直して「全体 (1).mp3」「台本 (1).json」になっても読む（S-54 12/04：天気予報6 が声なしで流れた）
function findVoice(name) {
  if (!name) return null
  const c = dirs(VOICE).filter(d => d === name || new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_\\d+$').test(d))
    .map(d => ({ d, mp3: named(path.join(VOICE, d), '全体', 'mp3') })).filter(x => x.mp3)
    .sort((a, b) => mtime(b.mp3) - mtime(a.mp3))
  if (!c.length) return null
  const { d, mp3 } = c[0], sf = named(path.join(VOICE, d), '台本', 'json')
  let script = null
  try { script = JSON.parse(fs.readFileSync(sf, 'utf8')) } catch {}
  return { folder: d, file: path.basename(mp3), script: sf ? path.basename(sf) : '',
    url: `/files/voice/${encodeURIComponent(d)}/${encodeURIComponent(path.basename(mp3))}` + ver(mp3), total: script ? script.total : 0,
    lines: script ? script.items.filter(x => x.kind === 'line').map(x => ({ speaker: x.speaker, start: x.start, duration: x.duration })) : [] }
}
// 音楽（S-50）：回の 音楽\ を先に、無ければ 素材\音楽\。拡張子は書いても書かなくてもよい
function findMusic(ep, name) {
  if (!name) return null
  const ok = f => /\.(mp3|wav|m4a|ogg)$/i.test(f) && (f === name || f.replace(/\.[^.]+$/, '') === name)
  for (const [dir, url] of [[path.join(SHOW, ep, '音楽'), `/files/ep/${encodeURIComponent(ep)}/${encodeURIComponent('音楽')}/`], [path.join(SOZAI, '音楽'), `/files/sozai/${encodeURIComponent('音楽')}/`]]) {
    const f = files(dir).find(ok)
    if (f) return { name: f, url: url + encodeURIComponent(f) + ver(path.join(dir, f)) }
  }
  return null
}
function sozai() {
  let conf = {}
  try { conf = JSON.parse(fs.readFileSync(path.join(SOZAI, '素材.json'), 'utf8')) } catch {}
  const list = files(SOZAI).filter(f => /\.(png|webp)$/i.test(f)).concat(files(path.join(SOZAI, '人物')).filter(f => /\.(png|webp)$/i.test(f)).map(f => '人物/' + f))
  return { conf, files: list }
}

// 重ね物（牧村さんの希望 12/02）：回のフォルダと 素材\ の 重ね.md の表。文字・矢印・丸・四角・画像を、場面と時刻を決めて重ねる
//   | 場面 | 種類 | 中身 | 位置 | 大きさ | 色 | 出る | 消える | 動き |（動きの列は無くてよい）
//   場面＝番号・2-4・2,5・全部。位置＝px（1920×1080）。頭に「パネル」でパネルの 1600×900 の中の位置。出る・消える＝空・3秒・声2
const COLOR = { 赤: '#e63946', 黄: '#ffd166', 白: '#ffffff', 黒: '#111111', 紺: '#0b2545', 緑: '#2a9d8f', 青: '#2f6fd6', 橙: '#f4a261' }
const KINDS = { 文字: 'text', 矢印: 'arrow', 丸: 'circle', 四角: 'rect', 画像: 'image' }
function parseWhen(s, label, bad) {
  if (!s) return null
  let m = s.match(/^声\s*(\d+)$/); if (m) return { line: Number(m[1]) }
  m = s.match(/^(\d+(?:\.\d+)?)\s*秒?$/); if (m) return { sec: Number(m[1]) }
  bad(`${label}「${s}」が読めません（3秒・声2 の形）`); return null
}
function parseOverlays(text, where, ep, problems) {
  const rows = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => /^\s*\|/.test(l)).map(l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()))
  const hi = rows.findIndex(r => r.includes('種類') && r.some(c => /場面/.test(c)))
  if (hi < 0) { if (rows.length) problems.push(`${where}：「場面」「種類」の見出しの表がありません`); return [] }
  const head = rows[hi], col = n => head.findIndex(c => c.replace(/\s/g, '') === n)
  const C = { sc: head.findIndex(c => /場面/.test(c)), kind: col('種類'), body: col('中身'), pos: col('位置'), size: col('大きさ'), color: col('色'), on: col('出る'), off: col('消える'), anim: col('動き') }
  const out = []
  // 行の数え方：見出しと区切り線を除いた、表の中の何行目か
  rows.slice(hi + 1).filter(r => !r.every(c => /^:?-+:?$/.test(c) || !c)).forEach((r, k) => {
    const cell = i => (i >= 0 && r[i] && !/^([—\-－ー]|なし|無し)$/.test(r[i])) ? r[i] : ''
    let ok = true; const bad = m => { problems.push(`${where} ${k + 1}行目：${m}`); ok = false }
    const kind = KINDS[cell(C.kind)]
    if (!kind) { bad(`種類「${cell(C.kind)}」が分かりません（${Object.keys(KINDS).join('・')}）`); return }
    // 場面
    const scRaw = cell(C.sc).replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    let all = false, nums = []
    if (/^(全部|全て|すべて|全場面)$/.test(scRaw) || !scRaw) all = true
    else for (const part of scRaw.split(/[,、・\s]+/).filter(Boolean)) {
      const m = part.match(/^(\d+)(?:\s*[-〜~ー－]\s*(\d+))?$/)
      if (!m) { bad(`場面「${part}」が読めません`); continue }
      for (let n = Number(m[1]); n <= Number(m[2] || m[1]); n++) nums.push(n)
    }
    // 位置
    const posRaw = cell(C.pos), panel = /^パネル/.test(posRaw), pts = (posRaw.match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
    const need = kind === 'text' || kind === 'image' ? 2 : 4
    if (pts.length < need) bad(`位置「${posRaw}」が読めません（${kind === 'arrow' ? 'x1,y1→x2,y2' : need === 4 ? 'x,y,幅,高さ' : 'x,y'}）`)
    // 中身
    const body = cell(C.body); let url = ''
    if (kind === 'text' && !body) bad('文字の中身がありません')
    if (kind === 'image') {
      const inEp = ep && [path.join(SHOW, ep), path.join(SHOW, ep, 'パネル')].map(d => [d, files(d).includes(body)]).find(x => x[1])
      if (inEp) url = `/files/ep/${encodeURIComponent(ep)}/${inEp[0].endsWith('パネル') ? 'パネル/' : ''}${encodeURIComponent(body)}` + ver(path.join(inEp[0], body))
      else if (files(SOZAI).includes(body)) url = `/files/sozai/${encodeURIComponent(body)}` + ver(path.join(SOZAI, body))
      else bad(`画像「${body}」が回のフォルダにも素材にもありません`)
    }
    // 色（「白・札」の札は、色の付いた札に白い字）
    const colRaw = cell(C.color), plate = /札/.test(colRaw), cname = colRaw.replace(/[・\s]*札/, '')
    const color = COLOR[cname] || (/^#[0-9a-f]{3,8}$/i.test(cname) ? cname : '')
    if (cname && !color) bad(`色「${colRaw}」が分かりません（${Object.keys(COLOR).join('・')} か #ff0000）`)
    const on = parseWhen(cell(C.on), '出る', bad), off = parseWhen(cell(C.off), '消える', bad)
    // 動き（出るときの見せ方）：空・ふわ＝ふわっと、ポン＝弾んで出る、スッ＝右から滑り込む（12/02）
    const animRaw = cell(C.anim), anim = { '': '', ふわ: '', ポン: 'pop', ぽん: 'pop', スッ: 'slide', すっ: 'slide' }[animRaw]
    if (anim === undefined) bad(`動き「${animRaw}」が分かりません（ポン・スッ・ふわ）`)
    if (!ok) return
    out.push({ id: where + ':' + (k + 1), row: k + 1, where, all, scenes: nums, kind, body, url, panel, pts, size: Number(cell(C.size)) || 0, color, plate, on, off, anim })
  })
  return out
}
function overlays(ep, problems) {
  const list = []
  for (const [dir, where] of [[SOZAI, '素材の重ね'], [path.join(SHOW, ep), '重ね']]) {
    const f = named(dir, '重ね')
    if (f) list.push(...parseOverlays(fs.readFileSync(f, 'utf8'), where, ep, problems))
  }
  return list
}

// 本番の印（12/06 牧村さんの決定）：進行表の表の外に「本番：08:00」（日付でないフォルダは「本番：2026-12-12 08:00」）。
//   任意で「待ち：5」（分）・「待ち音楽：曲名」・「終わりの後：20」（秒）。書いた回だけ、待ち画面と OBS の配信の自動の開始・停止が動く
function parseLive(text, ep, problems) {
  const kv = {}
  for (const l of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*\|/.test(l)) continue
    const m = /^\s*[-*]?\s*(本番|待ち音楽|待ち|終わりの後)\s*[:：]\s*(.+?)\s*$/.exec(l)
    if (m) kv[m[1]] = m[2].replace(/[０-９：]/g, c => c === '：' ? ':' : String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  }
  if (!kv['本番']) return null
  const m = /^(?:(\d{4})-(\d{1,2})-(\d{1,2})\s+)?(\d{1,2}):(\d{2})$/.exec(kv['本番'])
  const fd = /^(\d{4})-(\d{2})-(\d{2})/.exec(ep)
  if (!m || (!m[1] && !fd)) { problems.push(`本番の時刻「${kv['本番']}」が読めません（「本番：08:00」、日付の名前でない回は「本番：2026-12-12 08:00」）`); return null }
  const [y, mo, d] = m[1] ? [m[1], m[2], m[3]] : [fd[1], fd[2], fd[3]]
  const at = new Date(Number(y), Number(mo) - 1, Number(d), Number(m[4]), Number(m[5])).getTime()
  const num = (k, dflt) => { const v = Number(kv[k]); if (kv[k] != null && !(v >= 0)) problems.push(`「${k}：${kv[k]}」が読めません（数で書く）`); return kv[k] != null && v >= 0 ? v : dflt }
  return { at, waitMin: num('待ち', 5), after: num('終わりの後', 20), waitMusic: kv['待ち音楽'] || '' }
}

function episode(q) {
  const ep = pickEpisode(q)
  if (!ep) return { ok: false, error: '回のフォルダ（進行表.md のあるもの）がありません：' + SHOW }
  const rf = named(path.join(SHOW, ep), '進行表')
  const { scenes, problems } = parseRundown(fs.readFileSync(rf, 'utf8'))
  if (path.basename(rf) !== '進行表.md') problems.push(`進行表は「${path.basename(rf)}」を読んでいます（名前を 進行表.md に戻すとよい）`)
  const noScript = []
  for (const s of scenes) {
    s.panelFile = findPanel(ep, s.panel); if (s.panel && !s.panelFile) problems.push(`場面 ${s.no}：パネル「${s.panel}」が パネル\\ にありません`)
    if (s.type === '動画' && s.panelFile && s.panelFile.kind !== 'video') { problems.push(`場面 ${s.no}：動画の場面のパネル「${s.panelFile.file}」が mp4 ではありません（飛ばします）`); s.panelFile = null }
    else if (s.type === '動画' && !s.panelFile && !s.panel) problems.push(`場面 ${s.no}：動画の場面のパネル欄に mp4 の名前がありません（飛ばします）`)
    if (s.type !== '動画' && s.panelFile && s.panelFile.kind === 'video') { problems.push(`場面 ${s.no}：動画「${s.panelFile.file}」は型を「動画」にしないと流れません`); s.panelFile = null }
    s.voiceFile = findVoice(s.voice); if (s.voice && !s.voiceFile) problems.push(`場面 ${s.no}：声「${s.voice}」が声の工房の出来上がりにありません`)
    if (s.voiceFile && s.voiceFile.file !== '全体.mp3') problems.push(`場面 ${s.no}：声は「${s.voiceFile.folder}\\${s.voiceFile.file}」を読んでいます（名前を 全体.mp3 に戻すとよい）`)
    if (s.voiceFile && !s.voiceFile.script) noScript.push(s.no)
    s.musicFile = findMusic(ep, s.music); if (s.music && !s.musicFile) problems.push(`場面 ${s.no}：音楽「${s.music}」が 音楽\\ にも 素材\\音楽\\ にもありません`)
  }
  if (noScript.length) problems.push(`声の 台本.json が無い場面：${noScript.join('・')}（mp3 だけを置き直したもの。せりふの区切りが分からず、口が動きません）`)
  // 回の長さ（秒）：声の長さ（声の無い場面は「秒」、無ければ8）＋声のあとの0.6秒。止め忘れの備えに使う（12/06）
  const length = Math.round(scenes.reduce((t, s) => t + (s.voiceFile ? (s.voiceFile.total || 0) + 0.6 : (s.sec || 8)), 0))
  const live = parseLive(fs.readFileSync(rf, 'utf8'), ep, problems)
  if (live) {
    const wm = live.waitMusic || (scenes[0] && scenes[0].music) || ''
    live.waitMusicFile = wm ? findMusic(ep, wm) : null
    if (live.waitMusic && !live.waitMusicFile) problems.push(`待ち音楽「${live.waitMusic}」が 音楽\ にも 素材\音楽\ にもありません`)
    live.timerMin = Math.ceil(live.waitMin + length / 60 + 5)   // OBS の出力タイマーに入れる分数
  }
  return { ok: true, ep, scenes, problems, length, live, overlays: overlays(ep, problems), sozai: sozai(), stopped: fs.existsSync(path.join(SHOW, ep, '停止.txt')) }
}

// YouTube の章立て（12/09）：組み場の記録から、その回が最後に終わりまで流れた1回を拾い、コーナーが替わった時刻を章にする。
//   0:00＝「本番：OBS の配信を始めました（時刻）」があればそれ（最初の章は「まもなく始まります」）、無ければ ?from=、それも無ければ場面1。
//   YouTube の決まり（0:00 から・各10秒以上）に合わせ、10秒より短い章は次の章にまとめる
function chapters(ep, from) {
  const e = episode(ep)
  if (!e.ok) return { ok: false, text: e.error }
  const corner = {}; e.scenes.forEach((s, i) => { corner[String(s.no || i + 1)] = s.corner || '' })
  const first = String(e.scenes[0] && (e.scenes[0].no || 1))
  const sec = t => { const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(t); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null }
  let text = ''; try { text = fs.readFileSync(LOGFILE, 'utf8') } catch {}
  let day = '', run = null, best = null
  for (const line of text.split(/\r?\n/)) {
    const d = /^==== (.+) ====$/.exec(line); if (d) { day = d[1]; continue }
    const m = /^(\d{1,2}:\d{2}:\d{2}) (.*)$/.exec(line); if (!m) continue
    const t = sec(m[1]), msg = m[2]
    let x
    if ((x = /^回「(.+?)」 場面 \d+ を流します/.exec(msg))) { run = x[1] === e.ep ? { day, scenes: [], streamAt: run && run.day === day ? run.streamAt : null } : null; continue }
    if (!run) continue
    if ((x = /^本番：OBS の配信を始めました（(\d{1,2}:\d{2}:\d{2})）/.exec(msg))) { run.streamAt = sec(x[1]); continue }
    if ((x = /^場面 (\S+?)（/.exec(msg))) { if (x[1] === first && run.scenes.length) run.scenes = []; run.scenes.push({ no: x[1], t }); continue }
    if (msg === '番組の終わり' && run.scenes.length && run.scenes[0].no === first) { best = { day: run.day, scenes: run.scenes.slice(), streamAt: run.streamAt, end: t }; run.scenes = [] }
  }
  if (!best) return { ok: false, text: `回「${e.ep}」が終わりまで流れた記録が、組み場の記録にありません` }
  const s0 = best.scenes[0].t, zero = best.streamAt != null && best.streamAt <= s0 ? best.streamAt : (from != null && from <= s0 ? from : s0)
  let ch = []
  if (s0 - zero >= 10) ch.push({ t: zero, name: 'まもなく始まります' })
  let prev = null
  for (const s of best.scenes) { const c = corner[s.no] || ''; if (c && c !== prev) { ch.push({ t: s.t, name: c }); prev = c } }
  if (ch.length) ch[0].t = zero
  for (let i = 0; i < ch.length; i++) {   // 10秒より短い章は次の章にまとめる（次の章を、短い章の始まりから）
    const next = i + 1 < ch.length ? ch[i + 1].t : best.end
    if (next - ch[i].t < 10 && i + 1 < ch.length) { ch[i + 1].t = ch[i].t; ch.splice(i, 1); i-- }
  }
  const fmt = v => { v = Math.max(0, v - zero); const h = Math.floor(v / 3600), mm = Math.floor(v % 3600 / 60), ss = v % 60; return (h ? h + ':' + String(mm).padStart(2, '0') : mm) + ':' + String(ss).padStart(2, '0') }
  const clock = v => Math.floor(v / 3600) + ':' + String(Math.floor(v % 3600 / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0')
  const lines = ch.map(c => fmt(c.t) + ' ' + c.name)
  const note = `（組み場の記録 ${best.day} ${clock(s0)}〜${clock(best.end)} の流れから。0:00 は ${best.streamAt != null && zero === best.streamAt ? '配信を始めた時刻' : from != null && zero === from ? '?from= の時刻' : '場面1の始まり'}）`
  return { ok: true, text: lines.join('\n'), note, count: ch.length }
}

// 決まった置き場の中のファイルだけ返す
// 途中から読む（Range）にも応える：これが無いと、ブラウザは声の途中へ飛べず頭に戻る（12/04 J・L・秒のつまみ）
function serveFile(req, res, parts) {
  const root = { ep: SHOW, sozai: SOZAI, voice: VOICE }[parts[0]]
  if (!root) return send(res, 404, 'text/plain; charset=utf-8', 'ありません')
  const p = path.resolve(root, ...parts.slice(1))
  if (!p.startsWith(root + path.sep) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return send(res, 404, 'text/plain; charset=utf-8', 'ありません')
  // 動画（数十MB）も途中読みを何度も頼むので、毎回全部は読まず、頼まれた所だけ流す（S-149 12/18）
  const type = MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', size = fs.statSync(p).size
  const pipe = (a, z) => fs.createReadStream(p, { start: a, end: z }).on('error', () => res.destroy()).pipe(res)
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (!m || (m[1] === '' && m[2] === '')) {
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Length': size })
    return size ? pipe(0, size - 1) : res.end()
  }
  let a = m[1] === '' ? size - Number(m[2]) : Number(m[1]), z = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  a = Math.max(0, a)
  if (a > z || a >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end() }
  res.writeHead(206, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + a + '-' + z + '/' + size, 'Content-Length': z - a + 1 })
  pipe(a, z)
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
    if (u.pathname.startsWith('/files/')) return serveFile(req, res, u.pathname.slice(7).split('/').map(decodeURIComponent))
    if (u.pathname === '/chapters') {
      const fq = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(u.searchParams.get('from') || '')
      const c = chapters(u.searchParams.get('ep'), fq ? +fq[1] * 3600 + +fq[2] * 60 + +(fq[3] || 0) : null)
      if (c.ok && u.searchParams.get('save')) {   // 本番の終わりに、組み場のページが頼む。回のフォルダに書き出す
        const ep = pickEpisode(u.searchParams.get('ep'))
        try { fs.writeFileSync(path.join(SHOW, ep, '章立て.txt'), c.text + '\n\n' + c.note + '\n', 'utf8'); console.log(stamp(), `章立て：${ep}\\章立て.txt に書き出しました（${c.count}章）`) } catch (er) { console.log(stamp(), '章立てを書き出せません：', er.message) }
      }
      return send(res, c.ok ? 200 : 404, 'text/plain; charset=utf-8', c.ok ? c.text + '\n\n' + c.note + '\n' : c.text)
    }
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
