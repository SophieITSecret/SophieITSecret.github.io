// ============================================================
// 声の工房の係　2026-11-30 TAKERU担当（T）
//   牧村さんの指示（11/30）：ソフィーが自分で VOICEPEAK の声（タケル・サクラ）を作り、出来上がりも自分で扱えるようにする。
//   ソフィーの返事（R-20261130-S-17）：スイッチはドライブの合図のファイルを主に。制作モードの間は30秒ごと。できたらメールも。
//
//   置き場：TAKERU_共有\90_声\
//     依頼\        … ソフィーが原稿（.txt／.md）を置く。「話し手：せりふ」を1行ずつ。【間 1秒】。# 置き先: …
//     出来上がり\  … 依頼ごとのフォルダ：全体.mp3、行ごと\NN_話し手.mp3、台本.json、報告.md（見本は 見本\…mp3）
//     済み\        … 作り終えた依頼の原稿
//     スイッチ\    … 名前に「開始」のファイル＝制作モード（30秒ごと）、「終了」＝ふだん（10分ごと）。読んだら スイッチ\済み\ へ
//     声の表.md    … 話し手ごとの声（無ければひな型を作る。声の条件はここで固定）
//     状態.md      … この係が書く：動いているか・制作モード・待ち・最近できたもの
//   できたら、secrets.json の voice.notifyTo（ソフィーの宛先）へメールで知らせる（tools\send_mail.py）。
//
//   動かし方：editor\voice\声の工房起動.bat（この窓を閉じると止まる）
//   試し：VOICE_DIR=<試しのフォルダ> VOICE_POLL_FAST=5 VOICE_POLL_SLOW=5 VOICE_NOTIFY_TO=（空で送らない） node voice-worker.js
// ============================================================
const fs = require('fs')
const path = require('path')
const os = require('os')
const { spawn } = require('child_process')

const EDITOR = path.join(__dirname, '..')
const config = JSON.parse(fs.readFileSync(path.join(EDITOR, 'config.json'), 'utf8'))
let secrets = {}
try { secrets = JSON.parse(fs.readFileSync(path.join(EDITOR, 'secrets.json'), 'utf8')) } catch {}
const VP = require('./vp')(config)

const BOX = process.env.VOICE_DIR || config.voiceDir || 'G:\\マイドライブ\\TAKERU_共有\\90_声'
const SHARE = path.resolve(path.dirname(BOX))   // TAKERU_共有（置き先はこの中だけ）
const DIR = { req: path.join(BOX, '依頼'), out: path.join(BOX, '出来上がり'), done: path.join(BOX, '済み'), sw: path.join(BOX, 'スイッチ') }
DIR.swDone = path.join(DIR.sw, '済み')
const TABLE = path.join(BOX, '声の表.md')
const STATUS = path.join(BOX, '状態.md')
const SLOW = Number(process.env.VOICE_POLL_SLOW || 600) * 1000   // ふだん：10分ごと
const FAST = Number(process.env.VOICE_POLL_FAST || 30) * 1000    // 制作モード：30秒ごと
const IDLE_OFF = 3 * 60 * 60 * 1000                               // 制作モードのまま3時間依頼が無ければ、ふだんに戻す
const VP_GAP = Number(process.env.VOICE_VP_GAP ?? 3) * 1000       // VOICEPEAK を続けて呼ぶ間（落ちにくくするため）
const LIMIT = 110                                                  // 1回に読ませる字数（40〜110字。ソフィーの学び S-06）
const LINE_GAP = 0.4                                               // 行と行の間（秒）
const NOTIFY_TO = process.env.VOICE_NOTIFY_TO ?? ((secrets.voice && secrets.voice.notifyTo) || '')
const WHISPER_MODEL = process.env.VOICE_WHISPER_MODEL || config.whisperModel || 'small'
const PY = config.pythonPath || 'python'
const TMP = path.join(os.tmpdir(), 'takeru_voice_koubou')

const state = { mode: 'normal', modeSince: null, lastCheck: null, lastRequest: Date.now(), busy: null, waiting: 0, recent: [], problems: [] }

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const fileStamp = () => stamp().replace(/[-: ]/g, '').slice(0, 12)
const log = m => console.log(stamp().slice(11), m)
const sleep = ms => new Promise(r => setTimeout(r, ms))
function problem(m) { state.problems.unshift(stamp().slice(5, 16) + '　' + m); state.problems = state.problems.slice(0, 8); log('⚠ ' + m) }
function ensureDirs() { [BOX, DIR.req, DIR.out, DIR.done, DIR.sw, DIR.swDone, TMP].forEach(d => fs.mkdirSync(d, { recursive: true })) }
function unique(p) { if (!fs.existsSync(p)) return p; for (let i = 2; ; i++) { const q = p.replace(/(\.[^.\\/]+)?$/, `_${i}$1`); if (!fs.existsSync(q)) return q } }
function moveTo(file, dir, name) { const dest = unique(path.join(dir, name || path.basename(file))); fs.renameSync(file, dest); return dest }
const sec = n => (Math.round(n * 10) / 10).toFixed(1)
const every = ms => ms >= 60000 ? `${Math.round(ms / 60000)}分` : `${Math.round(ms / 1000)}秒`

// ---------------- 声の表 ----------------
function defaultTable() {
  let s = []; try { s = JSON.parse(fs.readFileSync(path.join(EDITOR, 'voice_settings.json'), 'utf8')).slots || [] } catch {}
  const a = s[0] || { narrator: 'Japanese Male 2', speed: 92, pitch: 48, happy: 31, fun: 30, sad: 0, angry: 10 }
  const b = s[1] || { narrator: 'Japanese Female 3', speed: 92, pitch: 55, happy: 40, fun: 30, sad: 10, angry: 5 }
  const row = (n, v) => `| ${n} | ${v.narrator} | ${v.speed} | ${v.pitch} | ${v.happy || 0} | ${v.fun || 0} | ${v.sad || 0} | ${v.angry || 0} |`
  return ['# 声の表（声の工房）', '',
    '話し手ごとの VOICEPEAK の声。**声の条件はここで固定する**（少しでも変えると別人に聞こえる。S-06）。直すのは牧村さんの了解の上で。',
    '最初の割り当ては仮（作業台の声の設定から）。見本（原稿に `# 見本: タケル`）を聞いて、牧村さんが決める。', '',
    '- 声：VOICEPEAK の声の名前（英語のまま。Japanese Male 1〜3、Japanese Female 1〜3、Japanese Female Child）',
    '- 速さ：50〜200（100がふつう）。高さ：0〜100（50がふつう）。喜び・楽しさ・悲しみ・怒り：0〜100', '',
    '| 話し手 | 声 | 速さ | 高さ | 喜び | 楽しさ | 悲しみ | 怒り |', '|---|---|---|---|---|---|---|---|',
    row('タケル', a), row('サクラ', b), ''].join('\n')
}
function readTable() {
  if (!fs.existsSync(TABLE)) { fs.writeFileSync(TABLE, defaultTable(), 'utf8'); log('声の表のひな型を作りました') }
  const voices = {}
  for (const l of fs.readFileSync(TABLE, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const c = l.split('|').map(x => x.trim())
    if (c.length < 10 || !c[1] || c[1] === '話し手' || /^-+$/.test(c[1])) continue
    voices[c[1]] = { narrator: c[2], speed: Number(c[3]) || 100, pitch: Number(c[4]) || 50, happy: Number(c[5]) || 0, fun: Number(c[6]) || 0, sad: Number(c[7]) || 0, angry: Number(c[8]) || 0 }
  }
  return voices
}

// ---------------- 原稿を読む ----------------
//   話し手：せりふ ／ 【間】【間 1秒】 ／ # 置き先: … ／ # 見本: 話し手 ／ # 検算: なし ／ # 行の間: 0.4 ／ ほかの # はメモ
function parseScript(text) {
  const opts = { dest: '', sample: '', check: true, lineGap: LINE_GAP }, items = [], problems = []
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, i) => {
    const l = raw.trim(), at = `${i + 1}行目`
    if (!l) return
    let m
    if ((m = l.match(/^#\s*(置き先|見本|検算|行の間)\s*[:：]\s*(.+)$/))) {
      if (m[1] === '置き先') opts.dest = m[2].trim()
      if (m[1] === '見本') opts.sample = m[2].trim()
      if (m[1] === '検算') opts.check = !/なし|しない|off/i.test(m[2])
      if (m[1] === '行の間') opts.lineGap = Math.max(0, Math.min(5, Number(m[2]) || LINE_GAP))
      return
    }
    if (l.startsWith('#')) return
    if ((m = l.match(/^【間\s*([\d.]+)?\s*秒?】$/))) { items.push({ type: 'pause', sec: Math.min(10, Number(m[1]) || 0.5) }); return }
    if ((m = l.match(/^([^:：「『]{1,20}?)\s*[:：]\s*(.+)$/))) { items.push({ type: 'line', speaker: m[1].trim(), text: m[2].trim(), at }); return }
    problems.push(`${at}：「話し手：せりふ」の形でないので読みませんでした（${l.slice(0, 30)}）`)
  })
  return { opts, items, problems }
}

// ---------------- 検算・メール ----------------
function runPy(args, timeoutMs) {
  return new Promise(resolve => {
    const p = spawn(PY, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })
    let out = '', err = ''
    const t = setTimeout(() => { try { p.kill() } catch {} }, timeoutMs)
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d)
    p.on('error', e => { clearTimeout(t); resolve({ ok: false, error: `Python を起動できません（${e.message}）` }) })
    p.on('close', code => {
      clearTimeout(t)
      const line = out.trim().split(/\r?\n/).pop() || ''
      try { return resolve(JSON.parse(line)) } catch {}
      resolve({ ok: false, error: `止まりました（終了 ${code}）：${(err || out).trim().split(/\r?\n/).slice(-2).join(' ')}` })
    })
  })
}
function whisperCheck(mp3, text) {
  const tmp = path.join(TMP, `check_${Date.now().toString(36)}.txt`)
  fs.writeFileSync(tmp, text, 'utf8')
  return runPy([path.join(EDITOR, 'tools', 'whisper_check.py'), '--mp3', mp3, '--text', tmp, '--model', WHISPER_MODEL], 30 * 60 * 1000)
    .finally(() => { try { fs.unlinkSync(tmp) } catch {} })
}
async function sendMail(subject, body) {
  if (!NOTIFY_TO) return { ok: false, error: '宛先が無い（secrets.json の voice.notifyTo）' }
  const tmp = path.join(TMP, `mail_${Date.now().toString(36)}.txt`)
  fs.writeFileSync(tmp, body, 'utf8')
  const r = await runPy([path.join(EDITOR, 'tools', 'send_mail.py'), '--to', NOTIFY_TO, '--subject', subject, '--body', tmp], 2 * 60 * 1000)
  try { fs.unlinkSync(tmp) } catch {}
  if (!r.ok) problem('メールを送れませんでした：' + r.error)
  return r
}

// ---------------- 1行（せりふ）を作る ----------------
async function makeLine(text, voice, base, notes) {
  const chunks = VP.splitForVP(VP.fixKanaSuffix(text), LIMIT)
  const wavs = []
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k]
    const est = c.length * 0.16 * (100 / (voice.speed || 100))   // 長さの見当（秒）
    let std = '', dur = 0
    for (let tryNo = 1; tryNo <= 2; tryNo++) {
      const raw = path.join(TMP, `${base}_${k}_${tryNo}.wav`)
      std = path.join(TMP, `${base}_${k}_${tryNo}_std.wav`)
      await VP.vpSay(c, voice, raw, TMP)
      await VP.toStdWav(raw, std); try { fs.unlinkSync(raw) } catch {}
      dur = await VP.duration(std)
      const bad = dur > est * 2.2 + 1.5 ? '長すぎる' : dur < est * 0.35 ? '短すぎる' : ''
      await sleep(VP_GAP)
      if (!bad) break
      notes.push(`区切り${k + 1}（${c.length}字）が見当（${sec(est)}秒）より${bad}（${sec(dur)}秒）` + (tryNo === 1 ? '。作り直しました' : '。作り直しても同じなので、そのまま使いました'))
      if (tryNo === 1) { try { fs.unlinkSync(std) } catch {} }
    }
    wavs.push(std)
  }
  return { wavs, chunks: chunks.length }
}

// ---------------- 依頼を1つ作る ----------------
async function processRequest(file) {
  const t0 = Date.now()
  const name = path.basename(file).replace(/\.(txt|md)$/i, '')
  const text = fs.readFileSync(file, 'utf8')
  const { opts, items, problems } = parseScript(text)
  const voices = readTable()
  const outDir = unique(path.join(DIR.out, name))
  fs.mkdirSync(outDir, { recursive: true })
  const base = `${Date.now().toString(36)}`
  const temps = []
  state.busy = { name, done: 0, total: items.filter(x => x.type === 'line').length }
  writeStatus()
  log(`作り始めます：${name}（${state.busy.total}行）`)
  try {
    if (opts.sample) return await makeSample(file, name, opts, items, voices, outDir, problems, t0)

    fs.mkdirSync(path.join(outDir, '行ごと'), { recursive: true })
    const pieces = [], script = [], lines = []
    let t = 0, n = 0, prevLine = false
    for (const it of items) {
      if (it.type === 'pause') {
        const w = path.join(TMP, `${base}_p${pieces.length}.wav`); await VP.makeSilence(it.sec, w); temps.push(w)
        pieces.push(w); script.push({ kind: 'pause', start: +sec(t), duration: it.sec }); t += it.sec; prevLine = false
        continue
      }
      const voice = voices[it.speaker]
      if (!voice) { problems.push(`${it.at}：話し手「${it.speaker}」が声の表に無いので作りませんでした`); continue }
      if (prevLine && opts.lineGap > 0) {
        const g = path.join(TMP, `${base}_g${pieces.length}.wav`); await VP.makeSilence(opts.lineGap, g); temps.push(g)
        pieces.push(g); t += opts.lineGap
      }
      n++
      const notes = []
      try {
        const r = await makeLine(it.text, voice, `${base}_${n}`, notes)
        temps.push(...r.wavs)
        const lineWav = path.join(TMP, `${base}_line${n}.wav`)
        await VP.finish(r.wavs, lineWav, voice.narrator, TMP); temps.push(lineWav)
        const fileName = `${String(n).padStart(2, '0')}_${it.speaker}.mp3`
        await VP.joinTo([lineWav], path.join(outDir, '行ごと', fileName), TMP)
        const d = await VP.duration(lineWav)
        pieces.push(lineWav)
        script.push({ kind: 'line', no: n, speaker: it.speaker, text: it.text, start: +sec(t), duration: +sec(d), file: '行ごと/' + fileName, chunks: r.chunks })
        lines.push({ no: n, speaker: it.speaker, text: it.text, start: t, duration: d, notes })
        t += d; prevLine = true
      } catch (e) {
        problems.push(`${it.at}（${it.speaker}）：作れませんでした（${e.message.split(/\r?\n/)[0]}）`)
      }
      state.busy.done = n; writeStatus()
    }
    if (!pieces.length) throw new Error('作れる行がありませんでした')
    const whole = path.join(outDir, '全体.mp3')
    await VP.joinTo(pieces, whole, TMP)
    const total = await VP.duration(whole)
    fs.writeFileSync(path.join(outDir, '台本.json'), JSON.stringify({ name, made: stamp(), total: +sec(total), items: script }, null, 2) + '\n', 'utf8')

    // 検算（全体を1回で。ずれは秒から行に当てる）
    let check = null
    if (opts.check && lines.length) {
      state.busy.step = '検算'; writeStatus()
      check = await whisperCheck(whole, lines.map(l => l.text).join('\n'))
      // 数字の書き方だけの違い（読ませた「九」→ 聞こえた「9」など）は、ずれに数えない
      if (check.ok) check.diffs = (check.diffs || []).filter(d => !(/^[0-9０-９]+$/.test(String(d.heard_word).trim()) && /^[〇一二三四五六七八九十百千万億]+$/.test(String(d.script_word).trim())))
      if (check.ok) for (const d of check.diffs || []) {
        const l = lines.find(x => d.at >= x.start - 0.3 && d.at < x.start + x.duration + 0.3) || lines[lines.length - 1]
        ;(l.diffs = l.diffs || []).push(d)
      }
    }
    // 置き先
    let destNote = ''
    if (opts.dest) {
      const rel = opts.dest.replace(/^TAKERU_共有[\\/]/, '').replace(/\//g, '\\')
      const dest = path.resolve(SHARE, rel)
      if (!dest.startsWith(SHARE + path.sep) || !/\.mp3$/i.test(dest)) destNote = `置き先「${opts.dest}」は使えません（TAKERU_共有の中の .mp3 だけ）。写していません`
      else { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(whole, dest); destNote = `置き先に写しました：${rel}` }
    }
    const took = (Date.now() - t0) / 1000
    writeReport(outDir, { name, total, took, lines, problems, check, destNote, opts })
    finishRequest(file, name, outDir, { total, took, lines: lines.length, diffs: check && check.ok ? (check.diffs || []).length : null, problems, destNote, check })
  } catch (e) {
    problems.push('止まりました：' + e.message.split(/\r?\n/)[0])
    writeReport(outDir, { name, total: 0, took: (Date.now() - t0) / 1000, lines: [], problems, check: null, destNote: '', opts, failed: true })
    finishRequest(file, name, outDir, { failed: true, problems })
  } finally {
    temps.forEach(f => { try { fs.unlinkSync(f) } catch {} })
    state.busy = null
  }
}

// 見本：同じせりふを、入っている声ぜんぶで作る（声選び用）
async function makeSample(file, name, opts, items, voices, outDir, problems, t0) {
  const first = items.find(x => x.type === 'line')
  if (!first) throw new Error('見本にするせりふがありません')
  const baseVoice = voices[opts.sample] || voices[first.speaker] || { speed: 100, pitch: 50 }
  const narrators = await VP.listNarrators()
  fs.mkdirSync(path.join(outDir, '見本'), { recursive: true })
  const made = []
  state.busy.total = narrators.length
  for (const nr of narrators) {
    const notes = []
    try {
      const r = await makeLine(first.text, { ...baseVoice, narrator: nr }, `smp_${made.length}`, notes)
      const f = path.join(outDir, '見本', `${nr}.mp3`)
      await VP.finish(r.wavs, f, nr, TMP)
      r.wavs.forEach(w => { try { fs.unlinkSync(w) } catch {} })
      made.push({ nr, d: await VP.duration(f) })
    } catch (e) { problems.push(`${nr}：作れませんでした（${e.message.split(/\r?\n/)[0]}）`) }
    state.busy.done = made.length; writeStatus()
  }
  const took = (Date.now() - t0) / 1000
  const md = [`# 見本：${opts.sample || first.speaker}`, '', `- 作った日時：${stamp()}（声の工房）`, `- せりふ：${first.text}`,
    `- 速さ・高さ・気持ちは、声の表の「${voices[opts.sample] ? opts.sample : first.speaker}」と同じ。声だけを替えた`, `- かかった時間：${sec(took)}秒`, '',
    '| 声 | 長さ | ファイル |', '|---|---|---|', ...made.map(m => `| ${m.nr} | ${sec(m.d)}秒 | 見本/${m.nr}.mp3 |`), '',
    ...(problems.length ? ['## 気になったこと', ...problems.map(p => '- ' + p), ''] : []),
    '聞いて決めたら、声の表の「声」の欄を直す（牧村さんの了解の上で）。']
  fs.writeFileSync(path.join(outDir, '報告.md'), md.join('\n'), 'utf8')
  finishRequest(file, name, outDir, { sample: made.length, took, problems }, true)
}

function writeReport(outDir, r) {
  const L = [`# 声の工房の報告：${r.name}`, '',
    `- 作った日時：${stamp()}`, `- 全体の長さ：${sec(r.total)}秒（${r.lines.length}行）`, `- かかった時間：${sec(r.took)}秒`,
    `- 検算：${!r.opts.check ? 'しない（原稿の指定）' : r.check ? (r.check.ok ? `ずれ ${(r.check.diffs || []).length}件（Whisper ${r.check.model}、一致 ${Math.round((r.check.match || 0) * 100)}%）` : 'できませんでした：' + r.check.error) : '—'}`,
    ...(r.destNote ? ['- ' + r.destNote] : []), ...(r.failed ? ['- **途中で止まりました。下の「気になったこと」を見てください**'] : []), '',
    '## 行ごと', '| 番号 | 話し手 | 始まり | 長さ | せりふ | 気になったこと |', '|---|---|---|---|---|---|',
    ...r.lines.map(l => {
      const notes = [...l.notes, ...(l.diffs || []).map(d => `検算のずれ：読ませた「${d.script_word}」→ 聞こえた「${d.heard_word}」（${sec(d.at)}秒ごろ）`)]
      return `| ${l.no} | ${l.speaker} | ${sec(l.start)}秒 | ${sec(l.duration)}秒 | ${l.text.replace(/\|/g, '｜').slice(0, 60)}${l.text.length > 60 ? '…' : ''} | ${notes.join('<br>').replace(/\|/g, '｜') || '—'} |`
    }), '',
    ...(r.problems.length ? ['## 気になったこと', ...r.problems.map(p => '- ' + p), ''] : []),
    '## 出来上がりの中身', '- `全体.mp3`：全部をつないだもの（音量をそろえてある）', '- `行ごと\\NN_話し手.mp3`：1行ずつ', '- `台本.json`：行ごとの話し手・始まりの秒・長さ（口の動き・字幕を合わせる用）',
    '- 検算は聞こえた音を漢字に直して比べるので、漢字の別の読みは出にくい。読みは原稿で仮名に固めておく。']
  fs.writeFileSync(path.join(outDir, '報告.md'), L.join('\n'), 'utf8')
}

function finishRequest(file, name, outDir, r, isSample) {
  if (fs.existsSync(file)) moveTo(file, DIR.done, `${fileStamp()}_${path.basename(file)}`)
  const where = path.relative(SHARE, outDir)
  const head = r.failed ? '止まりました' : isSample ? `見本 ${r.sample}種` : `できました（${sec(r.total)}秒・${r.lines}行）`
  state.recent.unshift(`${stamp().slice(5, 16)}　${name}　${head}　（かかった時間 ${sec(r.took || 0)}秒）`)
  state.recent = state.recent.slice(0, 8)
  log(`${head}：${name}`)
  writeStatus()
  const body = [`声の工房から（自動の知らせ）`, '', `依頼：${name}`, `結果：${head}`, `出来上がり：TAKERU_共有\\${where}`,
    ...(r.took ? [`かかった時間：${sec(r.took)}秒`] : []),
    ...(r.diffs != null ? [`検算のずれ：${r.diffs}件（くわしくは 報告.md）`] : []),
    ...(r.destNote ? [r.destNote] : []),
    ...(r.problems && r.problems.length ? ['', '気になったこと：', ...r.problems.map(p => '・' + p)] : []), '',
    '※ このメールには返事をしなくて大丈夫です。'].join('\n')
  sendMail(`声の工房：${r.failed ? '止まりました' : 'できました'}：${name}`, body)
}

// ---------------- 合図・様子 ----------------
function checkSwitches() {
  let names = []
  try { names = fs.readdirSync(DIR.sw, { withFileTypes: true }).filter(d => d.isFile()).map(d => d.name) } catch { return }
  names.sort((a, b) => fs.statSync(path.join(DIR.sw, a)).mtimeMs - fs.statSync(path.join(DIR.sw, b)).mtimeMs)
  for (const n of names) {
    if (/開始/.test(n)) { state.mode = 'fast'; state.modeSince = new Date(); state.lastRequest = Date.now(); log('制作モードに入りました（' + n + '）') }
    else if (/終了/.test(n)) { state.mode = 'normal'; state.modeSince = new Date(); log('ふだんに戻りました（' + n + '）') }
    else { problem(`スイッチの「${n}」は、名前に「開始」も「終了」も無いので読みませんでした`) }
    try { moveTo(path.join(DIR.sw, n), DIR.swDone, `${fileStamp()}_${n}`) } catch {}
  }
}
function writeStatus() {
  const evry = every(state.mode === 'fast' ? FAST : SLOW)
  const L = ['# 声の工房の様子', '', `この係が書いています。最後に書いた時刻：**${stamp()}**（${evry}ごとに書き直す。ずっと古いままなら、係が止まっている）`, '',
    `- 制作モード：${state.mode === 'fast' ? `**入**（${stamp(state.modeSince).slice(5, 16)} から。${every(FAST)}ごとに見る）` : `切（${every(SLOW)}ごとに見る。スイッチ\\ に名前に「開始」の入ったファイルを置くと入る）`}`,
    `- 作っているもの：${state.busy ? `${state.busy.name}（${state.busy.step || '声'} ${state.busy.done}/${state.busy.total}）` : 'なし'}`,
    `- 待っている依頼：${state.waiting}件`,
    `- 知らせのメール：${NOTIFY_TO ? '送る' : '送らない（宛先が無い）'}`, '',
    '## 最近できたもの', ...(state.recent.length ? state.recent.map(s => '- ' + s) : ['- まだありません']), '',
    ...(state.problems.length ? ['## 最近の気になったこと', ...state.problems.map(s => '- ' + s), ''] : [])]
  try { fs.writeFileSync(STATUS, L.join('\n'), 'utf8') } catch (e) { log('状態.md を書けません：' + e.message) }
}

// ---------------- 見回り ----------------
let timer = null
async function tick() {
  clearTimeout(timer)
  try {
    if (!state.busy) {
      ensureDirs()
      state.lastCheck = new Date()
      checkSwitches()
      const reqs = fs.readdirSync(DIR.req, { withFileTypes: true }).filter(d => d.isFile() && /\.(txt|md)$/i.test(d.name))
        .map(d => path.join(DIR.req, d.name)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
      state.waiting = reqs.length
      if (reqs.length) state.lastRequest = Date.now()
      writeStatus()
      for (const f of reqs) {
        // ドライブの同期の途中で読まないよう、置かれてから5秒待つ
        if (Date.now() - fs.statSync(f).mtimeMs < 5000) continue
        await processRequest(f)
        state.waiting = Math.max(0, state.waiting - 1)
        checkSwitches()
      }
      if (state.mode === 'fast' && Date.now() - state.lastRequest > IDLE_OFF) { state.mode = 'normal'; state.modeSince = new Date(); problem('制作モードのまま3時間依頼が無かったので、ふだんに戻しました') }
      writeStatus()
    }
  } catch (e) { problem('見回りで止まりました：' + e.message) }
  timer = setTimeout(tick, state.mode === 'fast' ? FAST : SLOW)
}

// 二重に動かない用心（自動の起動と手の起動が重なると、同じ依頼を2回作る）：このパソコンの中の決まった口をふさいでおく
const LOCK_PORT = Number(process.env.VOICE_LOCK_PORT || 3110)
const lock = require('net').createServer().on('error', () => {
  console.log('声の工房の係は、もう動いています（ほかの窓）。この窓は閉じてかまいません。')
  process.exit(3)
})
lock.listen(LOCK_PORT, '127.0.0.1', start)

function start() {
ensureDirs()
try { readTable() } catch (e) { problem('声の表を読めません：' + e.message) }   // 無ければひな型を作る（先に見られるように）
console.log('声の工房の係が動いています')
console.log('  置き場：' + BOX)
console.log('  見回り：ふだん ' + SLOW / 1000 + '秒ごと／制作モード ' + FAST / 1000 + '秒ごと')
console.log('  知らせ：' + (NOTIFY_TO ? 'メールで送る' : '送らない（secrets.json に voice.notifyTo が無い）'))
console.log('この窓を閉じると止まります。')
tick()
}
