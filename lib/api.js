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
        let res;
        try {
          res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `SHA256 Credential=${c.appId}, Timestamp=${ts}, Signature=${sig}` },
            body: payload
          });
        } catch (e) {
          throw apiError('NETWORK', 'Sem acesso à API da Shopee (' + ((e && e.message) || e) + '). Se persistir, em about:addons › Radar › Permissões, permita o acesso a open-api.affiliate.shopee.com.br.');
        }
        let json = null; try { json = await res.json(); } catch (e) {}
        return { res, json };
      });

      const { res, json } = out;
      const err = json && json.errors && json.errors[0];
      if (err) {
        const code = Number((err.extensions && err.extensions.code) || err.code) || null;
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

  let learnedLimit = null;   // tamanho de página que a API aceitou (aprendido na primeira recusa)

  async function queryOnce(opts, limit, withSort) {
    const a = [];
    if (opts.keyword) a.push(`keyword:${JSON.stringify(String(opts.keyword))}`);
    if (opts.itemId) a.push(`itemId:${Math.trunc(Number(opts.itemId))}`);
    if (opts.shopId) a.push(`shopId:${Math.trunc(Number(opts.shopId))}`);
    if (withSort && opts.sortType) a.push(`sortType:${Math.trunc(Number(opts.sortType))}`);
    a.push(`page:${Math.max(1, Math.trunc(Number(opts.page) || 1))}`);
    a.push(`limit:${limit}`);
    const q = (f) => `query{productOfferV2(${a.join(',')}){nodes{${f}}pageInfo{page limit hasNextPage}}}`;
    let data;
    try { data = await call(q(F_FULL)); }
    catch (e) {
      // Campo inexistente no esquema do Brasil -> tenta de novo só com os campos básicos.
      if (typeof e.code === 'number' || e.code === 'NETWORK' || e.code === 'NO_CREDS' || String(e.code).startsWith('HTTP')) throw e;
      if (!/field|cannot query|unknown|validation/i.test(e.message || '')) throw e;
      data = await call(q(F_BASIC));
    }
    return data.productOfferV2 || {};
  }

  /* opts: { keyword, itemId, shopId, sortType (1 relevância, 2 vendas, 3 preço↓, 4 preço↑, 5 comissão↓), page, limit }
   * Se a API recusar os parâmetros (erro 11001), tenta páginas menores (50, 20, 10) e, no fim, sem ordenação. */
  async function productOffers(opts) {
    const wanted = Math.max(1, Math.min(500, Math.trunc(Number(opts.limit) || 60)));
    const start = learnedLimit && learnedLimit < wanted ? learnedLimit : wanted;
    const ladder = [...new Set([start, 50, 20, 10].filter((v) => v <= start))];
    let lastErr = null;
    for (const withSort of (opts.sortType ? [true, false] : [true])) {
      for (const limit of ladder) {
        try {
          const r = await queryOnce(opts, limit, withSort);
          if (limit < wanted) learnedLimit = limit;
          return { items: (r.nodes || []).map(toItem), hasNextPage: !!(r.pageInfo && r.pageInfo.hasNextPage), raw: r, usedLimit: limit };
        } catch (e) {
          if (e.code !== 11001) throw e;       // só "parâmetros inválidos" justifica tentar de outro jeito
          lastErr = e;
        }
      }
    }
    throw lastErr;
  }

  /* Junta várias páginas até ter `want` produtos (ou acabar). onPage(items, página) é chamado a cada página. */
  async function searchPages(o) {
    const want = Math.max(1, Number(o.want) || 60), maxPages = o.maxPages || 25;
    const all = [];
    for (let page = 1; page <= maxPages && all.length < want; page++) {
      if (o.shouldStop && o.shouldStop()) break;
      const r = await productOffers({ keyword: o.keyword, sortType: o.sortType || 1, page, limit: 60 });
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
    } catch (e) { return { ok: false, message: e.message, code: e.code }; }
  }

  root.RadarAPI = { isConfigured, getCreds, productOffers, searchPages, offerFor, shortLink, conversions, test, toItem, canonUrl, cleanSub, call };
})(typeof window !== 'undefined' ? window : globalThis);
