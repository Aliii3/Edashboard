/* Shopify store connection. New and changed store orders arrive by webhook (orders/create,
   orders/updated) and are fetched back from the Admin API, so the payload itself is never trusted.
   "Sync now" and a daily job pull orders updated since the last sync, which also retries orders
   skipped earlier and catches webhooks Shopify never delivered.
   Every change goes through the normal commands, so every business rule applies. What the rules
   don't allow (cancelling a parcel already out, edits after import) is flagged for a person. */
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

const TOPICS = ['ORDERS_CREATE', 'ORDERS_UPDATED', 'APP_UNINSTALLED'];
const ORDER = `id name createdAt updatedAt test cancelledAt displayFinancialStatus note phone
  totalReceivedSet { shopMoney { amount } }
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

/* The facts about a Shopify order that matter here. Changes between two of these are acted on once. */
type State = { cancelled: boolean; paid: boolean; refunded: boolean; items: string; delivery: string };
function stateOf(o: any): State {
  const g = toGroup(o);
  return { cancelled: !!o.cancelledAt, paid: o.displayFinancialStatus === 'PAID', refunded: /REFUNDED/.test(o.displayFinancialStatus || ''),
    items: g.lines.map((l: any) => `${l.qty} × ${l.sku}`).join(', '), delivery: `${g.name} · ${g.phone} · ${g.address}` };
}
const saveState = (ref: string, o: any, s: State) => pool.query(`INSERT INTO shopify_orders (ref, updated_at, state) VALUES ($1,$2,$3)
  ON CONFLICT (ref) DO UPDATE SET updated_at=EXCLUDED.updated_at, state=EXCLUDED.state WHERE shopify_orders.updated_at < EXCLUDED.updated_at`, [ref, o.updatedAt, s]);

/* 'imported', 'exists', or why it was skipped. An order already here is brought up to date instead. */
async function importOne(o: any): Promise<string> {
  const g = toGroup(o), now = stateOf(o);
  const here = (await pool.query('SELECT id, status FROM orders WHERE external_ref=$1', [g.ref])).rows[0];
  if (here) { await update(here, o, now); return 'exists'; }
  if (o.cancelledAt) return 'Cancelled on Shopify.';
  try { await runCommand(BOT, 'importOrders', [[g]]); }
  catch (e: any) {
    if (e.code === '23505') return 'exists';   // the webhook and a sync raced; the database kept one
    if (e instanceof Rule) return e.message;
    throw e;
  }
  await saveState(g.ref, o, now);
  return 'imported';
}

/* Claims this Shopify version of the order by compare-and-swap, so a repeat, an older delivery, or a
   webhook racing a sync finds nothing to do. No connection is held while acting, so bursts can't starve the pool.
   On an error the claim is put back, so the next retry or sync tries again. */
async function update(here: { id: number; status: string }, o: any, now: State) {
  const ref = toGroup(o).ref;
  const old = (await pool.query('SELECT updated_at, state FROM shopify_orders WHERE ref=$1', [ref])).rows[0];
  if (old && new Date(old.updated_at) >= new Date(o.updatedAt)) return;
  const won = (await pool.query(`INSERT INTO shopify_orders (ref, updated_at, state) VALUES ($1,$2,$3)
    ON CONFLICT (ref) DO UPDATE SET updated_at=EXCLUDED.updated_at, state=EXCLUDED.state
    WHERE shopify_orders.updated_at = $4 AND shopify_orders.updated_at < EXCLUDED.updated_at`, [ref, o.updatedAt, now, old?.updated_at ?? null])).rowCount;
  if (!won) return;   // another delivery got there first
  /* Imported before changes were tracked: start from what this order shows here. */
  const was: State = old?.state ?? { ...now, refunded: false, cancelled: here.status === 'Cancelled', paid: !!(await pool.query('SELECT 1 FROM payments WHERE ref=$1', [`Shopify ${o.name}`])).rowCount };
  try { await apply(here, o, was, now); }
  catch (e) {
    if (old) await pool.query('UPDATE shopify_orders SET updated_at=$2, state=$3 WHERE ref=$1 AND updated_at=$4', [ref, old.updated_at, old.state, o.updatedAt]);
    else await pool.query('DELETE FROM shopify_orders WHERE ref=$1 AND updated_at=$2', [ref, o.updatedAt]);
    throw e;
  }
}
const OPEN = ['New', 'Confirmed', 'Processing', 'Ready'], OUT = ['Shipped', 'Failed Delivery'];
async function apply(here: { id: number; status: string }, o: any, was: State, now: State) {
  const why: string[] = [];
  const tryRun = async (name: string, args: any[], fail: string) => {
    try { await runCommand(BOT, name, args); } catch (e) { if (!(e instanceof Rule)) throw e; why.push(`${fail} ${e.message}`); }
  };
  if (now.cancelled && !was.cancelled && here.status !== 'Cancelled') await tryRun('cancelOrder', [here.id, `Cancelled on Shopify (${o.name})`], 'Cancelled on Shopify, but not here:');
  if (now.paid && !was.paid && !now.cancelled) {
    if (OPEN.includes(here.status)) await tryRun('prepay', [here.id, { amount: amt(o.totalReceivedSet), method: 'Card', ref: `Shopify ${o.name}` }], 'Paid on Shopify, but the payment was not recorded here:');
    else if (OUT.includes(here.status)) why.push('Marked paid on Shopify while the parcel is out. If the customer paid online, tell the carrier not to collect and record the payment here.');
    /* Delivered or returned: marking a cash-on-delivery order paid afterwards is routine on Shopify. */
  }
  if (now.refunded && !was.refunded) why.push('Refunded on Shopify. If money went back to the customer, record the return or refund here.');
  if (!now.cancelled && now.items !== was.items) why.push(`Items changed on Shopify. Now: ${now.items}.`);
  if (!now.cancelled && now.delivery !== was.delivery) why.push(`Delivery details changed on Shopify. Now: ${now.delivery}.`);
  if (!why.length) return;
  const reason = why.join(' ');
  await runCommand(BOT, 'addOrderNote', [here.id, `Shopify ${o.name}: ${reason}`]);
  await pool.query(`UPDATE shopify SET attention = attention || $1::jsonb WHERE id=1`, [JSON.stringify([{ id: crypto.randomUUID(), orderId: here.id, name: o.name, at: new Date().toISOString(), reason }])]);
}
const skipOf = (o: any, reason: string): Skip => ({ ref: 'shopify:' + String(o.id).split('/').pop(), name: o.name, at: o.createdAt, reason });

export async function status() {
  const c = await read();
  return c ? { connected: true, shop: c.shop, shopName: c.shop_name, webhook: !!c.webhook_id, lastSync: c.last_sync, connectedAt: c.connected_at, skipped: c.skipped, attention: c.attention, removedAt: c.removed_at } : { connected: false };
}
export async function dismiss(id: unknown) {
  await pool.query(`UPDATE shopify SET attention = (SELECT coalesce(jsonb_agg(x), '[]') FROM jsonb_array_elements(attention) x WHERE x->>'id' <> $1) WHERE id=1`, [String(id ?? '')]);
  return status();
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
    const ids: string[] = [];
    for (const topic of TOPICS) {
      const r = (await gql(c, `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { webhookSubscription { id } userErrors { message } } }`,
        { topic, sub: { uri: `${baseUrl}/api/shopify/webhook`, format: 'JSON' } })).webhookSubscriptionCreate;
      if (!r.webhookSubscription?.id && !r.userErrors.some((e: any) => /taken|exists/i.test(e.message))) throw new Rule(`Shopify did not accept the ${topic} webhook: ${r.userErrors.map((e: any) => e.message).join('; ')}`);
      ids.push(r.webhookSubscription?.id ?? 'existing');
    }
    webhookId = ids.join(',');
  }
  await pool.query(`INSERT INTO shopify (id, shop, shop_name, client_id, client_secret, token, token_expires, webhook_id) VALUES (1,$1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (id) DO UPDATE SET shop=$1, shop_name=$2, client_id=$3, client_secret=$4, token=$5, token_expires=$6, webhook_id=$7, last_sync=NULL, skipped='[]', removed_at=NULL, connected_at=now()`, [shop, name, clientId, clientSecret, c.token, c.token_expires, webhookId]);
  return status();
}

export async function disconnect() {
  const c = await read(); if (!c) return { connected: false };
  for (const id of String(c.webhook_id || '').split(',').filter(x => x.startsWith('gid://')))
    await gql(c, 'mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { userErrors { message } } }', { id }).catch(() => {});   // best effort: the store may already have removed the app
  await pool.query('DELETE FROM shopify WHERE id=1');
  return { connected: false };
}

/* Pulls orders created or changed since the last sync (first time: 30 days), reaching back far enough
   to retry earlier skips (an order's updated_at is never before its created_at).
   Shopify only serves the last 60 days of orders by default. */
export async function sync() {
  const c = await read(); if (!c) throw new Rule('Connect a Shopify store first.');
  const day = 86400_000, floor = Date.now() - 59 * day;
  const from = Math.max(floor, Math.min(c.last_sync ? new Date(c.last_sync).getTime() - day : Date.now() - 30 * day, ...c.skipped.map((s: Skip) => new Date(s.at).getTime())));
  const out = { imported: 0, already: 0, skipped: [] as Skip[] }, started = new Date().toISOString();
  let after: string | null = null, pages = 0;
  do {
    const d: any = (await gql(c, `query($q: String!, $after: String) { orders(first: 50, after: $after, sortKey: UPDATED_AT, query: $q) { pageInfo { hasNextPage endCursor } nodes { ${ORDER} } } }`, { q: `updated_at:>='${new Date(from).toISOString()}'`, after })).orders;
    for (const o of d.nodes) { const r = await importOne(o); if (r === 'imported') out.imported++; else if (r === 'exists') out.already++; else out.skipped.push(skipOf(o, r)); }
    after = d.pageInfo.hasNextPage ? d.pageInfo.endCursor : null;
  } while (after && ++pages < 20);   // shortcut: stops at 1,000 orders per sync; press again for more
  await pool.query('UPDATE shopify SET last_sync=$1, skipped=$2 WHERE id=1', [started, JSON.stringify(out.skipped)]);
  return out;
}

/* The daily catch-up (Vercel Cron). Vercel sends CRON_SECRET as a bearer token; without it set, nothing runs. */
export async function scheduled(auth: unknown) {
  const secret = process.env.CRON_SECRET, hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  if (!secret || !crypto.timingSafeEqual(hash(String(auth ?? '')), hash(`Bearer ${secret}`))) return null;
  const c = await read();
  return c && !c.removed_at ? sync() : { connected: !!c };
}

/* Returns the HTTP status for Shopify: 401 rejects a forgery, 500 asks Shopify to retry later.
   shortcut: the work runs before replying, so a slow cold start can pass Shopify's 5-second limit; the
   retry and the daily catch-up repair it. Move the work after the reply if Shopify's delivery log shows timeouts. */
export async function webhook(raw: Buffer, hmac: unknown, topic: unknown) {
  const c = await read(); if (!c) return 404;
  const want = crypto.createHmac('sha256', c.client_secret).update(raw).digest(), got = Buffer.from(String(hmac ?? ''), 'base64');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 401;
  if (topic === 'app/uninstalled') { await pool.query('UPDATE shopify SET removed_at=now(), webhook_id=NULL, token=NULL, token_expires=NULL WHERE id=1'); return 200; }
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
