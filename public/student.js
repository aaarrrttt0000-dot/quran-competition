const $ = id => document.getElementById(id);
let blob, key, recorder, timer;
const say = t => { $('msg').textContent = t; };
function choose(b) {
  blob = b;
  key = [...crypto.getRandomValues(new Uint8Array(18))].map(x => x.toString(16).padStart(2, '0')).join('');
  $('player').src = URL.createObjectURL(b); $('player').hidden = false; $('send').disabled = false;
  say('استمع لتسجيلك ثم اضغط إرسال');
}
$('file').onchange = () => { const f = $('file').files[0]; if (f) choose(f); };
$('rec').onclick = async () => {
  if (recorder?.state === 'recording') return recorder.stop();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const parts = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => parts.push(e.data);
    recorder.onstop = () => {
      clearTimeout(timer); stream.getTracks().forEach(t => t.stop());
      $('rec').textContent = '🎙️ إعادة التسجيل'; $('rec').classList.remove('recording');
      choose(new Blob(parts, { type: recorder.mimeType }));
    };
    recorder.start();
    timer = setTimeout(() => recorder.stop(), 170000);
    blob = null; $('send').disabled = true; $('player').hidden = true;
    $('rec').textContent = '⏹ إيقاف التسجيل'; $('rec').classList.add('recording'); say('جاري التسجيل...');
  } catch { say('تعذر فتح الميكروفون، اسمح به أو ارفع ملفاً'); }
};
// أي صيغة يدعمها المتصفح تتحول إلى WAV أحادي 16kHz
async function toWav(b) {
  const ctx = new AudioContext();
  const audio = await ctx.decodeAudioData(await b.arrayBuffer()); ctx.close();
  if (audio.duration > 180) throw new Error('long');
  const off = new OfflineAudioContext(1, Math.ceil(audio.duration * 16000), 16000);
  const src = off.createBufferSource(); src.buffer = audio; src.connect(off.destination); src.start();
  const s = (await off.startRendering()).getChannelData(0);
  const v = new DataView(new ArrayBuffer(44 + s.length * 2));
  const text = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  text(0, 'RIFF'); v.setUint32(4, 36 + s.length * 2, true); text(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true); v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); text(36, 'data'); v.setUint32(40, s.length * 2, true);
  s.forEach((x, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 32767, true));
  return new Blob([v], { type: 'audio/wav' });
}
$('f').onsubmit = async e => {
  e.preventDefault();
  if (!blob) return say('سجل أو ارفع تلاوتك أولاً');
  $('send').disabled = true; say('جاري الإرسال...');
  let audio;
  try { audio = await toWav(blob); }
  catch (x) { $('send').disabled = false; return say(x.message === 'long' ? 'التسجيل أطول من 3 دقائق' : 'تعذر قراءة الملف، استخدم MP3 أو WAV'); }
  try {
    const q = new URLSearchParams({ name: $('name').value, key, consent: $('consent').checked ? '1' : '0' });
    const r = await fetch('/api/submit?' + q, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: audio });
    const d = await r.json();
    if (!r.ok) { $('send').disabled = false; return say(d.error); }
    say(`تم استلام تلاوتك. رقم المشاركة ${d.id}. النتيجة تصلك من المعلم.`);
    $('f').reset(); $('player').hidden = true; blob = null;
  } catch { $('send').disabled = false; say('انقطع الاتصال، اضغط إرسال مرة أخرى'); }
};
