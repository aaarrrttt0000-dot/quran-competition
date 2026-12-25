// اختبار شامل مع خادم يحاكي Nabr (ليس الخدمة الحقيقية)
const { chromium, devices } = require('playwright');
const { spawn } = require('child_process');
const http = require('http'), crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { pack, unpack, wav } = require('../analyze');
const ok = m => console.log('✔ ' + m);
let scenario = 'clean';
const WORDS = [4, 4, 2, 3, 4, 3, 9].flatMap((n, v) => Array.from({ length: n }, (_, w) => ({ chapter: 1, verse: v + 1, word: w + 1 })));
function frame(payload) {
  const n = payload.length, h = n < 126 ? Buffer.from([0x82, n]) : Buffer.from([0x82, 126, n >> 8, n & 255]);
  return Buffer.concat([h, payload]);
}
const mock = http.createServer();
mock.on('upgrade', (req, sock) => {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const say = o => sock.writable && sock.write(frame(pack(o)));
  say({ event: 'QRC_CLIENT_CONNECTED' });
  let buf = Buffer.alloc(0), answered = false;
  sock.on('data', d => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      let n = buf[1] & 127, o = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; }
      if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); o = 10; }
      if (buf.length < o + 4 + n) return;
      const op = buf[0] & 15, mask = buf.subarray(o, o + 4), p = Buffer.from(buf.subarray(o + 4, o + 4 + n));
      for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
      buf = buf.subarray(o + 4 + n);
      if (op === 8) return sock.end();
      if (op !== 2) continue;
      const m = unpack(p);
      if (m.method === 'START_TILAWA_SESSION') say({ event: 'TILAWA_SESSION_STARTED' });
      if (m.method === 'CHECK_TILAWA_AUDIO' && !answered) {
        answered = true;
        assert.equal(m.audio.toString('ascii', 0, 4), 'RIFF');
        say({ event: 'TILAWA_RESULT', exit_code: 6, confirmed_words: scenario === 'partial' ? WORDS.slice(0, 5) : scenario === 'skip' ? WORDS.slice(0, 28) : WORDS,
          skipped_words: scenario === 'skip' ? [WORDS[28]] : [], substituted_words: [], letter_mistakes: [], tajweed_mistakes: [] });
      }
    }
  });
  sock.on('error', () => {});
});
const tone = sec => { const b = Buffer.alloc(16000 * sec * 2); for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), i * 2); return wav(b); };
(async () => {
  await new Promise(r => mock.listen(4101, r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilawa-')), B = 'http://localhost:4100';
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')], { stdio: 'ignore', env: { ...process.env, DATA_DIR: dir, PORT: 4100, TEACHER_PASSWORD: 'test-pass-123', AUTO_DECIDE: '1', NABR_API_KEY: 'fake', NABR_URL: 'ws://localhost:4101', NABR_PACE_MS: '1', NABR_QUIET_MS: '500' } });
  process.on('exit', () => srv.kill());
  await new Promise(r => setTimeout(r, 900));
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const errors = [], watch = p => { p.on('pageerror', e => errors.push(e.message)); return p; };
  const teacher = await browser.newContext(), t = watch(await teacher.newPage());
  assert.equal((await teacher.request.get(B + '/api/subs')).status(), 401);
  assert.equal((await teacher.request.get(B + '/api/subs/1/audio')).status(), 401); ok('البيانات والتسجيلات محمية');
  const phone = await browser.newContext({ ...devices['Pixel 7'], permissions: ['microphone'] }), s = watch(await phone.newPage());
  await s.goto(B);
  async function upload(name, seconds) {
    await s.fill('#name', name);
    await s.setInputFiles('#file', { name: 'a.wav', mimeType: 'audio/wav', buffer: tone(seconds) });
    await s.check('#consent'); await s.click('#send');
    await s.waitForSelector('text=تم استلام تلاوتك');
    await s.evaluate(() => { document.getElementById('msg').textContent = ''; });
    for (let i = 0; i < 100; i++) {
      await teacher.request.post(B + '/api/login', { data: { password: 'test-pass-123' } });
      const { subs } = await (await teacher.request.get(B + '/api/subs')).json();
      if (subs[0].status !== 'processing') return subs[0];
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('التحليل لم ينته');
  }
  assert.equal((await upload('طالب أ', 20)).status, 'accepted'); ok('رفع ملف، تلاوة سليمة: مقبول');
  scenario = 'skip'; assert.equal((await upload('طالب ب', 20)).status, 'rejected'); ok('كلمة محذوفة: مستبعد');
  scenario = 'partial'; assert.equal((await upload('طالب ج', 20)).status, 'review'); ok('تلاوة ناقصة: مراجعة');
  assert.equal((await upload('طالب د', 3)).status, 'review'); ok('تسجيل قصير: مراجعة');
  await s.fill('#name', 'طالب ميكروفون'); await s.click('#rec'); await s.waitForTimeout(2500); await s.click('#rec');
  await s.waitForSelector('#send:not([disabled])'); await s.check('#consent'); await s.click('#send'); await s.waitForSelector('text=تم استلام تلاوتك'); ok('التسجيل من الميكروفون (ميكروفون وهمي)');
  await s.screenshot({ path: path.join(__dirname, 'student.png'), fullPage: true });
  await t.goto(B + '/teacher'); await t.fill('#pass', 'test-pass-123'); await t.click('#login button'); await t.waitForSelector('article');
  assert.equal(await t.locator('article').count(), 5);
  const card = t.locator('article', { hasText: 'طالب ج' });
  await card.locator('select').selectOption('accepted'); await card.locator('[name=score]').fill('91'); await card.getByRole('button', { name: 'اعتماد' }).click();
  await t.waitForSelector('text=(اعتمدها المعلم)'); ok('المعلم يعدل النتيجة');
  assert.equal((await t.context().request.get(B + '/api/subs/1/audio')).status(), 200); ok('الاستماع للتسجيل');
  await t.screenshot({ path: path.join(__dirname, 'teacher.png') });
  const x = await (await t.context().request.get(B + '/api/export.xlsx')).body();
  fs.writeFileSync(path.join(__dirname, 'results.xlsx'), x); ok('تصدير Excel');
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => phone.request.post(`${B}/api/submit?name=n${i}&consent=1&key=${'k'.repeat(20)}${i}`, { headers: { 'Content-Type': 'audio/wav' }, data: tone(2) })));
  assert(results.every(r => r.ok())); ok('30 إرسالاً في نفس الوقت');
  assert.deepEqual(errors, []); ok('لا أخطاء في المتصفح');
  await browser.close(); srv.kill(); mock.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
