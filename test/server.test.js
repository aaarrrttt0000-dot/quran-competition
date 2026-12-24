import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server.js';

const adminPassword = 'test-password-123';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quran-'));
let server, base, cookie;

async function start() {
  server = createApp({ dataDir, adminPassword });
  await new Promise(r => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
}
const stop = () => new Promise(r => { server.close(r); server.closeAllConnections(); });
const register = (over = {}, file = 'tilawa.m4a', bytes = '0123456789') => {
  const f = new FormData();
  const v = { name: 'طالب تجريبي', nationalId: '1000000001', school: 'مدرسة', phone: '0500000000', ...over };
  for (const k in v) f.set(k, v[k]);
  if (file) f.set('audio', new Blob([bytes]), file);
  return fetch(base + '/api/registrations', { method: 'POST', body: f });
};
const login = password => fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ password }) });
const get = (p, headers = {}) => fetch(base + p, { headers: { cookie, ...headers } });

before(start);
after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true }); });

test('يرفض كلمة مرور لجنة قصيرة أو مفقودة', () => {
  assert.throws(() => createApp({ dataDir }));
  assert.throws(() => createApp({ dataDir, adminPassword: 'short' }));
});
test('التسجيل ومنع التكرار حتى بالأرقام العربية', async () => {
  const r = await register();
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { code: 'Q-00001' });
  assert.equal((await register({ nationalId: '١٠٠٠٠٠٠٠٠١' })).status, 409);
});
test('التسجيل المتزامن بالهوية نفسها يُقبل مرة واحدة دون ملفات يتيمة', async () => {
  const rs = await Promise.all([1, 2, 3, 4].map(() => register({ nationalId: '1000000002' })));
  assert.deepEqual(rs.map(r => r.status).sort(), [201, 409, 409, 409]);
  assert.equal(fs.readdirSync(path.join(dataDir, 'audio')).length, 2);
});
test('يرفض المدخلات غير الصحيحة', async () => {
  assert.equal((await register({ name: ' ' })).status, 400);
  assert.equal((await register({ nationalId: '123' })).status, 400);
  assert.equal((await register({ nationalId: '1000000009', phone: 'abc' })).status, 400);
  assert.equal((await register({ nationalId: '1000000009' }, null)).status, 400);
  assert.equal((await register({ nationalId: '1000000009' }, 'x.html')).status, 400);
  assert.equal((await register({ nationalId: '1000000009' }, 'x.mp3', new Uint8Array(16 * 1024 * 1024))).status, 413);
});
test('بيانات الطلاب محجوبة دون دخول', async () => {
  assert.equal((await fetch(base + '/api/registrations')).status, 401);
  assert.equal((await fetch(base + '/api/registrations/1/audio')).status, 401);
  assert.equal((await login('wrong')).status, 401);
});
test('اللجنة تبحث وتستمع، والبيانات تبقى بعد إعادة التشغيل', async () => {
  await stop(); await start();
  const r = await login(adminPassword);
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await get('/api/registrations')).json()).length, 2);
  const found = await (await get('/api/registrations?q=' + encodeURIComponent('٠٠١'))).json();
  assert.deepEqual(found.map(x => x.code), ['Q-00001']);
  assert.equal(await (await get('/api/registrations/1/audio')).text(), '0123456789');
  const part = await get('/api/registrations/1/audio', { range: 'bytes=2-4' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await part.text(), '234');
  assert.equal((await get('/api/registrations/1/audio', { range: 'bytes=50-' })).status, 416);
  await fetch(base + '/api/logout', { method: 'POST', headers: { cookie } });
  assert.equal((await get('/api/registrations')).status, 401);
});
test('مدة تسجيل WAV تظهر للجنة', async () => {
  const h = Buffer.alloc(44 + 96000);
  h.write('RIFF'); h.write('WAVEfmt ', 8); h.writeUInt32LE(48000, 28); h.write('data', 36); h.writeUInt32LE(96000, 40);
  assert.equal((await register({ nationalId: '1000000003' }, 'recording.wav', h)).status, 201);
  cookie = (await login(adminPassword)).headers.get('set-cookie').split(';')[0];
  const rows = await (await get('/api/registrations')).json();
  assert.equal(rows[0].seconds, 2);
  assert.equal(rows[1].seconds, null);
  assert.equal('file' in rows[0], false);
});
test('اللجنة وحدها تقيّم، والتقييم يبقى بعد إعادة التشغيل', async () => {
  const review = (id, body, headers = { cookie }) =>
    fetch(`${base}/api/registrations/${id}/review`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await review(1, { score: 90 }, {})).status, 401);
  for (const score of ['', null, -1, 101, 9.5, 'x']) assert.equal((await review(1, { score })).status, 400);
  assert.equal((await review(1, { score: 90, notes: 'x'.repeat(1001) })).status, 400);
  assert.equal((await review(999, { score: 90 })).status, 404);
  assert.deepEqual(await (await review(1, { score: '٩٥', notes: ' تجويد ممتاز ' })).json(), { score: 95, notes: 'تجويد ممتاز' });
  await stop(); await start();
  cookie = (await login(adminPassword)).headers.get('set-cookie').split(';')[0];
  const rows = await (await get('/api/registrations')).json();
  assert.deepEqual(rows.map(r => [r.id, r.status, r.score, r.notes]).at(-1), [1, 'reviewed', 95, 'تجويد ممتاز']);
  assert.equal(rows[0].score, null);
});
test('قاعدة بيانات من نسخة سابقة تُرقّى دون فقد التسجيلات', async () => {
  await stop();
  const db = new DatabaseSync(path.join(dataDir, 'competition.db'));
  db.exec('ALTER TABLE registrations DROP COLUMN score; ALTER TABLE registrations DROP COLUMN notes');
  db.close();
  await start();
  cookie = (await login(adminPassword)).headers.get('set-cookie').split(';')[0];
  const rows = await (await get('/api/registrations')).json();
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[0].score, rows[0].notes], [null, '']);
});
