/* RadarAPI — cliente da Shopee Affiliate Open API (Brasil).
 *   POST https://open-api.affiliate.shopee.com.br/graphql
 *   Authorization: SHA256 Credential={AppId}, Timestamp={unix}, Signature=sha256hex(AppId + Timestamp + Payload + Secret)
 *   (Payload = corpo JSON EXATO enviado.)
 * As credenciais ficam só em storage.local ("radarPetAff"); nunca no código da extensão.
 */
(function (root) {
  'use strict';
  const ENDPOINT = 'https://open-api.affiliate.shopee.com.br/graphql';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const PAGE_LIMIT = 50;      // máximo que a API aceita por página ("the maximum limit is 50")
  const SYS_RETRY = [2000, 4000, 8000];   // pausas antes de repetir a mesma consulta após "10000 System Error"
  const TIMEOUT_MS = 30000;   // uma chamada travada não pode segurar a execução inteira
  const stats = { calls: 0, ms: 0, e10030: 0, e10000: 0, e11001: 0, timeouts: 0 };   // para o log: onde o tempo está indo
  const timeoutSignal = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(TIMEOUT_MS) : undefined);

  const ERRORS = {
    10020: 'Assinatura/credencial recusada: confira App ID e Secret (e se o relógio do computador está certo). O app também pode ter sido desativado.',
    10030: 'Limite de requisições da API atingido. Aguarde alguns minutos.',
    10031: 'Acesso negado pela API.',
    10032: 'ID de afiliado inválido.',
    10033: 'Conta de afiliado congelada.',
    10034: 'ID de afiliado na lista negra da Shopee.',
    10035: 'Sua conta ainda não tem acesso à Open API da Shopee Afiliados.',
    11000: 'Erro de negócio retornado pela API.',
    11001: 'Parâmetros inválidos na consulta.'
  };

  function apiError(code, message, extra) { const e = new Error(message); e.code = code; return Object.assign(e, extra || {}); }

  async function getCreds() { return (await browser.storage.local.get('radarPetAff')).radarPetAff || {}; }
  async function isConfigured() { const c = await getCreds(); return !!(c.appId && c.secret); }

  async function sha256hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Uma chamada por vez, com folga entre elas (a API tem limite de taxa: erro 10030).
  let chain = Promise.resolve(), lastAt = 0;
  const GAP_MS = 350;
  function throttled(fn) {
    const job = chain.then(async () => { const w = lastAt + GAP_MS - Date.now(); if (w > 0) await sleep(w); try { return await fn(); } finally { lastAt = Date.now(); } });
    chain = job.catch(() => {});
    return job;
  }

  async function call(query, opts) {
    const retries = (opts && opts.retries) ?? 2;
    const c = await getCreds();
    if (!c.appId || !c.secret) throw apiError('NO_CREDS', 'Configure o App ID e o Secret da API de Afiliados (Histórico › Conta de afiliado).');
    const payload = JSON.stringify({ query });   // a MESMA string vai na assinatura e no corpo

    for (let attempt = 0; ; attempt++) {
      const out = await throttled(async () => {
        const ts = Math.floor(Date.now() / 1000);
        const sig = await sha256hex(String(c.appId) + ts + payload + c.secret);
        let res; const t0 = Date.now(); stats.calls++;
        try {
          res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `SHA256 Credential=${c.appId}, Timestamp=${ts}, Signature=${sig}` },
            body: payload, signal: timeoutSignal()
          });
        } catch (e) {
          stats.ms += Date.now() - t0;
          if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) { stats.timeouts++; throw apiError('NETWORK', `A API da Shopee não respondeu em ${TIMEOUT_MS / 1000} s.`); }
          throw apiError('NETWORK', 'Sem acesso à API da Shopee (' + ((e && e.message) || e) + '). Se persistir, em about:addons › Radar › Permissões, permita o acesso a open-api.affiliate.shopee.com.br.');
        }
        let json = null; try { json = await res.json(); } catch (e) {}
        stats.ms += Date.now() - t0;
        return { res, json };
      });

      const { res, json } = out;
      const err = json && json.errors && json.errors[0];
      if (err) {
        const code = Number((err.extensions && err.extensions.code) || err.code) || null;
        if (code === 10030) stats.e10030++; else if (code === 10000) stats.e10000++; else if (code === 11001) stats.e11001++;
        if (code === 10030 && attempt < retries) { await sleep(2500 * (attempt + 1)); continue; }
        const known = code && ERRORS[code];
        const raw = String(err.message || (err.extensions && err.extensions.message) || '').trim();
        // Mostra também o motivo exato devolvido pela API (ex.: "Params Error: ..."), que ajuda a diagnosticar.
        throw apiError(code || 'GRAPHQL', known ? (raw && !ERRORS[code].includes(raw) ? `${known} [API: ${raw}]` : known) : (raw || 'Erro da API'), { raw });
      }
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(2500 * (attempt + 1)); continue; }
        throw apiError('HTTP' + res.status, `A API respondeu HTTP ${res.status}.`);
      }
      if (!json || !json.data) throw apiError('EMPTY', 'Resposta vazia da API.');
      return json.data;
    }
  }

  // ---------- normalização ----------
  const brl = (n) => 'R$' + Number(n).toFixed(2).replace('.', ',');
  const numOrNull = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const canonUrl = (shopId, itemId) => `https://shopee.com.br/product/${shopId}/${itemId}`;

  function toItem(n) {
    const price = numOrNull(n.priceMin) ?? numOrNull(n.priceMax) ?? 0;
    const rate = numOrNull(n.commissionRate);
    const disc = numOrNull(n.priceDiscountRate);
    return {
      title: n.productName || '', cardText: n.productName || '',
      price: brl(price), oldPrice: '', claimedDiscount: disc ? disc + '%' : '',
      rating: numOrNull(n.ratingStar), verifiedDiscount: 0,
      url: canonUrl(n.shopId, n.itemId), image: n.imageUrl || '', capturedAt: new Date().toISOString(),
      // afiliado
      src: 'api', itemId: numOrNull(n.itemId), shopId: numOrNull(n.shopId), sales: numOrNull(n.sales),
      commissionRate: rate, sellerRate: numOrNull(n.sellerCommissionRate), shopeeRate: numOrNull(n.shopeeCommissionRate),
      commission: numOrNull(n.commission) ?? (rate !== null && price ? Math.round(price * rate * 100) / 100 : null),
      shopName: n.shopName || '', shopType: n.shopType || null, offerLink: n.offerLink || '', priceMax: numOrNull(n.priceMax)
    };
  }

  // ---------- produtos ----------
  const F_FULL = 'itemId shopId productName imageUrl priceMin priceMax priceDiscountRate ratingStar sales commissionRate sellerCommissionRate shopeeCommissionRate commission shopName shopType productLink offerLink';
  const F_BASIC = 'itemId shopId productName imageUrl priceMin priceMax priceDiscountRate ratingStar sales commissionRate shopName productLink offerLink';

  const F_MIN = 'itemId productName priceMin';
  const FATAL = (c) => c === 'NETWORK' || c === 'NO_CREDS' || String(c).startsWith('HTTP') || [10020, 10030, 10031, 10032, 10033, 10034, 10035].includes(c);
  const notes = [];     // anotações para o log (o que precisou ser contornado)
  let learned = null;   // combinação que a API aceitou: { limit, basic, withSort } (evita repetir tentativas que falharam)

  function buildQuery(opts, c) {
    const a = [];
    if (opts.keyword) a.push(`keyword:${JSON.stringify(String(opts.keyword))}`);
    if (opts.itemId) a.push(`itemId:${Math.trunc(Number(opts.itemId))}`);
    if (opts.shopId) a.push(`shopId:${Math.trunc(Number(opts.shopId))}`);
    if (c.withSort && opts.sortType) a.push(`sortType:${Math.trunc(Number(opts.sortType))}`);
    a.push(`page:${Math.max(1, Math.trunc(Number(opts.page) || 1))}`);
    a.push(`limit:${c.limit}`);
    return `query{productOfferV2(${a.join(',')}){nodes{${c.fields || (c.basic ? F_BASIC : F_FULL)}}pageInfo{page limit hasNextPage}}}`;
  }
  const describe = (c) => `limit ${c.limit}, ${c.fields ? 'campos descobertos' : c.basic ? 'campos básicos' : 'campos completos'}, ${c.withSort ? 'com' : 'sem'} ordenação`;

  // Descobre quais campos a API aceita: parte de 3 campos e adiciona um por vez (os recusados ficam de fora).
  async function discoverFields(opts) {
    const cand = ['shopId', 'imageUrl', 'priceMax', 'priceDiscountRate', 'ratingStar', 'sales', 'commissionRate', 'sellerCommissionRate', 'shopeeCommissionRate', 'commission', 'shopName', 'shopType', 'productLink', 'offerLink'];
    const test = async (f) => {
      for (let t = 0; t < 2; t++) {       // uma falha isolada pode ser instabilidade: confirma antes de excluir o campo
        try { await call(buildQuery(Object.assign({}, opts, { page: 1 }), { limit: 5, withSort: false, fields: f }), { retries: 0 }); return true; }
        catch (e) { if (FATAL(e.code)) throw e; if (t === 0) await sleep(1500); }
      }
      return false;
    };
    let fields = F_MIN; const bad = [];
    if (!(await test(fields))) return null;
    for (const c of cand) { if (await test(fields + ' ' + c)) fields += ' ' + c; else bad.push(c); }
    return { fields, bad };
  }

  /* opts: { keyword, itemId, shopId, sortType (1 relevância, 2 vendas, 3 preço↓, 4 preço↑, 5 comissão↓), page, limit }
   * Se a API recusar (11001 parâmetros / 10000 erro interno / campo inexistente), tenta de outro jeito:
   * repete uma vez, reduz a página (50/20/10), usa campos básicos e por fim tira a ordenação. */
  async function productOffers(opts) {
    const wanted = Math.max(1, Math.min(500, Math.trunc(Number(opts.limit) || PAGE_LIMIT)));
    const limits = [...new Set([wanted, 50, 20, 10].filter((v) => v <= wanted))];
    const combos = [];
    for (const withSort of (opts.sortType ? [true, false] : [false])) for (const basic of [false, true]) for (const limit of limits) combos.push({ limit, basic, withSort });
    if (learned) combos.unshift({ limit: Math.min(learned.limit, wanted), basic: learned.basic, fields: learned.fields, withSort: learned.withSort && !!opts.sortType });

    const attempts = []; let sysCombos = 0, sawOther = false;
    for (let i = 0; i < combos.length; i++) {
      const c = combos[i];
      let r = null, lastErr = null;
      // "10000 System Error" é instabilidade da Shopee (a mesma consulta falha e passa segundos depois):
      // espera e repete a MESMA consulta, com pausas crescentes, antes de tentar variações.
      for (let t = 0; t <= SYS_RETRY.length; t++) {
        try { r = (await call(buildQuery(opts, c))).productOfferV2 || {}; break; }
        catch (e) {
          if (FATAL(e.code)) throw e;
          lastErr = e;
          attempts.push(`${describe(c)} → ${e.code}: ${String(e.raw || e.message).slice(0, 160)}`);
          if (e.code === 10000 && t < SYS_RETRY.length) { await sleep(SYS_RETRY[t]); continue; }
          break;
        }
      }
      if (r) {
        if (c.limit < wanted || c.basic || c.fields || !c.withSort) learned = c;
        if (attempts.length) { notes.push(`recuperou após ${attempts.length} falha(s) (${attempts[0]}); passou com: ${describe(c)}`); if (notes.length > 20) notes.shift(); }
        return { items: (r.nodes || []).map(toItem), hasNextPage: !!(r.pageInfo && r.pageInfo.hasNextPage), raw: r, usedLimit: c.limit, attempts };
      }
      if (lastErr.code === 10000) { if (++sysCombos >= 2) break; continue; }   // erro interno persistente: variar a consulta não ajuda
      sawOther = true;
      // "Exceeded the maximum number of page limit ... maximum limit is N": usa o N informado pela própria API.
      const mx = lastErr.code === 11001 && String(lastErr.raw || lastErr.message).match(/maximum[^0-9]{0,80}(\d{1,3})/i);
      if (mx && Number(mx[1]) >= 1 && Number(mx[1]) < c.limit) {
        const nl = Number(mx[1]);
        if (!combos.slice(i + 1).some((x) => x.limit === nl && x.basic === c.basic && x.withSort === c.withSort && x.fields === c.fields)) combos.splice(i + 1, 0, Object.assign({}, c, { limit: nl }));
      }
    }
    // Última cartada (só se houve recusa de PARÂMETROS/CAMPOS, não mera instabilidade): descobrir o que a API aceita.
    const found = sawOther ? await discoverFields(opts) : null;
    if (found) {
      for (const withSort of (opts.sortType ? [true, false] : [false])) {
        for (const limit of limits) {
          const c = { limit, withSort, fields: found.fields };
          try {
            const r = (await call(buildQuery(opts, c))).productOfferV2 || {};
            learned = c;
            notes.push(`a API recusou campos: ${found.bad.join(', ') || '(nenhum isolado)'}; usando os aceitos (${found.fields.split(' ').length} campos); ${describe(c)}`);
            return { items: (r.nodes || []).map(toItem), hasNextPage: !!(r.pageInfo && r.pageInfo.hasNextPage), raw: r, usedLimit: limit, attempts };
          } catch (e) { if (FATAL(e.code)) throw e; attempts.push(`${describe(c)} → ${e.code}: ${String(e.raw || e.message).slice(0, 80)}`); }
        }
      }
    }
    throw apiError(attempts.length ? 'ALL_FAILED' : 'UNKNOWN', `A API recusou a consulta (${attempts.length} tentativa(s)). Última: ${attempts[attempts.length - 1] || '?'}`, { attempts });
  }

  /* Relatório: testa consultas cada vez mais simples e mostra qual funciona (para achar o que a API não aceita). */
  async function diagnose(keyword) {
    const kw = keyword || 'cama pet';
    const tests = [
      ['A mínima (3 campos, limit 5, sem ordenação)', { limit: 5, withSort: false, fields: F_MIN }],
      ['B mínima + ordenação (sortType 1)', { limit: 5, withSort: true, fields: F_MIN }],
      ['C campos básicos, limit 5', { limit: 5, withSort: true, basic: true }],
      ['D campos completos, limit 5', { limit: 5, withSort: true }],
      ['E campos completos, limit 20', { limit: 20, withSort: true }],
      ['F campos completos, limit 50 (máximo da API)', { limit: 50, withSort: true }]
    ];
    const lines = [];
    for (const [name, c] of tests) {
      try { const d = await call(buildQuery({ keyword: kw, sortType: 1, page: 1 }, c), { retries: 0 }); lines.push(`✓ ${name}: OK (${((d.productOfferV2 || {}).nodes || []).length} itens)`); }
      catch (e) { lines.push(`✗ ${name}: ${e.code} ${String(e.raw || e.message).slice(0, 260)}`); if (FATAL(e.code)) break; }
    }
    return lines.join('\n');
  }

  /* Junta várias páginas até ter `want` produtos (ou acabar). onPage(items, página) é chamado a cada página. */
  async function searchPages(o) {
    const want = Math.max(1, Number(o.want) || PAGE_LIMIT), maxPages = o.maxPages || 25;
    const all = [];
    for (let page = 1; page <= maxPages && all.length < want; page++) {
      if (o.shouldStop && o.shouldStop()) break;
      const r = await productOffers({ keyword: o.keyword, sortType: o.sortType || 1, page, limit: o.limit || PAGE_LIMIT });
      if (!r.items.length) break;
      if (o.onPage) await o.onPage(r.items, page, r);
      all.push(...r.items);
      if (!r.hasNextPage) break;
    }
    return all;
  }

  async function offerFor(itemKey) {
    const [shopId, itemId] = String(itemKey).split('.');
    const r = await productOffers({ shopId, itemId, limit: 1 });
    return r.items[0] || null;
  }

  // ---------- link curto com sub-IDs (máx. 5) ----------
  const cleanSub = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
  async function shortLink(originUrl, subIds) {
    const subs = (subIds || []).map(cleanSub).filter(Boolean).slice(0, 5);
    const q = `mutation{generateShortLink(input:{originUrl:${JSON.stringify(String(originUrl))}${subs.length ? `,subIds:${JSON.stringify(subs)}` : ''}}){shortLink}}`;
    const d = await call(q);
    const link = d.generateShortLink && d.generateShortLink.shortLink;
    if (!link) throw apiError('NO_LINK', 'A API não devolveu o link curto.');
    return link;
  }

  // ---------- vendas (conversionReport) ----------
  async function conversions(opts) {
    const days = (opts && opts.days) || 30, end = Math.floor(Date.now() / 1000), start = end - days * 86400;
    const all = []; let scrollId = null;
    for (let page = 0; page < 40; page++) {   // cada scrollId vale 30 s e só pode ser usado uma vez
      const q = `query{conversionReport(purchaseTimeStart:${start},purchaseTimeEnd:${end},limit:200${scrollId ? `,scrollId:${JSON.stringify(scrollId)}` : ''}){nodes{purchaseTime clickTime conversionId totalCommission buyerType utmContent orders{orderId orderStatus items{itemId itemName itemPrice qty actualAmount itemTotalCommission shopName displayItemStatus}}}pageInfo{limit hasNextPage scrollId}}}`;
      const d = await call(q);
      const r = d.conversionReport || {};
      all.push(...(r.nodes || []));
      if (!(r.pageInfo && r.pageInfo.hasNextPage && r.pageInfo.scrollId)) break;
      scrollId = r.pageInfo.scrollId;
    }
    return all;
  }

  // ---------- teste de conexão ----------
  async function test() {
    try {
      const r = await productOffers({ keyword: 'fone', limit: 1 });
      const it = r.items[0];
      return { ok: true, message: it ? `Conexão OK. Exemplo: "${it.title.slice(0, 50)}" — comissão ${it.commissionRate !== null ? (it.commissionRate * 100).toFixed(1) + '%' : 'n/d'}.` : 'Conexão OK (a busca de teste não retornou produtos).' };
    } catch (e) {
      let message = e.message;
      if (!FATAL(e.code)) { try { message += '\nDiagnóstico:\n' + await diagnose('fone'); } catch (x) {} }
      return { ok: false, message, code: e.code };
    }
  }

  root.RadarAPI = { stats, notes, diagnose, isConfigured, getCreds, productOffers, searchPages, offerFor, shortLink, conversions, test, toItem, canonUrl, cleanSub, call };
})(typeof window !== 'undefined' ? window : globalThis);
