/* Shopify store connection. New store orders arrive by webhook (orders/create) and
   are fetched back from the Admin API, so the payload itself is never trusted. "Sync now"
   pulls recent orders too, which also retries orders that were skipped earlier.
   Orders go through the normal importOrders command, so every business rule applies. */
import crypto from 'node:crypto';
import { AREAS, GOVERNORATES, Rule } from '@commerce-os/domain';
import { pool } from './db.ts';
import { runCommand, type User } from './store.ts';

const API = '2026-10';
const BOT: User = { id: 0, email: '', name: 'Shopify', role: 'owner', driverId: null };
type Skip = { ref: string; name: string; at: string; reason: string };
const read = async () => (await pool.query('SELECT * FROM shopify WHERE id=1')).rows[0] || null;

/* Only ever call *.myshopify.com, whatever was typed. */
export function shopDomain(input: unknown) {
  let s = String(input ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (s && !s.includes('.')) s += '.myshopify.com';
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s)) throw new Rule('Enter the store address ending in .myshopify.com (Shopify admin → Settings → Domains).');
  return s;
}

/* Tokens from the client credentials grant last 24 hours, so a new one is requested when it runs out. */
async function token(c: any) {
  if (c.token && new Date(c.token_expires).getTime() > Date.now() + 60_000) return c.token;
  const r = await fetch(`https://${c.shop}/admin/oauth/access_token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.client_id, client_secret: c.client_secret }) });
  if (!r.ok) throw new Rule(`Shopify refused the app credentials (HTTP ${r.status}). Check the store address, client ID and secret, and that the app is installed on this store.`);
  const j: any = await r.json();
  c.token = j.access_token; c.token_expires = new Date(Date.now() + j.expires_in * 1000).toISOString();
  await pool.query('UPDATE shopify SET token=$1, token_expires=$2 WHERE id=1', [c.token, c.token_expires]);
  return c.token;
}
async function gql(c: any, query: string, variables: any = {}) {
  const r = await fetch(`https://${c.shop}/admin/api/${API}/graphql.json`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await token(c) }, body: JSON.stringify({ query, variables }) });
  if (!r.ok) throw new Error(`Shopify API HTTP ${r.status}`);
  const j: any = await r.json();
  if (j.errors?.length) throw new Rule(`Shopify: ${j.errors.map((e: any) => e.message).join('; ')}`);
  return j.data;
}

const ORDER = `id name createdAt test cancelledAt displayFinancialStatus note phone
  shippingAddress { name phone address1 address2 city province }
  totalDiscountsSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } }
  lineItems(first: 100) { nodes { sku title currentQuantity originalUnitPriceSet { shopMoney { amount } } } }`;

/* Egyptian mobile in local form: +20 100 123 4567 → 01001234567. */
export function egPhone(p: unknown) {
  let d = String(p ?? '').replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(4); else if (d.startsWith('20') && d.length === 12) d = d.slice(2);
  return d.length === 10 && d[0] === '1' ? '0' + d : d;
}
const amt = (x: any) => Number(x?.shopMoney?.amount) || 0;
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase();
function areaOf(city: unknown, province: unknown) {
  for (const v of [lower(city), lower(province)]) {
    const a = AREAS.find((x: string) => x.toLowerCase() === v); if (a) return a;
    const g = Object.keys(GOVERNORATES).find(x => x.toLowerCase() === v); if (g) return GOVERNORATES[g][0];
  }
  return null;
}

/* Shopify order (GraphQL) → one importOrders group. Pure, so it is tested without Shopify. */
export function toGroup(o: any) {
  const a = o.shippingAddress || {}, area = areaOf(a.city, a.province), paid = o.displayFinancialStatus === 'PAID';
  const notes = [`Shopify order ${o.name}${o.test ? ' (test order)' : ''}`, area ? '' : `Shopify city "${a.city || ''}" did not match an area: check it.`, o.note ? `Customer note: ${o.note}` : ''].filter(Boolean);
  return {
    ref: 'shopify:' + String(o.id).split('/').pop(), source: 'Shopify', channel: 'Website', at: o.createdAt,
    name: String(a.name || '').trim() || 'Shopify customer', phone: egPhone(a.phone || o.phone),
    address: [a.address1, a.address2, a.city].map(x => String(x ?? '').trim()).filter(Boolean).join(', '), area: area || AREAS[0],
    paymentMethod: paid ? 'Card' : 'COD', paidRef: paid ? `Shopify ${o.name}` : undefined,
    discount: amt(o.totalDiscountsSet), deliveryFee: amt(o.totalShippingPriceSet), note: notes.join('\n'),
    lines: o.lineItems.nodes.filter((l: any) => l.currentQuantity > 0).map((l: any) => ({ sku: String(l.sku || '').trim().toUpperCase() || `(no SKU: ${l.title})`, qty: l.currentQuantity, price: amt(l.originalUnitPriceSet) })),
  };
}

/* 'imported', 'exists', or why it was skipped. */
async function importOne(o: any): Promise<string> {
  if (o.cancelledAt) return 'Cancelled on Shopify.';
  const g = toGroup(o);
  if ((await pool.query('SELECT 1 FROM orders WHERE external_ref=$1', [g.ref])).rowCount) return 'exists';
  try { await runCommand(BOT, 'importOrders', [[g]]); return 'imported'; }
  catch (e: any) {
    if (e.code === '23505') return 'exists';   // the webhook and a sync raced; the database kept one
    if (e instanceof Rule) return e.message;
    throw e;
  }
}
const skipOf = (o: any, reason: string): Skip => ({ ref: 'shopify:' + String(o.id).split('/').pop(), name: o.name, at: o.createdAt, reason });

export async function status() {
  const c = await read();
  return c ? { connected: true, shop: c.shop, shopName: c.shop_name, webhook: !!c.webhook_id, lastSync: c.last_sync, connectedAt: c.connected_at, skipped: c.skipped } : { connected: false };
}

export async function connect(body: any, baseUrl: string) {
  const shop = shopDomain(body?.shop), clientId = String(body?.clientId ?? '').trim(), clientSecret = String(body?.clientSecret ?? '').trim();
  if (!clientId || !clientSecret) throw new Rule('Enter the client ID and the client secret from the Shopify Dev Dashboard.');
  const c: any = { shop, client_id: clientId, client_secret: clientSecret };
  const name = (await gql(c, '{ shop { name } }')).shop.name;
  await gql(c, '{ orders(first: 1) { nodes { id } } }');   // fails clearly now if read_orders wasn't granted
  /* Shopify only delivers webhooks to public https addresses. Locally, "Sync now" does the work. */
  let webhookId: string | null = null;
  if (baseUrl.startsWith('https://')) {
    const r = (await gql(c, `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { webhookSubscription { id } userErrors { message } } }`,
      { topic: 'ORDERS_CREATE', sub: { uri: `${baseUrl}/api/shopify/webhook`, format: 'JSON' } })).webhookSubscriptionCreate;
    webhookId = r.webhookSubscription?.id ?? null;
    if (!webhookId && !r.userErrors.some((e: any) => /taken|exists/i.test(e.message))) throw new Rule(`Shopify did not accept the webhook: ${r.userErrors.map((e: any) => e.message).join('; ')}`);
    webhookId ??= 'existing';
  }
  await pool.query(`INSERT INTO shopify (id, shop, shop_name, client_id, client_secret, token, token_expires, webhook_id) VALUES (1,$1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (id) DO UPDATE SET shop=$1, shop_name=$2, client_id=$3, client_secret=$4, token=$5, token_expires=$6, webhook_id=$7, last_sync=NULL, skipped='[]', connected_at=now()`, [shop, name, clientId, clientSecret, c.token, c.token_expires, webhookId]);
  return status();
}

export async function disconnect() {
  const c = await read(); if (!c) return { connected: false };
  if (c.webhook_id?.startsWith('gid://')) await gql(c, 'mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { userErrors { message } } }', { id: c.webhook_id }).catch(() => {});   // best effort: the store may already have removed the app
  await pool.query('DELETE FROM shopify WHERE id=1');
  return { connected: false };
}

/* Pulls orders since the last sync (first time: 30 days), reaching back far enough to retry earlier skips.
   Shopify only serves the last 60 days of orders by default. */
export async function sync() {
  const c = await read(); if (!c) throw new Rule('Connect a Shopify store first.');
  const day = 86400_000, floor = Date.now() - 59 * day;
  const from = Math.max(floor, Math.min(c.last_sync ? new Date(c.last_sync).getTime() - day : Date.now() - 30 * day, ...c.skipped.map((s: Skip) => new Date(s.at).getTime())));
  const out = { imported: 0, already: 0, skipped: [] as Skip[] }, started = new Date().toISOString();
  let after: string | null = null, pages = 0;
  do {
    const d: any = (await gql(c, `query($q: String!, $after: String) { orders(first: 50, after: $after, sortKey: CREATED_AT, query: $q) { pageInfo { hasNextPage endCursor } nodes { ${ORDER} } } }`, { q: `created_at:>='${new Date(from).toISOString()}'`, after })).orders;
    for (const o of d.nodes) { const r = await importOne(o); if (r === 'imported') out.imported++; else if (r === 'exists') out.already++; else out.skipped.push(skipOf(o, r)); }
    after = d.pageInfo.hasNextPage ? d.pageInfo.endCursor : null;
  } while (after && ++pages < 20);   // shortcut: stops at 1,000 orders per sync; press again for more
  await pool.query('UPDATE shopify SET last_sync=$1, skipped=$2 WHERE id=1', [started, JSON.stringify(out.skipped)]);
  return out;
}

/* Returns the HTTP status for Shopify: 401 rejects a forgery, 500 asks Shopify to retry later. */
export async function webhook(raw: Buffer, hmac: unknown) {
  const c = await read(); if (!c) return 404;
  const want = crypto.createHmac('sha256', c.client_secret).update(raw).digest(), got = Buffer.from(String(hmac ?? ''), 'base64');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 401;
  const id = JSON.parse(raw.toString('utf8')).admin_graphql_api_id;
  if (!id) return 200;   // e.g. a test delivery sent from the Shopify admin
  const o = (await gql(c, `query($id: ID!) { order(id: $id) { ${ORDER} } }`, { id })).order;
  if (!o) return 200;
  const r = await importOne(o);
  if (r !== 'imported' && r !== 'exists') {
    const s = skipOf(o, r);
    await pool.query(`UPDATE shopify SET skipped = (SELECT coalesce(jsonb_agg(x), '[]') FROM jsonb_array_elements(skipped) x WHERE x->>'ref' <> $1) || $2::jsonb WHERE id=1`, [s.ref, JSON.stringify([s])]);
  }
  return 200;
}
