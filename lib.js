/* RadarLib — comparador de anúncios semelhantes (usado pelo scanner e pelo histórico).
 *
 * Dois anúncios só são agrupados se:
 *  1) os títulos são parecidos (pesos IDF: palavras raras valem mais que "ração", "kit"…);
 *  2) NÃO há conflito duro: quantidade/tamanho diferente (500 g x 1 kg), kit diferente (1 x 3),
 *     modelo diferente (A15 x A25), 110 V x 220 V, cachorro x gato, sabor diferente etc.;
 *  3) a mesma foto reforça a nota, mas nunca vence um conflito duro.
 */
(function (root) {
  'use strict';

  // ---------- vocabulário ----------
  const STOP = new Set((
    'de da do das dos para pra com sem e ou a o as os um uma no na nos nas pelo pela em por ao aos ' +
    'promocao oferta ofertas original originais novo nova novos novas frete gratis envio imediato pronta entrega ' +
    'full lancamento barato barata qualidade premium top melhor super mega kit combo pack conjunto produto produtos ' +
    'oficial garantia nf nota fiscal brasil nacional importado importada loja shopee unico unica ' +
    'ideal perfeito perfeita especial exclusivo exclusiva alta resistente'
  ).split(/\s+/));

  // Cor/variação visual não separa produtos (mesmo produto em várias cores).
  const COLORS = new Set((
    'preto preta branco branca azul rosa vermelho vermelha verde cinza amarelo amarela roxo roxa laranja bege ' +
    'marrom dourado dourada prata prateado prateada vinho nude transparente colorido colorida multicolor'
  ).split(/\s+/));

  // Palavras mutuamente exclusivas: cada item do conjunto é uma "classe" (sinônimos separados por espaço).
  const EXCL_RAW = [
    ['cachorro cachorros cao caes', 'gato gatos felino', 'passaro passaros ave aves', 'coelho roedor hamster'],
    ['filhote filhotes', 'adulto adultos', 'senior idoso idosos'],
    ['masculino masculina homem homens menino meninos', 'feminino feminina mulher mulheres menina meninas', 'unissex'],
    ['frango galinha', 'carne boi bovina', 'salmao', 'peixe tilapia sardinha atum', 'cordeiro ovelha', 'porco suino',
      'morango', 'chocolate cacau', 'baunilha', 'banana', 'maca', 'laranja', 'limao', 'uva', 'coco', 'menta',
      'cafe', 'abacaxi', 'manga', 'maracuja'],
    ['mini', 'pequeno pequena pequenos pequenas', 'medio media medios medias', 'grande grandes gigante']
  ];

  const UNITS = {
    kg: ['mass', 1000], kgs: ['mass', 1000], quilo: ['mass', 1000], quilos: ['mass', 1000],
    g: ['mass', 1], gr: ['mass', 1], grs: ['mass', 1], grama: ['mass', 1], gramas: ['mass', 1], mg: ['mass', 0.001],
    l: ['vol', 1000], lt: ['vol', 1000], lts: ['vol', 1000], litro: ['vol', 1000], litros: ['vol', 1000], ml: ['vol', 1],
    m: ['len', 100], mt: ['len', 100], mts: ['len', 100], metro: ['len', 100], metros: ['len', 100], cm: ['len', 1], mm: ['len', 0.1],
    gb: ['data', 1], tb: ['data', 1000], mb: ['data', 0.001],
    mah: ['s_mah', 1], w: ['s_w', 1], kw: ['s_kw', 1], v: ['s_v', 1], hz: ['s_hz', 1], mp: ['s_mp', 1], pol: ['s_pol', 1]
  };
  const UNIT_ALT = Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|');
  const QTY_RE = new RegExp(`(?<![a-z0-9.])(?:(\\d{1,3})\\s*x\\s*)?(\\d+(?:\\.\\d+)?)\\s*(${UNIT_ALT})(?![a-z])`, 'g');
  const COUNT_A = /(?<![a-z0-9.])(\d{1,3})\s*(?:un|und|unid|unids|unidade|unidades|pcs|pc|pecas|peca|pares|par|pacotes|pacote|caixas|sache|saches|capsulas|capsula|cap|tabletes|comprimidos|doses|rolos|folhas|itens|refis|refil)(?![a-z])/g;
  const COUNT_B = /(?<![a-z])(?:kit|combo|pack|conjunto|jogo|caixa|cx|leve|lote|com|contem|x)\s*(\d{1,3})(?![\d.a-z%])/g;

  const THR = { strict: 0.72, balanced: 0.60, loose: 0.48 };

  // ---------- utilidades ----------
  function norm(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/(\d),(\d)/g, '$1.$2').replace(/c\//g, 'com ').replace(/p\//g, 'para ');
  }
  function stem(w) {
    if (/\d/.test(w) || w.length <= 3) return w;
    if (w.endsWith('ns')) return w.slice(0, -2) + 'm';
    if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
    return w;
  }
  const EXCL = EXCL_RAW.map(set => set.map(cls => new Set(cls.split(' ').map(w => stem(norm(w))))));

  function parsePrice(v) {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number') return v;
    let s = String(v).replace(/[^\d.,]/g, '');
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if ((s.match(/\./g) || []).length > 1) s = s.replace(/\./g, '');
    return Number(s);
  }
  const num = (item) => (item.priceNum !== undefined && item.priceNum !== null ? Number(item.priceNum) : parsePrice(item.price));
  const fmtMoney = (n) => Number.isFinite(n) ? n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : '—';

  function imageKey(u) {
    if (!u) return '';
    let last = '';
    try { last = new URL(u).pathname.split('/').pop() || ''; } catch { last = String(u).split('?')[0].split('/').pop() || ''; }
    last = last.toLowerCase().replace(/\.(jpe?g|png|webp|avif)$/, '').replace(/(_tn|@.*)$/, '');
    return last.length >= 12 ? last : '';
  }

  // ---------- extração de características do título ----------
  const cache = new WeakMap();
  function prepare(item) {
    const hit = cache.get(item);
    if (hit && hit.title === item.title) return hit;

    let s = norm(item.title);
    const qty = {};
    let count = null;

    s = s.replace(QTY_RE, (m, mult, n, unit) => {
      const u = UNITS[unit]; if (!u) return m;
      (qty[u[0]] = qty[u[0]] || []).push(parseFloat(n) * u[1]);
      if (mult) count = Math.max(count || 1, parseInt(mult, 10));
      return ' ';
    });
    s = s.replace(COUNT_A, (m, n) => { count = Math.max(count || 1, parseInt(n, 10)); return ' '; });
    s = s.replace(COUNT_B, (m, n) => { count = Math.max(count || 1, parseInt(n, 10)); return ' '; });
    s = s.replace(/(?<![a-z0-9])20[12]\d(?![a-z0-9])/g, ' '); // anos de "lançamento"

    const raw = s.split(/[^a-z0-9]+/).filter(Boolean);
    const models = new Set();
    const seq = [];
    for (const w of raw) {
      if (/^(?=.*\d)(?=.*[a-z])[a-z0-9]{2,}$/.test(w) && !/^\d+x$/.test(w)) models.add(w);
      else if (/^\d{3,6}$/.test(w)) models.add(w);
      if (w.length < 2 || STOP.has(w) || COLORS.has(w)) continue;
      seq.push(stem(w));
    }
    const tokens = [...new Set(seq)].slice(0, 40);
    const bigrams = new Set();
    for (let i = 0; i < seq.length - 1; i++) bigrams.add(seq[i] + '_' + seq[i + 1]);

    const excl = EXCL.map(set => {
      const hits = new Set();
      set.forEach((cls, i) => { for (const w of cls) if (tokens.includes(w)) { hits.add(i); break; } });
      return hits;
    });

    const f = { title: item.title, tokens, bigrams, models, qty, count, img: imageKey(item.image), excl };
    cache.set(item, f);
    return f;
  }

  // ---------- regras de conflito (duras) ----------
  function conflicts(a, b, ctx) {
    const why = [];
    if (a.models.size && b.models.size && ![...a.models].some(m => b.models.has(m))) why.push('modelos diferentes');
    for (let i = 0; i < a.excl.length; i++) {
      const A = a.excl[i], B = b.excl[i];
      if (A.size && B.size && ![...A].some(x => B.has(x))) { why.push('variação incompatível'); break; }
    }
    // Especificações (V, W, GB, mAh…) sempre separam produtos, mesmo no modo "preço unitário".
    for (const k of new Set([...Object.keys(a.qty), ...Object.keys(b.qty)])) {
      if (!(k.startsWith('s_') || k === 'data')) continue;
      const x = a.qty[k], y = b.qty[k];
      if (x && y && !x.some(u => y.some(v => Math.abs(u - v) <= Math.max(u, v) * 0.02))) { why.push('especificação diferente'); break; }
    }
    if (ctx.useQty) {
      for (const k of ['mass', 'vol', 'len']) {
        const x = a.qty[k], y = b.qty[k];
        if (x && y && !x.some(u => y.some(v => Math.abs(u - v) <= Math.max(u, v) * 0.02))) { why.push('tamanho/peso diferente'); break; }
      }
      if ((a.count || 1) !== (b.count || 1)) why.push('quantidade do kit diferente');
    }
    return why;
  }

  // ---------- nota de similaridade (0..1) ----------
  function similarity(a, b, ctx) {
    const why = [];
    const A = new Set(a.tokens), B = new Set(b.tokens);
    let inter = 0, sa = 0, sb = 0;
    for (const t of A) { const w = ctx.idf(t); sa += w; if (B.has(t)) inter += w; }
    for (const t of B) sb += ctx.idf(t);
    const uni = sa + sb - inter, mn = Math.min(sa, sb);
    let score = 0.6 * (uni ? inter / uni : 0) + 0.4 * (mn ? inter / mn : 0);

    if (a.bigrams.size && b.bigrams.size) {
      let sh = 0; for (const g of a.bigrams) if (b.bigrams.has(g)) sh++;
      score += 0.12 * (sh / Math.min(a.bigrams.size, b.bigrams.size));
    }
    if (a.img && a.img === b.img) { score += 0.25; why.push('mesma imagem'); }
    if (a.models.size && b.models.size && [...a.models].some(m => b.models.has(m))) { score += 0.08; why.push('mesmo modelo'); }

    const c = conflicts(a, b, ctx);
    if (c.length) score -= Math.min(0.3, 0.15 * c.length); // só chega aqui no modo "ampla"
    // Quantidade citada só em um dos lados: pequena incerteza.
    if (ctx.useQty) {
      for (const k of ['mass', 'vol', 'len']) if (!!a.qty[k] !== !!b.qty[k]) { score -= 0.05; break; }
    }
    return { score: Math.max(0, Math.min(1, score)), why };
  }

  // ---------- preço unitário ----------
  function unitInfo(item) {
    const f = prepare(item), p = num(item);
    if (!Number.isFinite(p) || p <= 0) return null;
    const cnt = f.count || 1;
    for (const [k, label, div] of [['mass', 'kg', 1000], ['vol', 'L', 1000], ['len', 'm', 100]]) {
      if (f.qty[k]) return { kind: k, value: p / ((f.qty[k][0] * cnt) / div), label: 'R$/' + label };
    }
    if (cnt > 1) return { kind: 'count', value: p / cnt, label: 'R$/un' };
    return null;
  }
  function qtyLabel(item) {
    const f = prepare(item), parts = [];
    const fmt = (v, div, u) => `${+(v / div).toFixed(2)} ${u}`;
    if (f.qty.mass) parts.push(f.qty.mass[0] >= 1000 ? fmt(f.qty.mass[0], 1000, 'kg') : fmt(f.qty.mass[0], 1, 'g'));
    if (f.qty.vol) parts.push(f.qty.vol[0] >= 1000 ? fmt(f.qty.vol[0], 1000, 'L') : fmt(f.qty.vol[0], 1, 'ml'));
    if (f.qty.len) parts.push(f.qty.len[0] >= 100 ? fmt(f.qty.len[0], 100, 'm') : fmt(f.qty.len[0], 1, 'cm'));
    if (f.count && f.count > 1) parts.push(`kit ${f.count}`);
    return parts.join(' · ');
  }

  // ---------- agrupamento ----------
  function sampleMembers(ms) {
    return ms.length <= 14 ? ms : [...ms.slice(0, 9), ...ms.slice(-5)];
  }

  function groupSimilar(list, opts) {
    const o = Object.assign({ rigor: 'balanced', qtyMode: 'strict', minSize: 2 }, opts || {});
    const thr = THR[o.rigor] || THR.balanced;
    const hard = o.rigor !== 'loose';
    const feats = list.map(prepare);
    const N = list.length, df = new Map();
    feats.forEach(f => f.tokens.forEach(t => df.set(t, (df.get(t) || 0) + 1)));
    const ctx = { idf: t => Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1, useQty: o.qtyMode !== 'unit' };
    const cap = Math.max(10, N * 0.4);

    const groups = [], tokIndex = new Map(), imgIndex = new Map();
    const addIdx = (map, key, gi) => { let s = map.get(key); if (!s) map.set(key, s = new Set()); s.add(gi); };
    const index = (gi, f) => {
      f.tokens.forEach(t => { if (df.get(t) <= cap) addIdx(tokIndex, t, gi); });
      if (f.img) addIdx(imgIndex, f.img, gi);
    };

    list.forEach((item, idx) => {
      const f = feats[idx], cand = new Set();
      f.tokens.forEach(t => { const s = tokIndex.get(t); if (s) s.forEach(g => cand.add(g)); });
      if (f.img) { const s = imgIndex.get(f.img); if (s) s.forEach(g => cand.add(g)); }

      let best = null;
      for (const gi of cand) {
        const members = groups[gi].members;
        // 1) conflito duro com QUALQUER membro impede a entrada (evita "encadear" produtos diferentes).
        if (hard && members.some(m => conflicts(f, m.f, ctx).length)) continue;
        // 2) nota de similaridade contra uma amostra do grupo.
        const sample = sampleMembers(members);
        let sum = 0, max = 0;
        for (const m of sample) { const r = similarity(f, m.f, ctx).score; sum += r; if (r > max) max = r; }
        const avg = sum / sample.length;
        if (max >= thr && avg >= thr - 0.08 && (!best || avg > best.avg)) best = { gi, avg };
      }
      const entry = { item, f, idx };
      if (best) { groups[best.gi].members.push(entry); index(best.gi, f); }
      else { groups.push({ members: [entry] }); index(groups.length - 1, f); }
    });

    const out = [], singles = [];
    for (const g of groups) {
      if (g.members.length >= o.minSize) out.push(finalize(g, o, ctx, df, N));
      else singles.push(...g.members.map(m => m.item));
    }
    out.sort((a, b) => (b.spreadPct - a.spreadPct) || (b.members.length - a.members.length));
    return { groups: out, singles };
  }

  function displayWord(title, token) {
    for (const w of String(title || '').split(/\s+/)) {
      const clean = w.replace(/[^\p{L}\p{N}]/gu, '');
      if (clean && stem(norm(clean)) === token) return clean.toLowerCase();
    }
    return token;
  }

  function finalize(g, o, ctx, df, N) {
    const ms = g.members;
    const infos = ms.map(m => ({ item: m.item, f: m.f, unit: unitInfo(m.item), price: num(m.item) }));

    // Se há tamanhos/kits diferentes, compara por preço unitário (quando a unidade for a mesma).
    let unitKind = null;
    if (!ctx.useQty) {
      const kinds = {};
      infos.forEach(i => { if (i.unit) kinds[i.unit.kind] = (kinds[i.unit.kind] || 0) + 1; });
      const top = Object.entries(kinds).sort((a, b) => b[1] - a[1])[0];
      if (top && top[1] >= 2) unitKind = top[0];
    }
    const metric = (i) => unitKind ? (i.unit && i.unit.kind === unitKind ? i.unit.value : Infinity) : i.price;
    infos.sort((a, b) => {
      const x = metric(a), y = metric(b);
      if (x === y) return (a.price || 0) - (b.price || 0);
      if (!Number.isFinite(x)) return 1;
      if (!Number.isFinite(y)) return -1;
      return x - y;
    });

    const vals = infos.map(metric).filter(Number.isFinite);
    const best = vals.length ? Math.min(...vals) : NaN, worst = vals.length ? Math.max(...vals) : NaN;
    const spreadPct = vals.length > 1 && worst > 0 ? ((worst - best) / worst) * 100 : 0;

    // Confiança = média das notas entre pares (amostra de até 8 membros).
    const sm = ms.slice(0, 8);
    let sum = 0, n = 0;
    for (let i = 0; i < sm.length; i++) for (let j = i + 1; j < sm.length; j++) { sum += similarity(sm[i].f, sm[j].f, ctx).score; n++; }
    const confScore = n ? sum / n : 1;
    const conf = confScore >= 0.8 ? 'Alta' : confScore >= 0.65 ? 'Boa' : 'Moderada';

    // Termos em comum (presentes em todos), os mais raros primeiro.
    const idf = ctx.idf;
    const common = ms[0].f.tokens.filter(t => ms.every(m => m.f.tokens.includes(t)))
      .sort((a, b) => idf(b) - idf(a)).slice(0, 8).map(t => displayWord(ms[0].item.title, t));

    const sigs = new Set(infos.map(i => JSON.stringify([i.f.qty.mass, i.f.qty.vol, i.f.qty.len, i.f.count || 1])));
    const imgCount = {};
    infos.forEach(i => { if (i.f.img) imgCount[i.f.img] = (imgCount[i.f.img] || 0) + 1; });
    const sharedImage = Math.max(0, ...Object.values(imgCount));

    return {
      members: infos, conf, confScore, common, unitKind,
      unitLabel: unitKind ? (infos.find(i => i.unit && i.unit.kind === unitKind) || {}).unit.label : '',
      mixedQty: sigs.size > 1, spreadPct, bestValue: best, sharedImage: sharedImage >= 2 ? sharedImage : 0
    };
  }

  // "loja.item" a partir de qualquer formato de URL da Shopee (-i.LOJA.ITEM ou /product/LOJA/ITEM)
  function itemKey(u) {
    const t = String(u || '');
    const m = t.match(/-i\.(\d+)\.(\d+)/) || t.match(/\/product\/(\d+)\/(\d+)/) || t.match(/\/i\.(\d+)\.(\d+)/);
    return m ? m[1] + '.' + m[2] : null;
  }

  root.RadarLib = { itemKey, norm, parsePrice, fmtMoney, imageKey, analyze: prepare, unitInfo, qtyLabel, groupSimilar, similarity: (a, b, o) => {
    const ctx = { idf: () => 1, useQty: !(o && o.qtyMode === 'unit') };
    return similarity(prepare(a), prepare(b), ctx).score;
  } };
})(typeof window !== 'undefined' ? window : globalThis);
