const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const LABEL = { all: 'الكل', review: 'تحتاج مراجعة', accepted: 'المقبولة', rejected: 'المستبعدة', processing: 'قيد التحليل' };
let subs = [], filter = 'all', shown = '';
async function api(url, body) {
  const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const d = await r.json();
  if (r.status === 401) { $('panel').hidden = true; $('login').hidden = false; }
  if (!r.ok) throw new Error(d.error);
  return d;
}
const mistakes = d => !d ? '' : [['كلمات مستبدلة', d.substituted], ['كلمات محذوفة', d.skipped], ['أخطاء الحروف', d.letters], ['التجويد', d.tajweed]]
  .filter(x => x[1].length).map(([n, l]) => `<div><b>${n}:</b> ${l.map(x => `آية ${x.verse} كلمة ${x.word}${x.error_code ? ' (' + esc(x.error_code) + ')' : ''}${x.message ? ' ' + esc(x.message) : ''}`).join('، ')}</div>`).join('');
function draw(force) {
  const q = $('search').value.trim();
  const list = subs.filter(s => (filter === 'all' || s.status === filter) && s.name.includes(q));
  $('filters').innerHTML = Object.entries(LABEL).map(([k, n]) => `<button data-f="${k}" class="${k === filter ? 'on' : ''}">${n} (${k === 'all' ? subs.length : subs.filter(s => s.status === k).length})</button>`).join('');
  const sig = JSON.stringify(list);
  // لا نعيد الرسم أثناء الكتابة أو الاستماع
  const busy = document.activeElement?.closest('#list') || [...document.querySelectorAll('audio')].some(a => !a.paused);
  if (!force && (sig === shown || busy)) return;
  shown = sig;
  $('list').innerHTML = list.map(s => `<article class="card"><b>${s.id}. ${esc(s.name)}</b>: ${LABEL[s.status] || s.status}${s.manual ? ' (اعتمدها المعلم)' : ''}
    <div>${new Date(s.created_at).toLocaleString('ar-SA-u-ca-gregory-nu-latn', { timeZone: 'Asia/Riyadh' })}</div>
    <audio controls preload="none" src="/api/subs/${s.id}/audio"></audio>
    ${s.ai ? `<div>توصية الذكاء الاصطناعي: <b>${LABEL[s.ai.verdict]}</b>، ${esc(s.ai.reason)}${s.ai.score != null ? '، الدرجة ' + s.ai.score : ''}</div>${mistakes(s.ai.details)}` : ''}
    <form class="row" data-id="${s.id}"><select name="status">${['accepted', 'rejected', 'review'].map(k => `<option value="${k}" ${s.status === k ? 'selected' : ''}>${{ accepted: 'مقبول', rejected: 'مستبعد', review: 'مراجعة' }[k]}</option>`).join('')}</select>
    <input name="score" type="number" min="0" max="100" placeholder="الدرجة" value="${s.score ?? s.ai?.score ?? ''}" style="width:100px">
    <input name="note" class="grow" placeholder="ملاحظة" maxlength="500" value="${esc(s.note)}"><button class="primary">اعتماد</button>
    <button type="button" data-retry="${s.id}">إعادة التحليل</button></form></article>`).join('') || '<p>لا توجد تسجيلات.</p>';
}
async function load(force) {
  try {
    const d = await api('/api/subs');
    subs = d.subs; $('login').hidden = true; $('panel').hidden = false;
    $('warn').textContent = !d.ai ? 'خدمة الذكاء الاصطناعي غير مربوطة، كل التسجيلات للمراجعة اليدوية.' : !d.auto ? 'وضع المعايرة: الذكاء الاصطناعي يوصي، والقرار لك.' : '';
    draw(force);
  } catch (e) { if (!$('panel').hidden) $('err').textContent = e.message; }
}
$('login').onsubmit = async e => {
  e.preventDefault();
  try { await api('/api/login', { password: $('pass').value }); $('err').textContent = ''; $('pass').value = ''; load(true); }
  catch (x) { $('err').textContent = x.message; }
};
$('list').onsubmit = async e => {
  e.preventDefault();
  try { await api(`/api/subs/${e.target.dataset.id}/decide`, Object.fromEntries(new FormData(e.target))); $('err').textContent = ''; document.activeElement.blur(); load(true); }
  catch (x) { alert(x.message); }
};
document.onclick = async e => {
  const d = e.target.dataset;
  if (d.f) { filter = d.f; draw(true); }
  if (d.retry) { try { await api(`/api/subs/${d.retry}/retry`, {}); load(true); } catch (x) { alert(x.message); } }
  if (e.target.id === 'out') { await api('/api/logout', {}); location.reload(); }
};
$('search').oninput = () => draw(true);
load(true);
setInterval(() => { if (!$('panel').hidden) load(); }, 6000);
