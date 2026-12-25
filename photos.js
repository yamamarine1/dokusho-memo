'use strict';

// ページの写真の保存と縮小。写真は localStorage に入らない大きさなので IndexedDB に置く。
//   meta … {id, thumb, sent, hasFull, at}（一覧に出す小さな画像。送信後も残す）
//   full … {id, data}（JPEG の data URL。送信済みのものは新しい KEEP_FULL 枚だけ残し、古いものは必要なときに取り直す）
const Photos = (() => {
  const MAX_SIDE = 2000; // 文庫の本文が読める大きさ
  const THUMB_SIDE = 240;
  const KEEP_FULL = 60;
  const DAY = 24 * 60 * 60 * 1000;
  let opening = null;

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const req = indexedDB.open('dokusho-memo', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('meta', { keyPath: 'id' });
          req.result.createObjectStore('full', { keyPath: 'id' });
        };
        req.onsuccess = () => {
          req.result.onclose = () => { opening = null; }; // iOS は裏に回ると接続を切ることがある
          resolve(req.result);
        };
        req.onerror = () => { opening = null; reject(req.error); };
      });
    }
    return opening;
  }

  // work(meta, full) を 1 つのトランザクションで行い、返した要求の結果を受け取る
  async function run(mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(['meta', 'full'], mode); } catch (err) { opening = null; reject(err); return; }
      const req = work(tx.objectStore('meta'), tx.objectStore('full'));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('写真を端末に保存できませんでした'));
    });
  }

  const meta = (id) => run('readonly', (m) => m.get(id));
  const allMeta = () => run('readonly', (m) => m.getAll());

  async function decode(src) {
    try {
      // iPhone の縦向きの写真は EXIF に向きが入っている。向きを当ててから縮める
      return await createImageBitmap(src, { imageOrientation: 'from-image' });
    } catch {
      return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(src);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('この画像は読み込めませんでした')); };
        img.src = url;
      });
    }
  }

  function shrink(img, maxSide, quality) {
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', quality);
    canvas.width = 0; // iOS は使い終わったキャンバスのメモリをなかなか返さない
    return url;
  }

  async function put(id, blob, sent) {
    const img = await decode(blob);
    const thumb = shrink(img, THUMB_SIDE, 0.7);
    const data = shrink(img, MAX_SIDE, 0.8);
    if (img.close) img.close();
    await run('readwrite', (m, f) => {
      f.put({ id, data });
      m.put({ id, thumb, sent, hasFull: true, at: Date.now() });
    });
    return { thumb, data };
  }

  // 撮った写真を縮めて端末に置く（まだ送っていない）
  async function add(id, file) {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    return put(id, file, false);
  }

  // サーバーから取った写真（base64）を端末に置く
  async function store(id, base64) {
    const blob = await (await fetch('data:image/jpeg;base64,' + base64)).blob();
    const res = await put(id, blob, true);
    await prune();
    return res;
  }

  async function full(id) {
    const rec = await run('readonly', (m, f) => f.get(id));
    return rec ? rec.data : '';
  }

  async function markSent(id) {
    const rec = await meta(id);
    if (rec) await run('readwrite', (m) => m.put({ ...rec, sent: true }));
    await prune();
  }

  async function remove(ids) {
    if (ids.length) await run('readwrite', (m, f) => { ids.forEach((id) => { m.delete(id); f.delete(id); }); });
  }

  async function prune() {
    const old = (await allMeta()).filter((r) => r.sent && r.hasFull).sort((a, b) => b.at - a.at).slice(KEEP_FULL);
    if (old.length) await run('readwrite', (m, f) => { old.forEach((r) => { f.delete(r.id); m.put({ ...r, hasFull: false }); }); });
  }

  // どこからも使われていない写真を片付ける。ほかの画面で撮っている途中のものを消さないよう 1 日待つ
  async function clean(used) {
    await remove((await allMeta()).filter((r) => !used.has(r.id) && Date.now() - r.at > DAY).map((r) => r.id));
  }

  return { add, store, full, meta, markSent, remove, clean };
})();
