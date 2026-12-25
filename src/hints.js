// Ozon never says "wrong shop": a product the account does not own comes back as 200 without it, or
// as 404. These hints name the shop whose credentials were used and what to try next.
import { currentShop, hasSeller, multiShop, shops } from './shops.js';

// Request field -> the kind of id it holds.
const ID_FIELDS = { sku: 'sku', skus: 'sku', offer_id: 'offer', offer_ids: 'offer', product_id: 'product', product_ids: 'product' };
const MAX_LISTED = 20;

const filled = (value) => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '');

// The products a request names: [kind, ids] per filled field, wherever Ozon puts the filter.
function namedProducts(body) {
  return [body, body?.filter, body?.filters].filter(Boolean).flatMap((part) => Object.entries(ID_FIELDS)
    .filter(([field]) => filled(part[field]))
    .map(([field, kind]) => [kind, [part[field]].flat().map(String)]));
}

// A later page, or a visibility other than ALL, lacks products for reasons unrelated to the shop.
const narrowed = (body) => filled(body?.last_id) || filled(body?.cursor) || (body?.filter?.visibility ?? 'ALL') !== 'ALL';

// Read-only lookups that answer 200 and leave out the products the account does not have.
// `allSkus`: rows list every SKU of a product. Elsewhere a row carries one SKU (or none), so a
// requested SKU that is not echoed back may just be another SKU of a returned product.
const LOOKUPS = {
  '/v3/product/info/list': { rows: (data) => data?.items, allSkus: true },
  '/v3/product/list': { rows: (data) => data?.result?.items, visibility: true },
  '/v4/product/info/attributes': { rows: (data) => data?.result, visibility: true },
  '/v4/product/info/stocks': { rows: (data) => data?.items, visibility: true },
  '/v5/product/info/prices': { rows: (data) => data?.items, visibility: true },
};
const ROW_IDS = {
  sku: (row) => [row.sku, ...(row.sources ?? []).map((s) => s.sku)],
  offer: (row) => [row.offer_id],
  product: (row) => [row.product_id ?? row.id],
};

const QUERIES = '/v1/analytics/product-queries';
const PAID_SORTS = new Set(['BY_VIEWS', 'BY_POSITION', 'BY_CONVERSION']); // on /details only, per the official spec

// Checked against live shops on 2026-12-25: a period that includes today or starts more than a month
// ago is refused with 403 without Premium and 400 with it, both naming "the specified period". A SKU
// of another shop gets 404 here, so a 400/403 says nothing about the shop.
const isQueries = (path) => path === QUERIES || path === `${QUERIES}/details`;

function queriesNote(path, body, status, message) {
  if (/specified period/i.test(message)) {
    return '是日期的问题：date_to 取 2 天前或更早（不能含今天），date_from 不早于 30 天前；更早的数据需要 Premium 订阅，且只能按周查。换排序重试没有用。';
  }
  return status === 403 && path !== QUERIES && PAID_SORTS.has(body.sort_by)
    ? '也可能是排序的问题：该接口按 BY_VIEWS、BY_POSITION、BY_CONVERSION 排序需要 Premium 或 Premium Plus 订阅，没有订阅请改用 BY_SEARCHES。' : '';
}

function shopNote(shop) {
  const used = shop.legacy ? `本次用的是 Client-Id ${shop.clientId}` : `本次用的是店铺「${shop.name}」（Client-Id ${shop.clientId}）`;
  const others = multiShop() ? shops().filter((s) => s !== shop && hasSeller(s)).map((s) => s.name) : [];
  return others.length
    ? `${used}；商品可能在别的店，请用 shop 参数换店再查：${others.join('、')}。`
    : `${used}；商品如果在别的店，需要在 MCP 配置里换成那家店的 Client ID 和 API Key 并重启。`;
}

function notFound(path, shop, missing) {
  const which = missing
    ? `部分商品（${missing.slice(0, MAX_LISTED).join('、')}${missing.length > MAX_LISTED ? ` 等 ${missing.length} 个` : ''}）`
    : '对应商品';
  return `这家店里没有找到${which}。${shopNote(shop)}`
    + (LOOKUPS[path].visibility ? 'visibility=ALL 不含已归档商品，归档商品用 ARCHIVED 再查。' : '')
    + '店铺没错时，再核对标识符类型（货号/SKU/product_id）。';
}

// The requested ids that certainly have no row; [] whenever that cannot be told.
function missingIds(lookup, body, named, rows) {
  if (named.length !== 1 || (body.limit && rows.length >= body.limit)) return [];
  const [kind, ids] = named[0];
  if (kind === 'sku' && !lookup.allSkus) return [];
  const key = (id) => String(id).trim().toLowerCase();
  const returned = new Set(rows.flatMap(ROW_IDS[kind]).map(key));
  return [...new Set(ids)].filter((id) => !returned.has(key(id)));
}

// For a successful lookup: undefined when every named product came back.
export function lookupHint(path, body, data, shop = currentShop()) {
  const lookup = LOOKUPS[path];
  const named = lookup ? namedProducts(body) : [];
  if (!named.length || narrowed(body)) return undefined;
  const rows = lookup.rows(data) ?? [];
  if (!rows.length) return notFound(path, shop);
  const missing = missingIds(lookup, body, named, rows);
  return missing.length ? notFound(path, shop, missing) : undefined;
}

// What to add to a failed read; `message` is Ozon's own error text. Reads only: pointing a failed
// write at another shop would invite changing the wrong shop.
export function deniedHint(op, body, status, shop, message) {
  if (!op.read_only) return '';
  if (isQueries(op.path) && status !== 404) return queriesNote(op.path, body, status, message);
  if (![403, 404].includes(status) || !namedProducts(body).length || narrowed(body)) return '';
  if (status === 404 && LOOKUPS[op.path]) return notFound(op.path, shop);
  return `也可能是查询的商品不属于这家店：${shopNote(shop)}可先用 ozon_product_detail 确认商品在哪家店。`;
}
