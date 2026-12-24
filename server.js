import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const MAX_AUDIO = 15 * 1024 * 1024;
const SESSION_MS = 8 * 60 * 60 * 1000;
// نوع الملف يُحدَّد من امتداده، لا مما يرسله المتصفح
const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.webm': 'audio/webm',
  '.amr': 'audio/amr', '.flac': 'audio/flac',
};
const PAGE = new URL('./public/index.html', import.meta.url);

const fail = (status, message) => Object.assign(new Error(message), { status });
const code = id => 'Q-' + String(id).padStart(5, '0');
const sha = s => createHash('sha256').update(s).digest();
const clean = v => (typeof v === 'string' ? v : '')
  .replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x660)
  .replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x6f0)
  .trim();

// مدة ملف WAV الذي يكتبه مسجّل الصفحة؛ null لغيره من الملفات
function wavSeconds(file) {
  if (path.extname(file) !== '.wav') return null;
  let fd;
  try {
    fd = fs.openSync(file);
    const h = Buffer.alloc(44);
    fs.readSync(fd, h, 0, 44, 0);
    const rate = h.readUInt32LE(28);
    return h.toString('latin1', 36, 40) === 'data' && rate ? h.readUInt32LE(40) / rate : null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size <= limit) chunks.push(c); // نُكمل القراءة دون تخزين كي يصل رد الخطأ للمتصفح
    else if (size > limit * 4) { req.destroy(); throw fail(413, ''); }
  }
  if (size > limit) throw fail(413, 'حجم المقطع أكبر من 15 ميجابايت.');
  return Buffer.concat(chunks);
}

function validate(form) {
  const f = Object.fromEntries(['name', 'nationalId', 'school', 'phone'].map(k => [k, clean(form.get(k))]));
  f.phone = f.phone.replace(/[\s-]/g, '');
  const audio = form.get('audio');
  if (Object.values(f).some(v => !v) || !(audio instanceof File) || !audio.size)
    throw fail(400, 'أكمل الحقول الأربعة وأرفق المقطع الصوتي.');
  if (f.name.length > 100 || f.school.length > 100) throw fail(400, 'الاسم أو اسم المدرسة طويل جدًا.');
  if (!/^\d{10}$/.test(f.nationalId)) throw fail(400, 'رقم الهوية يجب أن يكون 10 أرقام.');
  if (!/^\+?\d{9,15}$/.test(f.phone)) throw fail(400, 'رقم الجوال غير صحيح.');
  if (audio.size > MAX_AUDIO) throw fail(413, 'حجم المقطع أكبر من 15 ميجابايت.');
  const ext = path.extname(audio.name).toLowerCase();
  if (!Object.hasOwn(AUDIO_TYPES, ext)) throw fail(400, 'صيغة الملف غير مدعومة. أرفق مقطعًا صوتيًا.');
  return { ...f, audio, ext };
}

export function createApp({ dataDir, adminPassword, secureCookie = false }) {
  if (!adminPassword || adminPassword.length < 12)
    throw new Error('ADMIN_PASSWORD مطلوبة، ولا تقل عن 12 حرفًا.');
  const audioDir = path.join(dataDir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'competition.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS registrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    national_id TEXT NOT NULL UNIQUE,
    school TEXT NOT NULL,
    phone TEXT NOT NULL,
    audio_file TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`);
  // قواعد أُنشئت قبل إضافة التقييم
  const columns = db.prepare('PRAGMA table_info(registrations)').all().map(c => c.name);
  if (!columns.includes('score')) db.exec('ALTER TABLE registrations ADD COLUMN score INTEGER');
  if (!columns.includes('notes')) db.exec("ALTER TABLE registrations ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
  const byNationalId = db.prepare('SELECT 1 FROM registrations WHERE national_id = ?');
  const insert = db.prepare(`INSERT INTO registrations (name, national_id, school, phone, audio_file)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (national_id) DO NOTHING`);
  const list = db.prepare(`SELECT id, name, national_id AS nationalId, school, phone, status, score, notes, created_at AS createdAt, audio_file AS file
    FROM registrations WHERE instr(name, ?) OR instr(national_id, ?) ORDER BY id DESC`);
  const audioOf = db.prepare('SELECT audio_file FROM registrations WHERE id = ?');
  const saveReview = db.prepare("UPDATE registrations SET score = ?, notes = ?, status = 'reviewed' WHERE id = ?");
  const sessions = new Map();

  const token = req => /(?:^|;\s*)session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
  const requireAdmin = req => {
    if (!(sessions.get(token(req)) > Date.now())) throw fail(401, 'سجّل دخول اللجنة أولًا.');
  };
  const cookie = (value, age) =>
    `session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${secureCookie ? '; Secure' : ''}`;
  const json = (res, status, body, headers = {}) =>
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(body));

  async function register(req, res) {
    const body = await readBody(req, MAX_AUDIO + 64 * 1024);
    let form;
    try {
      form = await new Response(body, { headers: { 'Content-Type': req.headers['content-type'] ?? '' } }).formData();
    } catch { throw fail(400, 'تعذّرت قراءة النموذج.'); }
    const r = validate(form);
    const duplicate = () => fail(409, 'رقم الهوية مسجّل مسبقًا.');
    if (byNationalId.get(r.nationalId)) throw duplicate();
    const file = randomUUID() + r.ext;
    const full = path.join(audioDir, file);
    let saved = false;
    try {
      await fs.promises.writeFile(full, Buffer.from(await r.audio.arrayBuffer()), { mode: 0o600 });
      const out = insert.run(r.name, r.nationalId, r.school, r.phone, file);
      if (!out.changes) throw duplicate();
      saved = true;
      json(res, 201, { code: code(out.lastInsertRowid) });
    } finally {
      if (!saved) await fs.promises.rm(full, { force: true });
    }
  }

  async function login(req, res) {
    let password;
    try { password = JSON.parse(await readBody(req, 4096)).password; } catch { throw fail(400, 'طلب غير صحيح.'); }
    if (typeof password !== 'string' || !timingSafeEqual(sha(password), sha(adminPassword))) {
      await new Promise(r => setTimeout(r, 500));
      throw fail(401, 'كلمة المرور غير صحيحة.');
    }
    for (const [k, exp] of sessions) if (exp <= Date.now()) sessions.delete(k);
    const t = randomBytes(32).toString('base64url');
    sessions.set(t, Date.now() + SESSION_MS);
    json(res, 200, { ok: true }, { 'Set-Cookie': cookie(t, SESSION_MS / 1000) });
  }

  async function review(req, res, id) {
    let body;
    try { body = JSON.parse(await readBody(req, 16 * 1024)); } catch { throw fail(400, 'طلب غير صحيح.'); }
    const score = clean(String(body?.score ?? ''));
    const notes = typeof body?.notes === 'string' ? body.notes.trim() : '';
    if (!/^\d{1,3}$/.test(score) || +score > 100) throw fail(400, 'الدرجة يجب أن تكون عددًا صحيحًا من 0 إلى 100.');
    if (notes.length > 1000) throw fail(400, 'الملاحظات أطول من 1000 حرف.');
    if (!saveReview.run(+score, notes, id).changes) throw fail(404, 'التسجيل غير موجود.');
    json(res, 200, { score: +score, notes });
  }

  // دعم Range ضروري لتشغيل الصوت على آيفون
  function sendAudio(req, res, id) {
    const file = audioOf.get(id)?.audio_file;
    const full = file && path.join(audioDir, file);
    if (!full || !fs.existsSync(full)) throw fail(404, 'المقطع غير موجود.');
    const size = fs.statSync(full).size;
    const headers = { 'Content-Type': AUDIO_TYPES[path.extname(file)], 'Accept-Ranges': 'bytes' };
    let start = 0, end = size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], end); }
      else start = Math.max(0, size - +m[2]);
      if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
    fs.createReadStream(full, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const audio = /^\/api\/registrations\/(\d{1,15})\/audio$/.exec(url.pathname);
    if (req.method === 'GET' && audio) { requireAdmin(req); return sendAudio(req, res, +audio[1]); }
    const reviewed = /^\/api\/registrations\/(\d{1,15})\/review$/.exec(url.pathname);
    if (req.method === 'POST' && reviewed) { requireAdmin(req); return review(req, res, +reviewed[1]); }
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /':
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(fs.readFileSync(PAGE));
      case 'POST /api/registrations': return register(req, res);
      case 'POST /api/login': return login(req, res);
      case 'POST /api/logout':
        sessions.delete(token(req));
        return json(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
      case 'GET /api/registrations': {
        requireAdmin(req);
        const q = clean(url.searchParams.get('q'));
        return json(res, 200, list.all(q, q).map(({ file, ...r }) =>
          ({ ...r, code: code(r.id), seconds: wavSeconds(path.join(audioDir, file)) })));
      }
      default: throw fail(404, 'غير موجود.');
    }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    try { await route(req, res); } catch (e) {
      if (!e.status) console.error(e);
      if (res.headersSent) return res.destroy();
      json(res, e.status ?? 500, { error: e.status ? e.message : 'حدث خطأ في الخادم. حاول مرة أخرى.' });
    }
  });
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  createApp({
    dataDir: process.env.DATA_DIR ?? 'data',
    adminPassword: process.env.ADMIN_PASSWORD,
    secureCookie: process.env.NODE_ENV === 'production',
  }).listen(port, () => console.log(`http://localhost:${port}`));
}
