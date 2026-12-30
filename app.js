'use strict';

// index.html と版がずれたら（古いキャッシュが混ざったとき）一度だけ読み直す。
// 画面の部品が見つからずに途中で止まり、ボタンが効かなくなるのを防ぐ。
// sw.js の VERSION と index.html の app-version も一緒に上げること。
const APP_VERSION = 'v20';
(() => {
  const meta = document.querySelector('meta[name="app-version"]');
  if (meta && meta.content === APP_VERSION) return;
  try {
    if (sessionStorage.getItem('dm.reloadFor') === APP_VERSION) return;
    sessionStorage.setItem('dm.reloadFor', APP_VERSION);
  } catch { return; }
  location.reload();
})();

// ---------- 保存（この端末のキャッシュ） ----------
const LS = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 容量不足などは無視 */ }
  },
};

let settings = LS.get('dm.settings', { api: '', token: '' });
let memos = LS.get('dm.memos', []);   // サーバーの内容＋未送信分を反映したもの
let photoTexts = LS.get('dm.photoTexts', {}); // 写真 id → 読み取った文字（送信済みの写真だけが入る）
let queue = LS.get('dm.queue', []);   // 未送信の操作 [{action, payload}]
let bookInfo = LS.get('dm.books', {}); // タイトル → {isbn, author, publisher, pages, cover, pending, status, startedAt, finishedAt}
let shelfMode = LS.get('dm.shelfMode', 'list'); // 本棚の表示：list / grid
let shelfFilter = LS.get('dm.shelfFilter', 'all'); // 本棚の絞り込み：all / wish / want / reading / done
let wishFilter = LS.get('dm.wishFilter', 'all'); // 「読みたい」の中の絞り込み：all / borrow / buy
let doneSort = LS.get('dm.doneSort', 'date'); // 「読了」に絞ったときの並び：date（読了日順）/ rating（点数順）
let pendingIsbn = '';                   // 検索で見つからなかった ISBN（次に保存する本に付ける）
let flushing = false;
let lastRefresh = 0;
let currentBook = '';
let bookSort = 'page';
let searchTag = '';
let selecting = false;                  // 書き出すメモを選んでいる間
const selected = new Set();             // 選んだメモの id

const $ = (sel) => document.querySelector(sel);
const icon = (name) => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const STATUS = { borrow: '図書館で借りたい', buy: '本屋で買いたい', want: '読む予定', reading: '読書中', done: '読了' };
const STATUS_SHORT = { ...STATUS, borrow: '図書館', buy: '本屋' }; // 本棚の印（幅が狭いので短く）
const isWish = (status) => status === 'borrow' || status === 'buy'; // 「読みたい」＝まだ手元にない本
const configured = () => Boolean(settings.api && settings.token);
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS は Mac として名乗る
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

// ---------- ユーティリティ ----------
function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function parseTags(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s,、，#＃]+/);
  return [...new Set(list.map((t) => t.trim()).filter(Boolean))];
}

function normalize(m) {
  return {
    id: String(m.id),
    createdAt: m.createdAt || '',
    updatedAt: m.updatedAt || '',
    date: m.date || '',
    title: String(m.title || '').trim(),
    page: String(m.page || '').trim(),
    memo: String(m.memo || ''),
    tags: parseTags(m.tags),
    // AI 整形の状態と元の文。更新では送らないので、届いたときだけ持つ（手元の値を空で上書きしない）
    ...(m.aiState !== undefined && { aiState: String(m.aiState) }),
    ...(m.rawMemo !== undefined && { rawMemo: String(m.rawMemo) }),
    // ページの写真の id。変えたときだけ送る（古い一覧から直したとき、ほかの端末で足した写真を消さない）
    ...(m.photos !== undefined && { photos: Array.isArray(m.photos) ? m.photos : String(m.photos).split(',').filter(Boolean) }),
  };
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function highlight(text, q) {
  if (!q) return esc(text);
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  let out = '';
  let last = 0;
  text.replace(re, (match, idx) => {
    out += esc(text.slice(last, idx)) + '<mark>' + esc(match) + '</mark>';
    last = idx + match.length;
    return match;
  });
  return out + esc(text.slice(last));
}

function pageNum(m) {
  const n = parseInt(m.page, 10);
  return Number.isNaN(n) ? Infinity : n;
}

function activity(m) {
  return m.createdAt || m.date || '';
}

function spineColor(title) {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.codePointAt(0)) % 360;
  return `hsl(${h} 45% 55%)`;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

// ---------- 通信 ----------
async function api(action, extra = {}) {
  const res = await fetch(settings.api, {
    method: 'POST',
    // text/plain にすると CORS のプリフライトが発生せず Apps Script に届く
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: settings.token, action, ...extra }),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function saveState() {
  LS.set('dm.memos', memos);
  LS.set('dm.queue', queue);
  LS.set('dm.books', bookInfo);
  LS.set('dm.photoTexts', photoTexts); // 大きくなりうるので最後（入りきらなくても送信待ちは残る）
}

function applyLocal(op) {
  if (op.action === 'savePhoto') return; // 写真はメモの photos に入っている
  if (op.action === 'saveBook') {
    // サーバーと同じく、送らなかった項目（読書の状態など）は残す
    const { title } = op.payload.book;
    bookInfo[title] = { ...(bookInfo[title] || {}), ...op.payload.book };
    return;
  }
  if (op.action === 'delete') {
    memos = memos.filter((m) => m.id !== op.payload.id);
    return;
  }
  const memo = normalize(op.payload.memo);
  const i = memos.findIndex((m) => m.id === memo.id);
  if (i >= 0) memos[i] = { ...memos[i], ...memo };
  else memos.push(memo);
}

// AI 要約は PC が書く。古い要約で上書きしないよう、画面からは送らない（サーバーのマージで残る）
const PC_ONLY_BOOK_FIELDS = ['summary', 'summaryAt', 'summaryKey'];

function enqueue(action, payload) {
  if (action === 'saveBook') {
    payload = { ...payload, book: { ...payload.book } };
    PC_ONLY_BOOK_FIELDS.forEach((k) => delete payload.book[k]);
  }
  const op = { action, payload };
  queue.push(op);
  applyLocal(op);
  saveState();
  renderAll();
  flush();
}

// 写真は大きいので、キューには id だけを入れ、送る直前に端末の保存場所から読む
async function sendOp(op) {
  if (op.action !== 'savePhoto') return api(op.action, op.payload);
  const { id } = op.payload;
  if (!memos.some((m) => (m.photos || []).includes(id))) return { ok: true }; // 送る前に外した・メモを消した
  const data = await Photos.full(id);
  if (!data) { toast('写真が端末に残っていないため、送信できませんでした'); return { ok: true }; }
  const res = await api('savePhoto', { ...op.payload, image: data.split(',')[1] });
  if (res.ok && !res.skipped) {
    photoTexts[id] = res.text || '';
    await Photos.markSent(id).catch(() => {});
  }
  return res;
}

async function flush() {
  if (flushing || !configured() || !navigator.onLine) { updateBadge(); return; }
  flushing = true;
  const failedPhotos = new Set();
  try {
    while (queue.length) {
      const op = queue[0];
      const photoId = op.action === 'savePhoto' ? op.payload.id : '';
      if (failedPhotos.has(photoId)) break; // ひと回りした
      // 送れなかった写真は捨てずに最後へ回し、うしろのメモを先に送る
      const putOff = () => { queue.push(queue.shift()); saveState(); };
      let res;
      try {
        res = await sendOp(op);
      } catch {
        if (photoId) putOff();
        break; // 通信できない → 次の機会に再送
      }
      if (!res.ok) {
        if (String(res.error).includes('合言葉')) { toast('合言葉が違います。設定を確認してください'); break; }
        if (photoId) { failedPhotos.add(photoId); putOff(); toast('写真を送信できませんでした。あとで送り直します'); continue; }
        toast('保存できなかったメモがあります: ' + res.error);
      }
      queue.shift();
      saveState();
      updateBadge();
    }
  } finally {
    flushing = false;
    updateBadge();
    renderAll();
  }
}

async function refresh(force = false) {
  if (!configured() || !navigator.onLine) return;
  if (!force && Date.now() - lastRefresh < 30000) return;
  lastRefresh = Date.now();
  await flush();
  try {
    const res = await api('list');
    if (!res.ok) { toast(res.error); return; }
    memos = res.memos.map(normalize);
    photoTexts = res.photoTexts || {};
    bookInfo = Object.fromEntries((res.books || []).map((b) => [b.title, b]));
    queue.forEach(applyLocal); // まだ届いていない分を上に重ねる
    saveState();
    renderAll();
  } catch {
    /* オフライン時はキャッシュのまま */
  }
}

function updateBadge() {
  const el = $('#syncBadge');
  if (queue.length) { el.textContent = `未送信 ${queue.length}`; el.hidden = false; }
  else if (!navigator.onLine) { el.textContent = 'オフライン'; el.hidden = false; }
  else el.hidden = true;
}

// ---------- 集計 ----------
// 読書の状態。未設定でもメモがあれば「読書中」とみなす
function statusOf(title, count) {
  const s = (bookInfo[title] || {}).status;
  if (STATUS[s]) return s;
  return count ? 'reading' : '';
}

function books() {
  const map = new Map();
  for (const m of memos) {
    if (!m.title) continue;
    const b = map.get(m.title) || { title: m.title, count: 0, last: '', firstDate: '', lastDate: '', maxPage: 0 };
    b.count += 1;
    if (activity(m) > b.last) b.last = activity(m);
    if (m.date > b.lastDate) b.lastDate = m.date;
    if (m.date && (!b.firstDate || m.date < b.firstDate)) b.firstDate = m.date;
    if (pageNum(m) !== Infinity && pageNum(m) > b.maxPage) b.maxPage = pageNum(m);
    map.set(m.title, b);
  }
  // メモがまだない本も、状態が付いていれば本棚に並べる（読む予定の本など）
  for (const [title, info] of Object.entries(bookInfo)) {
    if (!map.has(title) && STATUS[info.status]) {
      map.set(title, { title, count: 0, last: info.updatedAt || '', firstDate: '', lastDate: '', maxPage: 0 });
    }
  }
  const list = [...map.values()];
  list.forEach((b) => { b.status = statusOf(b.title, b.count); });
  return list.sort((a, b) => (a.last < b.last ? 1 : -1));
}

// ISBN の検索結果から保存する本の情報を作る。検索で表紙が見つからなかったときは、
// 今の表紙（自分で撮った表紙など）を残す（「本の情報を更新」で撮った表紙が消えないように）
function bookFromLookup(title, found) {
  const prev = bookInfo[title] || {};
  return { ...found, title, cover: found.cover || prev.cover || '' };
}

function saveBookPatch(title, patch) {
  enqueue('saveBook', { book: { ...(bookInfo[title] || {}), ...patch, title } });
}

// タップでステータスを選べる印（本棚・記録画面）
function statusPick(title, status) {
  return `<button type="button" class="status-pick" data-pick="${esc(title)}" aria-label="ステータスを変える">`
    + `<span class="status-badge s-${STATUS[status] ? status : 'none'}">${STATUS_SHORT[status] || 'ステータスを選ぶ'}<span class="caret">▾</span></span></button>`;
}

// 点数（0〜100）。空なら未評価で null。0 点も点数として扱う
function ratingOf(title) {
  const r = (bookInfo[title] || {}).rating;
  if (r === undefined || r === null || String(r).trim() === '') return null;
  const n = Number(r);
  return Number.isFinite(n) ? n : null;
}

function ratingBadge(title) {
  const r = ratingOf(title);
  return r === null ? '' : `<span class="rating-badge">${r}点</span>`;
}

// 入力欄の値を 0〜100 の整数にそろえる（空や数字でなければ null）
function clampRating(v) {
  if (String(v).trim() === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
}

// 総ページ数が分かっていれば、メモした最大ページから読書位置（%）を出す
function progress(b) {
  const total = parseInt((bookInfo[b.title] || {}).pages, 10);
  if (!total || !b.maxPage) return null;
  return Math.min(100, Math.round((b.maxPage / total) * 100));
}

function progressHTML(pct) {
  return pct === null ? '' : `<div class="progress"><span style="width:${pct}%"></span></div>`;
}

function coverImg(title, cls) {
  const info = bookInfo[title];
  return info && info.cover
    ? `<img class="${cls}" src="${esc(info.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : '';
}

function bookMetaText(title) {
  const info = bookInfo[title] || {};
  const parts = [info.author, info.publisher, info.pages && `全${info.pages}ページ`];
  if (String(info.pending) === 'true') parts.push(`ISBN ${info.isbn}（本の情報は登録され次第、自動で取得します）`);
  return parts.filter(Boolean).join(' ／ ');
}

function tagCounts() {
  const map = new Map();
  memos.forEach((m) => m.tags.forEach((t) => map.set(t, (map.get(t) || 0) + 1)));
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

// ---------- ページの写真（表示） ----------
const thumbs = new Map(); // 写真 id → 小さな画像（data URL）
const squash = (s) => String(s).replace(/\s+/g, ''); // 写真の文字は行の折り返しで切れるので、空白・改行を除いて比べる

function photoSnippet(id, q) {
  const text = squash(photoTexts[id] || '');
  const word = squash(q);
  const i = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
  if (i < 0) return '';
  const from = Math.max(0, i - 20);
  const to = i + word.length + 30;
  return (from ? '…' : '') + highlight(text.slice(from, to), word) + (to < text.length ? '…' : '');
}

function photoTile(id, removable = false) {
  const thumb = thumbs.get(id);
  return `<span class="ph"><button type="button" class="ph-img" data-photo="${esc(id)}" aria-label="写真を大きく見る">`
    + (thumb ? `<img src="${thumb}" alt="">` : '<small>読込中</small>') + '</button>'
    + (removable ? `<button type="button" class="ph-del" data-unphoto="${esc(id)}" aria-label="写真を外す">×</button>` : '') + '</span>';
}

// 端末にない写真は、1 枚ずつ順にサーバーから取る
let photoLine = Promise.resolve();
function fetchPhoto(id) {
  const job = photoLine.then(async () => {
    const kept = await Photos.full(id);
    if (kept) return kept;
    if (!(id in photoTexts)) throw new Error('まだ送信されていない写真です（撮った端末で開くと送信されます）');
    if (!configured() || !navigator.onLine) throw new Error('通信できるときに表示します');
    const res = await api('getPhoto', { id });
    if (!res.ok) throw new Error(res.error);
    const rec = await Photos.store(id, res.image);
    thumbs.set(id, rec.thumb);
    return rec.data;
  });
  photoLine = job.catch(() => {});
  return job;
}

async function loadThumb(id) {
  if (thumbs.has(id)) return;
  const rec = await Photos.meta(id);
  if (rec) thumbs.set(id, rec.thumb);
  else await fetchPhoto(id);
}

// 画面に見えた写真だけ読み込む
const photoSeen = new IntersectionObserver((entries) => entries.forEach((en) => {
  if (!en.isIntersecting) return;
  photoSeen.unobserve(en.target);
  const { photo } = en.target.dataset;
  loadThumb(photo).then(() => {
    document.querySelectorAll(`[data-photo="${photo}"]`).forEach((el) => { el.innerHTML = `<img src="${thumbs.get(photo)}" alt="">`; });
  }, () => { en.target.innerHTML = `<small>${photo in photoTexts ? '表示できません' : '送信待ち'}</small>`; });
}), { rootMargin: '200px' });

function watchPhotos() {
  photoSeen.disconnect();
  document.querySelectorAll('[data-photo]').forEach((el) => { if (!el.querySelector('img')) photoSeen.observe(el); });
}

// ---------- 描画 ----------
function memoHTML(m, { showBook = true, q = '', selectable = false } = {}) {
  const pending = queue.some((op) => (op.payload.memo ? op.payload.memo.id : op.payload.memoId || op.payload.id) === m.id);
  const photos = m.photos || [];
  const found = q ? photos.map((id) => photoSnippet(id, q)).find(Boolean) : '';
  return `<div class="memo" data-id="${esc(m.id)}">
    <div class="memo-meta">
      ${selectable && selecting ? `<input type="checkbox" class="memo-check" aria-label="このメモを選ぶ" ${selected.has(m.id) ? 'checked' : ''}>` : ''}
      ${showBook ? `<span class="m-book">${highlight(m.title, q)}</span>` : ''}
      ${m.page ? `<span class="m-page">p.${esc(m.page)}</span>` : ''}
      <span>${esc(m.date)}</span>
      ${pending ? '<span class="pending">未送信</span>' : ''}
      ${m.aiState === 'pending' ? '<span class="ai-mark">整形待ち</span>' : ''}
      ${m.aiState === 'done' && m.rawMemo ? '<span class="ai-mark">AI 整形</span>' : ''}
    </div>
    ${m.memo ? `<div class="memo-body">${highlight(m.memo, q)}</div>` : ''}
    ${photos.length ? `<div class="photo-strip">${photos.map((id) => photoTile(id)).join('')}</div>` : ''}
    ${found ? `<div class="photo-found">写真の文字：${found}</div>` : ''}
    ${m.tags.length ? `<div class="memo-tags">${m.tags.map((t) => `<span>#${highlight(t, q)}</span>`).join('')}</div>` : ''}
  </div>`;
}

function renderAddView() {
  const bs = books();
  $('#bookList').innerHTML = bs.map((b) => `<option value="${esc(b.title)}">`).join('');

  const current = $('#fTitle').value.trim();
  $('#recentBooks').innerHTML = bs.filter((b) => !isWish(b.status)).slice(0, 6)
    .map((b) => `<button type="button" class="chip ${b.title === current ? 'on' : ''}" data-title="${esc(b.title)}">${esc(b.title)}</button>`)
    .join('');

  const meta = bookMetaText(current)
    || (pendingIsbn ? `ISBN ${pendingIsbn}（保存後、本の情報が登録され次第自動で取得します）` : '');
  const infoEl = $('#bookInfo');
  infoEl.hidden = !meta;
  infoEl.innerHTML = meta ? `${coverImg(current, '')}<span>${esc(meta)}</span>` : '';

  // タイトルが入ったらステータスを選べる（本棚にまだない本は何も選ばれていない）
  const shelved = bs.find((b) => b.title === current);
  const status = shelved ? shelved.status : '';
  $('#fStatusField').hidden = !current;
  document.querySelectorAll('#fStatus button')
    .forEach((btn) => btn.classList.toggle('active', btn.dataset.status === status));

  const chosen = parseTags($('#fTags').value);
  $('#recentTags').innerHTML = tagCounts().slice(0, 12)
    .map(([t]) => `<button type="button" class="chip ${chosen.includes(t) ? 'on' : ''}" data-tag="${esc(t)}">#${esc(t)}</button>`)
    .join('');

  const recent = [...memos].sort((a, b) => (activity(a) < activity(b) ? 1 : -1)).slice(0, 10);
  $('#recentList').innerHTML = recent.length
    ? recent.map((m) => memoHTML(m)).join('')
    : '<p class="empty">まだメモはありません</p>';
  watchPhotos();
}

const SHELF_EMPTY = {
  all: 'まだ本がありません。「本を追加」か、記録画面でメモを書くと並びます',
  wish: '読みたい本はまだありません。「本を追加」で、借りたい本・買いたい本を控えておけます',
  reading: '読書中の本はありません',
  want: '読む予定の本はありません。「本を追加」で登録できます',
  done: '読み終えた本はまだありません',
};

// 本棚の並び：読書中 → 読む予定 → 読みたい → 読了。読了は読み終えた日の新しい順、ほかは最後に触った順
// 「読了」に絞って点数順を選んだときは、点数の高い順（未評価は最後）
function shelfSort(a, b) {
  const rank = { reading: 0, want: 1, borrow: 2, buy: 2, done: 3, '': 4 };
  const key = (x) => (x.status === 'done' ? (bookInfo[x.title] || {}).finishedAt || x.lastDate : x.last);
  if (shelfFilter === 'done' && doneSort === 'rating') {
    const ra = ratingOf(a.title); const rb = ratingOf(b.title);
    const byRating = (rb === null ? -1 : rb) - (ra === null ? -1 : ra);
    if (byRating) return byRating;
  }
  return rank[a.status] - rank[b.status] || (key(a) < key(b) ? 1 : -1);
}

function renderShelf() {
  const all = books();
  const counts = { all: all.length, wish: 0, borrow: 0, buy: 0, reading: 0, want: 0, done: 0 };
  all.forEach((b) => {
    if (counts[b.status] !== undefined) counts[b.status] += 1;
    if (isWish(b.status)) counts.wish += 1;
  });
  $('#statusFilter').innerHTML = [['all', 'すべて'], ['wish', '読みたい'], ['want', STATUS.want], ['reading', STATUS.reading], ['done', STATUS.done]]
    .map(([k, label]) => `<button type="button" data-filter="${k}" class="${k === shelfFilter ? 'active' : ''}">${label}<span class="n">${counts[k]}</span></button>`)
    .join('');

  $('#wishFilter').hidden = shelfFilter !== 'wish';
  $('#wishFilter').innerHTML = [['all', 'すべて', counts.wish], ['borrow', '図書館で借りる', counts.borrow], ['buy', '本屋で買う', counts.buy]]
    .map(([k, label, n]) => `<button type="button" data-wish="${k}" class="${k === wishFilter ? 'active' : ''}">${label}<span class="n">${n}</span></button>`)
    .join('');

  const shown = (b) => {
    if (shelfFilter === 'all') return true;
    if (shelfFilter === 'wish') return isWish(b.status) && (wishFilter === 'all' || b.status === wishFilter);
    return b.status === shelfFilter;
  };
  const bs = all.filter(shown).sort(shelfSort);
  $('#shelfCount').textContent = bs.length ? `${bs.length}冊` : '';
  $('#doneSort').hidden = shelfFilter !== 'done' || bs.length < 2;
  document.querySelectorAll('#doneSort button')
    .forEach((btn) => btn.classList.toggle('active', btn.dataset.doneSort === doneSort));
  const list = $('#shelfList');
  document.querySelectorAll('.shelf-toggle button')
    .forEach((btn) => btn.classList.toggle('active', btn.dataset.shelf === shelfMode));
  list.classList.toggle('grid', shelfMode === 'grid' && bs.length > 0);

  if (!bs.length) {
    list.innerHTML = `<p class="empty">${SHELF_EMPTY[shelfFilter] || SHELF_EMPTY.all}</p>`;
    return;
  }

  if (shelfMode === 'grid') {
    list.innerHTML = bs.map((b) => `<div class="gbook" data-title="${esc(b.title)}">
        <div class="gbook-cv">
          ${coverImg(b.title, 'gbook-cover')
            || `<div class="gbook-cover gbook-blank" style="background:${spineColor(b.title)}">${esc(b.title)}</div>`}
          ${statusPick(b.title, b.status)}
          ${b.status === 'done' ? ratingBadge(b.title) : ''}
        </div>
        <div class="gbook-title">${esc(b.title)}</div>
        ${b.status === 'reading' ? progressHTML(progress(b)) : ''}
      </div>`).join('');
    return;
  }

  list.innerHTML = bs.map((b) => {
    const info = bookInfo[b.title] || {};
    const pct = progress(b);
    const sub = [
      info.author,
      b.status === 'done' && info.finishedAt ? `${info.finishedAt} 読了` : b.lastDate && `最終 ${b.lastDate}`,
      b.status === 'reading' && pct !== null && `${pct}%`,
    ].filter(Boolean).map(esc).join(' ・ ');
    return `<div class="book" data-title="${esc(b.title)}">
        ${coverImg(b.title, 'book-cover') || `<span class="book-spine" style="background:${spineColor(b.title)}"></span>`}
        <div class="book-info">
          <div class="book-title">${esc(b.title)}</div>
          <div class="book-sub">${statusPick(b.title, b.status)}${b.status === 'done' ? ratingBadge(b.title) : ''}<span>${sub}</span></div>
          ${b.status === 'reading' ? progressHTML(pct) : ''}
        </div>
        ${isWish(b.status) ? `<button type="button" class="small accent" data-got="${esc(b.title)}">手に入れた</button>` : ''}
        <span class="book-count">${b.count ? `${b.count}件` : ''}</span>
      </div>`;
  }).join('');
}

function renderBook() {
  if (!currentBook) return;
  $('#bookTitle').textContent = currentBook;
  const info = bookInfo[currentBook] || {};
  const cover = $('#bookCover');
  cover.hidden = !info.cover;
  if (info.cover) cover.src = info.cover;
  const b = books().find((x) => x.title === currentBook);
  const pct = b ? progress(b) : null;
  $('#bookMeta').innerHTML = `<div>${esc(bookMetaText(currentBook))}</div>`
    + (pct === null ? '' : `<div>読んだ位置 p.${b.maxPage}（${pct}%）</div>${progressHTML(pct)}`);
  $('#bookScanBtn').innerHTML = icon('scan') + (info.isbn ? '本の情報を更新' : '本の情報を取得');
  $('#coverBtn').innerHTML = icon('camera') + (info.cover ? '表紙を撮り直す' : '表紙を撮る');
  $('#removeCoverBtn').hidden = !String(info.cover || '').startsWith('data:'); // 版元ドットコムの表紙は外さない

  const status = b ? b.status : statusOf(currentBook, 0);
  document.querySelectorAll('#bookStatus button')
    .forEach((btn) => btn.classList.toggle('active', btn.dataset.status === status));
  $('#gotBtn').hidden = !isWish(status);
  $('#bookStarted').value = info.startedAt || '';
  $('#bookFinished').value = info.finishedAt || '';
  $('#startedField').hidden = status !== 'reading' && status !== 'done';
  $('#finishedField').hidden = status !== 'done';
  $('.status-dates').hidden = $('#startedField').hidden;
  const rating = ratingOf(currentBook);
  $('#ratingField').hidden = status !== 'done';
  $('#ratingNone').hidden = rating !== null;
  $('#clearRatingBtn').hidden = rating === null;
  $('#bookRating').value = rating === null ? '' : rating;
  $('#bookRatingRange').value = rating === null ? 50 : rating;
  $('#bookRatingRange').classList.toggle('unset', rating === null);
  $('#summaryField').hidden = !info.summary;
  $('#summaryText').textContent = info.summary || '';
  $('#summaryAt').textContent = info.summaryAt ? `（${String(info.summaryAt).slice(0, 10)} 作成）` : '';
  $('#removeBookBtn').hidden = !b || b.count > 0; // メモのある本は外さない（メモを消すと外せる）

  const list = memos.filter((m) => m.title === currentBook);
  list.sort(bookSort === 'page'
    ? (a, b) => pageNum(a) - pageNum(b) || (a.date < b.date ? -1 : 1)
    : (a, b) => (a.date === b.date ? (activity(a) < activity(b) ? 1 : -1) : (a.date < b.date ? 1 : -1)));
  $('#bookMemos').innerHTML = list.length
    ? list.map((m) => memoHTML(m, { showBook: false, selectable: true })).join('')
    : '<p class="empty">この本のメモはありません</p>';
  document.querySelectorAll('#view-book .sort-toggle button')
    .forEach((b) => b.classList.toggle('active', b.dataset.sort === bookSort));
  $('#bookSelectBtn').hidden = selecting || !list.length;
  watchPhotos();
  updateSelectBar();
}

function renderSearch() {
  $('#tagCloud').innerHTML = tagCounts()
    .map(([t, n]) => `<button type="button" class="chip ${t === searchTag ? 'on' : ''}" data-tag="${esc(t)}">#${esc(t)} ${n}</button>`)
    .join('');

  const q = $('#searchInput').value.trim();
  if (!q && !searchTag) {
    $('#searchResults').innerHTML = '<p class="empty">キーワードを入力するか、タグを選んでください</p>';
    updateSelectBar();
    return;
  }
  const lq = q.toLowerCase();
  const hits = memos
    .filter((m) => !searchTag || m.tags.includes(searchTag))
    .filter((m) => !q || [m.title, m.memo, m.page, m.tags.join(' '), (bookInfo[m.title] || {}).author || '']
      .join('\n').toLowerCase().includes(lq) || (m.photos || []).some((id) => photoSnippet(id, q)))
    .sort((a, b) => (activity(a) < activity(b) ? 1 : -1));
  $('#searchResults').innerHTML = hits.length
    ? `<div class="result-head"><p class="hint">${hits.length}件</p>${selecting ? '' : '<button type="button" class="small accent" data-select-start>選択</button>'}</div>`
      + hits.map((m) => memoHTML(m, { q, selectable: true })).join('')
    : '<p class="empty">見つかりませんでした</p>';
  watchPhotos();
  updateSelectBar();
}

function renderAll() {
  renderAddView();
  renderShelf();
  renderBook();
  renderSearch();
  updateBadge();
}

// ---------- 画面切り替え ----------
const VIEW_TITLES = { add: '記録', shelf: '本棚', book: '本棚', search: '検索' };

function showView(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  const tab = name === 'book' ? 'shelf' : name;
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === tab));
  $('#viewTitle').textContent = VIEW_TITLES[name];
  updateSelectBar();
  window.scrollTo(0, 0);
}

function openBook(title) {
  currentBook = title;
  renderBook();
  showView('book');
}

// ---------- 記録フォーム ----------
// 保存したあともページは残す（同じページに続けて書く・▲▼で進めるため）
function resetForm() {
  $('#fDate').value = today();
  $('#fMemo').value = '';
  $('#fTags').value = '';
  addPhotos.set([]);
  saveDraft();
}

// ページ欄の数字を ±1 する（「位置No. 1234」のような文字入りなら最後の数字だけ動かす）
function stepPage(delta) {
  const input = $('#fPage');
  const v = input.value;
  const m = v.match(/(\d+)(?!.*\d)/);
  if (!m) {
    input.value = delta > 0 ? '1' : '';
  } else {
    const n = Math.max(1, parseInt(m[1], 10) + delta);
    input.value = v.slice(0, m.index) + n + v.slice(m.index + m[1].length);
  }
  saveDraft();
}

// パソコン（物理キーボード）では、メモ欄の Enter で保存・Shift+Enter で改行
const enterToSave = !isIOS && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
if (enterToSave) $('#fMemo').placeholder = '気づいたこと・引用など（Enter で保存・Shift+Enter で改行）';
let focusPageAfterSave = false;

$('#fPage').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return; // 日本語の変換中は何もしない
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    stepPage(e.key === 'ArrowUp' ? 1 : -1);
  } else if (e.key === 'Enter') {
    e.preventDefault(); // フォームを送信しない
    $('#fMemo').focus();
  }
});

document.querySelector('.page-step').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-step]');
  if (!btn) return;
  e.preventDefault(); // label の中なので、入力欄へのフォーカス移動を止める
  stepPage(Number(btn.dataset.step));
});

$('#fMemo').addEventListener('keydown', (e) => {
  if (!enterToSave || e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  e.preventDefault();
  if (!$('#fMemo').value.trim() && !addPhotos.ids.length) return; // 空のメモを Enter の押し間違いで保存しない
  focusPageAfterSave = true;
  $('#addForm').requestSubmit();
  focusPageAfterSave = false;
});

// ---------- ページを撮る（記録画面と編集画面） ----------
const MAX_PHOTOS = 10;

// prefix … 部品の id の頭（f：記録、e：編集）。onChange … 写真が増減したとき
function photoPicker(prefix, form, onChange) {
  const strip = $(`#${prefix}Photos`);
  const btn = $(`#${prefix}PhotoBtn`);
  const input = $(`#${prefix}PhotoInput`);
  const label = btn.innerHTML;
  const submit = form.querySelector('button[type="submit"]');
  const picker = {
    ids: [],
    busy: false,
    set(ids) {
      picker.ids = [...ids];
      strip.innerHTML = picker.ids.map((id) => photoTile(id, true)).join('');
      watchPhotos();
    },
  };
  btn.addEventListener('click', () => {
    if (picker.ids.length >= MAX_PHOTOS) { toast(`写真は 1 つのメモに ${MAX_PHOTOS} 枚までです`); return; }
    input.click();
  });
  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = ''; // 同じ写真を選び直せるように
    const room = MAX_PHOTOS - picker.ids.length;
    if (files.length > room) toast(`写真は 1 つのメモに ${MAX_PHOTOS} 枚までです。はじめの ${room} 枚を付けます`);
    // 縮めている間に保存されると写真が抜けるので、保存ボタンを止めておく
    picker.busy = true; btn.disabled = true; submit.disabled = true;
    btn.textContent = '写真を準備中…';
    try {
      for (const file of files.slice(0, room)) {
        const id = uid();
        const rec = await Photos.add(id, file);
        thumbs.set(id, rec.thumb);
        picker.set([...picker.ids, id]);
        onChange();
      }
    } catch (err) {
      toast((err && err.message) || '写真を端末に保存できませんでした');
    } finally {
      picker.busy = false; btn.disabled = false; submit.disabled = false;
      btn.innerHTML = label;
    }
  });
  strip.addEventListener('click', (e) => {
    const del = e.target.closest('[data-unphoto]');
    if (!del) return;
    picker.set(picker.ids.filter((id) => id !== del.dataset.unphoto));
    onChange();
  });
  return picker;
}

const addPhotos = photoPicker('f', $('#addForm'), saveDraft);

// 写真を大きく見る（メモの編集画面は開かない）
const photoDialog = $('#photoDialog');
let viewing = { ids: [], i: 0 };

async function showPhoto(i) {
  viewing.i = i;
  const id = viewing.ids[i];
  const many = viewing.ids.length > 1;
  $('#phCount').textContent = many ? `${i + 1} / ${viewing.ids.length}` : '';
  $('#phPrev').hidden = $('#phNext').hidden = !many;
  $('#phPrev').disabled = i === 0;
  $('#phNext').disabled = i === viewing.ids.length - 1;
  $('#phView').classList.remove('zoom');
  $('#phImg').src = thumbs.get(id) || '';
  $('#phImg').hidden = !thumbs.has(id);
  $('#phStatus').textContent = '読み込んでいます…';
  const current = () => photoDialog.open && viewing.ids[viewing.i] === id;
  try {
    const data = await fetchPhoto(id);
    if (!current()) return;
    $('#phImg').src = data;
    $('#phImg').hidden = false;
    $('#phStatus').textContent = '写真をタップすると拡大します';
  } catch (err) {
    if (current()) $('#phStatus').textContent = (err && err.message) || '写真を表示できませんでした';
  }
}

document.addEventListener('click', (e) => {
  const tile = e.target.closest('[data-photo]');
  if (!tile) return;
  e.stopPropagation();
  viewing.ids = [...tile.closest('.photo-strip').querySelectorAll('[data-photo]')].map((el) => el.dataset.photo);
  photoDialog.showModal();
  showPhoto(viewing.ids.indexOf(tile.dataset.photo));
}, true);
$('#phPrev').addEventListener('click', () => showPhoto(viewing.i - 1));
$('#phNext').addEventListener('click', () => showPhoto(viewing.i + 1));
$('#phClose').addEventListener('click', () => photoDialog.close());
$('#phImg').addEventListener('click', (e) => {
  // タップしたところが真ん中に来るように拡大する
  const view = $('#phView');
  const box = e.target.getBoundingClientRect();
  const x = (e.clientX - box.left) / box.width;
  const y = (e.clientY - box.top) / box.height;
  if (view.classList.toggle('zoom')) {
    view.scrollLeft = x * e.target.offsetWidth - view.clientWidth / 2;
    view.scrollTop = y * e.target.offsetHeight - view.clientHeight / 2;
  }
});

function saveDraft() {
  LS.set('dm.draft', {
    title: $('#fTitle').value, date: $('#fDate').value, page: $('#fPage').value,
    memo: $('#fMemo').value, tags: $('#fTags').value, photos: addPhotos.ids,
  });
}

$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (addPhotos.busy) return;
  const photos = addPhotos.ids;
  const title = $('#fTitle').value.trim();
  const memo = $('#fMemo').value.trim();
  const page = $('#fPage').value.trim();
  if (!title) { toast('タイトルを入力してください'); return; }
  if (!memo && !page && !photos.length) {
    toast(books().some((b) => b.title === title)
      ? `『${title}』は本棚に入っています。メモを残すときはメモ・ページ・写真のどれかを入れてください`
      : 'メモ・ページ・写真のどれかを入れてください（メモなしで本棚に入れるときは、ステータスを選んでください）');
    return;
  }

  const date = $('#fDate').value || today();
  const memoId = uid();
  enqueue('add', {
    memo: {
      id: memoId, createdAt: new Date().toISOString(),
      title, date, page, memo, tags: parseTags($('#fTags').value), photos,
      aiState: memo ? 'pending' : '', // PC の同期のときに AI が整える
    },
  });
  photos.forEach((id) => enqueue('savePhoto', { id, memoId }));
  const info = bookInfo[title] || {};
  const patch = {};
  // 見つからなかった ISBN は、この本に付けて保存しておく（サーバーが毎日再検索する）
  if (pendingIsbn && !info.isbn) Object.assign(patch, { isbn: pendingIsbn, pending: 'true' });
  // メモを書いたら「読書中」にする（読了の本に書き足したときはそのまま）
  if (!STATUS[info.status] || info.status === 'want' || isWish(info.status)) {
    const first = books().find((b) => b.title === title);
    Object.assign(patch, { status: 'reading', startedAt: info.startedAt || (first && first.firstDate) || date });
  }
  if (Object.keys(patch).length) saveBookPatch(title, patch);
  pendingIsbn = '';
  LS.set('dm.lastTitle', title);
  resetForm();
  renderAddView();
  if (focusPageAfterSave) { $('#fPage').focus(); $('#fPage').select(); }
  toast(configured() && navigator.onLine ? '保存しました' : '保存しました（通信できたら送信します）');
});

['#fTitle', '#fDate', '#fPage', '#fMemo', '#fTags'].forEach((sel) => $(sel).addEventListener('input', saveDraft));
$('#fTitle').addEventListener('input', renderAddView);
$('#fTags').addEventListener('input', renderAddView);

// ステータスを選んだら、その場で本棚に入れる（メモはなくてよい）
$('#fStatus').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]');
  const title = $('#fTitle').value.trim();
  if (!btn || !title) return;
  const info = bookInfo[title] || {};
  const patch = statusPatch(title, btn.dataset.status);
  if (pendingIsbn && !info.isbn) Object.assign(patch, { isbn: pendingIsbn, pending: 'true' });
  saveBookPatch(title, patch);
  pendingIsbn = '';
  LS.set('dm.lastTitle', title);
  renderAddView();
  toast(`『${title}』を「${STATUS[btn.dataset.status]}」で本棚に入れました`);
  askRatingIfDone(title, btn.dataset.status);
});

$('#recentBooks').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-title]');
  if (!chip) return;
  $('#fTitle').value = chip.dataset.title;
  pendingIsbn = '';
  saveDraft();
  renderAddView();
});

$('#recentTags').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-tag]');
  if (!chip) return;
  const tags = parseTags($('#fTags').value);
  const t = chip.dataset.tag;
  const next = tags.includes(t) ? tags.filter((x) => x !== t) : [...tags, t];
  $('#fTags').value = next.join(' ');
  saveDraft();
  renderAddView();
});

// ---------- 貼り付け ----------
// 音声入力は AquaVoice（アクションボタンで起動）で行う。AquaVoice はクリップボードに
// コピーするだけなので、ここでメモ欄のカーソル位置に貼り付ける。
// ボタンを押すとメモ欄からフォーカスが外れるため、外れたときのカーソル位置を覚えておく。
// （覚えたあとに中身が変わっていたら使わず、末尾に足す）
let memoCaret = null;
$('#fMemo').addEventListener('blur', (e) => {
  const area = e.target;
  memoCaret = { start: area.selectionStart, end: area.selectionEnd, value: area.value };
});

$('#pasteBtn').addEventListener('click', async () => {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    toast('クリップボードを読み取れませんでした（許可されませんでした）');
    return;
  }
  if (!text) { toast('クリップボードが空です'); return; }

  const area = $('#fMemo');
  const v = area.value;
  let start; let end;
  if (document.activeElement === area) {
    start = area.selectionStart; end = area.selectionEnd;
  } else if (memoCaret && memoCaret.value === v) {
    start = memoCaret.start; end = memoCaret.end;
  } else {
    // カーソルがないときは末尾に、改行を 1 つはさんで足す
    if (v && !v.endsWith('\n')) text = '\n' + text;
    start = end = v.length;
  }
  area.value = v.slice(0, start) + text + v.slice(end);
  const caret = start + text.length;
  area.focus();
  area.setSelectionRange(caret, caret);
  saveDraft();
});

// ---------- バーコード（ISBN）読み取り ----------
let zxingLoading = null;

// 読み取りライブラリはカメラを開いたときだけ読み込む（起動を軽くするため）
function loadZXing() {
  if (window.ZXing) return Promise.resolve();
  if (!zxingLoading) {
    zxingLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/zxing-library-0.21.3.min.js';
      s.onload = resolve;
      s.onerror = () => { zxingLoading = null; reject(new Error('読み取り機能を読み込めませんでした')); };
      document.head.append(s);
    });
  }
  return zxingLoading;
}

// 読み取りは zxing-cpp（WebAssembly 版。ピンぼけに強い）と ZXing（JavaScript 版。細いバーコードに強いことがある）の両方で試す。
// WebAssembly 版を読み込めない端末では JavaScript 版だけを使う
let wasmReady = null;
function loadWasmReader() {
  if (!wasmReady) {
    wasmReady = loadScript('vendor/zxing-wasm-reader-3.1.4.js')
      .then(() => ZXingWASM.getZXingModule({
        locateFile: (path, prefix) => (path.endsWith('.wasm')
          ? new URL('vendor/zxing_reader-3.1.4.wasm', location.href).href
          : prefix + path),
      }))
      .then(() => true)
      .catch(() => false);
  }
  return wasmReady;
}

const WASM_OPTIONS = { formats: ['EAN13'], tryHarder: true, tryRotate: true, tryInvert: false, maxNumberOfSymbols: 2 };
let useWasm = false;

async function loadScanner() {
  const [wasm] = await Promise.all([loadWasmReader(), loadZXing()]);
  useWasm = wasm;
}

// キャンバスに描いた画像から ISBN を探す。上段（978/979）と下段（192）が両方写っていたら上段を返す
async function readCanvas(ctx, reader) {
  if (useWasm) {
    const img = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
    const results = await ZXingWASM.readBarcodes(img, WASM_OPTIONS);
    const hit = results.find((r) => /^97[89]/.test(r.text)) || results[0];
    if (hit && /^97[89]/.test(hit.text)) return hit.text;
    const js = decodeCanvas(reader, ctx.canvas);
    return js || (hit ? hit.text : null);
  }
  return decodeCanvas(reader, ctx.canvas);
}

function isValidIsbn13(code) {
  if (!/^97[89]\d{10}$/.test(code)) return false;
  const sum = [...code.slice(0, 12)].reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

// 手入力の ISBN（ハイフン・全角・10桁も可）を 13 桁にそろえる
function toIsbn13(text) {
  const s = String(text).replace(/[０-９Ｘｘ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[^0-9Xx]/g, '').toUpperCase();
  if (s.length === 13) return s;
  if (s.length !== 10) return s;
  const body = '978' + s.slice(0, 9);
  const sum = [...body].reduce((acc, d, i) => acc + Number(d) * (i % 2 ? 3 : 1), 0);
  return body + ((10 - (sum % 10)) % 10);
}

function makeDecoder() {
  const hints = new Map();
  hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.EAN_13]);
  hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
  const reader = new ZXing.MultiFormatReader();
  reader.setHints(hints);
  return reader;
}

// キャンバスの画像からバーコードを探す。明暗の判定方法を 2 通り試す（照明やピントの甘さに強くするため）
function decodeCanvas(reader, canvas) {
  const source = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
  for (const Binarizer of [ZXing.HybridBinarizer, ZXing.GlobalHistogramBinarizer]) {
    try {
      return reader.decodeWithState(new ZXing.BinaryBitmap(new Binarizer(source))).getText();
    } catch { /* 見つからない */ }
  }
  return null;
}

// 画像（または映像の 1 コマ）の一部を切り出し、長い辺を maxSide 以下にしてキャンバスに描く
function drawRegion(ctx, src, sw, sh, crop, maxSide) {
  const cw = sw * crop.w;
  const ch = sh * crop.h;
  const scale = Math.min(1, maxSide / Math.max(cw, ch));
  ctx.canvas.width = Math.max(1, Math.round(cw * scale));
  ctx.canvas.height = Math.max(1, Math.round(ch * scale));
  ctx.drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, ctx.canvas.width, ctx.canvas.height);
}

const scanDialog = $('#scanDialog');
let scanStream = null;
let scanLoop = 0;     // カメラを止めたら番号を進めて、読み取りの繰り返しを終わらせる
let scanResolve = null;
let scanPick = null;  // 読み取って確認中の本 { isbn, found }
let scanSeq = 0;      // 読み直したあとに古い検索結果を表示しないための番号

function stopCamera() {
  scanLoop++;
  if (scanStream) { scanStream.getTracks().forEach((t) => t.stop()); scanStream = null; }
  $('#scanVideo').srcObject = null;
}

function finishScan(result) {
  const resolve = scanResolve;
  scanResolve = null;
  scanSeq++;
  stopCamera();
  if (scanDialog.open) scanDialog.close();
  if (resolve) resolve(result);
}

// 対応している端末では、ピントを合わせ続ける設定と 2 倍ズームにする（近づけすぎてぼやけるのを防ぐ）
function tuneTrack(track) {
  try {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const adv = {};
    if (caps.focusMode && caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
    if (caps.zoom && caps.zoom.max >= 1.5) adv.zoom = Math.min(2, caps.zoom.max);
    if (Object.keys(adv).length) track.applyConstraints({ advanced: [adv] }).catch(() => {});
  } catch { /* 設定できない端末はそのまま */ }
}

async function startCamera() {
  const loop = ++scanLoop;
  $('#scanStatus').textContent = 'カメラを起動しています…';
  let stream;
  try {
    await loadScanner();
    if (loop !== scanLoop || !scanResolve || scanPick) return;
    // 細いバーコードの線がつぶれないよう、高い解像度で開く
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch {
    if (loop === scanLoop) $('#scanStatus').textContent = 'カメラを使えません。写真から読み取るか、ISBN を手入力してください';
    return;
  }
  if (loop !== scanLoop) { stream.getTracks().forEach((t) => t.stop()); return; } // 起動中にキャンセルされた
  scanStream = stream;
  tuneTrack(stream.getVideoTracks()[0]);
  const video = $('#scanVideo');
  video.srcObject = stream;
  try { await video.play(); } catch { /* autoplay 属性で再生される */ }
  if (loop !== scanLoop) return;
  $('#scanStatus').textContent = 'バーコードを枠に合わせてください（近すぎるとぼやけます。15〜20cm 離して）';

  const reader = makeDecoder();
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  // 枠のあたり（中央の横長の帯）は縮小せずに、広めの範囲は縮小して、交互に読む
  const crops = [[{ w: 0.9, h: 0.3 }, 2000], [{ w: 1, h: 0.7 }, 1280]];
  let n = 0;
  const tick = async () => {
    if (loop !== scanLoop) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const [crop, maxSide] = crops[n++ % crops.length];
      drawRegion(ctx, video, video.videoWidth, video.videoHeight, crop, maxSide);
      let text = null;
      try { text = await readCanvas(ctx, reader); } catch { /* 次のコマで再挑戦 */ }
      if (loop !== scanLoop) return;
      if (text && acceptCode(text)) return;
    }
    setTimeout(tick, 60);
  };
  tick();
}

function acceptCode(code) {
  if (isValidIsbn13(code)) { showScanned(code); return true; }
  $('#scanStatus').textContent = /^19[12]/.test(code)
    ? 'それは下段のバーコードです。上段（978 で始まる方）を読み取ってください'
    : 'ISBN として読み取れませんでした';
  return false;
}

// 読み取れたことをはっきり示し、本の情報を確かめてから「この本で記録」で決定する
async function showScanned(isbn) {
  const seq = ++scanSeq;
  stopCamera();
  scanPick = { isbn, found: null };
  $('.scan-view').classList.add('ok');
  $('#scanStatus').textContent = `✓ 読み取りました（ISBN ${isbn}）`;
  const card = $('#scanResult');
  card.hidden = false;
  $('#scanResultBody').innerHTML = '<span class="hit-cover"></span><span class="hit-main">'
    + `<span class="hit-title">本の情報を検索しています…</span><span class="hit-sub">ISBN ${isbn}</span></span>`;
  $('#scanConfirm').disabled = true;
  card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

  const known = Object.values(bookInfo).find((b) => b.isbn === isbn);
  const found = await lookupBook(isbn);
  if (seq !== scanSeq) return;
  scanPick.found = found;
  let html;
  if (found.book) {
    const b = found.book;
    const sub = [b.author, b.publisher, b.pages && `全${b.pages}ページ`].filter(Boolean).join(' ／ ');
    html = (b.cover ? `<img class="hit-cover" src="${esc(b.cover)}" alt="" referrerpolicy="no-referrer">` : '<span class="hit-cover"></span>')
      + `<span class="hit-main"><span class="hit-title">${esc(known ? known.title : b.title)}</span>`
      + `<span class="hit-sub">${esc(sub)}</span></span>`;
  } else if (found.notFound) {
    html = '<span class="hit-cover"></span><span class="hit-main">'
      + `<span class="hit-title">${known ? esc(known.title) : 'まだ登録されていない本です'}</span>`
      + `<span class="hit-sub">ISBN ${isbn}${known ? '' : '（決定するとタイトルを入力できます。本の情報は後日自動で取得します）'}</span></span>`;
  } else {
    html = '<span class="hit-cover"></span><span class="hit-main"><span class="hit-title">本の情報を検索できませんでした</span>'
      + `<span class="hit-sub">${esc(found.error)}。通信を確認して「読み直す」を押してください</span></span>`;
  }
  $('#scanResultBody').innerHTML = html;
  $('#scanConfirm').disabled = !!found.error;
}

function clearScanned() {
  scanSeq++;
  scanPick = null;
  $('#scanResult').hidden = true;
  $('.scan-view').classList.remove('ok');
}

$('#scanConfirm').addEventListener('click', () => { if (scanPick && scanPick.found) finishScan(scanPick); });
$('#scanRetry').addEventListener('click', () => { clearScanned(); startCamera(); });

// 本を探して返す：{ isbn, found }（found がなければ呼び出し側で検索）／ISBN なしの本 { book }／キャンセル時は null
function scanIsbn(confirmLabel = 'この本で記録') {
  return new Promise((resolve) => {
    scanResolve = resolve;
    clearScanned();
    $('#scanConfirm').textContent = confirmLabel;
    $('#isbnInput').value = '';
    $('#titleQuery').value = '';
    $('#findStatus').textContent = '';
    $('#ocrLines').innerHTML = '';
    $('#findResults').innerHTML = '';
    findHits = [];
    scanDialog.showModal();
    startCamera();
  });
}

scanDialog.addEventListener('close', () => finishScan(null));
$('#scanCancel').addEventListener('click', () => finishScan(null));

$('#isbnGo').addEventListener('click', () => {
  const code = toIsbn13($('#isbnInput').value);
  if (!acceptCode(code)) $('#scanStatus').textContent = 'ISBN（13桁または10桁）を確認してください';
});

$('#scanPhoto').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  stopCamera();
  clearScanned();
  $('#scanStatus').textContent = '写真を解析しています…';
  const url = URL.createObjectURL(file);
  try {
    await loadScanner();
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = reject;
      im.src = url;
    });
    // 写真全体・中央部分を、いくつかの大きさで試す
    const reader = makeDecoder();
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const tries = [[{ w: 1, h: 1 }, 1600], [{ w: 0.7, h: 0.5 }, 1600], [{ w: 1, h: 1 }, 2400], [{ w: 1, h: 1 }, 1000], [{ w: 0.5, h: 0.3 }, 1200]];
    let text = null;
    for (const [crop, size] of tries) {
      drawRegion(ctx, img, img.naturalWidth, img.naturalHeight, crop, size);
      text = await readCanvas(ctx, reader);
      if (text) break;
    }
    if (!text) throw new Error('not found');
    acceptCode(text);
  } catch {
    $('#scanStatus').textContent = '読み取れませんでした。バーコードが画面の中央に大きく写るよう、少し離してまっすぐ撮ってください';
  } finally {
    URL.revokeObjectURL(url);
  }
});

// ---------- 題名・スクリーンショットで探す（バーコードのない電子書籍など） ----------
let findHits = [];
let findSeq = 0; // 古い検索結果で上書きしないための番号

function canSearch() {
  if (configured() && navigator.onLine) return true;
  $('#findStatus').textContent = '検索には通信と設定（⚙︎）が必要です';
  return false;
}

function renderHits(hits) {
  findHits = hits;
  $('#findResults').innerHTML = hits.map((b, i) => {
    const sub = [b.author, b.publisher && b.publisher.slice(0, 20), b.year].filter(Boolean).join(' ／ ');
    const cover = b.isbn
      ? `<img class="hit-cover" src="https://www.hanmoto.com/bd/img/${b.isbn}.jpg" alt="" referrerpolicy="no-referrer" loading="lazy">`
      : '<span class="hit-cover"></span>';
    return `<button type="button" class="hit" data-i="${i}">${cover}<span class="hit-main">`
      + `<span class="hit-title">${esc(b.title)}${b.ebook ? '<span class="hit-tag">電子</span>' : ''}</span>`
      + `<span class="hit-sub">${esc(sub)}</span></span></button>`;
  }).join('');
  // 表紙が未登録の本は小さな代替画像が返るので消す
  $('#findResults').querySelectorAll('img.hit-cover').forEach((img) => {
    const hide = () => { img.style.visibility = 'hidden'; };
    img.addEventListener('error', hide);
    img.addEventListener('load', () => { if (img.naturalWidth < 100) hide(); });
  });
}

async function findByTitle(q) {
  q = q.trim();
  if (!q || !canSearch()) return;
  stopCamera();
  const seq = ++findSeq;
  $('#titleQuery').value = q;
  $('#findStatus').textContent = `「${q}」を検索しています…`;
  try {
    const res = await api('search', { q });
    if (seq !== findSeq) return;
    if (!res.ok) throw new Error(res.error);
    renderHits(res.results);
    $('#findStatus').textContent = res.results.length
      ? '該当する本をタップしてください'
      : '見つかりませんでした。題名を短くするか、著者名を足して試してください';
  } catch (err) {
    if (seq === findSeq) $('#findStatus').textContent = '検索できませんでした';
  }
}

$('#titleGo').addEventListener('click', () => findByTitle($('#titleQuery').value));
$('#titleQuery').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); findByTitle(e.target.value); }
});

$('#findResults').addEventListener('click', (e) => {
  const el = e.target.closest('.hit');
  if (!el) return;
  const b = findHits[Number(el.dataset.i)];
  if (!b) return;
  // ISBN があれば通常の検索に回して表紙なども確認する。なければ候補の情報をそのまま使う
  if (b.isbn && isValidIsbn13(b.isbn)) finishScan({ isbn: b.isbn });
  else finishScan({ book: { title: b.title, author: b.author, publisher: b.publisher, pages: b.pages, isbn: '', cover: '', pending: '' } });
});

$('#ocrLines').addEventListener('click', (e) => {
  const el = e.target.closest('.chip');
  if (el) findByTitle(el.dataset.q);
});

// 画像を縮小して JPEG の base64 にする（送信量を減らし、OCR も速くなる）
function imageToJpegBase64(file, maxSide = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85).split(',')[1]);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を開けませんでした')); };
    img.src = url;
  });
}

$('#scanShot').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !canSearch()) return;
  stopCamera();
  const seq = ++findSeq;
  $('#ocrLines').innerHTML = '';
  $('#findResults').innerHTML = '';
  $('#findStatus').textContent = '画像の文字を読み取っています…（10秒ほど）';
  try {
    const image = await imageToJpegBase64(file);
    const res = await api('ocr', { image });
    if (seq !== findSeq) return;
    if (!res.ok) throw new Error(res.error);
    if (res.isbn) { showScanned(res.isbn); return; } // 奥付などに ISBN が写っていた
    $('#ocrLines').innerHTML = res.lines.map((l) => `<button type="button" class="chip" data-q="${esc(l)}">${esc(l)}</button>`).join('');
    if (res.query) $('#titleQuery').value = res.query;
    renderHits(res.results || []);
    $('#findStatus').textContent = res.results && res.results.length
      ? `「${res.query}」で見つかった本です。違うときは、題名の行をタップしてください`
      : (res.lines.length ? '題名の行をタップして検索してください' : '文字を読み取れませんでした。題名がはっきり写った画面で試してください');
  } catch (err) {
    if (seq === findSeq) $('#findStatus').textContent = '読み取れませんでした（' + (err.message || err) + '）';
  }
});

// 表紙画像があるか確認（未登録の本は小さな代替画像が返るので除外）
function checkCover(url) {
  return new Promise((resolve) => {
    if (!url) { resolve(''); return; }
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    const timer = setTimeout(() => resolve(''), 8000);
    img.onload = () => { clearTimeout(timer); resolve(img.naturalWidth >= 100 ? url : ''); };
    img.onerror = () => { clearTimeout(timer); resolve(''); };
    img.src = url;
  });
}

// 戻り値：{ book } 見つかった ／ { notFound: true } 未登録 ／ { error } 通信エラーなど
async function lookupBook(isbn) {
  if (!configured() || !navigator.onLine) return { error: '本の検索には通信と設定（⚙︎）が必要です' };
  try {
    const res = await api('lookup', { isbn });
    if (!res.ok) return res.notFound ? { notFound: true } : { error: res.error || '検索できませんでした' };
    const book = { ...res.book, pending: '' };
    book.cover = await checkCover(book.cover);
    return { book };
  } catch {
    return { error: '検索できませんでした' };
  }
}

// 題名検索の候補（ISBN あり）を選んだときは、ここで本の情報を確かめる
async function resolvePick(picked) {
  if (picked.found) return picked.found;
  toast('本の情報を検索しています…');
  return lookupBook(picked.isbn);
}

// 記録画面の 📷：読み取った本をタイトルに入れる
$('#scanBtn').addEventListener('click', async () => {
  const picked = await scanIsbn();
  if (!picked) return;
  if (picked.book) { // 題名検索で選んだ ISBN なしの本（電子書籍など）
    const known = bookInfo[picked.book.title];
    if (!known) enqueue('saveBook', { book: picked.book });
    $('#fTitle').value = picked.book.title;
    pendingIsbn = '';
    toast(`『${picked.book.title}』を選びました`);
    saveDraft();
    renderAddView();
    return;
  }
  const { isbn } = picked;
  // 同じ本を登録済みなら、そのタイトル（自分で直した名前かもしれない）を使う
  const known = Object.values(bookInfo).find((b) => b.isbn === isbn);
  // 検索中に保存されると前の本にメモが付いてしまうので、保存ボタンを止めておく
  const saveBtn = $('#addForm button[type="submit"]');
  saveBtn.disabled = true;
  saveBtn.textContent = '本を検索中…';
  let found;
  try {
    found = await resolvePick(picked);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = '保存';
  }
  if (found.error) { toast(found.error); return; }

  if (found.notFound) {
    if (known) {
      $('#fTitle').value = known.title;
      toast(`『${known.title}』（登録済みの本）`);
    } else {
      pendingIsbn = isbn;
      $('#fTitle').value = '';
      $('#fTitle').focus();
      toast('まだ登録されていない本です。タイトルを入力してください（本の情報は後日自動で取得します）');
    }
  } else {
    const title = known ? known.title : found.book.title;
    enqueue('saveBook', { book: bookFromLookup(title, found.book) });
    $('#fTitle').value = title;
    pendingIsbn = '';
    toast(`『${title}』を読み取りました`);
  }
  saveDraft();
  renderAddView();
});

// 本の詳細の 📷：既存の本に情報を付ける（タイトルはそのまま）
$('#bookScanBtn').addEventListener('click', async () => {
  const title = currentBook;
  const picked = await scanIsbn();
  if (!picked) return;
  if (picked.book) {
    const filled = Object.fromEntries(Object.entries(picked.book).filter(([, v]) => v)); // 空の項目で既存の情報を消さない
    enqueue('saveBook', { book: { ...(bookInfo[title] || {}), ...filled, title } });
    toast(`本の情報を取得しました（${picked.book.title}）`);
    return;
  }
  const { isbn } = picked;
  const found = await resolvePick(picked);
  if (found.error) { toast(found.error); return; }
  if (found.notFound) {
    enqueue('saveBook', { book: { ...(bookInfo[title] || {}), title, isbn, pending: 'true' } });
    toast('まだ登録されていない本です。ISBN を保存し、登録され次第自動で情報を取得します');
  } else {
    enqueue('saveBook', { book: bookFromLookup(title, found.book) });
    toast(`本の情報を取得しました（${found.book.title}）`);
  }
});

document.querySelectorAll('.shelf-toggle button').forEach((btn) => btn.addEventListener('click', () => {
  shelfMode = btn.dataset.shelf;
  LS.set('dm.shelfMode', shelfMode);
  renderShelf();
}));

$('#statusFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  shelfFilter = btn.dataset.filter;
  LS.set('dm.shelfFilter', shelfFilter);
  renderShelf();
});

$('#wishFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-wish]');
  if (!btn) return;
  wishFilter = btn.dataset.wish;
  LS.set('dm.wishFilter', wishFilter);
  renderShelf();
});

// 読みたい本を手に入れたら「読む予定」に移す
function gotBook(title) {
  saveBookPatch(title, statusPatch(title, 'want'));
  toast(`『${title}』を「${STATUS.want}」に移しました`);
}
$('#gotBtn').addEventListener('click', () => gotBook(currentBook));

// ---------- 読書の状態（本の詳細） ----------
// 状態を変えたら、開始日・読了日が空なら自動で入れる（あとから日付欄で直せる）
function statusPatch(title, status) {
  const info = bookInfo[title] || {};
  const b = books().find((x) => x.title === title);
  const patch = { status };
  // 読了にしたときは、メモがあれば最初のメモの日を開始日にする（なければ空のまま）
  if (!info.startedAt && (status === 'reading' || (status === 'done' && b && b.firstDate))) {
    patch.startedAt = (b && b.firstDate) || today();
  }
  if (status === 'done' && !info.finishedAt) patch.finishedAt = today();
  return patch;
}

$('#bookStatus').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]');
  if (!btn || !currentBook) return;
  saveBookPatch(currentBook, statusPatch(currentBook, btn.dataset.status));
  toast(`「${STATUS[btn.dataset.status]}」にしました`);
  askRatingIfDone(currentBook, btn.dataset.status);
});

// 点数（本の詳細）。スライダーは動かしている間は数字だけ変え、離したときに保存する
$('#bookRatingRange').addEventListener('input', (e) => {
  $('#bookRating').value = e.target.value;
  e.target.classList.remove('unset');
});
$('#bookRatingRange').addEventListener('change', (e) => saveRating(currentBook, e.target.value));
$('#bookRating').addEventListener('change', (e) => {
  const r = clampRating(e.target.value);
  if (r === null) { renderBook(); return; } // 空にしたときは元に戻す（消すのは「点数を消す」で）
  saveRating(currentBook, r);
});
$('#clearRatingBtn').addEventListener('click', () => {
  saveBookPatch(currentBook, { rating: '' });
  toast('点数を消しました');
});

function saveRating(title, value) {
  const r = clampRating(value);
  if (!title || r === null || r === ratingOf(title)) return;
  saveBookPatch(title, { rating: String(r) }); // 0 点が空と見なされないよう文字列で送る
}

// ---------- 点数を付ける（読了にしたとき） ----------
const ratingDialog = $('#ratingDialog');
let rateTitle = '';

function askRatingIfDone(title, status) {
  if (status !== 'done' || ratingOf(title) !== null) return;
  rateTitle = title;
  $('#rdTitle').textContent = title;
  setDialogRating(70);
  ratingDialog.showModal();
}

function setDialogRating(v) {
  $('#rdRange').value = v;
  $('#rdNum').value = v;
  $('#rdValue').textContent = v;
}

$('#rdRange').addEventListener('input', (e) => setDialogRating(e.target.value));
$('#rdNum').addEventListener('input', (e) => {
  const r = clampRating(e.target.value);
  if (r === null) return;
  $('#rdRange').value = r;
  $('#rdValue').textContent = r;
});
$('#rdLater').addEventListener('click', () => ratingDialog.close());
$('#ratingForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const r = clampRating($('#rdNum').value);
  if (r === null) { toast('0〜100 の数字を入れてください'); return; }
  saveRating(rateTitle, r);
  ratingDialog.close();
  toast(`『${rateTitle}』を ${r} 点にしました`);
});

// ---------- 表紙を撮る（表紙が見つからない本のため） ----------
// 中央を 2:3 で切り抜き、240×360 の JPEG にする。スプレッドシートのセル（5 万文字）に入るよう
// data URL が 45,000 文字以下になるまで画質を下げる
const COVER_W = 240;
const COVER_H = 360;
const COVER_MAX_CHARS = 45000;
const coverDialog = $('#coverDialog');
let coverDraft = '';

async function makeCoverDataUrl(file) {
  let img;
  try {
    // iPhone の縦向きの写真は、画素は横向きで EXIF に向きが入っている。向きを当ててから切り抜く
    img = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('この画像は読み込めませんでした'));
      el.src = URL.createObjectURL(file);
    });
  }
  const w = img.width; const h = img.height;
  const sw = Math.min(w, (h * COVER_W) / COVER_H);
  const sh = (sw * COVER_H) / COVER_W;
  const canvas = document.createElement('canvas');
  canvas.width = COVER_W; canvas.height = COVER_H;
  canvas.getContext('2d').drawImage(img, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, COVER_W, COVER_H);
  for (let q = 0.8; q >= 0.29; q -= 0.1) {
    const url = canvas.toDataURL('image/jpeg', q);
    if (url.length <= COVER_MAX_CHARS) return url;
  }
  throw new Error('画像を小さくできませんでした');
}

$('#coverBtn').addEventListener('click', () => $('#coverInput').click());
$('#coverRetake').addEventListener('click', () => $('#coverInput').click());
$('#coverInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = ''; // 同じ写真を選び直せるように
  if (!file || !currentBook) return;
  try {
    coverDraft = await makeCoverDataUrl(file);
  } catch (err) {
    toast(err.message || 'この画像は読み込めませんでした');
    return;
  }
  $('#coverPreview').src = coverDraft;
  if (!coverDialog.open) coverDialog.showModal();
});
$('#coverCancel').addEventListener('click', () => coverDialog.close());
$('#coverSave').addEventListener('click', () => {
  if (!coverDraft || !currentBook) return;
  saveBookPatch(currentBook, { cover: coverDraft });
  coverDialog.close();
  toast('表紙を登録しました');
});
$('#removeCoverBtn').addEventListener('click', () => {
  saveBookPatch(currentBook, { cover: '' });
  toast('表紙を外しました');
});

$('#doneSort').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-done-sort]');
  if (!btn) return;
  doneSort = btn.dataset.doneSort;
  LS.set('dm.doneSort', doneSort);
  renderShelf();
});
$('#bookStarted').addEventListener('change', (e) => saveBookPatch(currentBook, { startedAt: e.target.value }));
$('#bookFinished').addEventListener('change', (e) => saveBookPatch(currentBook, { finishedAt: e.target.value }));
$('#removeBookBtn').addEventListener('click', () => {
  saveBookPatch(currentBook, { status: '' });
  toast(`『${currentBook}』を本棚から外しました`);
  showView('shelf');
});

// ---------- 本を追加（メモなしで本棚に入れる） ----------
const addBookDialog = $('#addBookDialog');
let abBook = null;     // 探して見つけた本の情報
let abStatus = 'want';

function renderAddBook() {
  document.querySelectorAll('#abStatus button')
    .forEach((btn) => btn.classList.toggle('active', btn.dataset.status === abStatus));
  const meta = abBook
    ? [abBook.author, abBook.publisher, abBook.pages && `全${abBook.pages}ページ`,
      String(abBook.pending) === 'true' && `ISBN ${abBook.isbn}（本の情報は登録され次第、自動で取得します）`].filter(Boolean).join(' ／ ')
    : '';
  $('#abInfo').hidden = !meta;
  $('#abInfo').innerHTML = meta
    ? (abBook.cover ? `<img src="${esc(abBook.cover)}" alt="" referrerpolicy="no-referrer">` : '') + `<span>${esc(meta)}</span>`
    : '';
  // もう本棚にある本なら知らせる（同じ本を買ったり借りたりしないように）
  const known = books().find((b) => b.title === $('#abTitle').value.trim());
  $('#abKnown').hidden = !known || !known.status;
  if (known && known.status) $('#abKnown').textContent = `この本はもう本棚にあります（${STATUS[known.status]}）。追加すると、下で選んだステータスに変わります`;
}
$('#abTitle').addEventListener('input', renderAddBook);

$('#addBookBtn').addEventListener('click', () => {
  abBook = null;
  if (shelfFilter === 'wish') abStatus = isWish(wishFilter) ? wishFilter : 'buy';
  else abStatus = shelfFilter === 'reading' || shelfFilter === 'done' ? shelfFilter : 'want';
  $('#abTitle').value = '';
  renderAddBook();
  addBookDialog.showModal();
});
$('#abCancel').addEventListener('click', () => addBookDialog.close());
$('#abStatus').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]');
  if (!btn) return;
  abStatus = btn.dataset.status;
  renderAddBook();
});

$('#abScan').addEventListener('click', async () => {
  const picked = await scanIsbn('この本を追加');
  if (!picked) return;
  if (picked.book) {
    abBook = picked.book;
    $('#abTitle').value = picked.book.title;
  } else {
    const known = Object.values(bookInfo).find((b) => b.isbn === picked.isbn);
    const found = await resolvePick(picked);
    if (found.error) { toast(found.error); return; }
    if (found.notFound) {
      abBook = { isbn: picked.isbn, pending: 'true' };
      $('#abTitle').value = known ? known.title : '';
      if (!known) { $('#abTitle').focus(); toast('まだ登録されていない本です。タイトルを入力してください'); }
    } else {
      abBook = found.book;
      $('#abTitle').value = known ? known.title : found.book.title;
    }
  }
  renderAddBook();
});

$('#addBookForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('#abTitle').value.trim();
  if (!title) { toast('タイトルを入力してください'); return; }
  const filled = abBook ? Object.fromEntries(Object.entries(abBook).filter(([, v]) => v)) : {};
  delete filled.title;
  saveBookPatch(title, { ...filled, ...statusPatch(title, abStatus) });
  addBookDialog.close();
  toast(`『${title}』を「${STATUS[abStatus]}」に追加しました`);
  askRatingIfDone(title, abStatus);
});

// ---------- 一覧のタップ → 編集 ----------
document.addEventListener('click', (e) => {
  const memoEl = e.target.closest('.memo[data-id]');
  if (!memoEl) return;
  if (selecting && memoEl.closest('#view-book, #view-search')) toggleSelect(memoEl);
  else openEdit(memoEl.dataset.id);
});

// ---------- メモを選んで書き出す（AI に渡す） ----------
// 選んでいる間にほかの端末で消されたメモは除く
function selectedMemos() {
  return memos.filter((m) => selected.has(m.id));
}

function shownMemos() {
  return [...document.querySelectorAll('#view-book.active .memo[data-id], #view-search.active .memo[data-id]')];
}

function updateSelectBar() {
  const onAdd = $('#view-add').classList.contains('active'); // 記録画面では保存ボタンの邪魔をしない
  const show = selecting && !onAdd;
  $('#selectBar').hidden = !show;
  document.body.classList.toggle('selecting', show);
  if (!show) return;
  const n = selectedMemos().length;
  $('#exportBtn').textContent = n ? `${n}件を書き出す` : 'メモを選んでください';
  $('#exportBtn').disabled = !n;
  const shown = shownMemos();
  $('#selectAllBtn').hidden = !shown.length;
  $('#selectAllBtn').textContent = shown.every((el) => selected.has(el.dataset.id)) ? 'すべて外す' : 'すべて選択';
}

function toggleSelect(memoEl) {
  const { id } = memoEl.dataset;
  if (!selected.delete(id)) selected.add(id);
  memoEl.querySelector('.memo-check').checked = selected.has(id);
  updateSelectBar();
}

function setSelecting(on) {
  selecting = on;
  if (!on) selected.clear();
  renderBook();
  renderSearch();
  updateSelectBar();
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-select-start]')) setSelecting(true);
});
$('#selectCancel').addEventListener('click', () => setSelecting(false));
$('#selectAllBtn').addEventListener('click', () => {
  const shown = shownMemos();
  const all = shown.every((el) => selected.has(el.dataset.id));
  shown.forEach((el) => {
    if (all) selected.delete(el.dataset.id); else selected.add(el.dataset.id);
    el.querySelector('.memo-check').checked = !all;
  });
  updateSelectBar();
});

const exportDialog = $('#exportDialog');
let exportPrompt = LS.get('dm.exportPrompt', 'summary');
let exportMemos = [];

// 案内はダイアログの中に出す（トーストはダイアログの裏に隠れる）
function exportStatus(msg) {
  $('#exStatus').textContent = msg;
  $('#exStatus').hidden = !msg;
  if (msg) $('#exStatus').scrollIntoView({ block: 'nearest' });
}

function countExport() {
  $('#exCount').textContent = `（メモ${exportMemos.length}件・${$('#exText').value.length}文字）`;
}

function renderExport() {
  const chosen = EXPORT_PROMPTS.find((p) => p.key === exportPrompt) || EXPORT_PROMPTS[0];
  $('#exPrompts').innerHTML = EXPORT_PROMPTS
    .map((p) => `<button type="button" class="chip ${p === chosen ? 'on' : ''}" data-prompt="${p.key}" aria-pressed="${p === chosen}">${p.label}</button>`)
    .join('');
  const custom = chosen.key === 'custom';
  $('#exCustomField').hidden = !custom;
  $('#exText').value = buildExport(exportMemos, { bookInfo, photoTexts, instruction: custom ? $('#exCustom').value : chosen.text });
  exportStatus('');
  countExport();
}

function openExport() {
  exportMemos = selectedMemos();
  if (!exportMemos.length) return;
  $('#exCustom').value = LS.get('dm.exportCustom', '');
  $('#exShare').hidden = !navigator.share;
  renderExport();
  exportDialog.showModal();
  $('#exText').scrollTop = 0;
}

$('#exportBtn').addEventListener('click', openExport);
$('#exClose').addEventListener('click', () => exportDialog.close());
$('#exPrompts').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-prompt]');
  if (!btn || btn.classList.contains('on')) return; // 同じ指示の押し直しで、手直しした中身を消さない
  exportPrompt = btn.dataset.prompt;
  LS.set('dm.exportPrompt', exportPrompt);
  renderExport();
});
$('#exCustom').addEventListener('input', () => {
  LS.set('dm.exportCustom', $('#exCustom').value);
  renderExport();
});
$('#exText').addEventListener('input', () => { exportStatus(''); countExport(); });

$('#exCopy').addEventListener('click', async () => {
  const area = $('#exText');
  try {
    await navigator.clipboard.writeText(area.value);
    exportStatus('✓ コピーしました。AI のアプリに貼り付けてください');
  } catch {
    area.focus();
    area.setSelectionRange(0, area.value.length);
    exportStatus('自動でコピーできませんでした。選択された文章を手動でコピーしてください');
  }
});

async function shareExport(data) {
  try {
    await navigator.share(data);
  } catch (err) {
    if (err.name !== 'AbortError') exportStatus('共有できませんでした。「コピー」を使ってください');
  }
}
$('#exShare').addEventListener('click', () => shareExport({ text: $('#exText').value }));

$('#exSave').addEventListener('click', () => {
  const file = new File([$('#exText').value], `読書メモ_${today()}.md`, { type: 'text/plain' });
  // iPhone のホーム画面アプリはダウンロードが不安定なので、共有画面の「"ファイル"に保存」を使う
  if (isIOS && navigator.canShare && navigator.canShare({ files: [file] })) {
    shareExport({ files: [file] });
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  exportStatus(`${file.name} を保存しました`);
});

// ---------- ステータスを選ぶ（本棚・記録画面の印をタップ） ----------
const statusDialog = $('#statusDialog');
let pickTitle = '';

document.addEventListener('click', (e) => {
  const pick = e.target.closest('[data-pick]');
  if (!pick) return;
  e.stopPropagation(); // 本の詳細は開かない
  pickTitle = pick.dataset.pick;
  const b = books().find((x) => x.title === pickTitle);
  const current = b ? b.status : statusOf(pickTitle, 0);
  $('#sdTitle').textContent = pickTitle;
  document.querySelectorAll('#sdOptions button')
    .forEach((btn) => btn.classList.toggle('active', btn.dataset.status === current));
  statusDialog.showModal();
}, true);
$('#sdOptions').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-status]');
  if (!btn || !pickTitle) return;
  saveBookPatch(pickTitle, statusPatch(pickTitle, btn.dataset.status));
  statusDialog.close();
  toast(`『${pickTitle}』を「${STATUS[btn.dataset.status]}」にしました`);
  askRatingIfDone(pickTitle, btn.dataset.status);
});
$('#sdCancel').addEventListener('click', () => statusDialog.close());

$('#shelfList').addEventListener('click', (e) => {
  const got = e.target.closest('[data-got]');
  if (got) { gotBook(got.dataset.got); return; }
  const el = e.target.closest('[data-title]');
  if (el) openBook(el.dataset.title);
});
$('#backBtn').addEventListener('click', () => showView('shelf'));
$('#bookAddBtn').addEventListener('click', () => {
  $('#fTitle').value = currentBook;
  saveDraft();
  renderAddView();
  showView('add');
  $('#fPage').focus();
});
document.querySelectorAll('#view-book .sort-toggle button').forEach((b) => b.addEventListener('click', () => {
  bookSort = b.dataset.sort;
  renderBook();
}));

$('#searchInput').addEventListener('input', renderSearch);
$('#tagCloud').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-tag]');
  if (!chip) return;
  searchTag = searchTag === chip.dataset.tag ? '' : chip.dataset.tag;
  renderSearch();
});

document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.view === 'shelf' && document.querySelector('#view-book.active')) { showView('shelf'); return; }
  showView(b.dataset.view);
}));

// ---------- 編集ダイアログ ----------
let editingId = null;
let reverting = false; // 「元の文に戻す」を押した（保存したときに AI 整形を取り消す）
const editDialog = $('#editDialog');

$('#revertBtn').addEventListener('click', () => {
  const m = memos.find((x) => x.id === editingId);
  if (!m || !m.rawMemo) return;
  editForm.memo.value = m.rawMemo;
  reverting = true;
  $('#revertBtn').hidden = true;
  toast('元の文に戻しました。保存すると確定します');
});
const editForm = $('#editForm');
const deleteBtn = $('#deleteBtn');
const editPhotos = photoPicker('e', editForm, () => {});

function openEdit(id) {
  const m = memos.find((x) => x.id === id);
  if (!m) return;
  editingId = id;
  editForm.title.value = m.title;
  editForm.date.value = m.date;
  editForm.page.value = m.page;
  editForm.memo.value = m.memo;
  editForm.tags.value = m.tags.join(' ');
  editPhotos.set(m.photos || []);
  reverting = false;
  $('#revertBtn').hidden = !m.rawMemo;
  deleteBtn.textContent = '削除';
  deleteBtn.dataset.armed = '';
  editDialog.showModal();
}

editForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (editPhotos.busy) return;
  const m = memos.find((x) => x.id === editingId);
  if (!m) { editDialog.close(); return; }
  const title = editForm.title.value.trim();
  if (!title) { toast('タイトルを入力してください'); return; }
  // AI の状態と元の文は送らない（サーバーの値を残す）。「元の文に戻す」を押したときだけ送る
  const { aiState, rawMemo, photos: had = [], ...rest } = m;
  const photos = editPhotos.ids;
  const photosChanged = photos.join() !== had.join();
  enqueue('update', {
    memo: {
      ...rest, title, date: editForm.date.value, page: editForm.page.value.trim(),
      memo: editForm.memo.value.trim(), tags: parseTags(editForm.tags.value),
      ...(reverting && { rawMemo: '', aiState: 'reverted' }),
      ...(photosChanged && { photos }),
    },
  });
  photos.filter((id) => !had.includes(id)).forEach((id) => enqueue('savePhoto', { id, memoId: m.id }));
  // タイトルを直したら、本の情報（著者・表紙・読書の状態など）も新しいタイトルに引き継ぐ
  if (title !== m.title && bookInfo[m.title] && !bookInfo[title]) {
    enqueue('saveBook', { book: { ...bookInfo[m.title], title } });
  }
  // 古いタイトルのメモがなくなったら、古い本が本棚に残らないよう状態を外す
  if (title !== m.title && STATUS[(bookInfo[m.title] || {}).status] && !memos.some((x) => x.title === m.title)) {
    saveBookPatch(m.title, { status: '' });
  }
  if (currentBook === m.title && title !== m.title) currentBook = title;
  editDialog.close();
  toast('更新しました');
});

deleteBtn.addEventListener('click', () => {
  // 誤タップ防止のため 2 回タップで削除
  if (!deleteBtn.dataset.armed) {
    deleteBtn.dataset.armed = '1';
    deleteBtn.textContent = 'もう一度タップで削除';
    return;
  }
  enqueue('delete', { id: editingId });
  editDialog.close();
  toast('削除しました');
});
$('#cancelEdit').addEventListener('click', () => editDialog.close());

// ---------- 設定ダイアログ ----------
const settingsDialog = $('#settingsDialog');
const settingsForm = $('#settingsForm');

let installPrompt = null;

// 設定コード：URL と合言葉を 1 つの文字列にまとめたもの（DM1-<base64url>）。設定リンクにも埋め込む
function encodeSetup(s) {
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify({ a: s.api, t: s.token }))));
  return 'DM1-' + b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeSetup(text) {
  const m = String(text || '').match(/DM1-([A-Za-z0-9_-]+)/);
  if (!m) return null;
  try {
    let b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const o = JSON.parse(decodeURIComponent(escape(atob(b64))));
    return o.a && o.t ? { api: o.a, token: o.t } : null;
  } catch {
    return null;
  }
}

function setupLink() {
  // # 以降はサーバーに送られない
  return location.origin + location.pathname + '#setup=' + encodeSetup(settings);
}

// 設定コード欄 → 直接入力欄 の順に読む
function formSettings() {
  const fromCode = decodeSetup($('#setupCode').value);
  if (fromCode) return fromCode;
  const api = settingsForm.api.value.trim();
  const token = settingsForm.token.value.trim();
  return api && token ? { api, token } : null;
}

const scriptCache = {};
function loadScript(src) {
  if (!scriptCache[src]) {
    scriptCache[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => { delete scriptCache[src]; reject(new Error('読み込めませんでした: ' + src)); };
      document.head.append(s);
    });
  }
  return scriptCache[src];
}

let settingsNotice = ''; // 設定画面の上に出すお知らせ（インストール案内を描き直しても消えないよう保持）

function renderInstallBox() {
  const parts = settingsNotice ? [settingsNotice] : [];
  if (!isStandalone) {
    if (isIOS) {
      // 下の共有欄は画面外になりやすいので、コピーボタンは案内の中に置く
      parts.push('<b>アプリとして使うには</b><ol>'
        + (configured()
          ? '<li><button type="button" id="copyCodeTop">設定コードをコピー</button></li>'
          : '<li>先に下の欄で設定を済ませる</li>')
        + '<li>Safari の共有ボタン →「ホーム画面に追加」</li>'
        + '<li>ホーム画面のアプリを開き、設定画面で「📋 貼り付け」→「保存」</li></ol>'
        + '<small>ホーム画面のアプリは Safari と設定が別になるため、もう一度貼り付けが必要です。</small>');
    } else if (installPrompt) {
      parts.push('<button type="button" id="installBtn">このパソコンにアプリとしてインストール</button>');
    } else {
      parts.push('パソコンの Chrome / Edge では、アドレスバー右端の「アプリをインストール」アイコンからアプリとして追加できます。');
    }
  }
  const box = $('#installBox');
  box.hidden = !parts.length;
  box.innerHTML = parts.join('<hr>');
}

async function renderShareBox() {
  const box = $('#shareBox');
  box.hidden = !configured();
  if (!configured()) return;
  try {
    await loadScript('vendor/qrcode-generator-1.4.4.js');
    const qr = window.qrcode(0, 'M');
    qr.addData(setupLink());
    qr.make();
    $('#qrBox').innerHTML = qr.createSvgTag(4, 2);
  } catch {
    $('#qrBox').textContent = '';
  }
}

function openSettings(notice = '') {
  settingsForm.api.value = settings.api;
  settingsForm.token.value = settings.token;
  $('#setupCode').value = '';
  $('#testResult').textContent = '';
  settingsNotice = notice;
  renderInstallBox();
  renderShareBox();
  if (!settingsDialog.open) settingsDialog.showModal();
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // クリップボード API が使えないときの代替
    const ta = document.createElement('textarea');
    ta.value = text;
    settingsForm.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(`${label}をコピーしました`);
}

$('#settingsBtn').addEventListener('click', () => openSettings());
$('#cancelSettings').addEventListener('click', () => settingsDialog.close());
$('#copyCode').addEventListener('click', () => copyText(encodeSetup(settings), '設定コード'));
$('#copyLink').addEventListener('click', () => copyText(setupLink(), '設定リンク'));

$('#pasteCode').addEventListener('click', async () => {
  try {
    $('#setupCode').value = (await navigator.clipboard.readText()).trim();
    $('#testResult').textContent = decodeSetup($('#setupCode').value)
      ? '設定コードを読み取りました。「保存」を押してください'
      : 'クリップボードに設定コードがありません';
  } catch {
    toast('欄を長押しして「ペースト」してください');
  }
});

$('#installBox').addEventListener('click', async (e) => {
  if (e.target.id === 'copyCodeTop') {
    await copyText(encodeSetup(settings), '設定コード');
    e.target.textContent = '✓ コピーしました';
    return;
  }
  if (e.target.id !== 'installBtn' || !installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  renderInstallBox();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  if (settingsDialog.open) renderInstallBox();
});

settingsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const next = formSettings();
  if (!next) { $('#testResult').textContent = '設定コードか、URL と合言葉を入力してください'; return; }
  settings = next;
  LS.set('dm.settings', settings);
  settingsDialog.close();
  toast('設定を保存しました');
  refresh(true);
});

$('#testBtn').addEventListener('click', async () => {
  const out = $('#testResult');
  const saved = settings;
  settings = formSettings() || settings;
  out.textContent = '接続中…';
  try {
    const res = await api('list');
    out.textContent = res.ok ? `接続できました（メモ ${res.memos.length} 件）` : `エラー: ${res.error}`;
  } catch (err) {
    out.textContent = `接続できません: ${err.message}`;
  } finally {
    settings = saved;
  }
});

// ---------- 起動 ----------
(function init() {
  const draft = LS.get('dm.draft', null);
  $('#fTitle').value = (draft && draft.title) || LS.get('dm.lastTitle', '');
  // 書きかけのメモがあるときだけ下書きの日付を使う（前日の日付が残らないように）
  $('#fDate').value = (draft && draft.memo && draft.date) || today();
  if (draft) {
    $('#fPage').value = draft.page || '';
    $('#fMemo').value = draft.memo || '';
    $('#fTags').value = draft.tags || '';
    addPhotos.set(draft.photos || []);
  }
  memos = memos.map(normalize);
  renderAll();
  Photos.clean(new Set([...memos.flatMap((m) => m.photos || []), ...queue.map((op) => op.payload.id), ...addPhotos.ids])).catch(() => {});

  // 設定リンク（…#setup=DM1-…）から開かれたら、その設定を取り込んでリンクの痕跡を消す
  const fromLink = location.hash.startsWith('#setup=') ? decodeSetup(location.hash) : null;
  if (location.hash.startsWith('#setup=')) history.replaceState(null, '', location.pathname + location.search);
  if (fromLink) {
    settings = fromLink;
    LS.set('dm.settings', settings);
    openSettings('<b>この端末の設定が完了しました。</b>');
    refresh(true);
  } else if (!configured()) {
    openSettings();
  } else {
    refresh(true);
  }

  window.addEventListener('online', () => refresh(true));
  window.addEventListener('offline', updateBadge);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh();
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
