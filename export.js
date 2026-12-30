'use strict';

// 選んだメモを、AI に渡す 1 つの文章にする（画面には触らない。tests/export.test.mjs でテストする）
const EXPORT_PROMPTS = [
  { key: 'summary', label: '要点をまとめる', text: '次の読書メモの要点をまとめてください。メモに書かれていないことは補わないでください。' },
  { key: 'themes', label: '共通するテーマを探す', text: '次の読書メモに共通するテーマを見つけ、根拠になったメモを挙げて説明してください。' },
  { key: 'essay', label: '感想文の下書き', text: '次の読書メモをもとに、読書感想文の下書きを書いてください。メモにない体験や感想は作らないでください。' },
  { key: 'custom', label: '自由に書く', text: '' },
  { key: 'none', label: '指示なし', text: '' },
];

function buildExport(memos, { bookInfo, photoTexts, instruction }) {
  // 数字で始まるページは数の順。「位置No. 99」などはその後ろ、ページなしは最後
  const rank = (m) => {
    const n = parseInt(m.page, 10);
    if (!Number.isNaN(n)) return n;
    return m.page ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER;
  };
  // 「史 上」「論（下）」のような巻は 上→中→下 の順（文字の順だと「下」が先になる）
  const volume = (title) => title.replace(/([\s（(])([上中下])(?=巻?[）)]?$)/, (_, sep, v) => sep + ('上中下'.indexOf(v) + 1));
  const byBook = new Map();
  for (const m of memos) byBook.set(m.title, [...(byBook.get(m.title) || []), m]);

  const item = (m) => {
    const page = m.page && (/^\d/.test(m.page) ? `p.${m.page}` : m.page);
    const tags = m.tags.map((t) => `#${t}`).join(' ');
    const head = [page, m.date && `（${m.date}）`, tags && page && !m.date ? ` ${tags}` : tags].filter(Boolean).join('');
    const photos = (m.photos || []).map((id) => (String(photoTexts[id] || '').trim()
      ? `[写真の文字] ${String(photoTexts[id]).trim()}` : '[写真あり・文字なし]'));
    const lines = [head, m.memo.trim(), ...photos].filter(Boolean).join('\n').split(/\r?\n/);
    return `- ${lines.join('\n  ')}`;
  };

  const sections = [...byBook.keys()].sort((a, b) => volume(a).localeCompare(volume(b), 'ja', { numeric: true })).map((title) => {
    const { author } = bookInfo[title] || {};
    const list = byBook.get(title).sort((a, b) => rank(a) - rank(b) || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return `# ${title}${author ? `（${author}）` : ''}\n\n${list.map(item).join('\n')}`;
  });
  return [instruction.trim(), ...sections].filter(Boolean).join('\n\n') + '\n';
}
