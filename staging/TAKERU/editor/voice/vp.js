// ============================================================
// VOICEPEAK で声を作る部品　2026-11-30 TAKERU担当（T）
//   声の工房（voice-worker.js）が使う。中身は作業台（server.js）の録音の部品と同じ決まり：
//   VOICEPEAK を呼ぶ（3回までやり直す）、文の区切り、無音、標準の WAV、音量をそろえる、サ行の処理、カタカナ＋家など。
//   ※ server.js は今は自分の写しを使っている。直すときは両方を合わせる（あとで一本にする）。
// ============================================================
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

module.exports = function makeVP(config) {
  const vpPath = config.voicepeakPath || 'C:\\Program Files\\VOICEPEAK\\voicepeak.exe'
  const vpDir = path.dirname(vpPath)

  function spawnP(cmd, args, opts, onProc) {
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { ...(opts || {}), windowsHide: true })
      if (onProc) onProc(p)
      let out = '', err = ''
      p.stdout && p.stdout.on('data', d => out += d)
      p.stderr && p.stderr.on('data', d => err += d)
      p.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`)))
      p.on('error', reject)
    })
  }

  // VOICEPEAK を1回呼ぶ（落ちたら5秒おいて、3回まで）
  async function vpSay(text, voice, wavOut, tmpDir) {
    const txt = wavOut.replace(/\.wav$/i, '.txt')
    fs.writeFileSync(txt, text, 'utf8')
    const emo = ['happy', 'fun', 'sad', 'angry'].filter(k => Number(voice[k]) > 0).map(k => `${k}=${Number(voice[k])}`).join(',') || 'happy=0'
    const pitch = String(Math.round((Number(voice.pitch ?? 50) - 50) * 6))   // 0〜100（中央50）→ -300〜300
    const args = ['-t', txt, '-n', voice.narrator, '-e', emo, '--speed', String(voice.speed || 100), '--pitch', pitch, '-o', wavOut]
    try {
      for (let i = 1; i <= 3; i++) {
        try { return await spawnP(vpPath, args, { cwd: vpDir }) }
        catch (e) { if (i === 3) throw e; await new Promise(r => setTimeout(r, 5000)) }
      }
    } finally { try { fs.unlinkSync(txt) } catch {} }
  }

  function listNarrators() {
    return spawnP(vpPath, ['--list-narrator'], { cwd: vpDir }).then(o => o.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean))
  }

  // 標準の WAV（44100/mono/16bit）へ
  const toStdWav = (i, o) => spawnP('ffmpeg', ['-y', '-i', i, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', o])
  const makeSilence = (sec, o) => spawnP('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', String(sec), '-c:a', 'pcm_s16le', o])
  function duration(file) {
    return spawnP('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]).then(s => Number(s.trim()) || 0)
  }

  // サ行の処理（作業台と同じ。config.voiceTone / voiceToneNarrators で差し替え）
  const TONE_DEFAULT = 'deesser=i=0.50:m=0.5:f=0.5:s=o,equalizer=f=6800:t=q:w=2:g=-7,equalizer=f=2500:t=q:w=1:g=2,highshelf=f=10000:g=2'
  function toneFor(narrator) {
    const list = Array.isArray(config.voiceToneNarrators) ? config.voiceToneNarrators : ['Japanese Male 2']
    if (!narrator || !list.includes(narrator)) return ''
    return typeof config.voiceTone === 'string' ? config.voiceTone.trim() : TONE_DEFAULT
  }
  function concatList(files, listFile) {
    fs.writeFileSync(listFile, files.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "\\'")}'`).join('\n'), 'utf8')
    return ['-f', 'concat', '-safe', '0', '-i', listFile]
  }
  // いくつかの WAV をつなぎ、（声に合わせた処理と）音量をそろえて、out（.wav か .mp3）に
  async function finish(files, out, narrator, tmpDir, { loud = true } = {}) {
    const tone = toneFor(narrator)
    const af = [tone, loud ? 'loudnorm=I=-16:TP=-1.5:LRA=11' : '', 'afade=t=in:st=0:d=0.03'].filter(Boolean).join(',')
    const list = path.join(tmpDir, `list_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.txt`)
    const enc = /\.mp3$/i.test(out) ? ['-b:a', '96k'] : ['-c:a', 'pcm_s16le']
    try { await spawnP('ffmpeg', ['-y', ...concatList(files, list), '-af', af, '-ar', '44100', '-ac', '1', ...enc, out]) }
    finally { try { fs.unlinkSync(list) } catch {} }
  }
  // つなぐだけ（中身はもう仕上がっている WAV）
  async function joinTo(files, out, tmpDir) {
    const list = path.join(tmpDir, `list_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.txt`)
    const enc = /\.mp3$/i.test(out) ? ['-b:a', '96k'] : ['-c:a', 'pcm_s16le']
    try { await spawnP('ffmpeg', ['-y', ...concatList(files, list), '-ar', '44100', '-ac', '1', ...enc, out]) }
    finally { try { fs.unlinkSync(list) } catch {} }
  }

  // 文の区切り（作業台の splitForVP と同じ決まり：段落の中で limit 字までつなぐ、「。」「、」で分ける）
  function splitForVP(text, limit) {
    const out = []
    for (const para of String(text).split(/\r?\n\s*\r?\n/)) {
      let buf = ''
      for (const s of splitSentences(para, limit)) {
        if (buf && (buf + s).length > limit) { out.push(buf); buf = s } else buf += s
      }
      if (buf) out.push(buf)
    }
    return out
  }
  function splitSentences(text, limit) {
    const out = []
    const pushChunked = s => { while (s.length > limit) { out.push(s.slice(0, limit)); s = s.slice(limit) } if (s) out.push(s) }
    const parts = text.split('。')
    parts.forEach((sentence, i) => {
      sentence = sentence.replace(/\s*\r?\n\s*/g, '').trim()
      if (!sentence) return
      // 「。」で切った所には「。」を戻す。最後の文は、終わりの記号（？！」など）が無いときだけ「。」を足す
      if (i < parts.length - 1 || !/[。！？!?」』）)…]$/.test(sentence)) sentence += '。'
      if (sentence.length <= limit) { out.push(sentence); return }
      let buf = ''
      for (const part of sentence.split('、')) {
        const piece = part + '、'
        if ((buf + piece).length > limit) { if (buf) pushChunked(buf); buf = piece } else buf += piece
      }
      if (buf) pushChunked(buf.replace(/、$/, ''))
    })
    return out
  }

  // カタカナの後ろの「家・方・氏・勢」を読みに（作業台と同じ。2026-11-21 牧村さん）
  const KANA_SUFFIX = { '家': 'ケ', '方': 'ガタ', '氏': 'シ', '勢': 'ゼイ' }
  const fixKanaSuffix = t => String(t).replace(/([ァ-ヴー]{2,})([家方氏勢])(?![一-龥々〆ヵヶ])/g, (m, k, s) => k + KANA_SUFFIX[s])

  return { spawnP, vpSay, listNarrators, toStdWav, makeSilence, duration, finish, joinTo, splitForVP, fixKanaSuffix, toneFor }
}
