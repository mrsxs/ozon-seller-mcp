// A product asked for with the wrong shop's credentials: Ozon answers 200-but-empty or 404,
// none of which says "wrong shop". The results must.
import assert from 'node:assert/strict';
import test from 'node:test';
import { callTool } from '../src/tools.js';
import { json, mockOzon, parse, withEnv } from './helpers.js';

const SHOPS = JSON.stringify([
  { name: 'alpha', client_id: '101', api_key: 'alpha-secret-key' },
  { name: 'beta', client_id: '202', api_key: 'beta-secret-key' },
  { name: 'ads-only', perf_client_id: 'x@advertising.performance.ozon.ru', perf_client_secret: 'ads-secret-value' },
]);
const SKUS = ['111', '222', '333'];
const QUERIES = '/v1/analytics/product-queries';
const PERIOD = { date_from: '2026-12-01T00:00:00Z', date_to: '2026-12-20T00:00:00Z', page_size: 100, skus: SKUS };

// SKUs exist only in beta (Client-Id 202).
const routes = () => {
  const own = (init) => init.headers['Client-Id'] === '202';
  const calls = mockOzon({
    '/v3/product/info/list': () => (own(calls.at(-1).init) ? { items: SKUS.map((sku, i) => ({ id: i + 1, name: 'x', sources: [{ sku: Number(sku) }] })) } : { items: [] }),
    '/v4/product/info/attributes': () => (own(calls.at(-1).init) ? { result: [{ id: 9 }] } : json({ code: 5, message: 'nf' }, 404)),
    '/v3/product/list': () => ({ result: { items: [], total: 0, last_id: '' } }),
    [QUERIES]: () => (own(calls.at(-1).init) ? { items: [{ sku: '111' }] } : json({ code: 5, message: 'not found' }, 404)),
    [`${QUERIES}/details`]: () => json({ code: 5, message: 'not found' }, 404),
    '/v1/product/import/prices': () => json({ code: 5, message: 'nf' }, 404),
    '/v1/seller/info': () => json({ message: 'denied' }, 403),
  });
  return calls;
};
const api = async (endpoint, body, extra = {}) => callTool('ozon_api_call', { endpoint, body, ...extra });

test('not in shop: an empty product lookup names the shop used and the shops left to try', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    routes();
    for (const result of [
      await api('/v3/product/info/list', { sku: SKUS }),
      await callTool('ozon_product_detail', { skus: SKUS }),
      await callTool('ozon_product_overview', { offer_ids: ['A-1'] }),
    ]) {
      const { hint } = parse(result);
      assert.match(hint, /店铺「alpha」（Client-Id 101）/);
      assert.match(hint, /shop 参数.*beta/);
      assert.doesNotMatch(hint, /ads-only/, 'a shop without Seller API credentials cannot be tried');
    }
    const found = parse(await api('/v3/product/info/list', { sku: SKUS }, { shop: 'beta' }));
    assert.equal(found.data.items.length, 3);
    assert.equal(found.hint, undefined);
  });
});

test('not in shop: a 404 on named products points at the shop', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    routes();
    const missing = await api('/v4/product/info/attributes', { filter: { sku: SKUS, visibility: 'ALL' }, limit: 3 });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /HTTP 404.*店铺「alpha」.*beta/);

    for (const [path, body] of [[QUERIES, PERIOD], [`${QUERIES}/details`, { ...PERIOD, limit_by_sku: 15 }]]) {
      const denied = (await api(path, { ...body, sort_by: 'BY_SEARCHES' })).content[0].text;
      assert.match(denied, /HTTP 404.*店铺「alpha」.*beta/);
    }
  });
});

test('not in shop: a single shop is told which Client-Id was used', async () => {
  await withEnv({ OZON_CLIENT_ID: '777' }, async () => {
    routes();
    const { hint } = parse(await api('/v3/product/info/list', { sku: SKUS }));
    assert.match(hint, /Client-Id 777/);
    assert.doesNotMatch(hint, /shop 参数/);
  });
});

test('not in shop: no shop advice for writes, or for requests that name no product', async () => {
  await withEnv({ OZON_SHOPS: SHOPS, OZON_READ_ONLY: 'false' }, async () => {
    routes();
    // Suggesting another shop for a failed price change would invite changing the wrong shop.
    const write = await api('/v1/product/import/prices', { prices: [{ offer_id: 'A-1', price: '10' }] });
    assert.match(write.content[0].text, /HTTP 404/);
    assert.doesNotMatch(write.content[0].text, /beta/);
    const info = await api('/v1/seller/info', {});
    assert.match(info.content[0].text, /HTTP 403/);
    assert.doesNotMatch(info.content[0].text, /beta/);
    assert.equal(parse(await callTool('ozon_product_overview', {})).hint, undefined);
  });
});

test('not in shop: an empty later page or a narrower visibility filter says nothing about the shop', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    routes();
    for (const args of [{ offer_ids: ['A-1'], last_id: 'abc' }, { offer_ids: ['A-1'], visibility: 'EMPTY_STOCK' }]) {
      assert.equal(parse(await callTool('ozon_product_overview', args)).hint, undefined, JSON.stringify(args));
    }
    const list = (extra, filter = {}) => api('/v3/product/list', { filter: { offer_id: ['A-1'], ...filter }, limit: 10, ...extra });
    assert.equal(parse(await list({ last_id: 'abc' })).hint, undefined);
    assert.equal(parse(await list({}, { visibility: 'ARCHIVED' })).hint, undefined);
    const narrowed = await api('/v4/product/info/attributes', { filter: { sku: SKUS, visibility: 'ARCHIVED' }, limit: 3 });
    assert.doesNotMatch(narrowed.content[0].text, /beta/);
  });
});

test('not in shop: where visibility=ALL applies, the hint says archived products are left out', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    routes();
    const attrs = await api('/v4/product/info/attributes', { filter: { sku: SKUS, visibility: 'ALL' }, limit: 3 });
    assert.match(attrs.content[0].text, /归档.*ARCHIVED/);
    assert.match(parse(await callTool('ozon_product_overview', { offer_ids: ['A-1'] })).hint, /归档.*ARCHIVED/);
    // /v3/product/info/list has no visibility filter.
    assert.doesNotMatch(parse(await api('/v3/product/info/list', { sku: SKUS })).hint, /ARCHIVED/);
  });
});

test('not in shop: a follow-up call that fails for a product already found does not blame the shop', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    mockOzon({
      '/v3/product/info/list': () => ({ items: [{ id: 9, sku: 111, sources: [{ sku: 111 }], is_archived: true }] }),
      '/v4/product/info/attributes': () => json({ code: 5, message: 'nf' }, 404),
      '/v5/product/info/prices': () => json({ code: 7, message: 'denied' }, 403),
      '/v2/product/info/stocks-by-warehouse/fbs': () => ({ products: [] }),
      '/v1/product/info/stocks-by-warehouse/fbo': () => ({ products: [] }),
    });
    const out = parse(await callTool('ozon_product_detail', { skus: ['111'] }));
    assert.equal(out.count, 1);
    assert.equal(out.hint, undefined);
    assert.equal(out.notes.length, 2);
    assert.doesNotMatch(out.notes.join('\n'), /beta|没有找到/);
  });
});

test('not in shop: every spelling of the product filter is recognised', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    const denied = () => json({ code: 5, message: 'not found' }, 404);
    mockOzon({ '/v1/product/info/stocks-by-warehouse/fbo': denied, '/v1/product/action/timer/status': denied, '/v2/review/list': denied });
    for (const [path, body] of [
      ['/v1/product/info/stocks-by-warehouse/fbo', { offer_ids: ['A-1'], limit: 10 }],
      ['/v1/product/action/timer/status', { product_ids: ['9'] }],
      ['/v2/review/list', { filters: { skus: ['111'] }, limit: 20 }],
    ]) {
      const { text } = (await api(path, body)).content[0];
      assert.match(text, /HTTP 404.*店铺「alpha」.*beta/, `${path}: ${text}`);
    }
  });
});

test('not in shop: products missing from a partial answer are named', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    const item = { id: 9, offer_id: 'A-1', sku: 111, sources: [{ sku: 111 }, { sku: 112 }] };
    mockOzon({
      '/v3/product/info/list': () => ({ items: [item] }),
      '/v4/product/info/attributes': () => ({ result: [{ id: 9, offer_id: 'A-1', sku: 111 }] }),
      '/v5/product/info/prices': () => ({ items: [{ product_id: 9, offer_id: 'A-1' }] }),
      '/v2/product/info/stocks-by-warehouse/fbs': () => ({ products: [] }),
      '/v1/product/info/stocks-by-warehouse/fbo': () => ({ products: [] }),
    });
    const detail = parse(await callTool('ozon_product_detail', { skus: ['111', '222'] }));
    assert.equal(detail.count, 1);
    assert.match(detail.hint, /没有找到[^。]*222.*店铺「alpha」.*beta/);
    assert.doesNotMatch(detail.hint, /111/);
    const hintOf = async (path, body) => parse(await api(path, body)).hint;
    assert.match(await hintOf('/v5/product/info/prices', { filter: { offer_id: ['A-1', 'B-2'] }, limit: 10 }), /B-2/);
    // One product under two of its SKUs, another letter case, a full page: nothing is known to be missing.
    assert.equal(await hintOf('/v3/product/info/list', { sku: ['111', '112'] }), undefined);
    assert.equal(await hintOf('/v3/product/info/list', { offer_id: ['a-1'] }), undefined);
    assert.equal(await hintOf('/v5/product/info/prices', { filter: { offer_id: ['A-1', 'B-2'] }, limit: 1 }), undefined);
    // These rows carry one SKU per product, so a SKU that is not echoed back may be an alias.
    assert.equal(await hintOf('/v4/product/info/attributes', { filter: { sku: ['111', '112'] }, limit: 10 }), undefined);
  });
});

test('not in shop: a 404 outside the product lookups is only a possible shop mix-up', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    mockOzon({ '/v1/pricing-strategy/product/info': () => json({ code: 5, message: 'nf' }, 404) });
    const { text } = (await api('/v1/pricing-strategy/product/info', { product_id: 9 })).content[0];
    assert.match(text, /也可能.*店铺「alpha」/);
    assert.doesNotMatch(text, /这家店里没有找到/);
  });
});

test('not in shop: empty stock and price lookups get the hint, later pages do not', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    mockOzon({ '/v4/product/info/stocks': () => ({ items: [], cursor: '' }), '/v5/product/info/prices': () => ({ items: [], cursor: '' }) });
    for (const path of ['/v4/product/info/stocks', '/v5/product/info/prices']) {
      const body = { filter: { offer_id: ['A-1'], visibility: 'ALL' }, limit: 10 };
      assert.match(parse(await api(path, body)).hint, /店铺「alpha」.*beta.*ARCHIVED/, path);
      assert.equal(parse(await api(path, { ...body, cursor: 'abc' })).hint, undefined, path);
    }
  });
});

// Live answers of 2026-12-25: a shop without Premium gets 403 for these periods, one with Premium 400.
test('search queries: a refused period is explained by the dates, never by the shop', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    const refuse = (body) => (body.sort_by === 'BY_VIEWS'
      ? json({ code: 7, message: "Analytics isn't available for requested parameters" }, 403) : body.date_to?.startsWith('2026-11')
      ? json({ code: 3, message: 'There is no data for the specified period' }, 400)
      : json({ code: 7, message: 'Analytics for the specified period is available starting from the premium subscription' }, 403));
    mockOzon({ [QUERIES]: refuse, [`${QUERIES}/details`]: refuse });
    const text = async (path, extra) => (await api(path, { ...PERIOD, ...extra })).content[0].text;
    const details = { limit_by_sku: 15 };
    for (const out of [
      await text(QUERIES, { sort_by: 'BY_GMV' }),
      await text(QUERIES, { date_to: '2026-11-01T00:00:00Z', date_from: '2026-10-20T00:00:00Z' }),
      await text(`${QUERIES}/details`, { ...details, sort_by: 'BY_SEARCHES' }),
    ]) {
      assert.match(out, /date_to 取 2 天前.*Premium.*换排序重试没有用/);
      assert.match(out, /specified period/, "Ozon's own message is kept");
      assert.doesNotMatch(out, /beta/);
    }
    const paid = await text(`${QUERIES}/details`, { ...details, sort_by: 'BY_VIEWS' });
    assert.match(paid, /BY_VIEWS.*Premium.*BY_SEARCHES/);
    assert.doesNotMatch(paid, /换排序重试没有用|beta/);
  });
});

test('search queries: dates are only blamed when Ozon says so', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    mockOzon({
      [QUERIES]: () => json({ code: 7, message: 'method is not allowed for this role' }, 403),
      [`${QUERIES}/details`]: () => json({ code: 3, message: 'limit_by_sku must be at most 15' }, 400),
    });
    const role = (await api(QUERIES, PERIOD)).content[0].text;
    assert.match(role, /HTTP 403.*角色权限/);
    assert.doesNotMatch(role, /date_to|排序|beta/);
    const limit = (await api(`${QUERIES}/details`, { ...PERIOD, limit_by_sku: 500 })).content[0].text;
    assert.match(limit, /HTTP 400.*limit_by_sku must be/);
    assert.doesNotMatch(limit, /date_to|排序/);
  });
});

test('not in shop: a 403 on other product reads still mentions the shop next to the key', async () => {
  await withEnv({ OZON_SHOPS: SHOPS }, async () => {
    mockOzon({ '/v1/product/info/stocks-by-warehouse/fbo': () => json({ code: 7, message: 'denied' }, 403) });
    const { text } = (await api('/v1/product/info/stocks-by-warehouse/fbo', { skus: SKUS, limit: 10 })).content[0];
    assert.match(text, /HTTP 403.*角色权限.*也可能.*店铺「alpha」.*beta/);
  });
});
