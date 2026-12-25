const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { analyze, readWav } = require('./analyze');
const xlsx = require('./xlsx');

const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const AUDIO = path.join(DATA, 'audio');
fs.mkdirSync(AUDIO, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'tilawa.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS subs(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
 created_at TEXT NOT NULL, file TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'processing', ai TEXT,
 final TEXT, final_score INTEGER, note TEXT DEFAULT '')`);
const one = (s, ...a) => db.prepare(s).get(...a);
const run = (s, ...a) => db.prepare(s).run(...a);

const PASS = process.env.TEACHER_PASSWORD || crypto.randomBytes(9).toString('base64url');
if (!process.env.TEACHER_PASSWORD) console.log('كلمة مرور المعلم لهذه الجلسة: ' + PASS);
const AUTO = process.env.AUTO_DECIDE === '1';
const sessions = new Map(), hits = new Map();
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
function limited(key, max) {
  const t = Date.now(), list = (hits.get(key) || []).filter(x => t - x < 900000);
  list.push(t); hits.set(key, list);
  return list.length > max;
}

// طابور التحليل: تلاوتان في وقت واحد
let running = 0; const queue = [];
function enqueue(id) { queue.push(id); pump(); }
async function pump() {
  if (running >= 2 || !queue.length) return;
  running++;
  const id = queue.shift();
  try {
    const s = one('SELECT * FROM subs WHERE id=?', id);
    if (s) {
      const ai = await analyze(fs.readFileSync(path.join(AUDIO, s.file)));
      run(`UPDATE subs SET state='done', ai=? WHERE id=?`, JSON.stringify(ai), id);
    }
  } catch (e) {
    console.error(e);
    run(`UPDATE subs SET state='done', ai=? WHERE id=?`, JSON.stringify({ verdict: 'review', score: null, reason: 'خطأ أثناء التحليل' }), id);
  }
  running--; pump();
}
for (const r of db.prepare(`SELECT id FROM subs WHERE state='processing'`).all()) enqueue(r.id);

function view(r) {
  const ai = r.ai ? JSON.parse(r.ai) : null;
  // بدون AUTO_DECIDE يبقى القرار للمعلم، ورأي الذكاء الاصطناعي توصية
  const status = r.final || (r.state === 'processing' ? 'processing' : AUTO ? ai.verdict : 'review');
  return { id: r.id, name: r.name, created_at: r.created_at, ai, status, score: r.final ? r.final_score : (AUTO ? ai?.score ?? null : null), note: r.note, manual: !!r.final };
}
const all = () => db.prepare('SELECT * FROM subs ORDER BY id DESC').all().map(view);
const LABEL = { processing: 'قيد التحليل', accepted: 'مقبول', rejected: 'مستبعد', review: 'يحتاج مراجعة المعلم' };

function body(req, max) {
  return new Promise((ok, fail) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > max) { fail(Object.assign(new Error('الملف كبير'), { code: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', fail);
  });
}
const FILES = { '/': 'index.html', '/teacher': 'teacher.html', '/student.js': 'student.js', '/teacher.js': 'teacher.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer(async (req, res) => {
  const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  const err = (code, m) => send(code, { error: m });
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; media-src 'self' blob:");
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname, ip = req.socket.remoteAddress;
    if (req.method === 'GET' && FILES[p]) {
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(FILES[p])] + '; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', FILES[p])));
    }
    if (req.method === 'POST' && p === '/api/submit') {
      const name = (url.searchParams.get('name') || '').trim().slice(0, 80);
      const key = url.searchParams.get('key') || '';
      if (!name || !/^[\w-]{16,64}$/.test(key)) return err(400, 'اكتب اسم الطالب');
      if (url.searchParams.get('consent') !== '1') return err(400, 'يلزم الموافقة على حفظ التسجيل');
      if (req.headers['content-type'] !== 'audio/wav') return err(415, 'صيغة غير مدعومة');
      const old = one('SELECT id FROM subs WHERE key=?', key);
      if (old) return send(200, { id: old.id });
      // عدة طلاب قد يشتركون في نفس شبكة المدرسة، لذلك الحد واسع
      if (limited('s' + ip, 200)) return err(429, 'محاولات كثيرة، حاول بعد قليل');
      const audio = await body(req, 6_000_000);
      if (!readWav(audio)) return err(400, 'الملف الصوتي غير صالح');
      const file = crypto.randomUUID() + '.wav';
      fs.writeFileSync(path.join(AUDIO, file), audio);
      const r = run('INSERT INTO subs(key,name,created_at,file) VALUES(?,?,?,?)', key, name, new Date().toISOString(), file);
      enqueue(Number(r.lastInsertRowid));
      return send(200, { id: Number(r.lastInsertRowid) });
    }
    const jsonPost = req.method === 'POST' && (req.headers['content-type'] || '').startsWith('application/json');
    const data = jsonPost ? JSON.parse((await body(req, 10000)).toString() || '{}') : {};
    if (jsonPost && p === '/api/login') {
      if (limited('l' + ip, 10)) return err(429, 'محاولات كثيرة، انتظر ربع ساعة');
      if (!same(String(data.password || ''), PASS)) return err(401, 'كلمة المرور غير صحيحة');
      const token = crypto.randomBytes(24).toString('base64url');
      sessions.set(token, Date.now() + 8 * 3600000);
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `t=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure}`);
      return send(200, {});
    }
    const token = /(?:^|;\s*)t=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
    if (!(sessions.get(token) > Date.now())) return err(401, 'سجل الدخول');
    if (jsonPost && p === '/api/logout') { sessions.delete(token); return send(200, {}); }
    if (req.method === 'GET' && p === '/api/subs') return send(200, { subs: all(), ai: !!process.env.NABR_API_KEY, auto: AUTO });
    if (req.method === 'GET' && p === '/api/export.xlsx') {
      const rows = [['الرقم', 'اسم الطالب', 'التاريخ', 'توصية الذكاء الاصطناعي', 'درجة الذكاء الاصطناعي', 'النتيجة', 'الدرجة المعتمدة', 'ملاحظة المعلم'],
        ...all().reverse().map(s => [s.id, s.name, new Date(s.created_at).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh' }),
          s.ai ? `${LABEL[s.ai.verdict]}: ${s.ai.reason}` : '', s.ai?.score ?? '', LABEL[s.status], s.score ?? '', s.note])];
      res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="results.xlsx"' });
      return res.end(xlsx(rows));
    }
    const m = /^\/api\/subs\/(\d+)\/(audio|decide|retry)$/.exec(p);
    const s = m && one('SELECT * FROM subs WHERE id=?', Number(m[1]));
    if (!s) return err(404, 'غير موجود');
    if (req.method === 'GET' && m[2] === 'audio') {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });
      return fs.createReadStream(path.join(AUDIO, s.file)).pipe(res);
    }
    if (jsonPost && m[2] === 'decide') {
      const score = data.score === '' || data.score == null ? null : Number(data.score);
      if (!['accepted', 'rejected', 'review'].includes(data.status)) return err(400, 'اختر النتيجة');
      if (score !== null && !(Number.isInteger(score) && score >= 0 && score <= 100)) return err(400, 'الدرجة من 0 إلى 100');
      run('UPDATE subs SET final=?, final_score=?, note=? WHERE id=?', data.status, score, String(data.note || '').slice(0, 500), s.id);
      return send(200, {});
    }
    if (jsonPost && m[2] === 'retry') {
      if (s.state === 'processing') return err(409, 'قيد التحليل');
      run(`UPDATE subs SET state='processing', ai=NULL WHERE id=?`, s.id);
      enqueue(s.id);
      return send(200, {});
    }
    return err(404, 'غير موجود');
  } catch (e) {
    if (!e.code) console.error(e);
    if (!res.headersSent) err(e.code === 413 ? 413 : 500, e.code === 413 ? e.message : 'حدث خطأ');
  }
});
server.listen(process.env.PORT || 3000, () => console.log('يعمل على المنفذ ' + server.address().port));
