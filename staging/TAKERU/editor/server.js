// ============================================================
// TAKERU 作業台 — Node.js ローカルサーバー
// 依存パッケージなし（Node標準モジュールのみ）。npm install 不要。
// ============================================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, spawn } = require('child_process');

// ---- 設定読み込み ----
const CONFIG_PATH = path.join(__dirname, 'config.json');
// 読み上げ原稿・読みの辞書・読みの確定の記録（試しのときは EDITOR_TEST_READING_DIR で置き場を差し替える）
const READING_DIR = process.env.EDITOR_TEST_READING_DIR || __dirname;
const READING_SCRIPTS_PATH = path.join(READING_DIR, 'reading_scripts.json');
const READING_DICT_PATH = path.join(READING_DIR, 'reading_dict.json');
const READING_META_PATH = path.join(READING_DIR, 'reading_meta.json');
// 検算（S-16）：録音で実際に読ませた文・Whisper の結果・録り直すカード・原稿の直しの知らせ
const VOICE_TEXTS_PATH = path.join(READING_DIR, 'voice_texts.json');
const CHECK_DIR = path.join(READING_DIR, 'reading_check');
const RERECORD_PATH = path.join(CHECK_DIR, '_rerecord.json');
const FIXES_PATH = path.join(CHECK_DIR, '_fixes.json');
const PROMPTS_PATH = path.join(__dirname, 'prompts.json');
const VOICE_SETTINGS_PATH = path.join(__dirname, 'voice_settings.json');
let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (e) {
  console.error('config.json を読み込めませんでした:', e.message);
  process.exit(1);
}

const PUBLIC_DIR = path.join(__dirname, 'public');
// 動作確認用に別ポートで立てられるようにしておく（既に作業台が動いていても試せる）
// 試験用：本物の CSV・原稿フォルダを触らずに動かすとき（牧村さんの作業台では使わない）
if (process.env.EDITOR_TEST_CSV) config.csvPath = process.env.EDITOR_TEST_CSV;
if (process.env.EDITOR_TEST_DRAFTS) config.draftsDir = process.env.EDITOR_TEST_DRAFTS;
if (process.env.EDITOR_TEST_IMAGES) config.imagesDir = process.env.EDITOR_TEST_IMAGES;
if (process.env.EDITOR_TEST_INTAKE) config.intakeDir = process.env.EDITOR_TEST_INTAKE;
if (process.env.EDITOR_TEST_VOICES) config.voicesDir = process.env.EDITOR_TEST_VOICES;
if (process.env.EDITOR_TEST_RULES) config.rulesDir = process.env.EDITOR_TEST_RULES;
// 仕事の決まり（搬入の決まり・読みの決まり）は TAKERU_共有\05_手順書 に集める（2026-11-29 牧村さんの決定・R-20261129-事務局-01）。
// 05 にあればそれを、無ければ元の置き場を読む。事務局が移す前でも後でも止まらない。
// 返す label は、ソフィーへの依頼の文などに書く短い場所（例：05_手順書\読みの決まり.md）。
const RULES_DIR_DEFAULT = 'G:\\マイドライブ\\TAKERU_共有\\05_手順書';
function rulesFile(name, oldDir) {
  const dirs = [config.rulesDir || RULES_DIR_DEFAULT, oldDir].filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, name);
    if (fs.existsSync(full)) return { full, label: path.basename(d) + '\\' + name };
  }
  return { full: path.join(dirs[0], name), label: path.basename(dirs[0]) + '\\' + name, missing: true };
}
const PORT = process.env.EDITOR_PORT || config.port || 3000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ============================================================
// 控えの世代管理
//   保存のたびに控えを作るので、放っておくと増え続ける。
//   同じものの控えは新しい30世代だけ残し、古いものから捨てる。
//   「同じもの」の見分けはファイル名の頭（カードCSVなら1系列、
//   原稿・画像・音声なら1本ごと）。名前に入っている日時で新旧を決める。
// ============================================================
const BACKUP_KEEP = 30;

function pruneBackups(dir, re, keep = BACKUP_KEEP) {
  try {
    if (!fs.existsSync(dir)) return 0;
    const groups = new Map();
    for (const f of fs.readdirSync(dir)) {
      const m = re.exec(f);
      if (!m) continue;                                  // 控え以外は触らない
      const key = m[1];
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    let gone = 0;
    for (const files of groups.values()) {
      if (files.length <= keep) continue;
      files.sort();                                      // 名前の日時が昇順になる
      for (const f of files.slice(0, files.length - keep)) {
        try { fs.unlinkSync(path.join(dir, f)); gone++; } catch {}
      }
    }
    return gone;
  } catch { return 0; }                                  // 掃除に失敗しても保存は妨げない
}

// 控えの名前の形。頭を「同じもの」の鍵として取り出す。
const RE_CSV_BACKUP   = /^(.+)_backup_\d{8}_\d{6}\.csv$/;
const RE_MD_BACKUP    = /^(.+)_backup_\d{8}_\d{6}\.md$/;
const RE_STAMP_BACKUP = /^(.+)_\d{8}_\d{6}\.[A-Za-z0-9]+$/;


// ============================================================
// API ハンドラ
// ============================================================

// GET /api/csv — CSVを読み込んで返す
function getCsv(req, res) {
  fs.readFile(config.csvPath, 'utf8', (err, data) => {
    if (err) return sendJSON(res, 500, { ok: false, error: 'CSVを読み込めません: ' + err.message });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(data);
  });
}

// POST /api/csv — CSVを上書き保存（保存前にバックアップを自動作成）
function postCsv(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return sendJSON(res, 400, { ok: false, error: '空のデータは保存できません' });
    try {
      let backupName = null;
      if (fs.existsSync(config.csvPath)) {
        const dir = path.dirname(config.csvPath);
        const base = path.basename(config.csvPath, '.csv');
        backupName = `${base}_backup_${timestamp()}.csv`;
        fs.copyFileSync(config.csvPath, path.join(dir, backupName));
        pruneBackups(dir, RE_CSV_BACKUP);
      }
      fs.writeFileSync(config.csvPath, text, 'utf8');
      // 本体画面で直した本文を、既にある原稿mdにも書き戻す
      let drafts = [];
      try { drafts = syncDraftsFromCsv(text); } catch (e) { /* 同期に失敗してもCSVの保存は成立させる */ }
      sendJSON(res, 200, { ok: true, backup: backupName, drafts });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: '保存に失敗しました: ' + e.message });
    }
  });
}

// ---- お知らせ（news.csv）----
//   news.csv は TAKERUcard.csv と同じフォルダに置く。
function newsPath() { return path.join(path.dirname(config.csvPath), 'news.csv'); }
const { parseCsvText, buildNewsCsv, readNews, newsStamp, fetchLatestDigest, gasGet, gasPost, xGet, xPost, xConfigured } = require('./news-lib');
// GET /api/news — news.csv を配列で返す。stamp は保存時の突き合わせ用（→ postNews）
function getNews(req, res) {
  try { const { items, stamp } = readNews(newsPath()); sendJSON(res, 200, { ok: true, items, stamp }); }
  catch (e) { sendJSON(res, 500, { ok: false, error: e.message }); }
}
// GET /api/news/digest — 担当Bが書いた最新のダイジェストを GAS から取ってくる
async function getNewsDigest(req, res) {
  sendJSON(res, 200, await fetchLatestDigest());
}

// ============================================================
// TAKERUマガジン（「📮 マガジン」）
//   Cowork君が金曜夜に書いた「先週のまとめ」を、牧村さんが確認・添削・OKする。
//   土曜8:00 に会員システムが最新版を読んで送る（確認済でなくても送る）。
//   資料：D:\ms-common\TAKERUマガジン\（00_決まったこと が優先、03 が作業台の要件）
//   GASへはこのサーバーから行く（トークンを画面に渡さない）。
//   試験用に MAGAZINE_MOCK=1 で立てると、GASの代わりに見本のデータで動く（牧村さんの作業台では使わない）。
// ============================================================
const MAG_MOCK = process.env.MAGAZINE_MOCK === '1';
// ---- 見本モード（試験用）：magazine_mock.json の本物の写し（第0号）を、メモリの中で版を重ねて使う ----
let magMock = null, magMockDash = null, magMockLog = [], magMockPre = {};
function magMockInit() {
  if (magMock) return;
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'magazine_mock.json'), 'utf8'));
  magMock = [m.latest]; magMockDash = m.dashboard;
}
function magMockLatest(issue) {
  magMockInit();
  const rows = magMock.filter(r => !issue || r.issue_date === issue);
  return rows.length ? { ...rows[rows.length - 1] } : { ok: false, error: 'no magazine draft' };
}
function magMockSave(b) {
  magMockInit();
  if (b.stage === 'schedule_apply') return { ok: true, text: 'OK schedule applied（見本）' };
  if (b.stage === 'delivery_log') { magMockLog.push(b); return { ok: true, text: 'OK logged（見本）' }; }
  if (b.stage === 'issue_inputs') { const pre = magMockPre[b.issue_date] = magMockPre[b.issue_date] || { notice: '', trivia: '' };
    for (const k of ['notice', 'trivia']) if (b[k] !== undefined) pre[k] = b[k]; pre.updated_at = new Date().toISOString();
    return { ok: true, text: `OK issue=${b.issue_date} pre_input`, version: 0 }; }
  const cur = magMock.filter(r => r.issue_date === b.issue_date).pop();
  if (!cur) return { ok: false, error: 'ERROR: その号がありません' };
  if (b.expected_version !== undefined && Number(b.expected_version) !== cur.version)
    return { ok: false, error: `ERROR: 版が変わっています（最新はversion=${cur.version}）。読み込み直してください` };
  const now = new Date().toISOString();
  const keys = ['summary', 'schedule', 'trivia', 'notice', 'status', 'reason', 'reject_note'];
  if (b.mode === 'new_version') {
    const nv = { ...cur, version: cur.version + 1, check_note: '', updated_at: now, written_at: now, confirmed_at: '',
                 status: b.status || '下書き', reason: b.reason || '' };
    for (const k of keys) if (b[k] !== undefined) nv[k] = b[k];
    nv.stamp_text = '（見本）' + now.slice(5, 16).replace('T', ' ') + ' 作成（未確認）';
    magMock.push(nv);
    return { ok: true, text: `OK issue=${b.issue_date} version=${nv.version}`, version: nv.version };
  }
  let n = 0;
  for (const k of keys) if (b[k] !== undefined) { cur[k] = b[k]; n++; }
  cur.updated_at = now;
  if (b.status === '確認済') { cur.confirmed_at = now; cur.stamp_text = '（見本）配信日 8:00 現在（確認済）'; }
  if (b.status === '下書き') { cur.confirmed_at = ''; }
  return { ok: true, text: `OK issue=${b.issue_date} version=${cur.version} updated(${n}項目)`, version: cur.version };
}
function sendGas(res, j) { sendJSON(res, 200, { ...j, mock: MAG_MOCK }); }

// GET /api/magazine?issue=YYYY-MM-DD  … その号の最新版（magazine_latest）
async function getMagazine(req, res, q) {
  try {
    const issue = q.get('issue') || '';
    if (issue && !/^\d{4}-\d{2}-\d{2}$/.test(issue)) return sendJSON(res, 400, { ok: false, error: '配信日の形が違います' });
    sendGas(res, MAG_MOCK ? magMockLatest(issue) : await gasGet('magazine_latest', issue ? { issue } : {}));
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// GET /api/magazine/dashboard?issue=&now=  … 状況ボード（magazine_dashboard）。判定はGAS側。作業台は並べるだけ
async function getMagazineDashboard(req, res, q) {
  try {
    const p = {};
    const issue = q.get('issue') || '', now = q.get('now') || '';
    if (issue) { if (!/^\d{4}-\d{2}-\d{2}$/.test(issue)) return sendJSON(res, 400, { ok: false, error: '配信日の形が違います' }); p.issue = issue; }
    if (now) { if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(now)) return sendJSON(res, 400, { ok: false, error: 'now の形が違います' }); p.now = now; }
    if (MAG_MOCK) { magMockInit(); return sendGas(res, magMockDash); }
    sendGas(res, await gasGet('magazine_dashboard', p));
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// GET /api/magazine/inputs?issue=  … 号の先置き（issue_inputs、GAS v27）。下書きがあれば最新版、無ければ先置きの内容
async function getMagazineInputs(req, res, q) {
  try {
    const issue = q.get('issue') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(issue)) return sendJSON(res, 400, { ok: false, error: '配信日がありません' });
    if (MAG_MOCK) { magMockInit(); const m = magMockPre[issue] || { notice: '', trivia: '', updated_at: '' };
      return sendGas(res, { ok: true, issue_date: issue, has_draft: false, version: 0, source: 'pre_input', ...m }); }
    sendGas(res, await gasGet('issue_inputs', { issue }));
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// GET /api/magazine/image?issue=&name=  … 解説の図をそのまま返す（magazine_image_get。作業台の見本表示用）
async function getMagazineImage(req, res, q) {
  try {
    const j = await gasGet('magazine_image_get', { issue: q.get('issue') || '', name: q.get('name') || '' });
    if (!j.ok || !j.base64) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(j.error || 'not found'); }
    res.writeHead(200, { 'Content-Type': j.mime || 'image/png', 'Cache-Control': 'no-store' });
    res.end(Buffer.from(j.base64, 'base64'));
  } catch (e) { res.writeHead(500); res.end(String(e.message)); }
}
// GET /api/magazine/list  … 版の一覧（magazine_list）
async function getMagazineList(req, res) {
  try {
    if (MAG_MOCK) { magMockInit(); return sendGas(res, { ok: true, count: magMock.length,
      rows: magMock.slice().reverse().map(r => ({ issue_date: r.issue_date, version: r.version, status: r.status, reason: r.reason,
        summary_chars: String(r.summary || '').replace(/\s/g, '').length, has_check_note: !!r.check_note, updated_at: r.updated_at })) }); }
    sendGas(res, await gasGet('magazine_list'));
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// GET /api/magazine/deliveries?issue=  … 配信記録（delivery_list）
async function getMagazineDeliveries(req, res, q) {
  try {
    const issue = q.get('issue') || '';
    if (issue && !/^\d{4}-\d{2}-\d{2}$/.test(issue)) return sendJSON(res, 400, { ok: false, error: '配信日の形が違います' });
    if (MAG_MOCK) return sendGas(res, { ok: true, count: magMockLog.length, rows: magMockLog.slice().reverse() });
    sendGas(res, await gasGet('delivery_list', issue ? { issue, limit: '50' } : { limit: '50' }));
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// POST /api/magazine/save { mode, issue_date, expected_version, summary?, schedule?, trivia?, notice?, status?, reason?, reject_note? }
//   mode=update_latest … 最新版の項目だけ上書き（版は増えない。配信前の直しはふだんこれ）
//   mode=new_version   … 新しい版を作る（大きく直したとき・配信後の小修正）
//   mode=schedule_apply … 主要日程を自動に戻す（GAS の stage=schedule_apply。確認済・配信済には効かない）
//   版を変える書き込みには必ず expected_version を付ける（別の画面・Cowork君の書き直しとの取り違え防止）
function postMagazineSave(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.issue_date || '')) return sendJSON(res, 400, { ok: false, error: '配信日がありません' });
      let body;
      if (b.mode === 'market_comment') {
        // マーケット欄の一言コメント（GAS v30〜。号ごと。空文字で削除）。版は変わらない
        body = { stage: 'market_comment', issue_date: b.issue_date, text: String(b.text || '') };
        if (MAG_MOCK) { magMockInit(); const cur = magMock.filter(r => r.issue_date === b.issue_date).pop();
          if (cur) cur.market_comment = body.text;
          else { const pre = magMockPre[b.issue_date] = magMockPre[b.issue_date] || { notice: '', trivia: '' }; pre.market_comment = body.text; pre.updated_at = new Date().toISOString(); }
          return sendGas(res, { ok: true, text: 'OK market_comment（見本）' }); }
        return sendGas(res, await gasPost(body));
      }
      if (b.mode === 'issue_inputs') {
        // 号の先置き（GAS v27）：下書きが無い号は置き場へ、ある号は最新版へ。notice・trivia だけ。expected_version は任意
        body = { stage: 'issue_inputs', issue_date: b.issue_date };
        for (const k of ['notice', 'trivia']) if (typeof b[k] === 'string') body[k] = b[k];
        if (b.expected_version) body.expected_version = Number(b.expected_version);
        return sendGas(res, MAG_MOCK ? magMockSave(body) : await gasPost(body));
      }
      if (b.mode === 'commentary_save') {
        // 解説欄（GAS v37〜。号の版とは別の「解説」タブ。送った項目だけ上書き。下書きが無い号にも入れられる）
        body = { stage: 'commentary_save', issue_date: b.issue_date };
        for (const k of ['commentary_title', 'commentary_text', 'commentary_note']) if (typeof b[k] === 'string') body[k] = b[k];
        if (typeof b.commentary_show === 'boolean') body.commentary_show = b.commentary_show;
        if (b.expected_updated) body.expected_updated = String(b.expected_updated);
        if (MAG_MOCK) return sendGas(res, { ok: true, text: 'OK commentary（見本）' });
        return sendGas(res, await gasPost(body));
      }
      if (b.mode === 'magazine_image') {
        // 解説の図（GAS v37〜）。name は半角英数字と . - _（会員システムがそれ以外を写さないため）。同じ name は差し替え
        const name = String(b.name || '');
        if (!/^[A-Za-z0-9._-]{1,80}$/.test(name)) return sendJSON(res, 400, { ok: false, error: '図の名前は半角英数字と . - _ だけにしてください' });
        body = { stage: 'magazine_image', issue_date: b.issue_date, name };
        if (b.remove) body.remove = true;
        else {
          for (const k of ['caption', 'credit']) body[k] = String(b[k] || '');
          // 置き場所（依頼34・R-20261204-C-01）：trivia＝ご存知ですか？の欄、commentary＝解説欄。受け取って保存するのはマガジンGAS v38〜
          if (b.section !== undefined && b.section !== '') {
            if (!['trivia', 'commentary'].includes(b.section)) return sendJSON(res, 400, { ok: false, error: '置き場所は trivia（ご存知ですか？）か commentary（解説）です' });
            body.section = b.section;
          }
          if (b.from_file_id) body.from_file_id = String(b.from_file_id);
          else {
            if (!/^image\/(png|jpeg)$/.test(b.mime || '')) return sendJSON(res, 400, { ok: false, error: 'PNG か JPEG にしてください' });
            if (String(b.base64 || '').length * 0.75 > 2 * 1024 * 1024) return sendJSON(res, 400, { ok: false, error: '図が2MBを超えています' });
            body.mime = b.mime; body.base64 = String(b.base64 || '');
          }
        }
        if (MAG_MOCK) return sendGas(res, { ok: true, text: 'OK image（見本）' });
        return sendGas(res, await gasPost(body));
      }
      if (b.expected_version === undefined || b.expected_version === null)
        return sendJSON(res, 400, { ok: false, error: 'expected_version がありません（版の取り違えを防ぐため必須）' });
      if (b.mode === 'schedule_apply') {
        body = { stage: 'schedule_apply', issue_date: b.issue_date, expected_version: Number(b.expected_version) };
      } else if (['new_version', 'update_latest'].includes(b.mode)) {
        body = { stage: 'magazine_save', mode: b.mode, issue_date: b.issue_date, expected_version: Number(b.expected_version) };
        for (const k of ['summary', 'schedule', 'trivia', 'notice', 'status', 'reason', 'reject_note'])
          if (typeof b[k] === 'string') body[k] = b[k];
      } else return sendJSON(res, 400, { ok: false, error: 'mode が違います' });
      sendGas(res, MAG_MOCK ? magMockSave(body) : await gasPost(body));
    } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
  });
}

// ============================================================
// X（旧Twitter）発信の一覧（「𝕏 X」）
//   X用GAS（Claude＝Cowork君の作。版 x3〜、10/10 から本番）の一覧を読む・直す・承認する。
//   資料：「MSフォーラム X発信管理 仕様書 第3版」と「コード君たちへの依頼」（10/14）の 1-1
//   ⚠本番：「待機中」にした行は、予定の時刻に @MSforum01 へ本当に投稿される
//   鍵は secrets.json の x { gasUrl, token }。画面には渡さない
//   試験用に X_MOCK=1 で立てると、GASの代わりに見本の一覧で動く（Xには何も出ない）
// ============================================================
const X_MOCK = process.env.X_MOCK === '1';
const X_KINDS = ['マーケット', '先週の動き', 'ご存知ですか', '時事', 'アプリ紹介', 'お知らせ', '在庫', 'その他'];
const X_SET_STATUS = ['承認待ち', '待機中', '保留'];
// Xの数え方の目安（twitter-text と同じ考え方：ラテン文字などは1、日本語などは2、URLは23）
function xWeight(s) {
  let n = 0;
  const t = String(s || '').replace(/https?:\/\/\S+/g, () => { n += 23; return ''; });
  for (const ch of t) {
    const c = ch.codePointAt(0);
    n += (c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247)) ? 1 : 2;
  }
  return n;
}
function xNowStr(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// ---- 見本モード ----
let xMock = null;
function xMockInit() {
  if (xMock) return;
  const row = (id, kind, at, text, link, status, extra = {}) => ({ id, kind, at, text, link, images: [], status, source: '手動', issue: '',
    approved: '', posted_at: '', post_id: '', post_url: '', error: '', memo: '', updated_at: '2026-10-14 09:00', ...extra });
  xMock = [
    row('X001', 'お知らせ', '2026-10-09 20:00', 'MSフォーラムのXを再開します。（見本）', 'https://ms-forum.com/?src=x', '投稿済',
      { posted_at: '2026-10-09 20:01', post_id: '1', post_url: 'https://x.com/MSforum01/status/1' }),
    row('X006', '時事', '2026-10-21 17:00', '（見本）今週の時事コメントの下書きです。Claudeが書き、牧村さんの承認を待っています。', 'https://ms-forum.com/mailmag/20261010.html?src=x', '承認待ち', { source: 'Claude下書き' }),
    row('X007', 'アプリ紹介', '2026-10-16 17:00', '（見本）スマホで学ぶ軍事戦略ジュニアコース「TAKERU」。', 'https://takeru.ms-forum.com/?src=x', '待機中', { approved: '牧村 2026-10-14 10:00' }),
    row('X008', 'その他', '', '（見本）保留にした行です。', '', '保留'),
    row('X009', 'マーケット', '2026-10-11 08:00', '（見本）先週のマーケット', 'https://takeru.ms-forum.com/?view=market&src=x', 'エラー',
      { error: '（見本）401 Unauthorized', source: '号（マガジン）', issue: '2026-10-10' }),
  ];
}
function xMockList(q) {
  xMockInit();
  return xMock.filter(r => (!q.status || r.status === q.status) && (!q.from || (r.at || '9') >= q.from) && (!q.to || (r.at || '') <= q.to + ' 99'))
    .map(r => ({ ...r, weighted_length: xWeight(r.text + (r.link ? '\n' + r.link : '')) }))
    .sort((a, b) => (a.at || '9999').localeCompare(b.at || '9999'));
}
function xMockStatus() {
  xMockInit();
  const count = {}; for (const r of xMock) count[r.status] = (count[r.status] || 0) + 1;
  return { ok: true, version: 'x3（見本）', dry_run: false, attach_chart: false, now: xNowStr(), count,
    next: xMockList({}).filter(r => r.status === '待機中').slice(0, 7) };
}
function xMockSave(b) {
  xMockInit();
  const now = xNowStr();
  if (b.stage === 'x_add') {
    const max = Math.max(0, ...xMock.map(r => Number(String(r.id).slice(1)) || 0));
    const id = 'X' + String(max + 1).padStart(3, '0');
    xMock.push({ id, kind: b.kind, at: b.at || '', text: b.text || '', link: b.link || '', images: [], status: b.status || '承認待ち',
      source: b.source || '手動', issue: b.issue || '', approved: b.status === '待機中' ? `${b.by || '牧村'} ${now}` : '',
      posted_at: '', post_id: '', post_url: '', error: '', memo: b.memo || '', updated_at: now });
    return { ok: true, text: 'OK ids=' + id };
  }
  const r = xMock.find(x => x.id === b.id);
  if (!r) return { ok: false, error: 'NG no such id' };
  if (r.status === '投稿済') return { ok: false, posted: true, error: 'もう投稿済なので直せません' };
  if (b.expected_updated && b.expected_updated !== r.updated_at) return { ok: false, conflict: true, updated_at: r.updated_at, error: '別の画面（またはGAS）で先に直されていました' };
  for (const k of ['text', 'link', 'at', 'memo']) if (b[k] !== undefined) r[k] = b[k];
  if (b.status) { if (b.status === '待機中' && r.status !== '待機中') r.approved = `${b.by || '牧村'} ${now}`; r.status = b.status; if (b.status === '待機中') r.error = ''; }
  r.updated_at = now;
  return { ok: true, text: 'OK id=' + r.id };
}
function sendX(res, j) { sendJSON(res, 200, { ...j, mock: X_MOCK }); }
function xReady(res) {
  if (X_MOCK || xConfigured()) return true;
  sendJSON(res, 200, { ok: false, need_secret: true, error: 'X用GASの鍵がまだ作業台に入っていません（secrets.json の x）' });
  return false;
}
// POST /api/x/image { id, issue, images:[{name, mime, base64}] } … 行に画像を添える（x_image。送った分で置き換わる。[] で外す）
//   最大4枚・PNG／JPG・1枚5MB未満（画面の側で縮めてから送る）。投稿済の行は NG posted
function postXImage(req, res) {
  if (!xReady(res)) return;
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!/^X\d+$/.test(b.id || '')) return sendJSON(res, 400, { ok: false, error: 'ID がありません' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.issue || '')) return sendJSON(res, 400, { ok: false, error: '日付がありません' });
      const imgs = Array.isArray(b.images) ? b.images : null;
      if (!imgs || imgs.length > 4) return sendJSON(res, 400, { ok: false, error: '画像は4枚までです' });
      for (const im of imgs) {
        if (!['image/png', 'image/jpeg'].includes(im.mime)) return sendJSON(res, 400, { ok: false, error: 'PNG か JPG だけ添えられます' });
        if (!/^[A-Za-z0-9+/=]+$/.test(im.base64 || '')) return sendJSON(res, 400, { ok: false, error: '画像の中身が読めません' });
        if (im.base64.length * 3 / 4 >= 5 * 1024 * 1024) return sendJSON(res, 400, { ok: false, error: '5MB以上の画像があります（縮めてから送ってください）' });
      }
      const body = { stage: 'x_image', id: b.id, issue: b.issue,
                     images: imgs.map((im, i) => ({ name: String(im.name || `image${i + 1}`).replace(/[^\w.\-]/g, '_').slice(0, 60), mime: im.mime, base64: im.base64 })) };
      if (X_MOCK) {
        xMockInit(); const r = xMock.find(x => x.id === b.id);
        if (!r) return sendX(res, { ok: false, error: 'NG no such id' });
        if (r.status === '投稿済') return sendX(res, { ok: false, posted: true, error: 'もう投稿済なので直せません' });
        r.images = body.images.map((_, i) => `mock-${b.id}-${i + 1}`); r.updated_at = xNowStr();
        return sendX(res, { ok: true, text: `OK images=${r.images.length} id=${b.id}` });
      }
      sendX(res, await xPost(body));
    } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
  });
}
// GET /api/x/status … 件数と直近の待機中（x_status）
async function getXStatus(req, res) {
  if (!xReady(res)) return;
  try { sendX(res, X_MOCK ? xMockStatus() : await xGet('x_status')); }
  catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// GET /api/x/list?status=&from=&to= … 一覧（x_list）
async function getXList(req, res, q) {
  if (!xReady(res)) return;
  try {
    const p = {};
    const st = q.get('status') || '', from = q.get('from') || '', to = q.get('to') || '';
    if (st) p.status = st;
    for (const [k, v] of [['from', from], ['to', to]]) if (v) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return sendJSON(res, 400, { ok: false, error: '日付の形が違います' });
      p[k] = v;
    }
    sendX(res, X_MOCK ? { ok: true, version: 'x3（見本）', dry_run: false, now: xNowStr(), items: xMockList(p) } : await xGet('x_list', p));
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// POST /api/x/save { op:'add', kind, at, text, link, status, memo } ／ { op:'update', id, text?, link?, at?, memo?, status?, expected_updated? }
//   承認＝status を「待機中」にすること。承認者は「牧村」として残す（作業台を使うのは牧村さんだけ）
function postXSave(req, res) {
  if (!xReady(res)) return;
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (b.at && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(b.at)) return sendJSON(res, 400, { ok: false, error: '予定日時の形が違います（YYYY-MM-DD HH:MM）' });
      if (b.status && !X_SET_STATUS.includes(b.status)) return sendJSON(res, 400, { ok: false, error: '状態が違います' });
      let body;
      if (b.op === 'add') {
        if (!X_KINDS.includes(b.kind)) return sendJSON(res, 400, { ok: false, error: '種類が違います' });
        if (!String(b.text || '').trim()) return sendJSON(res, 400, { ok: false, error: '本文がありません' });
        body = { stage: 'x_add', kind: b.kind, at: b.at || '', text: String(b.text), link: String(b.link || ''),
                 status: b.status || '承認待ち', source: '手動', issue: '', memo: String(b.memo || ''), by: '牧村' };
      } else if (b.op === 'update') {
        if (!/^X\d+$/.test(b.id || '')) return sendJSON(res, 400, { ok: false, error: 'ID がありません' });
        body = { stage: 'x_update', id: b.id, by: '牧村' };
        for (const k of ['text', 'link', 'at', 'memo', 'status', 'expected_updated']) if (typeof b[k] === 'string') body[k] = b[k];
      } else return sendJSON(res, 400, { ok: false, error: 'op が違います' });
      sendX(res, X_MOCK ? xMockSave(body) : await xPost(body));
    } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
  });
}

// 📌 住所録（TAKERU関係のサイト・管理画面・フォルダの住所）。中身は editor/book.js
const BOOK = require('./book')({ sendJSON, draftsDir: () => draftsDir() });

// 🧭 制作デスク（カード制作の上流）。中身は editor/desk.js
const DESK = require('./desk')({ config, sendJSON, timestamp, pruneBackups, RE_CSV_BACKUP, parseCsvText,
                                 syncDraftsFromCsv: (t) => syncDraftsFromCsv(t), draftsDir: () => draftsDir() });

// 📖 使い方（マニュアル）2026-11-17 牧村さんの希望
//   中身は editor/manual/ の md（1章1ファイル。頭の番号の順に並ぶ）。開くたびに読むので、直したら開き直すだけでよい。
//   搬入の章には、「搬入の決まり.md」（ソフィー向け。05_手順書、無ければ元の置き場。rulesFile）をその場で読んで足す（同じ説明を2か所に書かないため）。
//   制作デスクの章は public/desk-help.js の文（画面の側で足す）。
const MANUAL_DIR = path.join(__dirname, 'manual');
function getManual(res, r, q) {
  try {
    if (r === 'list') {
      const files = fs.existsSync(MANUAL_DIR) ? fs.readdirSync(MANUAL_DIR).filter(f => /\.md$/i.test(f)).sort() : [];
      const items = files.map(f => {
        const text = fs.readFileSync(path.join(MANUAL_DIR, f), 'utf8');
        const h = /^#\s+(.+)$/m.exec(text);
        return { name: f.replace(/\.md$/i, ''), title: h ? h[1].trim() : f.replace(/^\d+_/, '').replace(/\.md$/i, '') };
      });
      return sendJSON(res, 200, { ok: true, items });
    }
    if (r === 'get') {
      const name = path.basename(String(q.get('name') || ''));
      const full = path.join(MANUAL_DIR, name + '.md');
      if (!name || !fs.existsSync(full)) return sendJSON(res, 404, { ok: false, error: 'その章がありません' });
      return sendJSON(res, 200, { ok: true, name, text: fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '') });
    }
    if (r === 'intake-rules') {
      const full = rulesFile('搬入の決まり.md', config.intakeDir || 'G:\\マイドライブ\\TAKERU_共有\\60_自由研究の搬入').full;
      if (!fs.existsSync(full)) return sendJSON(res, 200, { ok: false, path: full, error: '搬入の決まり.md が読めませんでした（Google ドライブがつながっているか確かめてください）' });
      return sendJSON(res, 200, { ok: true, path: full, text: fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '') });
    }
    return sendJSON(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return sendJSON(res, 500, { ok: false, error: e.message });
  }
}

// 📥 搬入（自由研究の原稿を決まった形で受け取り、CSVへ未公開で入れる）。中身は editor/intake.js
const INTAKE = require('./intake')({ config, sendJSON, timestamp, pruneBackups, RE_CSV_BACKUP, RE_STAMP_BACKUP, parseCsvText,
                                     syncDraftsFromCsv: (t) => syncDraftsFromCsv(t), imgBackupDir: process.env.EDITOR_TEST_IMAGES ? path.join(process.env.EDITOR_TEST_IMAGES, '_backup') : path.join(__dirname, 'image_backup') });

// ============================================================
// 宣伝用の専用リンクとQRコード（「🔳 QR」）
//   自由研究は ?study=<カードのコードの頭> で直接開ける（アプリ側 app.js の studyLink）。
//   QRの絵は Python（qrcode・Pillow）で作り、Dropbox のマーケティング\QR に置く。
// ============================================================
const PROD_URL = 'https://takeru.ms-forum.com/';
function qrDir() {
  return config.qrDir || path.join(path.dirname(config.draftsDir || config.csvPath), 'マーケティング', 'QR');
}
function qrFileBase(prefix, title) {
  const safe = String(title).replace(/[\\/:*?"<>|]/g, '').slice(0, 60);
  return `QR_${prefix || 'TOP'}_${safe}`;
}
// 自由研究の研究（講座）ごとに、コードの頭と専用リンクを出す
function studyLinks() {
  const recs = parseCsvText(fs.readFileSync(config.csvPath, 'utf8').replace(/^﻿/, '')).slice(1);
  const units = new Map();
  for (const r of recs) {
    if ((r[5] || '').trim() !== '自由研究') continue;
    const title = (r[1] || '').trim(), code = (r[0] || '').trim();
    if (!title || !code) continue;
    if (!units.has(title)) units.set(title, { title, codes: [], published: 0 });
    const u = units.get(title);
    u.codes.push(code);
    if ((r[6] || '').trim() === '1') u.published++;
  }
  const out = [{ title: 'TAKERU（トップ）', prefix: '', url: PROD_URL, published: 1, cards: 0, top: true }];
  for (const u of units.values()) {
    const heads = new Set(u.codes.map(c => (/^([A-Za-z]+)\d+$/.exec(c) || [])[1] || ''));
    const prefix = heads.size === 1 ? [...heads][0].toUpperCase() : '';
    out.push({ title: u.title, prefix, url: prefix ? `${PROD_URL}?study=${prefix}` : '',
               published: u.published, cards: u.codes.length,
               problem: prefix ? '' : 'カードのコードの頭がそろっていないので、専用リンクを作れません' });
  }
  for (const o of out) {
    const f = path.join(qrDir(), qrFileBase(o.prefix, o.top ? 'TAKERU' : o.title) + '（説明つき）.png');
    o.qrExists = fs.existsSync(f);
  }
  return out;
}
// カード1枚の専用リンク（?card=コード）。メルマガの「ご存知ですか？」などに使う
function cardLinkItem(code) {
  code = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,20}$/.test(code)) return null;
  const recs = parseCsvText(fs.readFileSync(config.csvPath, 'utf8').replace(/^\uFEFF/, '')).slice(1);
  const r = recs.find(r => (r[0] || '').trim().toUpperCase() === code);
  if (!r) return null;
  const title = (r[3] || '').trim().replace(/^→/, '').trim();
  const subject = (r[5] || '').trim();
  const label = subject.replace(/^\d級-/, '');
  const item = { card: code, title, subject, label, url: `${PROD_URL}?card=${code}`,
                 published: (r[6] || '').trim() === '1' ? 1 : 0 };
  item.qrExists = fs.existsSync(path.join(qrDir(), qrFileBase(code, title) + '（説明つき）.png'));
  return item;
}
// GET /api/card-link?code=…
function getCardLink(req, res, q) {
  try {
    const item = cardLinkItem(q.get('code'));
    if (!item) return sendJSON(res, 200, { ok: false, error: 'そのコードのカードが見つかりません' });
    sendJSON(res, 200, { ok: true, item });
  } catch (e) { sendJSON(res, 500, { ok: false, error: e.message }); }
}
// GET /api/study-links
function getStudyLinks(req, res) {
  try { sendJSON(res, 200, { ok: true, dir: qrDir(), items: studyLinks() }); }
  catch (e) { sendJSON(res, 500, { ok: false, error: e.message }); }
}
// POST /api/study-qr { prefix, top } — QRを作って保存し、説明つきの絵を返す
function postStudyQr(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    try {
      const { prefix = '', top = false, card = '' } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      let item, base, line1, line2;
      if (card) {
        item = cardLinkItem(card);
        if (!item) return sendJSON(res, 400, { ok: false, error: 'そのコードのカードが見つかりません' });
        base = qrFileBase(item.card, item.title);
        line1 = 'TAKERU ' + item.label;
        line2 = item.title;
      } else {
        item = studyLinks().find(o => top ? o.top : (!o.top && o.prefix === prefix));
        if (!item || !item.url) return sendJSON(res, 400, { ok: false, error: 'その研究が見つかりません' });
        base = qrFileBase(item.prefix, item.top ? 'TAKERU' : item.title);
        line1 = item.top ? 'TAKERU' : 'TAKERU 自由研究';
        line2 = item.top ? '軍事と戦略を、基礎から学ぶスマホアプリ' : item.title;
      }
      const out = await spawnP('python', [path.join(__dirname, 'make_qr.py'), item.url, qrDir(), base, line1, line2],
                               { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
      const r = JSON.parse(out.trim().split('\n').pop());
      if (!r.ok) return sendJSON(res, 200, r);
      const png = fs.readFileSync(r.labeled).toString('base64');
      sendJSON(res, 200, { ok: true, url: item.url, labeled: r.labeled, plain: r.plain, image: 'data:image/png;base64,' + png });
    } catch (e) { sendJSON(res, 200, { ok: false, error: 'QRを作れませんでした: ' + e.message }); }
  });
}
// POST /api/open-qr-dir — 保存先のフォルダをエクスプローラーで開く
function postOpenQrDir(req, res) {
  try {
    fs.mkdirSync(qrDir(), { recursive: true });
    spawn('explorer.exe', [qrDir()], { detached: true, stdio: 'ignore' }).unref();
    sendJSON(res, 200, { ok: true });
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}
// GET /api/study-qr-image?prefix=…&top=1&kind=plain — すでにあるQRを見せる（kind=plain でQRだけ）
function getStudyQrImage(req, res, q) {
  try {
    const top = q.get('top') === '1';
    const kind = q.get('kind') === 'plain' ? '（QRだけ）' : '（説明つき）';
    let base;
    if (q.get('card')) {
      const c = cardLinkItem(q.get('card'));
      if (!c) return sendJSON(res, 404, { ok: false, error: '見つかりません' });
      base = qrFileBase(c.card, c.title);
    } else {
      const item = studyLinks().find(o => top ? o.top : (!o.top && o.prefix === (q.get('prefix') || '')));
      if (!item) return sendJSON(res, 404, { ok: false, error: '見つかりません' });
      base = qrFileBase(item.prefix, item.top ? 'TAKERU' : item.title);
    }
    const f = path.join(qrDir(), base + kind + '.png');
    if (!fs.existsSync(f)) return sendJSON(res, 404, { ok: false, error: 'まだ作っていません' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(f));
  } catch (e) { sendJSON(res, 500, { ok: false, error: e.message }); }
}
// ============================================================
// 原稿（下書き .md）
//   チャットとの往復で育てるテーマ単位の原稿を、作業台から直接編集する。
//   置き場は Obsidian/VSC と同じフォルダ（config.draftsDir）。同じファイルを
//   両方から触れるようにしてあるので、作業台が合わなければいつでも戻れる。
//   バックアップは作業台側（editor/draft_backup）に取る。原稿フォルダに
//   置くと Obsidian の一覧が履歴で埋まるため。
// ============================================================
const DRAFT_BACKUP_DIR = path.join(__dirname, 'draft_backup');

function draftsDir() {
  return config.draftsDir || path.join(path.dirname(config.csvPath), 'drafts');
}

// 受け取った名前を draftsDir の中に閉じ込める（.. や絶対パスを弾く）
function draftPath(name) {
  const BS = String.fromCharCode(92);            // 円記号（Windowsの区切り）
  const rel = String(name || '').split(BS).join('/');
  if (!rel || rel[0] === '/' || rel.indexOf('..') >= 0) return null;
  if (/^[A-Za-z]:/.test(rel)) return null;       // 絶対パスは受け取らない
  if (!rel.toLowerCase().endsWith('.md')) return null;
  const root = path.resolve(draftsDir());
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

// ============================================================
// 原稿mdをCSVに合わせる
//   本体画面で図を見ながら本文を直す、というやり方はそのまま続けたい。
//   そこでCSVを保存したとき、既にある原稿mdを現在のカードで書き直す。
//   ・新しいmdは作らない（既にあるものだけ追いかける）
//   ・中身が変わらないファイルには触らない（控えが無駄に増えないように）
// ============================================================
const WIP_PLACEHOLDER = '（準備中）このカードは現在作成中です。';

// 原稿mdの1行目「# テーマ名」と2行目「科目：…」から、どのテーマのものか読む
function draftHeaderOf(text) {
  const lines = String(text || '').split(/\r?\n/);
  let genre = null, subject = null;
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const m1 = lines[i].match(/^#\s+(.+?)\s*$/);
    if (m1 && genre === null) { genre = m1[1]; continue; }
    const m2 = lines[i].match(/^科目：\s*([^　\s]+)/);
    if (m2 && subject === null) subject = m2[1];
  }
  return { genre, subject };
}

// 比較用：最初の「#### 」から後ろだけ取る（見出しの更新日で差が出ないように）
function draftBodyPart(text) {
  const i = String(text || '').indexOf('#### ');
  return i < 0 ? '' : text.slice(i).replace(/\s+$/, '');
}

function buildDraftMd(genre, subject, rows) {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  let md = `# ${genre || '（テーマ未設定）'}\n`;
  md += `科目：${subject || '（未設定）'}　／　${rows.length}枚　／　更新：${stamp}\n\n`;
  for (const r of rows) {
    const body = (r.body === WIP_PLACEHOLDER) ? '' : r.body;
    md += `#### ${r.id}　${r.title}\n${body}\n\n`;
  }
  return md;
}

// CSVの本文から、既にある原稿mdを書き直す。書き換えたファイル名の配列を返す。
function syncDraftsFromCsv(csvText) {
  const recs = parseCsvText(String(csvText || '').replace(/^﻿/, ''));
  const cards = recs.slice(1)
    .filter(r => (r[0] || '').trim())
    .map(r => ({ id: (r[0] || '').trim(), genre: (r[1] || '').trim(), title: (r[3] || '').trim(),
                 body: (r[4] || ''), subject: (r[5] || '').trim() }));

  const root = draftsDir();
  const files = [];
  const walk = (dir, rel, depth) => {
    let names; try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const full = path.join(dir, n);
      let st; try { st = fs.statSync(full); } catch { continue; }
      if (st.isDirectory()) { if (depth > 0) walk(full, rel + n + '/', depth - 1); }
      else if (n.toLowerCase().endsWith('.md') && (rel + n).includes('カード原稿/')) files.push({ full, rel: rel + n });
    }
  };
  walk(root, '', 2);

  const done = [];
  for (const f of files) {
    let old; try { old = fs.readFileSync(f.full, 'utf8'); } catch { continue; }
    const { genre, subject } = draftHeaderOf(old);
    if (!genre) continue;                       // テーマが読めないファイルは触らない
    const rows = cards.filter(c => c.genre === genre && (!subject || c.subject === subject));
    if (!rows.length) continue;                 // 該当カードが無いなら触らない
    const next = buildDraftMd(genre, subject, rows);
    if (draftBodyPart(next) === draftBodyPart(old)) continue;   // 中身が同じなら何もしない
    try {
      fs.mkdirSync(DRAFT_BACKUP_DIR, { recursive: true });
      fs.copyFileSync(f.full, path.join(DRAFT_BACKUP_DIR,
        path.basename(f.full, '.md') + '_backup_' + timestamp() + '.md'));
      pruneBackups(DRAFT_BACKUP_DIR, RE_MD_BACKUP);
      fs.writeFileSync(f.full, next, 'utf8');
      done.push({ name: f.rel, cards: rows.length });
    } catch (e) { /* 1本失敗しても他は続ける */ }
  }
  return done;
}

// GET /api/drafts — 原稿フォルダの .md を一覧（3階層まで／更新の新しい順）
function getDrafts(req, res) {
  const root = draftsDir();
  const out = [];
  const walk = (dir, rel, depth) => {
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const full = path.join(dir, n);
      let st; try { st = fs.statSync(full); } catch { continue; }
      if (st.isDirectory()) { if (depth > 0) walk(full, rel + n + '/', depth - 1); }
      else if (n.toLowerCase().endsWith('.md')) out.push({ name: rel + n, size: st.size, mtime: st.mtimeMs });
    }
  };
  walk(root, '', 2);
  out.sort((a, b) => b.mtime - a.mtime);
  sendJSON(res, 200, { ok: true, dir: root, items: out });
}

// GET /api/draft?name=... — 1件読む
function getDraft(req, res, name) {
  const full = draftPath(name);
  if (!full) return sendJSON(res, 400, { ok: false, error: 'ファイル名が不正です' });
  fs.readFile(full, 'utf8', (err, data) => {
    if (err) return sendJSON(res, 404, { ok: false, error: '読み込めません: ' + err.message });
    sendJSON(res, 200, { ok: true, name, text: data });
  });
}

// POST /api/draft — 上書き保存（保存前にバックアップ）
function postDraft(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (e) { return sendJSON(res, 400, { ok: false, error: '受け取れませんでした: ' + e.message }); }
    const full = draftPath(payload.name);
    if (!full) return sendJSON(res, 400, { ok: false, error: 'ファイル名が不正です' });
    const text = String(payload.text == null ? '' : payload.text);
    if (!text.trim()) return sendJSON(res, 400, { ok: false, error: '空の原稿は保存できません' });
    try {
      let backupName = null;
      if (fs.existsSync(full)) {
        fs.mkdirSync(DRAFT_BACKUP_DIR, { recursive: true });
        const base = path.basename(full, '.md');
        backupName = base + '_backup_' + timestamp() + '.md';
        fs.copyFileSync(full, path.join(DRAFT_BACKUP_DIR, backupName));
        pruneBackups(DRAFT_BACKUP_DIR, RE_MD_BACKUP);
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text, 'utf8');
      sendJSON(res, 200, { ok: true, backup: backupName });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: '保存に失敗しました: ' + e.message });
    }
  });
}

// ===== sw.js のバージョン =====
//   内容を変えても版数を上げないと、利用者の端末に古い図や音声が残る。
//   CSVを保存するたびに自動で上げると、校正中の小さな直しでも番号が進み、
//   利用者に何度も更新を促すことになる。だから「上げる」は人が押して決める。
//   代わりに、上げる必要があるかどうかは中身の日付を見て教える。
function swPath() { return path.join(path.dirname(config.csvPath), 'sw.js'); }

// 版数より新しい内容ファイルがあるか。あれば「上げどき」。
function swPending() {
  const dir = path.dirname(config.csvPath);
  let swTime = 0;
  try { swTime = fs.statSync(swPath()).mtimeMs; } catch { return { pending: false, changed: [] }; }
  const changed = [];
  const look = (rel) => {
    const full = path.join(dir, rel);
    let st; try { st = fs.statSync(full); } catch { return; }
    if (st.isDirectory()) {
      let newest = 0, name = '';
      for (const f of fs.readdirSync(full)) {
        try { const t = fs.statSync(path.join(full, f)).mtimeMs; if (t > newest) { newest = t; name = f; } } catch {}
      }
      if (newest > swTime) changed.push(rel + '/' + name);
    } else if (st.mtimeMs > swTime) {
      changed.push(rel);
    }
  };
  ['TAKERUcard.csv', 'news.csv', 'MSlink.csv', 'app.js', 'style.css', 'index.html', 'images', 'voices'].forEach(look);
  return { pending: changed.length > 0, changed };
}

function appPath() { return path.join(path.dirname(config.csvPath), 'app.js'); }

function readSwVersion() {
  const t = fs.readFileSync(swPath(), 'utf8');
  const u = fs.readFileSync(appPath(), 'utf8');
  const a = (t.match(/SW_VERSION = 'v(\d+)'/) || [])[1];
  const b = (t.match(/takeru-v(\d+)/) || [])[1];
  // app.js の ASSET_V は画像・音声のURLに付ける印。ブラウザ自身のキャッシュを
  // 外すために要るので、sw.js の2つと必ず同じ番号に揃える。
  const c = (u.match(/ASSET_V = 'v(\d+)'/) || [])[1];
  return { text: t, appText: u, sw: a, cache: b, asset: c };
}

// GET /api/sw-version — 現在の版数と、上げどきかどうか
function getSwVersion(req, res) {
  try {
    const v = readSwVersion();
    sendJSON(res, 200, { ok: true, version: v.sw,
                         mismatch: (v.sw !== v.cache || v.sw !== v.asset), ...swPending() });
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}

// POST /api/sw-version — 版数を1つ上げる（tools/bump-sw.sh と同じことをする）
function bumpSwVersion(req, res) {
  try {
    const v = readSwVersion();
    if (!v.sw || !v.cache || !v.asset) return sendJSON(res, 200, { ok: false, error: 'sw.js / app.js から版数を読めません' });
    const next = String(Math.max(+v.sw, +v.cache, +v.asset) + 1);
    const t = v.text
      .replace(/SW_VERSION = 'v\d+'/, "SW_VERSION = 'v" + next + "'")
      .replace(/takeru-v\d+/g, 'takeru-v' + next);
    const u = v.appText.replace(/ASSET_V = 'v\d+'/, "ASSET_V = 'v" + next + "'");
    // 3つが揃っているか検算してから書く。ずれると更新が中途半端に届く。
    const a = (t.match(/SW_VERSION = 'v(\d+)'/) || [])[1];
    const b = (t.match(/takeru-v(\d+)/) || [])[1];
    const c = (u.match(/ASSET_V = 'v(\d+)'/) || [])[1];
    if (a !== b || a !== c || a !== next) return sendJSON(res, 200, { ok: false, error: '書き換えの検算に失敗しました' });
    fs.writeFileSync(swPath(), t, 'utf8');
    fs.writeFileSync(appPath(), u, 'utf8');
    sendJSON(res, 200, { ok: true, from: v.sw, version: next });
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
}

// GET /api/links — MSlink.csv を配列で返す（読み取り専用）
//   閲覧状況の画面で、リンクIDに名前とジャンルを添えるためだけに使う。
function getLinks(req, res) {
  const p = path.join(path.dirname(config.csvPath), 'MSlink.csv');
  fs.readFile(p, 'utf8', (err, data) => {
    if (err) { if (err.code === 'ENOENT') return sendJSON(res, 200, { ok: true, items: [] }); return sendJSON(res, 500, { ok: false, error: err.message }); }
    const recs = parseCsvText(data.replace(/^﻿/, ''));
    const items = recs.slice(1).filter(r => (r[0] || '').trim()).map(r => ({
      id: (r[0] || '').trim(), genre: (r[1] || '').trim(), field: (r[2] || '').trim(),
      name: (r[3] || '').trim(), url: (r[4] || '').trim(),
    }));
    sendJSON(res, 200, { ok: true, items });
  });
}

// POST /api/news — 配列を受け取り news.csv を上書き（バックアップ作成）
function postNews(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    try {
      const { items, stamp } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(items)) return sendJSON(res, 400, { ok: false, error: 'items配列が必要です' });
      const p = newsPath();
      // 開いている間に news.csv が外で書き換わっていたら（土曜の自動取り込みなど）、
      // 手元の古い一覧で上書きすると足された記事が消える。止めて読み直してもらう。
      if (stamp !== undefined && stamp !== newsStamp(p)) {
        return sendJSON(res, 409, { ok: false, conflict: true,
          error: '作業台で開いている間に、ニュースが外で更新されました（自動取り込みなど）。' });
      }
      let backup = null;
      if (fs.existsSync(p)) {
        backup = `news_backup_${timestamp()}.csv`;
        fs.copyFileSync(p, path.join(path.dirname(p), backup));
        pruneBackups(path.dirname(p), RE_CSV_BACKUP);
      }
      fs.writeFileSync(p, buildNewsCsv(items), 'utf8');
      sendJSON(res, 200, { ok: true, backup, stamp: newsStamp(p) });
    } catch (e) { sendJSON(res, 500, { ok: false, error: e.message }); }
  });
}

// GET /api/images — imagesフォルダのファイル一覧を { 拡張子なし名: ファイル名 } で返す
function getImages(req, res) {
  fs.readdir(config.imagesDir, (err, files) => {
    if (err) return sendJSON(res, 200, {}); // フォルダがなくても落とさない
    const map = {};
    for (const f of files) {
      const ext = path.extname(f).toLowerCase();
      if (IMAGE_EXTS.includes(ext)) {
        map[path.basename(f, path.extname(f))] = f;
      }
    }
    sendJSON(res, 200, map);
  });
}

// GET /api/images/:filename — 個別画像を返す（プレビュー用）
function getImageFile(req, res, filename) {
  const safe = path.basename(decodeURIComponent(filename)); // パストラバーサル防止
  const full = path.join(config.imagesDir, safe);
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const mime = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
}

// POST /api/images/save — 960x720に変換済みのJPEGを保存
// （ブラウザのcanvasで強制伸縮・JPEG化済み。既存画像はバックアップしてから差し替え）
// 以前はPNGで保存していたが、1枚約1.5MB・118枚で141MBに膨らんでいた。
// sw.jsが端末にキャッシュするため実害が大きく、JPEGへ統一した。
const IMG_BACKUP_DIR = path.join(__dirname, 'image_backup');
function postImageSave(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    try {
      const { id, dataUrl } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!id || !dataUrl) return sendJSON(res, 400, { ok: false, error: 'idまたは画像データがありません' });
      const safeId = path.basename(String(id)); // パストラバーサル防止
      const m = /^data:image\/jpeg;base64,(.+)$/.exec(dataUrl);
      if (!m) return sendJSON(res, 400, { ok: false, error: 'JPEG形式の画像ではありません' });
      const buf = Buffer.from(m[1], 'base64');
      if (!fs.existsSync(config.imagesDir)) fs.mkdirSync(config.imagesDir, { recursive: true });

      // 既存の同名画像（拡張子違いを含む）をバックアップ。.jpg以外の旧拡張子は退避後に削除して.jpgへ統一
      let backupName = null;
      const files = fs.readdirSync(config.imagesDir);
      for (const f of files) {
        const ext = path.extname(f).toLowerCase();
        if (path.basename(f, path.extname(f)) === safeId && IMAGE_EXTS.includes(ext)) {
          if (!fs.existsSync(IMG_BACKUP_DIR)) fs.mkdirSync(IMG_BACKUP_DIR, { recursive: true });
          backupName = `${safeId}_${timestamp()}${path.extname(f)}`;
          fs.copyFileSync(path.join(config.imagesDir, f), path.join(IMG_BACKUP_DIR, backupName));
          pruneBackups(IMG_BACKUP_DIR, RE_STAMP_BACKUP);
          if (ext !== '.jpg') fs.unlinkSync(path.join(config.imagesDir, f));
        }
      }
      fs.writeFileSync(path.join(config.imagesDir, safeId + '.jpg'), buf);
      sendJSON(res, 200, { ok: true, file: safeId + '.jpg', backup: backupName });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: '画像の保存に失敗しました: ' + e.message });
    }
  });
}

// GET /api/prompts — プロンプト一覧を返す
function getPrompts(req, res) {
  try {
    const data = fs.existsSync(PROMPTS_PATH)
      ? JSON.parse(fs.readFileSync(PROMPTS_PATH, 'utf8'))
      : [];
    sendJSON(res, 200, data);
  } catch (e) {
    sendJSON(res, 500, { ok: false, error: e.message });
  }
}

// POST /api/prompts — 全件保存
function postPrompts(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(data)) return sendJSON(res, 400, { ok: false, error: 'array expected' });
      fs.writeFileSync(PROMPTS_PATH, JSON.stringify(data, null, 2), 'utf8');
      sendJSON(res, 200, { ok: true });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: e.message });
    }
  });
}

// GET /api/voice-settings
function getVoiceSettings(req, res) {
  try {
    const data = fs.existsSync(VOICE_SETTINGS_PATH)
      ? JSON.parse(fs.readFileSync(VOICE_SETTINGS_PATH, 'utf8'))
      : {};
    sendJSON(res, 200, data);
  } catch (e) {
    sendJSON(res, 500, { ok: false, error: e.message });
  }
}

// POST /api/voice-settings
function postVoiceSettings(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fs.writeFileSync(VOICE_SETTINGS_PATH, JSON.stringify(data, null, 2), 'utf8');
      sendJSON(res, 200, { ok: true });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: e.message });
    }
  });
}

// GET /api/reading-scripts — 読み上げ原稿一覧を返す
function getReadingScripts(req, res) {
  try {
    const data = fs.existsSync(READING_SCRIPTS_PATH)
      ? JSON.parse(fs.readFileSync(READING_SCRIPTS_PATH, 'utf8'))
      : {};
    sendJSON(res, 200, data);
  } catch (e) {
    sendJSON(res, 500, { ok: false, error: e.message });
  }
}

// POST /api/reading-scripts — 1件保存・削除（{ id, text } を受け取る。textが空なら削除）
function postReadingScript(req, res) {
  let chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    try {
      const { id, text } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!id) return sendJSON(res, 400, { ok: false, error: 'id は必須です' });
      let scripts = {};
      if (fs.existsSync(READING_SCRIPTS_PATH)) {
        try { scripts = JSON.parse(fs.readFileSync(READING_SCRIPTS_PATH, 'utf8')); } catch {}
      }
      if (text && text.trim()) scripts[id] = text.trim();
      else delete scripts[id];
      fs.writeFileSync(READING_SCRIPTS_PATH, JSON.stringify(scripts, null, 2), 'utf8');
      sendJSON(res, 200, { ok: true });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: e.message });
    }
  });
}

// ============================================================
// 🔤 読みの辞書と、読みの確定の記録（2026-11-19 牧村さん。画面は public/reading.js）
//   reading_dict.json … [{ sur, pron, src: 'voicepeak'|'workbench'|'sophie', note, added }]
//     src=voicepeak は VOICEPEAK の辞書から取り込んだ語（VOICEPEAK 側で効くので、作業台は置き換えに使わない）
//   reading_meta.json … { <コード>: { confirmedAt, bodyHash } }  どの本文で読みを確定したか
// ============================================================
function readJsonFile(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; } }
function readBody(req) {
  return new Promise((ok, ng) => { const c = []; req.on('data', x => c.push(x));
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch (e) { ng(e); } }); });
}
const katakanaOk = s => /^[ァ-ヶー・\s]+$/.test(String(s || ''));
// ソフィーとの受け渡しの置き場（既定 TAKERU_共有\70_読み。試しは EDITOR_TEST_READING_BOX）
const readingBox = () => process.env.EDITOR_TEST_READING_BOX || config.readingDir || 'G:\\マイドライブ\\TAKERU_共有\\70_読み';
const ymdNow = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`; };
function safeName(n) {
  const s = String(n || '').trim();
  if (!s || /[\\/:*?"<>|]/.test(s) || s.startsWith('.')) throw new Error('テーマ名がファイル名に使えません：' + s);
  return s;
}
// 返事\ の中で、そのテーマのいちばん新しい CSV（YYYYMMDD_<テーマ>.csv）
function findReply(theme) {
  const dir = path.join(readingBox(), '返事');
  let names = []; try { names = fs.readdirSync(dir); } catch { return null; }
  const hit = names.filter(n => n.toLowerCase().endsWith('.csv') && n.replace(/^\d{8}_/, '').replace(/(_\d+)?\.csv$/i, '') === theme).sort();
  return hit.length ? path.join(dir, hit[hit.length - 1]) : null;
}
// 返事の CSV：書き方,読み,カード,範囲,なぜ
function parseReply(text) {
  const rows = parseCsvText(String(text).replace(/^\uFEFF/, '')).filter(r => r.some(x => String(x).trim()));
  const head = (rows[0] || []).map(s => String(s).trim()), at = k => head.indexOf(k);
  const out = [], bad = [];
  if (at('書き方') < 0 || at('読み') < 0) return { rows: [], bad: [{ line: 1, reason: '1行目の見出しに「書き方」と「読み」が要ります（書き方,読み,カード,範囲,なぜ）' }] };
  rows.slice(1).forEach((r, i) => {
    const g = k => (at(k) >= 0 ? String(r[at(k)] || '').trim() : '');
    const row = { sur: g('書き方'), pron: g('読み').replace(/\s+/g, ''), cards: g('カード').split(/[;；、,\s]+/).filter(Boolean), scope: g('範囲') || '全体', why: g('なぜ') };
    const line = i + 2;
    if (!row.sur) bad.push({ line, reason: '書き方が空' });
    else if (!katakanaOk(row.pron)) bad.push({ line, reason: `「${row.sur}」の読みがカタカナでない（${row.pron || '空'}）` });
    else if (!['全体', 'このカードだけ'].includes(row.scope)) bad.push({ line, reason: `「${row.sur}」の範囲は「全体」か「このカードだけ」（${row.scope}）` });
    else if (row.scope === 'このカードだけ' && !row.cards.length) bad.push({ line, reason: `「${row.sur}」はこのカードだけなのに、カードが書いてない` });
    else out.push(row);
  });
  return { rows: out, bad };
}
// 依頼の md：ソフィーが読む。本文・今の辞書・作業台の決まり・返事の書き方
function readingRequestMd(name, theme, cards, dict) {
  const words = dict.filter(x => !x.pending);
  return [
    `# 読みの洗い出しの依頼：${theme}`, '',
    `- 依頼の名前：${name}`, `- 作った日時：${timestamp()}（作業台）`, `- カード：${cards.length}枚`, '',
    '## お願い',
    '下の「本文」から語を拾って、正しい読みを **辞書の追加分** として返してください。拾い方は `' + rulesFile('読みの決まり.md', readingBox()).label + '` のとおりです。',
    '- **人名・地名・城や寺社の名前・歴史や軍事の用語・英字や型式は、VOICEPEAK が読めそうでも全部拾う**（2026-11-20 牧村さんの決定。読み違えそうかは前もって当てられないため）。ふつうの言葉は拾わない。',
    '- 地名・寺社などの読みは調べて裏を取り、「なぜ」に根拠を書く（例：横手市の金沢はカネザワ）。',
    '- 1文字の語は前後を付けて書く（「米」でなく「米の高騰」）。',
    '- 「〇〇家・〇〇方・〇〇氏・〇〇勢」は、録るときに作業台が「ケ・ガタ・シ・ゼイ」に直すので、苗字だけ拾えばよい。「〇〇家臣」「〇〇勢力」のように後ろに漢字が続くときは、まとめて拾う（2026-11-21）。',
    '- 本文の最後の「（出典：…）」の行は読み上げないので、下の本文から除いてあります。',
    '- 下の「今の辞書」にある語と、「作業台が自動で直すもの」は、拾わなくてよい。',
    `- 返事は \`70_読み\\返事\\${name}.csv\` に置いてください（UTF-8）。1行目は見出し：`, '',
    '```', '書き方,読み,カード,範囲,なぜ', '金沢柵,カネザワノサク,UDG02,全体,城の名前。カナザワと読まれやすい', '十分,ジュップン,UDG05,このカードだけ,「十分間」の意味', '```', '',
    '- 読み：カタカナ。範囲：「全体」（ほかのカードでも同じ読み）か「このカードだけ」。カード：その語が出るカードのコード（いくつかあれば ; で区切る）。',
    '- 拾う語が1つも無ければ、見出しの1行だけの CSV を置いてください。', '',
    '## 作業台が自動で直すもの（拾わなくてよい）',
    '- 年代：数字＋年／年代／年頃／年間（例 1087年 → センハチジュウナナネン、1542〜43年、1980年代、紀元前221年）。', '',
    `## 今の辞書（${words.length}語。拾わなくてよい）`,
    words.map(x => `${x.sur}＝${x.pron}${(x.cards || []).length ? `（${x.cards.join('・')}だけ）` : ''}`).join('　'), '',
    '## 本文', '',
    ...cards.flatMap(c => [`### ${c.id}　${String(c.title || '').replace(/^→/, '')}`, '', stripSourceLines(c.body || ''), '']),
  ].join('\n');
}
// ソフィー案（未承認）の語を辞書に足す。theme を持たせ、作業台はそのテーマのカードにだけ当てる（S-15）
//   replaceTheme=true なら、そのテーマの前の未承認の分を先に除く（同じテーマの返事を取り込み直したとき）
//   同じ語がいくつかのテーマで頼まれたら、themes にテーマを足していく（どのテーマのカードにも当たる）
const themesOf = x => x.themes || (x.theme ? [x.theme] : []);
function addSophieWords(items, words, theme, replaceTheme) {
  if (replaceTheme) for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i]; if (!x.pending || !themesOf(x).includes(theme)) continue;
    const rest = themesOf(x).filter(t => t !== theme);
    if (rest.length) { x.themes = rest; delete x.theme; } else items.splice(i, 1);
  }
  let added = 0, kept = 0;
  for (const w of words) {
    const same = items.find(x => x.sur === w.sur && JSON.stringify(x.cards || []) === JSON.stringify(w.cards || []));
    if (same && !same.pending) { kept++; continue; }   // もう認めた語は、そのまま
    const themes = same ? [...new Set(themesOf(same).concat(theme))] : [theme];
    const it = { sur: w.sur, pron: w.pron, src: 'sophie', note: w.why || '', added: ymdNow(), pending: true, cards: w.cards || [], themes };
    if (same) { Object.assign(same, it); delete same.theme; } else items.push(it);
    added++;
  }
  return { added, kept };
}
// 取り込んだ返事と、同じ名前の依頼を 済み\ へ
function moveToDone(f) {
  const doneDir = path.join(readingBox(), '済み'); fs.mkdirSync(doneDir, { recursive: true });
  const moveTo = (p) => { let t = path.join(doneDir, path.basename(p)), i = 2; while (fs.existsSync(t)) t = path.join(doneDir, path.basename(p).replace(/(\.\w+)$/, `_${i++}$1`)); fs.renameSync(p, t); };
  const base = path.basename(f, '.csv');
  moveTo(f);
  const req1 = path.join(readingBox(), '依頼', base + '.md'); if (fs.existsSync(req1)) moveTo(req1);
}
// Whisper の検算（editor/tools/whisper_check.py）を1枚ぶん走らせる
function runWhisperCheck(mp3, text) {
  return new Promise((resolve) => {
    const tmp = path.join(os.tmpdir(), `takeru_check_${Date.now().toString(36)}.txt`);
    fs.writeFileSync(tmp, text, 'utf8');
    const py = config.pythonPath || 'python';
    // 試しのときは EDITOR_TEST_WHISPER で、偽の検算の Python に差し替える
    const args = [process.env.EDITOR_TEST_WHISPER || path.join(__dirname, 'tools', 'whisper_check.py'), '--mp3', mp3, '--text', tmp, '--model', config.whisperModel || 'small'];
    const p = spawn(py, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, 15 * 60 * 1000);
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    const done = (r) => { clearTimeout(timer); try { fs.unlinkSync(tmp); } catch {} resolve(r); };
    p.on('error', e => done({ ok: false, error: `Python を起動できません（${e.message}）。config.json の pythonPath を確かめてください` }));
    p.on('close', code => {
      const line = out.trim().split(/\r?\n/).pop() || '';
      try { return done(JSON.parse(line)); } catch {}
      done({ ok: false, error: `検算が止まりました（終了 ${code}）：${(err || out).trim().split(/\r?\n/).slice(-3).join(' ')}` });
    });
  });
}
// 検算の依頼の md：ソフィーが仕分ける
function checkRequestMd(name, theme, cards, rows, voicesDir) {
  const cell = s => String(s == null ? '' : s).replace(/\|/g, '｜').replace(/\r?\n/g, ' ');
  return [
    `# 読みの検算の仕分けの依頼：${theme}`, '',
    `- 依頼の名前：${name}`, `- 作った日時：${timestamp()}（作業台）`, `- カード：${cards.length}枚、ずれ：${rows.length}件`, '',
    '## お願い（R-20261119-S-16 の流れ）',
    '録った音声を Whisper（small）で書き起こし、読ませた文と「音」で見比べた、ずれの一覧です。1件ずつ、原因を仕分けてください。',
    '- **a**：VOICEPEAK の読み違い（本当の不良。直して録り直す）',
    '- **b**：Whisper の聞き違い（音声は正しい）',
    '- **c**：表記のゆれ（音は同じで字だけ違う）',
    '- **d**：原稿の誤り（誤字をそのまま読んだ）', '',
    '際どいものは、音声の「秒」の所を聞いて決めてください。音声は作業台の手元の `' + voicesDir + '\\<カード>.mp3`。',
    '本番公開の後なら、開発版の `https://sophieitsecret.github.io/staging/TAKERU/voices/<カード>.mp3` でも聞けます（公開の前は古い音声のことがある）。聞けないときは、分類の見当を付けて「なぜ」に「要確認」と書いてください。',
    'Whisper は聞いた音を漢字に直して書くので、漢字の別の読み（金沢柵をカナザワと読んだ、など）は、この一覧には出にくいです。', '',
    `## 返事の書き方`,
    `\`70_読み\\返事\\${name}.csv\`（UTF-8）。1行目は見出し。全部の番号に1行ずつ。`, '',
    '```', '番号,分類,書き方,読み,カード,なぜ', '3,a,アッバース朝,アッバースチョウ,ISLF02,アッパースと読んでいた', '4,b,,,,Whisper の聞き違い', '5,c,,,,表記のゆれ', '6,d,金沢冊,,UDG02,柵の誤字', '```', '',
    '- **a** は、書き方（本文に出てくるとおり）と読み（カタカナだけ）が要る。辞書に「ソフィー案」として入り、牧村さんが確かめてから録り直す。',
    '- **d** は、書き方に直すべき所を書く。牧村さんが本文を直す。',
    '- カードは空でよい（番号から作業台が分かる）。なぜにカンマは入れない。', '',
    '## ずれの一覧', '',
    '| 番号 | カード | 秒 | 読ませた文 | 書き起こし | 読ませた音 → 聞こえた音 |', '|---|---|---|---|---|---|',
    ...rows.map(r => `| ${r.no} | ${r.code} | ${r.at} | ${cell(r.script)} | ${cell(r.heard)} | ${cell(r.said)} → ${cell(r.got)} |`), '',
    '## カードごとの一致の割合（参考）', '',
    ...cards.map(c => `- ${c.code}${c.title ? `　${cell(c.title)}` : ''}：一致 ${Math.round(c.r.match * 100)}%、ずれ ${c.r.diffs.length}件${c.r.textFrom === 'guess' ? '（読ませた文の記録が無く、今の読み原稿か本文と見比べた）' : ''}`), '',
  ].join('\n');
}
function checkRowsOf(f) {
  const j = readJsonFile(path.join(CHECK_DIR, path.basename(f, '.csv') + '.json'), { rows: [] });
  const m = {}; for (const r of j.rows || []) m[r.no] = r; return m;
}
// 検算の返事の CSV：番号,分類,書き方,読み,カード,なぜ
function parseCheckReply(text, byNo) {
  const rows = parseCsvText(String(text).replace(/^﻿/, '')).filter(r => r.some(x => String(x).trim()));
  const head = (rows[0] || []).map(s => String(s).trim()), at = k => head.indexOf(k);
  const out = [], bad = [];
  if (at('番号') < 0 || at('分類') < 0) return { rows: [], bad: [{ line: 1, reason: '1行目の見出しに「番号」と「分類」が要ります（番号,分類,書き方,読み,カード,なぜ）' }] };
  rows.slice(1).forEach((r, i) => {
    const g = k => (at(k) >= 0 ? String(r[at(k)] || '').trim() : '');
    const line = i + 2, no = Number(g('番号').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)));
    const kind = g('分類').toLowerCase().replace(/[ａ-ｄ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    const src = byNo[no];
    const cards = g('カード').split(/[;；、,\s]+/).filter(Boolean);
    const row = { no, kind, sur: g('書き方'), pron: g('読み').replace(/\s+/g, ''), cards: cards.length ? cards : (src ? [src.code] : []), why: g('なぜ') };
    if (!['a', 'b', 'c', 'd'].includes(kind)) bad.push({ line, reason: `分類は a・b・c・d のどれか（${g('分類') || '空'}）` });
    else if (kind === 'a' && !row.sur) bad.push({ line, reason: `番号 ${no}：a なのに書き方が空` });
    else if (kind === 'a' && !katakanaOk(row.pron)) bad.push({ line, reason: `番号 ${no}：「${row.sur}」の読みがカタカナでない（${row.pron || '空'}）` });
    else if ((kind === 'a' || kind === 'd') && !row.cards.length) bad.push({ line, reason: `番号 ${no}：カードが分からない（番号が一覧に無い）` });
    else out.push(row);
  });
  return { rows: out, bad };
}
async function handleReading(pathname, method, req, res) {
  try {
    if (pathname === '/api/reading-dict' && method === 'GET') return sendJSON(res, 200, { ok: true, items: readJsonFile(READING_DICT_PATH, []) });
    // 1語を足す・直す（同じ書き方があれば置き換え）・消す
    if (pathname === '/api/reading-dict' && method === 'POST') {
      const b = await readBody(req);
      const items = readJsonFile(READING_DICT_PATH, []);
      const sur = String(b.sur || '').trim();
      if (!sur) return sendJSON(res, 400, { ok: false, error: '書き方が空です' });
      const i = items.findIndex(x => x.sur === sur);
      if (b.op === 'delete') {
        if (i >= 0) {
          const was = items[i]; items.splice(i, 1);
          // 隠れていた VOICEPEAK の語があれば、元に戻す
          if (was.vpShadow && !items.some(x => x.sur === sur)) items.push({ sur, pron: was.vpShadow.pron, src: 'voicepeak', note: '', added: was.added, vp: was.vpShadow });
        }
      }
      else {
        const pron = String(b.pron || '').trim();
        if (!katakanaOk(pron)) return sendJSON(res, 400, { ok: false, error: '読みはカタカナで書いてください' });
        const it = { sur, pron, src: b.src || 'workbench', note: String(b.note || ''), added: new Date().toISOString().slice(0, 10) };
        if (i >= 0) {
          const was = items[i];
          items[i] = { ...was, ...it, src: b.src || (was.src === 'voicepeak' ? 'workbench' : was.src) };
          // VOICEPEAK の語を作業台で直したときは、元の語（アクセントなど）を vpShadow に移して書き出しに使う
          if (was.src === 'voicepeak') { items[i].vpShadow = was.vp; delete items[i].vp; }
        }
        else items.push(it);
      }
      fs.writeFileSync(READING_DICT_PATH, JSON.stringify(items, null, 2) + '\n', 'utf8');
      return sendJSON(res, 200, { ok: true, items });
    }
    // VOICEPEAK の辞書の書き出し（.vdc2 の中身。画面で読んだ JSON を送る）を取り込む（2026-11-19：VOICEPEAK が正本）
    //   VOICEPEAK の語は、アクセントなど元の項目を vp に丸ごと残す（書き出しで戻すため）
    //   作業台の語と書き方・読みが同じなら、VOICEPEAK に入ったと見て作業台の語を除く。読みが違えば作業台の語を残す（作業台が先に効く）
    if (pathname === '/api/reading-dict/import' && method === 'POST') {
      const b = await readBody(req);
      if (!Array.isArray(b.entries)) return sendJSON(res, 400, { ok: false, error: 'VOICEPEAK の辞書の形ではありません' });
      const vp = b.entries.filter(e => e && e.sur && e.pron).map(e => ({ sur: String(e.sur), pron: String(e.pron), src: 'voicepeak', note: '', added: new Date().toISOString().slice(0, 10),
        // 元の語を項目も並びもそのまま（牧村さんが●で直したアクセントは overwriteAccents に入っている）
        vp: JSON.parse(JSON.stringify(e)) }));
      const vpBy = new Map(vp.map(x => [x.sur, x]));
      let absorbed = 0; const differ = [];
      const items = readJsonFile(READING_DICT_PATH, []).filter(x => {
        if (x.src === 'voicepeak') return false;
        const v = !x.pending && !(x.cards || []).length ? vpBy.get(x.sur) : null;
        if (v && v.pron === x.pron) { absorbed++; return false; }
        if (v) differ.push(x.sur);
        return true;
      });
      const mine = new Set(items.filter(x => !(x.cards || []).length).map(x => x.sur));
      const merged = items.concat(vp.filter(x => !mine.has(x.sur)));
      // 作業台の語に隠れた VOICEPEAK の語も、書き出しのために残す（vpShadow）
      for (const x of items) { const v = vpBy.get(x.sur); if (v && !(x.cards || []).length) x.vpShadow = v.vp; else delete x.vpShadow; }
      fs.writeFileSync(READING_DICT_PATH, JSON.stringify(merged, null, 2) + '\n', 'utf8');
      return sendJSON(res, 200, { ok: true, imported: vp.length, absorbed, differ, total: merged.length, items: merged });
    }
    // VOICEPEAK 用に書き出す（.vdc2）：VOICEPEAK の全部の語（元のアクセントのまま）＋ 作業台の語（認めた語。このカードだけ・未承認は除く）
    if (pathname === '/api/reading-dict/export' && method === 'GET') {
      const items = readJsonFile(READING_DICT_PATH, []);
      const vps = items.filter(x => x.src === 'voicepeak');
      if (vps.some(x => !x.vp)) return sendJSON(res, 400, { ok: false, error: 'VOICEPEAK の語のアクセントがまだ作業台にありません。書き出すとアクセントが消えるので、先に VOICEPEAK の辞書を書き出して「📥 取り込む」で取り込み直してください' });
      const out = [], seen = new Set();
      const mine = items.filter(x => x.src !== 'voicepeak' && !x.pending && !(x.cards || []).length);
      const mineBy = new Map(mine.map(x => [x.sur, x]));
      const add = e => { if (!seen.has(e.sur)) { seen.add(e.sur); out.push(e); } };
      for (const x of vps) add(x.vp);
      for (const x of mine) {
        const base = x.vpShadow;
        if (base && base.pron === x.pron) { add(base); continue; }   // 読みが同じなら、元の語（アクセントも）のまま
        // 読みが変わった語は、音の数が変わるのでアクセントを平板に戻す（overwriteAccents は付けない）
        add({ sur: x.sur, pron: x.pron, pos: (base && base.pos) || 'Japanese_Futsuu_meishi', priority: (base && base.priority) || 5, accentType: 0, lang: (base && base.lang) || 'ja' });
      }
      // 作業台の語に隠れた VOICEPEAK の語は、上で作業台の読みに置き換わっている。隠れていた分の元の語も抜けないように
      for (const x of items) if (x.vpShadow && !mineBy.has(x.sur)) add(x.vpShadow);
      const esc16 = s => s.replace(/[\u0080-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      const body = esc16(JSON.stringify(out, null, 2)).replace(/\n/g, '\r\n');
      const name = `TAKERU読み辞書_${ymdNow()}.vdc2`;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'X-Count': String(out.length), 'X-New': String(mine.filter(x => !x.vpShadow).length) });
      return res.end(body);
    }
    // 辞書の語を認める（ソフィー案 → 正式な語）
    if (pathname === '/api/reading-dict/approve' && method === 'POST') {
      const b = await readBody(req);
      const items = readJsonFile(READING_DICT_PATH, []);
      for (const s of (b.surs || [])) { const it = items.find(x => x.sur === s); if (it) delete it.pending; }
      fs.writeFileSync(READING_DICT_PATH, JSON.stringify(items, null, 2) + '\n', 'utf8');
      return sendJSON(res, 200, { ok: true, items });
    }
    // ---- ソフィーとの受け渡し（置き場 config.readingDir。依頼\ 返事\ 済み\）----
    // 依頼を作る：{ theme, cards:[{id,title,body}] }
    if (pathname === '/api/reading-request' && method === 'POST') {
      const b = await readBody(req);
      const theme = safeName(b.theme);
      const cards = (b.cards || []).filter(c => c && c.id);
      if (!cards.length) return sendJSON(res, 400, { ok: false, error: 'カードがありません' });
      const dict = readJsonFile(READING_DICT_PATH, []);
      const name = `${ymdNow()}_${theme}`;
      const dir = path.join(readingBox(), '依頼');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name + '.md'), readingRequestMd(name, theme, cards, dict), 'utf8');
      return sendJSON(res, 200, { ok: true, name, path: path.join(dir, name + '.md') });
    }
    // 返事を読む：?theme= … 返事\ の、そのテーマのいちばん新しい CSV
    if (pathname === '/api/reading-reply' && method === 'GET') {
      const theme = safeName(new URL(req.url, 'http://x').searchParams.get('theme'));
      const f = findReply(theme);
      if (!f) return sendJSON(res, 200, { ok: true, found: false });
      return sendJSON(res, 200, { ok: true, found: true, file: path.basename(f), ...parseReply(fs.readFileSync(f, 'utf8')) });
    }
    // 返事を取り込む：{ theme } … 辞書に「ソフィー案（未承認）」で入れ、依頼と返事を 済み\ へ
    if (pathname === '/api/reading-reply/import' && method === 'POST') {
      const b = await readBody(req);
      const theme = safeName(b.theme);
      const f = findReply(theme);
      if (!f) return sendJSON(res, 400, { ok: false, error: 'そのテーマの返事がありません' });
      const { rows, bad } = parseReply(fs.readFileSync(f, 'utf8'));
      const items = readJsonFile(READING_DICT_PATH, []);
      const { added, kept } = addSophieWords(items, rows.map(r => ({ sur: r.sur, pron: r.pron, cards: r.scope === 'このカードだけ' ? r.cards : [], why: r.why })), theme, true);
      fs.writeFileSync(READING_DICT_PATH, JSON.stringify(items, null, 2) + '\n', 'utf8');
      moveToDone(f);
      return sendJSON(res, 200, { ok: true, added, kept, bad, items });
    }
    // ---- 検算（S-16）：録った音声を Whisper で書き起こし、読ませた文と見比べる ----
    // 1枚：{ code, text }  text は、読ませた文の記録（voice_texts.json）が無いときに使う（この仕組みの前に録った音声）
    if (pathname === '/api/reading-check' && method === 'POST') {
      const b = await readBody(req);
      const code = String(b.code || '').trim();
      if (!/^[A-Za-z0-9_-]+$/.test(code)) return sendJSON(res, 400, { ok: false, error: 'コードが正しくありません' });
      const mp3 = path.join(getVpConfig().voicesDir, code + '.mp3');
      if (!fs.existsSync(mp3)) return sendJSON(res, 400, { ok: false, error: `${code} の音声がありません` });
      const vt = readJsonFile(VOICE_TEXTS_PATH, {})[code];
      const text = (vt && vt.text) || String(b.text || '').trim();
      if (!text) return sendJSON(res, 400, { ok: false, error: '見比べる文がありません' });
      const r = await runWhisperCheck(mp3, text);
      if (!r.ok) return sendJSON(res, 200, r);
      r.code = code; r.textFrom = vt ? 'recorded' : 'guess'; r.script = text; r.checkedAt = timestamp();
      fs.mkdirSync(CHECK_DIR, { recursive: true });
      fs.writeFileSync(path.join(CHECK_DIR, code + '.json'), JSON.stringify(r, null, 2) + '\n', 'utf8');
      return sendJSON(res, 200, r);
    }
    // 結果を読む：?codes=A,B
    if (pathname === '/api/reading-check' && method === 'GET') {
      const codes = String(new URL(req.url, 'http://x').searchParams.get('codes') || '').split(',').filter(c => /^[A-Za-z0-9_-]+$/.test(c));
      const results = {};
      for (const c of codes) { const r = readJsonFile(path.join(CHECK_DIR, c + '.json'), null); if (r) results[c] = r; }
      return sendJSON(res, 200, { ok: true, results, rerecord: readJsonFile(RERECORD_PATH, {}), fixes: readJsonFile(FIXES_PATH, []) });
    }
    // ソフィーに仕分けを頼む：{ theme, codes } → 依頼\YYYYMMDD_<テーマ>_検算.md（番号の表は reading_check\<名前>.json に控える）
    if (pathname === '/api/reading-check/request' && method === 'POST') {
      const b = await readBody(req);
      const theme = safeName(b.theme);
      const name = `${ymdNow()}_${theme}_検算`;
      const rows = []; const cards = [];
      for (const c of (b.codes || [])) {
        const r = readJsonFile(path.join(CHECK_DIR, String(c) + '.json'), null); if (!r) continue;
        cards.push({ code: c, title: (b.titles || {})[c] || '', r });
        for (const d of r.diffs) rows.push({ no: rows.length + 1, code: c, ...d });
      }
      if (!cards.length) return sendJSON(res, 400, { ok: false, error: '検算の結果がありません。先に「🔎 検算」を回してください' });
      fs.mkdirSync(CHECK_DIR, { recursive: true });
      fs.writeFileSync(path.join(CHECK_DIR, name + '.json'), JSON.stringify({ theme, rows }, null, 2) + '\n', 'utf8');
      const dir = path.join(readingBox(), '依頼'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name + '.md'), checkRequestMd(name, theme, cards, rows, getVpConfig().voicesDir), 'utf8');
      return sendJSON(res, 200, { ok: true, name, count: rows.length });
    }
    // ソフィーの仕分けの返事：GET ?theme= ／ 取り込み POST { theme }
    if (pathname === '/api/reading-check/reply' && method === 'GET') {
      const theme = safeName(new URL(req.url, 'http://x').searchParams.get('theme'));
      const f = findReply(theme + '_検算');
      if (!f) return sendJSON(res, 200, { ok: true, found: false });
      return sendJSON(res, 200, { ok: true, found: true, file: path.basename(f), ...parseCheckReply(fs.readFileSync(f, 'utf8'), checkRowsOf(f)) });
    }
    if (pathname === '/api/reading-check/reply/import' && method === 'POST') {
      const b = await readBody(req);
      const theme = safeName(b.theme);
      const f = findReply(theme + '_検算');
      if (!f) return sendJSON(res, 400, { ok: false, error: 'そのテーマの検算の返事がありません' });
      const { rows, bad } = parseCheckReply(fs.readFileSync(f, 'utf8'), checkRowsOf(f));
      const items = readJsonFile(READING_DICT_PATH, []);
      const as = rows.filter(r => r.kind === 'a');
      const { added, kept } = addSophieWords(items, as.map(r => ({ sur: r.sur, pron: r.pron, cards: [], why: r.why })), theme, false);
      fs.writeFileSync(READING_DICT_PATH, JSON.stringify(items, null, 2) + '\n', 'utf8');
      fs.mkdirSync(CHECK_DIR, { recursive: true });
      const rr = readJsonFile(RERECORD_PATH, {});
      for (const r of as) for (const c of r.cards) rr[c] = { since: timestamp(), why: `${r.sur}＝${r.pron}` };
      fs.writeFileSync(RERECORD_PATH, JSON.stringify(rr, null, 2) + '\n', 'utf8');
      const fixes = readJsonFile(FIXES_PATH, []);
      for (const r of rows.filter(r => r.kind === 'd')) fixes.push({ code: r.cards.join(';'), what: r.sur, why: r.why, from: path.basename(f), at: timestamp() });
      fs.writeFileSync(FIXES_PATH, JSON.stringify(fixes, null, 2) + '\n', 'utf8');
      moveToDone(f);
      const count = k => rows.filter(r => r.kind === k).length;
      return sendJSON(res, 200, { ok: true, added, kept, bad, items, counts: { a: count('a'), b: count('b'), c: count('c'), d: count('d') },
        rerecord: [...new Set(as.flatMap(r => r.cards))], fixes });
    }
    // 原稿の直しの知らせを片付ける：{ index }
    if (pathname === '/api/reading-check/fix-done' && method === 'POST') {
      const b = await readBody(req);
      const fixes = readJsonFile(FIXES_PATH, []); fixes.splice(Number(b.index), 1);
      fs.mkdirSync(CHECK_DIR, { recursive: true });
      fs.writeFileSync(FIXES_PATH, JSON.stringify(fixes, null, 2) + '\n', 'utf8');
      return sendJSON(res, 200, { ok: true, fixes });
    }
    if (pathname === '/api/reading-meta' && method === 'GET') return sendJSON(res, 200, { ok: true, meta: readJsonFile(READING_META_PATH, {}) });
    // 確定：読み原稿を保存し、どの本文で確定したかを覚える（{ id, text, bodyHash }）
    if (pathname === '/api/reading-confirm' && method === 'POST') {
      const b = await readBody(req);
      const id = String(b.id || '').trim(), text = String(b.text || '').trim();
      if (!id || !text) return sendJSON(res, 400, { ok: false, error: 'コードか読み原稿が空です' });
      const scripts = readJsonFile(READING_SCRIPTS_PATH, {}); scripts[id] = text;
      fs.writeFileSync(READING_SCRIPTS_PATH, JSON.stringify(scripts, null, 2), 'utf8');
      const meta = readJsonFile(READING_META_PATH, {}); meta[id] = { confirmedAt: timestamp(), bodyHash: String(b.bodyHash || '') };
      fs.writeFileSync(READING_META_PATH, JSON.stringify(meta, null, 2) + '\n', 'utf8');
      // このカードで使ったソフィー案の語を認める
      let items;
      if (Array.isArray(b.approve) && b.approve.length) {
        items = readJsonFile(READING_DICT_PATH, []);
        for (const s of b.approve) for (const it of items) if (it.sur === s && it.pending) delete it.pending;
        fs.writeFileSync(READING_DICT_PATH, JSON.stringify(items, null, 2) + '\n', 'utf8');
      }
      return sendJSON(res, 200, { ok: true, meta: meta[id], items });
    }
    return sendJSON(res, 404, { ok: false, error: 'not found' });
  } catch (e) { return sendJSON(res, 500, { ok: false, error: e.message }); }
}

// GET /api/access-stats — 本番サーバーの集計JSONをSSHで取得して返す
//   本番の logs/ は外部非公開なので、デプロイと同じ鍵でSSH経由で取りに行く。
//   設定は config.json の prodStats で上書き可。既定はデプロイ先と同じ。
const PROD = Object.assign({
  host: 'xs302342.xsrv.jp',
  user: 'xs302342',
  port: '10022',
  keyPath: path.join(os.homedir(), '.ssh', 'takeru_deploy'),
  remoteDir: '~/ms-forum.com/public_html/takeru/logs',
}, config.prodStats || {});

async function getAccessStats(req, res) {
  const SEP = '===TAKERU_SPLIT===';
  // 7ファイルを1回のSSHでまとめて取得（無ければ空として扱う）
  const remoteCmd =
    `cat ${PROD.remoteDir}/daily_summary.json 2>/dev/null; ` +
    `echo; echo ${SEP}; ` +
    `cat ${PROD.remoteDir}/card_summary.json 2>/dev/null; ` +
    `echo; echo ${SEP}; ` +
    `cat ${PROD.remoteDir}/card_daily.json 2>/dev/null; ` +
    `echo; echo ${SEP}; ` +
    `cat ${PROD.remoteDir}/news_summary.json 2>/dev/null; ` +
    `echo; echo ${SEP}; ` +
    `cat ${PROD.remoteDir}/link_summary.json 2>/dev/null; ` +
    `echo; echo ${SEP}; ` +
    `cat ${PROD.remoteDir}/study_summary.json 2>/dev/null; ` +
    `echo; echo ${SEP}; ` +
    `cat ${PROD.remoteDir}/src_summary.json 2>/dev/null; ` +
    // 末尾を true で閉じる。まだ生成されていないJSONがあると最後の cat が
    // 失敗し、ssh 全体が異常終了して既存の集計まで空で返ってしまうため。
    `true`;
  const args = [
    '-i', PROD.keyPath, '-p', String(PROD.port),
    '-o', 'StrictHostKeyChecking=no', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20',
    `${PROD.user}@${PROD.host}`, remoteCmd,
  ];
  try {
    const out = await spawnP('ssh', args, {});
    const [dailyRaw = '', cardRaw = '', cardDailyRaw = '', newsRaw = '', linkRaw = '', studyRaw = '', srcRaw = ''] = out.split(SEP);
    const parse = s => { s = s.trim(); if (!s) return {}; try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
    sendJSON(res, 200, { ok: true, daily: parse(dailyRaw), cards: parse(cardRaw), cardDaily: parse(cardDailyRaw),
                         news: parse(newsRaw), links: parse(linkRaw), studies: parse(studyRaw), srcs: parse(srcRaw) });
  } catch (e) {
    // SSH不通でも作業台自体は落とさない。理由を添えて空で返す。
    sendJSON(res, 200, { ok: false, error: e.message, daily: {}, cards: {}, cardDaily: {}, news: {}, links: {}, studies: {}, srcs: {} });
  }
}

// GET /api/hp-access — ホームページ（ms-forum.com）のアクセス記録をSSHで取得
//   書くのはホームページ担当の log.php。こちらは読むだけ（D:\ms-common\ホームページのアクセス記録の形.md）。
//   ~/hp-private/access-YYYY-MM.csv を全部つなげて返す。下書き（test-access-…）は読まない。
//   1行 = 「日付,種類(view|click),番号」。小さいので作業台の側で数える。
async function getHpAccess(req, res) {
  const remoteCmd = 'cat ~/hp-private/access-[0-9][0-9][0-9][0-9]-[0-9][0-9].csv 2>/dev/null; true';
  const args = [
    '-i', PROD.keyPath, '-p', String(PROD.port),
    '-o', 'StrictHostKeyChecking=no', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20',
    `${PROD.user}@${PROD.host}`, remoteCmd,
  ];
  try {
    const out = await spawnP('ssh', args, {});
    const rows = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^(\d{4}-\d{2}-\d{2}),(view|click),([a-z0-9_]*)$/.exec(line.trim());
      if (m) rows.push([m[1], m[2], m[3]]);
    }
    sendJSON(res, 200, { ok: true, rows });
  } catch (e) {
    sendJSON(res, 200, { ok: false, error: e.message, rows: [] });
  }
}

// GET /api/magazine/note?issue=YYYY-MM-DD — 会員システムの「号の冒頭に添える一言」をSSHで読む（2026-11-21 牧村さん）
//   書くのは会員システム（D:\ms-member の magazine_note_save）。こちらは読むだけ。形は { "配信日": "文", … }。
//   置き場の ~/member-private には名簿もあるので、このファイル1つだけを cat する。返すのはその号の文だけ。
async function getMagazineNote(req, res, q) {
  const issue = q.get('issue') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(issue)) return sendJSON(res, 400, { ok: false, error: '配信日の形が違います' });
  if (MAG_MOCK) return sendJSON(res, 200, { ok: true, issue, note: '📢 MSフォーラムからのお知らせ\n（見本）事務局で添えた一言です。\nhttps://ms-forum.com/', mock: true });
  const args = [
    '-i', PROD.keyPath, '-p', String(PROD.port),
    '-o', 'StrictHostKeyChecking=no', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20',
    `${PROD.user}@${PROD.host}`, 'cat ~/member-private/magazine_note.json 2>/dev/null; true',
  ];
  try {
    const out = (await spawnP('ssh', args, {})).trim();
    const all = out ? JSON.parse(out) : {};
    const note = all && typeof all[issue] === 'string' ? all[issue] : '';
    sendJSON(res, 200, { ok: true, issue, note });
  } catch (e) {
    sendJSON(res, 200, { ok: false, issue, note: '', error: e.message });
  }
}

// GET /api/members — 本番の会員メール一覧(logs/members.csv)をSSHで取得
//   1行 = 「日付, メール」。外部からは403で見えないのでSSHで取りに行く。
async function getMembers(req, res) {
  const remoteCmd = `cat ${PROD.remoteDir}/members.csv 2>/dev/null`;
  const args = [
    '-i', PROD.keyPath, '-p', String(PROD.port),
    '-o', 'StrictHostKeyChecking=no', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20',
    `${PROD.user}@${PROD.host}`, remoteCmd,
  ];
  try {
    const out = await spawnP('ssh', args, {});
    const members = out.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
      const i = line.indexOf(',');
      return {
        date: i >= 0 ? line.slice(0, i).trim() : '',
        email: (i >= 0 ? line.slice(i + 1) : line).trim(),
      };
    });
    sendJSON(res, 200, { ok: true, members });
  } catch (e) {
    sendJSON(res, 200, { ok: false, error: e.message, members: [] });
  }
}

// POST /api/publish — 開発版(GitHub)と本番(Xserver)へ反映する
//   tools/publish-content.sh（コミット→push→本番転送）を Git Bash で実行し、
//   出力をまとめて返す。長め（本番転送に数分）。
function findBash() {
  // Windowsでもフォワードスラッシュで存在確認・起動できる（バックスラッシュのescape事故を回避）
  const cands = [
    'C:/Program Files/Git/bin/bash.exe',
    'C:/Program Files (x86)/Git/bin/bash.exe',
    (process.env.LOCALAPPDATA || '').replace(/\\/g, '/') + '/Programs/Git/bin/bash.exe',
  ];
  for (const p of cands) { try { if (p && fs.existsSync(p)) return p; } catch (e) {} }
  return 'bash';
}
function postPublish(req, res) {
  // csvPath のあるフォルダ（staging/TAKERU）を足場に、リポジトリ root へ移って実行。
  // root の算出は bash 側の git rev-parse に任せる（確実）。
  const cwd = path.dirname(config.csvPath);
  const cmd = 'cd "$(git rev-parse --show-toplevel)" && bash tools/publish-content.sh';
  const p = spawn(findBash(), ['-c', cmd], { cwd, windowsHide: true });
  let log = '';
  p.stdout.on('data', d => { log += d; });
  p.stderr.on('data', d => { log += d; });
  p.on('close', code => sendJSON(res, 200, { ok: code === 0, log }));
  p.on('error', err => sendJSON(res, 200, { ok: false, log: 'Git Bash の起動に失敗しました: ' + err.message }));
}

// mp3list.json を voices ディレクトリから再生成
function updateMp3List(voicesDir) {
  try {
    const ids = fs.readdirSync(voicesDir)
      .filter(f => f.toLowerCase().endsWith('.mp3'))
      .map(f => path.basename(f, '.mp3'))
      .sort();
    fs.writeFileSync(path.join(voicesDir, 'mp3list.json'), JSON.stringify(ids) + '\n', 'utf8');
    console.log(`  [mp3list] ${ids.length}件更新`);
  } catch (e) {
    console.warn('[mp3list] 更新失敗:', e.message);
  }
}

// ---- 将来の拡張用スタブ ----
// POST /api/images/process — 画像加工（フェーズ2・別用途用に予約）
function postImageProcess(req, res) {
  sendJSON(res, 501, { ok: false, error: '未実装（フェーズ2で対応予定）' });
}

// ============================================================
// VOICE API — VOICEPEAK連携（フェーズ2）
// ============================================================

function getVpConfig() {
  const vpPath = config.voicepeakPath || 'C:\\Program Files\\VOICEPEAK\\voicepeak.exe';
  const vpDir  = path.dirname(vpPath);
  const voicesDir = config.voicesDir || path.join(path.dirname(config.csvPath), 'voices');
  const backupDir = path.join(path.dirname(voicesDir), 'voices_backup');
  const tempDir   = path.join(os.tmpdir(), 'takeru_voice_temp');
  [voicesDir, backupDir, tempDir].forEach(d => { try { fs.mkdirSync(d, { recursive: true }); } catch {} });
  return { vpPath, vpDir, voicesDir, backupDir, tempDir };
}

// 子プロセス実行（Promise）
function spawnP(cmd, args, opts, onProc) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { ...opts, windowsHide: true });
    if (onProc) onProc(p);
    let out = '', err = '';
    p.stdout && p.stdout.on('data', d => out += d);
    p.stderr && p.stderr.on('data', d => err += d);
    p.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`)));
    p.on('error', reject);
  });
}

// VOICEPEAK 呼び出し（クラッシュ時リトライ付き）
async function spawnVP(args, opts, retries = 3, cancelRef) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (cancelRef && cancelRef.cancelled) throw new Error('aborted');
    try {
      return await spawnP(args[0], args.slice(1), opts, proc => { if (cancelRef) cancelRef.proc = proc; });
    } catch (e) {
      if (e.message === 'aborted' || attempt === retries) throw e;
      console.warn(`  [VP retry ${attempt}/${retries}] ${e.message}`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// WAVs（複数可）→ MP3（ffmpeg で結合＋変換を一括処理）
// loudnorm で音量を一定基準(EBU R128)にそろえる。ナレーターや感情で声量が
// 変わっても、カードごとの仕上がり音量が揃う。
// サ行の角を和らげる処理（2026-11-21 牧村さんが聞き比べて「強さ0.50」に決定。Male 2 で合わせたので Male 2 だけ）
//   config.json の voiceTone（ffmpeg の -af の文字列）・voiceToneNarrators（声の名前の配列）で差し替えられる
const VOICE_TONE_DEFAULT = 'deesser=i=0.50:m=0.5:f=0.5:s=o,equalizer=f=6800:t=q:w=2:g=-7,equalizer=f=2500:t=q:w=1:g=2,highshelf=f=10000:g=2';
const VOICE_TONE_NARRATORS_DEFAULT = ['Japanese Male 2'];
function voiceToneFor(narrator) {
  const list = Array.isArray(config.voiceToneNarrators) ? config.voiceToneNarrators : VOICE_TONE_NARRATORS_DEFAULT;
  if (!narrator || !list.includes(narrator)) return '';
  return typeof config.voiceTone === 'string' ? config.voiceTone.trim() : VOICE_TONE_DEFAULT;
}
function wavsToMp3(wavFiles, mp3Path, tempDir, reqId, narrator) {
  const tone = voiceToneFor(narrator);
  const af = (tone ? tone + ',' : '') + 'loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.08';
  if (wavFiles.length === 1) {
    return spawnP('ffmpeg', ['-y', '-i', wavFiles[0], '-af', af, '-ar', '44100', '-ac', '1', '-b:a', '96k', mp3Path]);
  }
  // concat demuxer 用リストファイル
  const listFile = path.join(tempDir, `${reqId}_list.txt`);
  const lines = wavFiles.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "\\'")}'`).join('\n');
  fs.writeFileSync(listFile, lines, 'utf8');
  return spawnP('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-af', af, '-ar', '44100', '-ac', '1', '-b:a', '96k', mp3Path])
    .finally(() => { try { fs.unlinkSync(listFile); } catch {} });
}

// GET /api/voice/narrators
function getVoiceNarrators(req, res) {
  const { vpPath, vpDir } = getVpConfig();
  spawnP(vpPath, ['--list-narrator'], { cwd: vpDir })
    .then(out => {
      const narrators = out.trim().split(/\r?\n/).map(n => n.trim()).filter(Boolean);
      sendJSON(res, 200, { ok: true, narrators });
    })
    .catch(e => sendJSON(res, 200, { ok: false, error: e.message }));
}

// GET /api/voice/list — voicesDirにあるMP3のIDリストを返す
function getVoiceList(req, res) {
  const { voicesDir } = getVpConfig();
  try {
    const ids = fs.readdirSync(voicesDir)
      .filter(f => f.toLowerCase().endsWith('.mp3'))
      .map(f => path.basename(f, '.mp3'));
    sendJSON(res, 200, { ok: true, ids });
  } catch {
    sendJSON(res, 200, { ok: true, ids: [] });
  }
}

// GET /api/voice/status/:code
function getVoiceStatus(req, res, code) {
  const { voicesDir } = getVpConfig();
  sendJSON(res, 200, { exists: fs.existsSync(path.join(voicesDir, code + '.mp3')) });
}

// GET /api/voice/audio/:code
function getVoiceAudio(req, res, code) {
  const { voicesDir } = getVpConfig();
  const mp3 = path.join(voicesDir, code + '.mp3');
  if (!fs.existsSync(mp3)) { res.writeHead(404); return res.end('not found'); }
  const total = fs.statSync(mp3).size;
  const range = req.headers.range;
  if (range) {
    const [s, e] = range.replace(/bytes=/, '').split('-');
    const start = parseInt(s, 10);
    const end = e ? parseInt(e, 10) : total - 1;
    res.writeHead(206, {
      'Content-Type': 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1
    });
    fs.createReadStream(mp3, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': total,
      'Accept-Ranges': 'bytes'
    });
    fs.createReadStream(mp3).pipe(res);
  }
}

// POST /api/voice/generate
// 間マーカー【間】1つあたりの無音（秒）
const PAUSE_MARK = '【間】';
const PAUSE_SEC = 0.5;

// テキストを「読み上げ」と「無音」のセグメント列に分解する。
// 【間】の連続数ぶんだけ無音を積む（【間】2つで1.0秒）。マーカー自体は読ませない。
function buildSegments(text, limit) {
  const segs = [];
  let pending = 0;
  const flushSpeech = (t) => { for (const s of splitForVP(t, limit)) segs.push({ type: 'speech', text: s }); };
  // 【間】で区切りつつマーカーも残す
  for (const part of text.split(new RegExp(`(${PAUSE_MARK})`))) {
    if (part === PAUSE_MARK) { pending += PAUSE_SEC; continue; }
    if (!part.trim()) continue;
    if (pending > 0) { segs.push({ type: 'pause', sec: pending }); pending = 0; }
    flushSpeech(part);
  }
  if (pending > 0) segs.push({ type: 'pause', sec: pending });
  return segs;
}

// 指定秒数の無音WAV（結合できるよう標準フォーマットで作る）
function makeSilence(sec, outPath) {
  return spawnP('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
    '-t', String(sec), '-c:a', 'pcm_s16le', outPath]);
}
// VOICEPEAKのWAVを標準フォーマット(44100/mono/16bit)へ。無音WAVと結合できるようにするため。
function toStdWav(inPath, outPath) {
  return spawnP('ffmpeg', ['-y', '-i', inPath, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', outPath]);
}

// VOICEPEAK用にテキストを分割する。
//  0) 空行で段落に分け、段落の中で、つないで limit字に収まる文は1回に読ませる
//     （1文ずつだと、どの文も言い切りの下げ調子で終わり、強く聞こえる。2026-11-21 牧村さん）
//  1) まず「。」で文に分ける（句点は各文の末尾に残す）
//  2) limit字を超える文は「、」でさらに分割（読点は前側の末尾に残す）
//  3) それでも超える断片は、最後の保険として limit字ごとに機械的に切る
// これで句点のない長文（例：服務の宣誓 163字）でも上限内に収まる。
function splitForVP(text, limit) {
  const out = [];
  for (const para of String(text).split(/\r?\n\s*\r?\n/)) {
    let buf = '';
    for (const s of splitSentencesForVP(para, limit)) {
      if (buf && (buf + s).length > limit) { out.push(buf); buf = s; }
      else buf += s;
    }
    if (buf) out.push(buf);
  }
  return out;
}
function splitSentencesForVP(text, limit) {
  const out = [];
  const pushChunked = (s) => {
    // どうしても limit を超える場合だけ、字数で強制分割
    while (s.length > limit) { out.push(s.slice(0, limit)); s = s.slice(limit); }
    if (s) out.push(s);
  };
  for (let sentence of text.split('。')) {
    sentence = sentence.replace(/\s*\r?\n\s*/g, '').trim();   // 段落の中の改行はつなぐ（まとめたとき文の途中に改行を残さない）
    if (!sentence) continue;
    sentence += '。';
    if (sentence.length <= limit) { out.push(sentence); continue; }
    // 長すぎる文を「、」で分割。読点は前側に付けて自然な区切りにする
    let buf = '';
    for (const part of sentence.split('、')) {
      const piece = part + '、';
      if ((buf + piece).length > limit) {
        if (buf) pushChunked(buf);
        buf = piece;
      } else {
        buf += piece;
      }
    }
    if (buf) {
      // 末尾の余分な「、」は取り、元の「。」を保つ
      buf = buf.replace(/、$/, '');
      pushChunked(buf);
    }
  }
  return out;
}

// 比較サンプル：1つのパラメータを 中心-差分 / 中心 / 中心+差分 の3値で生成する。
// 他は固定。短いサンプル文なので分割不要。結果は temp に置いて配信する。
const COMPARE_DIR = path.join(os.tmpdir(), 'takeru_voice_compare');
try { fs.mkdirSync(COMPARE_DIR, { recursive: true }); } catch {}

function postVoiceCompare(req, res) {
  let chunks = [];
  const cancelRef = { cancelled: false, proc: null };
  req.socket.on('close', () => {
    if (!res.writableEnded) { cancelRef.cancelled = true; if (cancelRef.proc) { try { cancelRef.proc.kill('SIGTERM'); } catch {} } }
  });
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const wavs = [];
    try {
      const d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const text     = (d.text || '').trim();
      const narrator = (d.narrator || 'Japanese Female 1').trim();
      const param    = d.param;                    // 'speed'|'pitch'|'happy'|'fun'|'sad'|'angry'
      const center   = Number(d.center);
      const delta    = Number(d.delta);
      const base     = d.base || {};               // 固定する他パラメータ {speed,pitch,happy,fun,sad,angry}
      if (!text) return sendJSON(res, 400, { ok: false, error: 'サンプル文が空です' });
      if (!['speed','pitch','happy','fun','sad','angry'].includes(param))
        return sendJSON(res, 400, { ok: false, error: 'パラメータ指定が不正です' });

      // 各パラメータの下限・上限（UIのスライダーに合わせる）
      const range = { speed:[50,200], pitch:[0,100], happy:[0,100], fun:[0,100], sad:[0,100], angry:[0,100] }[param];
      const clamp = v => Math.max(range[0], Math.min(range[1], Math.round(v)));
      const values = [clamp(center - delta), clamp(center), clamp(center + delta)];

      const { vpPath, vpDir, tempDir } = getVpConfig();
      const reqId = `cmp_${Date.now().toString(36)}`;
      const outValues = [];

      for (let i = 0; i < values.length; i++) {
        if (cancelRef.cancelled) return;
        const v = values[i];
        // このサンプル用のパラメータを組み立て（paramだけ差し替え、他はbase）
        const p = { speed:100, pitch:50, happy:0, fun:0, sad:0, angry:0, ...base, [param]: v };
        const emParts = [];
        if (p.happy>0) emParts.push(`happy=${p.happy}`);
        if (p.fun>0)   emParts.push(`fun=${p.fun}`);
        if (p.sad>0)   emParts.push(`sad=${p.sad}`);
        if (p.angry>0) emParts.push(`angry=${p.angry}`);
        const emotion = emParts.join(',') || 'happy=0';
        const vpPitch = String(Math.round((Number(p.pitch) - 50) * 6));  // 0-100中央50 → -300〜300

        const txtFile = path.join(tempDir, `${reqId}_${i}.txt`);
        const wavFile = path.join(tempDir, `${reqId}_${i}.wav`);
        fs.writeFileSync(txtFile, text, 'utf8');
        await spawnVP([vpPath, '-t', txtFile, '-n', narrator, '-e', emotion,
          '--speed', String(p.speed), '--pitch', vpPitch, '-o', wavFile], { cwd: vpDir }, 3, cancelRef);
        wavs.push(wavFile);
        try { fs.unlinkSync(txtFile); } catch {}

        const mp3Path = path.join(COMPARE_DIR, `${i}.mp3`);
        await wavsToMp3([wavFile], mp3Path, tempDir, `${reqId}_${i}`, narrator);
        outValues.push(v);
      }
      sendJSON(res, 200, { ok: true, param, values: outValues });
    } catch (e) {
      sendJSON(res, 500, { ok: false, error: e.message });
    } finally {
      wavs.forEach(f => { try { fs.unlinkSync(f); } catch {} });
    }
  });
}

// 比較サンプルの音声を返す（0.mp3 / 1.mp3 / 2.mp3）
function getVoiceCompareAudio(req, res, idx) {
  const i = String(idx).replace(/\D/g, '');
  const p = path.join(COMPARE_DIR, `${i}.mp3`);
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function stripSourceLines(t) {
  return String(t).split(/\r?\n/).filter(l => !/^\s*[（(]\s*出典\s*[:：].*[)）]\s*$/.test(l)).join('\n').trim();
}
// 読みに置き換えたカタカナの後ろに残った「家・方・氏・勢」を読みに直す（2026-11-21 牧村さん）
//   「タケダ家は」を VOICEPEAK は「タケダいえは」と読むため。後ろが漢字（家臣・勢力・氏側など）のときは別の語なので触らない
const KANA_SUFFIX = { '家': 'ケ', '方': 'ガタ', '氏': 'シ', '勢': 'ゼイ' };
const KANA_SUFFIX_RE = /([ァ-ヴー]{2,})([家方氏勢])(?![一-龥々〆ヵヶ])/g;
function fixKanaSuffix(t) {
  let n = 0;
  const text = String(t).replace(KANA_SUFFIX_RE, (m, kana, k) => { n++; return kana + KANA_SUFFIX[k]; });
  return { text, count: n };
}
function postVoiceGenerate(req, res) {
  let chunks = [];
  const cancelRef = { cancelled: false, proc: null };
  req.socket.on('close', () => {
    if (!res.writableEnded) {
      cancelRef.cancelled = true;
      if (cancelRef.proc) { try { cancelRef.proc.kill('SIGTERM'); } catch {} }
      console.log('  [中止] クライアントが切断しました');
    }
  });
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    let chunkWavs = [];
    try {
      const d        = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const code     = (d.code     || '').trim();
      // 「（出典：…）」の行は読み上げない（画面には出す。搬入が本文の最後に足す行。2026-11-20 牧村さん）
      const fixed    = fixKanaSuffix(stripSourceLines(d.text || ''));
      const text     = fixed.text;
      const narrator = (d.narrator || 'Japanese Female 1').trim();
      const emotion  = (d.emotion  || 'happy=40,fun=30');
      const speed    = String(d.speed || 100);
      // スライダー 0-100(中央50) → VOICEPEAK -300〜300(中央0) に変換
      const pitch    = String(Math.round((Number(d.pitch ?? 50) - 50) * 6));

      if (!code || !text) return sendJSON(res, 400, { ok: false, error: 'code と text は必須です' });

      const { vpPath, vpDir, voicesDir, backupDir, tempDir } = getVpConfig();
      const mp3Path = path.join(voicesDir, code + '.mp3');

      // 既存MP3 → バックアップ
      if (fs.existsSync(mp3Path)) {
        fs.copyFileSync(mp3Path, path.join(backupDir, `${code}_${timestamp()}.mp3`));
        pruneBackups(backupDir, RE_STAMP_BACKUP);
      }

      // テキストを「読み上げ」「無音(【間】)」のセグメント列に。
      // 読み上げは「。」で分け、VOICEPEAKの上限(約140字)超えは「、」でさらに分割。
      const segments = buildSegments(text, 140);
      const speechCount = segments.filter(s => s.type === 'speech').length;
      if (!speechCount) return sendJSON(res, 400, { ok: false, error: 'テキストが空です' });

      // リクエストごとにユニークなプレフィックスを生成（同一カードの並行処理に備える）
      const reqId = `${code}_${Date.now().toString(36)}`;
      const pauseCount = segments.length - speechCount;
      console.log(`[voice] ${code}  まとめて${speechCount}回` + (pauseCount ? ` ＋間${pauseCount}個` : '') + ` narrator=${narrator}` + (voiceToneFor(narrator) ? '（サ行の処理あり）' : '') + (fixed.count ? `  カタカナ＋家などを読みに ${fixed.count}か所` : ''));

      let spoken = 0;
      for (let i = 0; i < segments.length; i++) {
        if (cancelRef.cancelled) return;
        const seg = segments[i];
        const stdWav = path.join(tempDir, `${reqId}_${i}_std.wav`);

        if (seg.type === 'pause') {
          await makeSilence(seg.sec, stdWav);            // 【間】→ 無音WAV
          chunkWavs.push(stdWav);
          continue;
        }
        // 読み上げ：VOICEPEAK → 標準フォーマットへ変換（無音WAVと結合できるように）
        const txtFile = path.join(tempDir, `${reqId}_${i}.txt`);
        const rawWav  = path.join(tempDir, `${reqId}_${i}.wav`);
        fs.writeFileSync(txtFile, seg.text, 'utf8');
        await spawnVP(
          [vpPath, '-t', txtFile, '-n', narrator, '-e', emotion, '--speed', speed, '--pitch', pitch, '-o', rawWav],
          { cwd: vpDir }, 3, cancelRef);
        await toStdWav(rawWav, stdWav);
        chunkWavs.push(stdWav);
        try { fs.unlinkSync(txtFile); } catch {}
        try { fs.unlinkSync(rawWav); } catch {}
        spoken++;
        console.log(`  [${spoken}/${speechCount}] 完了`);
        if (spoken < speechCount) await new Promise(r => setTimeout(r, 5000));  // VOICEPEAK連続実行の間隔
      }

      // WAV 結合 → MP3（loudnormで音量そろえ）
      await wavsToMp3(chunkWavs, mp3Path, tempDir, reqId, narrator);
      console.log(`  ✅ ${code}.mp3 完成`);
      updateMp3List(voicesDir);
      // 検算のため、実際に読ませた文を残す。録り直したカードは「録り直す」の印を外す
      try {
        const vt = readJsonFile(VOICE_TEXTS_PATH, {}); vt[code] = { text, at: timestamp() };
        fs.writeFileSync(VOICE_TEXTS_PATH, JSON.stringify(vt, null, 2) + '\n', 'utf8');
        const rr = readJsonFile(RERECORD_PATH, null);
        if (rr && rr[code]) { delete rr[code]; fs.writeFileSync(RERECORD_PATH, JSON.stringify(rr, null, 2) + '\n', 'utf8'); }
      } catch (e) { console.warn('  [voice_texts] ' + e.message); }
      sendJSON(res, 200, { ok: true, message: `${code}.mp3 を生成しました` });

    } catch (e) {
      console.error('  ❌', e.message);
      sendJSON(res, 500, { ok: false, error: e.message });
    } finally {
      chunkWavs.forEach(f => { try { fs.unlinkSync(f); } catch {} });
    }
  });
}

// ============================================================
// 静的ファイル配信
// ============================================================
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const full = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const mime = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
}

// ============================================================
// ルーティング
// ============================================================
// 作業台はこのパソコンの中だけで使う（2026-12-30 点検）。
//   ・待ち受けは 127.0.0.1 だけ（下の listen）。
//   ・宛先（Host）がこのパソコンの名前でない頼み、よその Web ページ（Origin）からの頼みは断る
//     （見ているページから作業台へ命令を送り込まれる手口と、名前のすり替えを防ぐ）。
const OK_HOSTS = ['localhost:' + PORT, '127.0.0.1:' + PORT];
function fromHere(req) {
  if (!OK_HOSTS.includes(String(req.headers.host || '').toLowerCase())) return false;
  const o = req.headers.origin;
  if (o && o !== 'null' && !OK_HOSTS.some(h => o.toLowerCase() === 'http://' + h)) return false;
  if (o === 'null' && req.method !== 'GET') return false;
  return true;
}
const server = http.createServer((req, res) => {
  if (!fromHere(req)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('forbidden'); return; }
  const parsed = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(parsed.pathname);
  const method = req.method;

  // API
  if (pathname === '/api/csv' && method === 'GET')  return getCsv(req, res);
  if (pathname === '/api/csv' && method === 'POST') return postCsv(req, res);
  if (pathname === '/api/images' && method === 'GET') return getImages(req, res);
  if (pathname === '/api/images/save' && method === 'POST') return postImageSave(req, res);
  if (pathname.startsWith('/api/images/') && method === 'GET')
    return getImageFile(req, res, pathname.slice('/api/images/'.length));
  if (pathname === '/api/images/process' && method === 'POST') return postImageProcess(req, res);
  if (pathname === '/api/voice/narrators' && method === 'GET') return getVoiceNarrators(req, res);
  if (pathname === '/api/voice/list' && method === 'GET') return getVoiceList(req, res);
  if (pathname.startsWith('/api/voice/status/') && method === 'GET')
    return getVoiceStatus(req, res, pathname.slice('/api/voice/status/'.length));
  if (pathname.startsWith('/api/voice/audio/') && method === 'GET')
    return getVoiceAudio(req, res, pathname.slice('/api/voice/audio/'.length));
  if (pathname === '/api/voice/generate' && method === 'POST') return postVoiceGenerate(req, res);
  if (pathname === '/api/voice/compare' && method === 'POST') return postVoiceCompare(req, res);
  if (pathname.startsWith('/api/voice/compare-audio/') && method === 'GET')
    return getVoiceCompareAudio(req, res, pathname.slice('/api/voice/compare-audio/'.length));
  if (pathname === '/api/prompts' && method === 'GET')  return getPrompts(req, res);
  if (pathname === '/api/prompts' && method === 'POST') return postPrompts(req, res);
  if (pathname === '/api/voice-settings' && method === 'GET')  return getVoiceSettings(req, res);
  if (pathname === '/api/voice-settings' && method === 'POST') return postVoiceSettings(req, res);
  if (pathname === '/api/reading-scripts' && method === 'GET')  return getReadingScripts(req, res);
  if (pathname === '/api/reading-scripts' && method === 'POST') return postReadingScript(req, res);
  if (pathname.startsWith('/api/reading-dict') || pathname.startsWith('/api/reading-reply') || pathname.startsWith('/api/reading-check') || pathname === '/api/reading-request' || pathname === '/api/reading-meta' || pathname === '/api/reading-confirm') return handleReading(pathname, method, req, res);
  if (pathname === '/api/access-stats' && method === 'GET') return getAccessStats(req, res);
  if (pathname === '/api/members' && method === 'GET') return getMembers(req, res);
  if (pathname === '/api/hp-access' && method === 'GET') return getHpAccess(req, res);
  if (pathname === '/api/drafts' && method === 'GET') return getDrafts(req, res);
  if (pathname === '/api/draft'  && method === 'GET') return getDraft(req, res, parsed.searchParams.get('name'));
  if (pathname === '/api/draft'  && method === 'POST') return postDraft(req, res);
  if (pathname === '/api/news' && method === 'GET') return getNews(req, res);
  if (pathname === '/api/news' && method === 'POST') return postNews(req, res);
  if (pathname === '/api/news/digest' && method === 'GET') return getNewsDigest(req, res);
  if (pathname === '/api/study-links' && method === 'GET') return getStudyLinks(req, res);
  if (pathname === '/api/study-qr' && method === 'POST') return postStudyQr(req, res);
  if (pathname === '/api/study-qr-image' && method === 'GET') return getStudyQrImage(req, res, parsed.searchParams);
  if (pathname === '/api/open-qr-dir' && method === 'POST') return postOpenQrDir(req, res);
  // 作業台を終わらせる（黒い窓ごと）。画面の「⏻ 終了」から
  if (pathname === '/api/quit' && method === 'POST') { sendJSON(res, 200, { ok: true }); setTimeout(() => process.exit(0), 300); return; }
  if (pathname === '/api/card-link' && method === 'GET') return getCardLink(req, res, parsed.searchParams);
  if (pathname === '/api/magazine' && method === 'GET') return getMagazine(req, res, parsed.searchParams);
  if (pathname === '/api/magazine/list' && method === 'GET') return getMagazineList(req, res);
  if (pathname === '/api/magazine/dashboard' && method === 'GET') return getMagazineDashboard(req, res, parsed.searchParams);
  if (pathname === '/api/magazine/deliveries' && method === 'GET') return getMagazineDeliveries(req, res, parsed.searchParams);
  if (pathname === '/api/magazine/inputs' && method === 'GET') return getMagazineInputs(req, res, parsed.searchParams);
  if (pathname === '/api/magazine/note' && method === 'GET') return getMagazineNote(req, res, parsed.searchParams);
  if (pathname === '/api/magazine/save' && method === 'POST') return postMagazineSave(req, res);
  if (pathname === '/api/magazine/image' && method === 'GET') return getMagazineImage(req, res, parsed.searchParams);
  if (pathname === '/api/x/status' && method === 'GET') return getXStatus(req, res);
  if (pathname === '/api/x/list' && method === 'GET') return getXList(req, res, parsed.searchParams);
  if (pathname === '/api/x/save' && method === 'POST') return postXSave(req, res);
  if (pathname === '/api/x/image' && method === 'POST') return postXImage(req, res);
  if (pathname === '/api/links' && method === 'GET') return getLinks(req, res);
  if (pathname === '/api/sw-version' && method === 'GET') return getSwVersion(req, res);
  if (pathname === '/api/sw-version' && method === 'POST') return bumpSwVersion(req, res);
  if (pathname === '/api/publish' && method === 'POST') return postPublish(req, res);

  // 🧭 制作デスク（editor/desk.js）
  if (pathname.startsWith('/api/desk/')) { DESK.handle(pathname, method, req, res, parsed.searchParams); return; }
  // 📥 搬入（editor/intake.js）
  if (pathname.startsWith('/api/intake/')) { INTAKE.handle(pathname, method, req, res, parsed.searchParams); return; }
  // 📖 使い方（editor/manual/*.md）
  if (pathname.startsWith('/api/manual/') && method === 'GET') return getManual(res, pathname.slice('/api/manual/'.length), parsed.searchParams);
  // 📌 住所録（editor/book.js）
  if (pathname.startsWith('/api/book')) { BOOK.handle(pathname, method, req, res); return; }

  // 静的
  if (method === 'GET') return serveStatic(req, res, pathname);

  res.writeHead(405);
  res.end('method not allowed');
});

const URL_LOCAL = 'http://localhost:' + PORT;

function openAppBrowser(url) {
  if (process.env.EDITOR_NO_BROWSER === "1") return;   // 試験用に立てるとき（窓を開かない）
  if (process.platform === 'win32') {
    const chromeCandidates = [
      process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
    const chromePath = chromeCandidates.find(p => { try { return fs.existsSync(p); } catch { return false; } });
    if (chromePath) {
      spawn(chromePath, [`--app=${url}`, '--window-size=1600,1000'], { detached: true, stdio: 'ignore' }).unref();
      console.log('  Chromeアプリモードで起動しました');
      return;
    }
    console.log('  Chrome未検出 → 通常ブラウザで開きます');
    exec('start "" "' + url + '"');
  } else if (process.platform === 'darwin') {
    exec(`open -a "Google Chrome" --args --app="${url}" --window-size=1600,1000 2>/dev/null || open "${url}"`);
  } else {
    exec(`google-chrome --app="${url}" --window-size=1600,1000 2>/dev/null || xdg-open "${url}"`);
  }
}

server.listen(PORT, '127.0.0.1', () => {
  console.log('==================================================');
  console.log('  TAKERU 作業台 が起動しました');
  console.log('  ' + URL_LOCAL + '  （ブラウザを自動で開きます）');
  console.log('  CSV : ' + config.csvPath);
  console.log('  画像: ' + config.imagesDir);
  console.log('  終了するにはこの黒い窓を閉じてください');
  console.log('==================================================');
  // サーバー起動完了後にChromeアプリモードで開く
  openAppBrowser(URL_LOCAL);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('\nポート ' + PORT + ' は既に使用中です。');
    console.error('すでに作業台が起動している可能性があります。');
    console.error('ブラウザで ' + URL_LOCAL + ' を開いてください。\n');
  } else {
    console.error('サーバーエラー:', e.message);
  }
});
