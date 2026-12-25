// فحص جودة الصوت + الربط بخدمة Nabr (qurani.ai) حسب توثيقها
const WORDS = 29; // كلمات الفاتحة برواية حفص، مع البسملة

function readWav(b) {
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== 16000 || b.readUInt16LE(34) !== 16 ||
      b.toString('ascii', 36, 40) !== 'data') return null;
  return b.subarray(44, 44 + Math.floor((b.length - 44) / 2) * 2);
}
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
function quality(pcm) {
  const n = pcm.length / 2;
  let sum = 0, clip = 0;
  for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2) / 32768; sum += v * v; if (Math.abs(v) > 0.99) clip++; }
  if (n / 16000 < 15) return 'التسجيل أقصر من أن يكون تلاوة كاملة للفاتحة';
  if (Math.sqrt(sum / n) < 0.01) return 'الصوت ضعيف جداً أو صامت';
  if (clip / n > 0.02) return 'الصوت مشوش بسبب ارتفاعه الشديد';
  return null;
}

// ---------- MessagePack (الأنواع المستخدمة) ----------
function pack(v) {
  const num = (type, size, write) => { const b = Buffer.alloc(1 + size); b[0] = type; write(b); return b; };
  if (v === null || v === undefined) return Buffer.from([0xc0]);
  if (typeof v === 'boolean') return Buffer.from([v ? 0xc3 : 0xc2]);
  if (typeof v === 'number') {
    if (Number.isInteger(v) && v >= 0 && v < 128) return Buffer.from([v]);
    return num(0xcb, 8, b => b.writeDoubleBE(v, 1));
  }
  if (typeof v === 'string') { const s = Buffer.from(v); return Buffer.concat([num(0xdb, 4, b => b.writeUInt32BE(s.length, 1)), s]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([num(0xc6, 4, b => b.writeUInt32BE(v.length, 1)), v]);
  if (Array.isArray(v)) return Buffer.concat([num(0xdd, 4, b => b.writeUInt32BE(v.length, 1)), ...v.map(pack)]);
  const e = Object.entries(v);
  return Buffer.concat([num(0xdf, 4, b => b.writeUInt32BE(e.length, 1)), ...e.flatMap(([k, x]) => [pack(k), pack(x)])]);
}
function unpack(b) {
  let p = 0;
  const take = n => b.subarray(p, p += n);
  const uint = n => n === 8 ? Number(take(8).readBigUInt64BE()) : take(n).readUIntBE(0, n);
  const str = n => take(n).toString();
  const arr = n => Array.from({ length: n }, read);
  const map = n => { const o = {}; while (n--) { const k = read(); o[k] = read(); } return o; };
  function read() {
    const t = b[p++];
    if (t === undefined) throw new Error('رسالة ناقصة');
    if (t < 0x80) return t;
    if (t >= 0xe0) return t - 256;
    if (t < 0x90) return map(t & 15);
    if (t < 0xa0) return arr(t & 15);
    if (t < 0xc0) return str(t & 31);
    switch (t) {
      case 0xc0: return null; case 0xc2: return false; case 0xc3: return true;
      case 0xc4: return take(uint(1)); case 0xc5: return take(uint(2)); case 0xc6: return take(uint(4));
      case 0xca: return take(4).readFloatBE(); case 0xcb: return take(8).readDoubleBE();
      case 0xcc: return uint(1); case 0xcd: return uint(2); case 0xce: return uint(4); case 0xcf: return uint(8);
      case 0xd0: return take(1).readInt8(); case 0xd1: return take(2).readInt16BE(); case 0xd2: return take(4).readInt32BE();
      case 0xd3: return Number(take(8).readBigInt64BE());
      case 0xd9: return str(uint(1)); case 0xda: return str(uint(2)); case 0xdb: return str(uint(4));
      case 0xdc: return arr(uint(2)); case 0xdd: return arr(uint(4));
      case 0xde: return map(uint(2)); case 0xdf: return map(uint(4));
      default: throw new Error('نوع غير مدعوم');
    }
  }
  return read();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
function nabr(pcm) {
  const url = new URL(process.env.NABR_URL || 'wss://api.qurani.ai/v2');
  url.searchParams.set('api_key', process.env.NABR_API_KEY);
  url.searchParams.set('lang', 'ar');
  url.searchParams.set('audio_format', 'wav');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const found = { confirmed: new Map(), skipped: new Map(), substituted: new Map(), letters: new Map(), tajweed: new Map() };
    let quiet, done = false, results = 0;
    const finish = err => {
      if (done) return;
      done = true; clearTimeout(quiet); clearTimeout(limit);
      try { if (ws.readyState === 1) ws.send(pack({ method: 'RESET_TILAWA_SESSION' })); ws.close(); } catch {}
      if (err) return reject(err);
      if (!results) return reject(new Error('لم تصل نتيجة من خدمة التحليل'));
      for (const k of found.confirmed.keys()) found.skipped.delete(k);
      resolve(Object.fromEntries(Object.entries(found).map(([k, m]) => [k, [...m.values()]])));
    };
    const limit = setTimeout(() => finish(new Error('انتهت مهلة التحليل')), 180000);
    const wait = () => { clearTimeout(quiet); quiet = setTimeout(finish, Number(process.env.NABR_QUIET_MS || 8000)); };
    const add = (name, list) => {
      for (const x of list || []) if (x.chapter === 1) found[name].set([x.verse, x.word, x.letter ?? '', x.error_code ?? ''].join(), x);
    };
    async function stream() {
      for (let i = 0; i < pcm.length && !done; i += 6400) { // 200ms
        ws.send(pack({ method: 'CHECK_TILAWA_AUDIO', audio: wav(pcm.subarray(i, i + 6400)) }));
        await sleep(Number(process.env.NABR_PACE_MS || 100));
      }
      if (!done) wait();
    }
    let sent = false;
    ws.onmessage = e => {
      try {
        const m = unpack(Buffer.from(e.data));
        if (m.event === 'QRC_CLIENT_CONNECTED') ws.send(pack({ method: 'START_TILAWA_SESSION', chapter_index: 1, verse_index: 1, word_index: 1, hafz_level: 1, tajweed_level: 1 }));
        else if (m.event === 'TILAWA_SESSION_STARTED' && !sent) { sent = true; stream(); }
        else if (m.event === 'QRC_ERROR') finish(new Error('خدمة التحليل: ' + m.code));
        else if (m.event === 'TILAWA_RESULT') {
          if (![6, 8].includes(m.exit_code)) return finish(new Error('خدمة التحليل رمز ' + m.exit_code));
          results++;
          add('confirmed', m.confirmed_words); add('skipped', m.skipped_words); add('substituted', m.substituted_words);
          add('letters', m.letter_mistakes); add('tajweed', m.tajweed_mistakes);
          if (quiet) wait();
        }
      } catch (x) { finish(x); }
    };
    ws.onerror = () => finish(new Error('تعذر الاتصال بخدمة التحليل'));
    ws.onclose = () => finish(new Error('انقطع الاتصال بخدمة التحليل'));
  });
}

// القرار: المشكوك فيه للمعلم دائماً
function judge(f) {
  const words = new Set(f.confirmed.map(w => w.verse + ':' + w.word)).size;
  const major = f.substituted.length + f.skipped.length;
  const score = Math.max(0, 100 - 10 * major - 5 * f.letters.length - 2 * f.tajweed.length);
  const details = { words, total: WORDS, substituted: f.substituted, skipped: f.skipped, letters: f.letters, tajweed: f.tajweed };
  if (words < WORDS * 0.8) return { verdict: 'review', score: null, reason: `التلاوة غير مكتملة أو غير واضحة (${words} من ${WORDS} كلمة)`, details };
  if (major) return { verdict: 'rejected', score, reason: 'كلمات محذوفة أو مستبدلة', details };
  if (words < WORDS || f.letters.length || f.tajweed.length) return { verdict: 'review', score, reason: 'ملاحظات تحتاج سماع المعلم', details };
  return { verdict: 'accepted', score, reason: 'لم ترصد الخدمة أخطاء', details };
}

async function analyze(file) {
  const pcm = readWav(file);
  const bad = quality(pcm);
  if (bad) return { verdict: 'review', score: null, reason: bad };
  if (!process.env.NABR_API_KEY) return { verdict: 'review', score: null, reason: 'خدمة الذكاء الاصطناعي غير مربوطة' };
  try { return judge(await nabr(pcm)); }
  catch (e) { return { verdict: 'review', score: null, reason: 'تعذر التحليل: ' + e.message }; }
}

module.exports = { analyze, readWav, wav, pack, unpack };
