/* Runs the real API against a real PostgreSQL test database. */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/commerce_os_test';
process.env.NODE_ENV = 'test';
const { migrateDb, ensureColumns, pool, loadAll, replaceAll, withTx } = await import('../src/db.ts');
const { hashPassword } = await import('../src/auth.ts');
const { buildApp } = await import('../src/app.ts');
const { Repo, integrity, driverCash, stockOnHand, dateKey, calc, paymentStatus, courierDeliveryBalance, FAILURE_REASONS } = await import('@commerce-os/domain');
const { buildSeedWorkspace } = await import('@commerce-os/domain/seed');
const PW = 'test-password-123';
const { EXPENSE_CATS } = await import('@commerce-os/domain'); const EXPENSE_CAT = EXPENSE_CATS[0];
let app: any; const cookies: Record<string, string> = {};
const call = async (who: string | null, method: string, url: string, body?: any) => {
  const r = await app.inject({ method, url, headers: who ? { cookie: cookies[who] } : {}, ...(body !== undefined ? { payload: body } : {}) });
  return { status: r.statusCode, json: () => JSON.parse(r.body), body: r.body, headers: r.headers };
};
const cmd = (who: string, name: string, ...args: any[]) => call(who, 'POST', `/api/commands/${name}`, { args });
const dbCount = async (sql: string, p: any[] = []) => (await pool.query(sql, p)).rows[0].n;
let seeded: any;
/* Loads every record into the in-process model, to inspect state the way a full browser copy would. */
const full = async () => { const r = await loadAll(); Repo.load(r!.data); return r!; };
const norm = (x: any): any => JSON.parse(JSON.stringify(x, (_, v) => v === undefined ? null : v));

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrateDb(); await ensureColumns();
  const seed = buildSeedWorkspace(); seeded = JSON.parse(JSON.stringify(seed));
  await withTx(c => replaceAll(c, seed, 1));
  await full();
  const h = await hashPassword(PW);
  for (const [e, r, d] of [['owner', 'owner', null], ['ops', 'operations', null], ['wh', 'warehouse', null], ['fin', 'finance', null], ['drv', 'driver', 'DRV-1'], ['drv3', 'driver', 'DRV-3'], ['emp', 'employee', 'EMP-1']]) await pool.query('INSERT INTO users (email,name,password_hash,role,driver_id,employee_id) VALUES ($1,$2,$3,$4,$5,$6)', [`${e}@t.test`, `T ${e}`, h, r, r === 'driver' ? d : null, r === 'employee' ? d : null]);
  app = await buildApp();
  for (const u of ['owner', 'ops', 'wh', 'fin', 'drv', 'drv3', 'emp']) {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${u}@t.test`, password: PW } });
    assert.equal(r.statusCode, 200); cookies[u] = String(r.headers['set-cookie']).split(';')[0];
  }
});
after(async () => { await app.close(); await pool.end(); });
const newOrder = async (who = 'ops', qty = 1) => (await cmd(who, 'createOrder', { customerId: 'C-0001', lines: [{ sku: 'TEE-IVR', qty }], channel: 'Phone' })).json().result;
const readyDelivery = async (driver = 'DRV-1') => {
  const o = await newOrder(); await cmd('ops', 'confirmOrder', o.id); await cmd('ops', 'advanceOrder', o.id, 'Processing'); await cmd('ops', 'advanceOrder', o.id, 'Ready');
  const d = (await cmd('ops', 'assign', o.id, 'driver', driver)).json().result; assert.equal((await cmd('wh', 'pickup', d.id)).status, 200); return { o, d };
};

test('seed data survives a PostgreSQL round trip unchanged', async () => {
  const saved = (await full()).data;
  for (const t of Object.keys(seeded.tables)) {
    const a = norm(seeded.tables[t]), b = norm(saved.tables[t]); assert.equal(b.length, a.length, t);
    for (let i = 0; i < a.length; i++) for (const k of Object.keys(a[i])) assert.deepEqual(b[i][k], a[i][k] === '' && /At$/.test(k) ? null : a[i][k], `${t}[${i}].${k}`);
  }
  assert.equal(integrity().filter((x: any) => !x.ok).length, 0);
});
test('authentication', async () => {
  assert.equal((await call(null, 'GET', '/api/snapshot')).status, 401);
  assert.equal((await call(null, 'POST', '/api/commands/confirmOrder', { args: [1] })).status, 401);
  assert.equal((await call(null, 'POST', '/api/auth/login', { email: 'owner@t.test', password: 'wrong-password' })).status, 401);
  assert.equal((await call(null, 'POST', '/api/auth/login', { email: 'nobody@t.test', password: PW })).status, 401);
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'OWNER@t.test', password: PW } });
  const set = String(r.headers['set-cookie']); assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/);
  assert.equal(JSON.parse(r.body).user.password_hash, undefined);
  assert.equal((await pool.query('SELECT count(*)::int n FROM sessions WHERE token_hash=$1', [set.split(';')[0].split('=')[1]])).rows[0].n, 0, 'raw tokens are not stored');
  assert.match((await pool.query(`SELECT password_hash FROM users WHERE email='owner@t.test'`)).rows[0].password_hash, /^scrypt\$/);
});
test('roles are enforced on the server', async () => {
  await full(); const id = Repo.by('orders', 'status', 'New')[0].id;
  assert.equal((await cmd('wh', 'createOrder', {})).status, 403);
  assert.equal((await cmd('fin', 'confirmOrder', id)).status, 403);
  assert.equal((await cmd('drv', 'confirmOrder', id)).status, 403);
  assert.equal((await cmd('ops', 'refund', id, {})).status, 403);
  assert.equal((await cmd('ops', 'saveSettings', { company: 'x' })).status, 403);
  for (const internal of ['_newDelivery', '_syncShortfall', 'constructor', '__proto__', 'toString', 'nope']) assert.equal((await cmd('owner', internal)).status, 403, internal);
  assert.equal((await cmd('owner', 'saveSettings', { __proto__x: 1, evil: 1 })).status, 422);
  assert.equal((await call('ops', 'GET', '/api/users')).status, 403);
  assert.equal((await call('fin', 'GET', '/api/admin/backup')).status, 403);
});
test('drivers only reach their own deliveries', async () => {
  const mine = await readyDelivery('DRV-1'), other = await readyDelivery('DRV-3');
  assert.equal((await cmd('drv', 'setDeliveryStatus', other.d.id, 'Out for Delivery')).status, 403);
  assert.equal((await cmd('drv', 'setDeliveryStatus', mine.d.id, 'Out for Delivery')).status, 200);
  assert.equal((await cmd('drv', 'setDeliveryStatus', mine.d.id, 'Cancelled Assignment')).status, 403);
  assert.equal((await cmd('drv', 'addDriverExpense', { driverId: 'DRV-3', category: 'Fuel', amount: 10 })).status, 403);
  const snap = (await call('drv', 'GET', '/api/snapshot/mine')).json();
  assert.ok(snap.tables.deliveries.some((d: any) => d.id === mine.d.id));
  assert.ok(!snap.tables.deliveries.some((d: any) => d.id === other.d.id));
  assert.equal(snap.tables.drivers.length, 1); assert.equal(snap.tables.drivers[0].id, 'DRV-1');
  for (const t of ['campaigns', 'spend', 'expenses', 'skus', 'boms', 'materials', 'settlements', 'movements']) assert.equal(snap.tables[t].length, 0, t);
  assert.ok(snap.tables.lines.every((l: any) => l.unitCost === 0), 'no cost data');
  const r = await cmd('drv', 'deliver', mine.d.id, { collection: { amount: 490, method: 'Cash' } });
  assert.equal(r.status, 200); assert.equal(r.json().delta, undefined, 'drivers never receive raw deltas');
});
test('a command is saved to PostgreSQL and credited to the signed-in user', async () => {
  const o = await newOrder();
  assert.equal(await dbCount('SELECT count(*)::int n FROM orders WHERE id=$1', [o.id]), 1);
  assert.equal((await pool.query('SELECT "by" FROM events WHERE order_id=$1 LIMIT 1', [o.id])).rows[0].by, 'T ops');
  await cmd('ops', 'confirmOrder', o.id);
  assert.equal((await pool.query('SELECT status FROM orders WHERE id=$1', [o.id])).rows[0].status, 'Confirmed');
  assert.equal((await pool.query('SELECT reserved FROM lines WHERE order_id=$1', [o.id])).rows[0].reserved, 1);
});
test('a rejected command changes nothing in the database', async () => {
  const before = await dbCount('SELECT count(*)::int n FROM events'), w = (await pool.query('SELECT version, seq FROM workspace')).rows[0];
  const r = await cmd('ops', 'createOrder', { customerId: 'C-0001', lines: [{ sku: 'NOPE', qty: 1 }] });
  assert.equal(r.status, 422); assert.match(r.json().error, /Unknown SKU/);
  const w2 = (await pool.query('SELECT version, seq FROM workspace')).rows[0];
  assert.equal(await dbCount('SELECT count(*)::int n FROM events'), before); assert.deepEqual(w2, w);
});
test('a database failure rolls the whole command back', async () => {
  const { o, d } = await readyDelivery(); await cmd('ops', 'setDeliveryStatus', d.id, 'Out for Delivery');
  await pool.query(`ALTER TABLE deliveries ADD CONSTRAINT boom CHECK (status <> 'Delivered') NOT VALID`);
  const ev = await dbCount('SELECT count(*)::int n FROM events'), v = (await pool.query('SELECT version FROM workspace')).rows[0].version;
  const r = await cmd('ops', 'deliver', d.id, {});
  await pool.query('ALTER TABLE deliveries DROP CONSTRAINT boom');
  assert.equal(r.status, 422);
  assert.equal((await pool.query('SELECT status FROM orders WHERE id=$1', [o.id])).rows[0].status, 'Shipped');
  assert.equal((await pool.query('SELECT delivered FROM lines WHERE order_id=$1', [o.id])).rows[0].delivered, 0);
  assert.equal(await dbCount('SELECT count(*)::int n FROM events'), ev); assert.equal((await pool.query('SELECT version FROM workspace')).rows[0].version, v);
  assert.equal((await cmd('ops', 'deliver', d.id, {})).status, 200, 'retry succeeds');
});
test('simultaneous requests cannot double-apply', async () => {
  const o = await newOrder();
  const conf = await Promise.all([1, 2, 3].map(() => cmd('ops', 'confirmOrder', o.id)));
  assert.deepEqual(conf.map(r => r.status).sort(), [200, 422, 422]);
  await cmd('ops', 'advanceOrder', o.id, 'Processing'); await cmd('ops', 'advanceOrder', o.id, 'Ready');
  const assigned = await Promise.all([cmd('ops', 'assign', o.id, 'driver', 'DRV-1'), cmd('ops', 'assign', o.id, 'driver', 'DRV-2')]);
  assert.deepEqual(assigned.map(r => r.status).sort(), [200, 422]);
  const d = assigned.find(r => r.status === 200)!.json().result; await full(); const onHand = stockOnHand('TEE-IVR');
  const picks = await Promise.all([cmd('wh', 'pickup', d.id), cmd('ops', 'pickup', d.id)]);
  assert.deepEqual(picks.map(r => r.status).sort(), [200, 422]); await full(); assert.equal(stockOnHand('TEE-IVR'), onHand - 1);
  await cmd('ops', 'setDeliveryStatus', d.id, 'Out for Delivery'); await cmd('ops', 'deliver', d.id, { collection: { amount: 490, method: 'Cash' } });
  await full(); const held = driverCash(d.carrierId).outstanding, body = { driverId: d.carrierId, ref: 'RACE-1', receivedBy: 'x', allocations: [{ deliveryId: d.id, amount: 490 }] };
  const hos = await Promise.all([cmd('fin', 'recordHandover', body), cmd('fin', 'recordHandover', { ...body, ref: 'RACE-2' })]);
  assert.deepEqual(hos.map(r => r.status).sort(), [200, 422]); await full(); assert.equal(driverCash(d.carrierId).outstanding, held - 490);
});
test('the database itself refuses invalid data', async () => {
  await full();
  const o = Repo.all('orders').find((x: any) => Repo.by('deliveries', 'orderId', x.id).some((d: any) => d.status === 'Assigned'));
  const d = Repo.by('deliveries', 'orderId', o.id).find((x: any) => x.status === 'Assigned');
  await assert.rejects(pool.query(`INSERT INTO deliveries (id, order_id, mode, carrier_id, carrier_key, status, custody, assigned_at, updated_at, items, attempts, history) SELECT 'DL-X', order_id, mode, carrier_id, carrier_key, 'Assigned', custody, now(), now(), items, attempts, history FROM deliveries WHERE id=$1`, [d.id]), /deliveries_one_active_per_order/);
  await assert.rejects(pool.query('UPDATE movements SET qty = 0 WHERE id = (SELECT min(id) FROM movements)'), /append-only/);
  await assert.rejects(pool.query('DELETE FROM events WHERE id = (SELECT min(id) FROM events)'), /append-only/);
  const p = Repo.all('payments')[0];
  await assert.rejects(pool.query(`INSERT INTO payments (id, order_id, kind, method, amount, holder_key, ref, at) VALUES ('PAY-X',$1,'collection','Cash',1,'business',$2,now())`, [p.orderId, p.ref]), /unique/);
});
test('records stay consistent after all of the above', async () => {
  await full(); assert.deepEqual(integrity().filter((x: any) => !x.ok), []);
});
test('incremental sync returns exactly what changed', async () => {
  const v0 = (await call('ops', 'GET', '/api/version')).json().v;
  const o = await newOrder();
  const ch = (await call('ops', 'GET', `/api/changes?since=${v0}`)).json();
  assert.equal(ch.v, v0 + 1); assert.ok(ch.changes.some((c: any) => c.t === 'orders' && c.row.id === o.id)); assert.ok(ch.changes.some((c: any) => c.t === 'lines'));
  assert.deepEqual((await call('ops', 'GET', `/api/changes?since=${ch.v}`)).json().changes, []);
  assert.equal((await call('drv', 'GET', `/api/changes?since=${v0}`)).json().resync, true, 'drivers refetch their own scope');
  assert.equal((await call('drv', 'GET', '/api/snapshot?table=orders&after=0')).status, 403, 'drivers cannot page the whole workspace');
  const page = (await call('ops', 'GET', '/api/snapshot?table=orders&after=0')).json(); assert.ok(page.rows.length > 100); assert.equal(page.next, null);
  assert.equal((await call('ops', 'GET', '/api/snapshot?table=users&after=0')).status, 400, 'logins are never exposed');
});
test('staff only receive the figures their role may see', async () => {
  const page = async (who: string, t: string) => (await call(who, 'GET', `/api/snapshot?table=${t}&after=0`)).json().rows;
  assert.ok((await page('fin', 'spend')).length > 0);
  assert.equal((await page('ops', 'spend')).length, 0);
  assert.equal((await page('wh', 'expenses')).length, 0);
  assert.equal((await cmd('fin', 'addJournalEntry', { debit: '1100', credit: '3100', amount: 1000, note: 'Partner deposit' })).status, 200);
  assert.ok((await page('fin', 'journalEntries')).length > 0);
  assert.equal((await page('ops', 'journalEntries')).length, 0, 'manual entries are finance-only');
  assert.equal((await page('wh', 'contacts')).length, 0);
  assert.ok((await page('ops', 'contacts')).length > 0);
  assert.ok((await page('fin', 'lines')).some((l: any) => l.unitCost > 0));
  assert.ok((await page('wh', 'lines')).every((l: any) => l.unitCost === 0));
  assert.ok((await page('ops', 'materials')).every((x: any) => x.cost === 0));
  assert.ok((await page('ops', 'boms')).every((x: any) => x.labor === 0 && x.overhead === 0));
  assert.ok((await page('fin', 'events')).some((e: any) => e.audience === 'finance'));
  assert.ok((await page('ops', 'events')).every((e: any) => e.audience !== 'finance'));
  /* A command's reply and later syncs are cut down the same way. */
  const v = (await call('ops', 'GET', '/api/version')).json().v;
  const o = await cmd('ops', 'createOrder', { customerId: 'C-0001', lines: [{ sku: 'TEE-IVR', qty: 1 }], channel: 'Phone' });
  assert.ok(o.json().delta.changes.filter((c: any) => c.t === 'lines').every((c: any) => c.row.unitCost === 0));
  const fx = await cmd('fin', 'addExpense', { name: 'Courier bags', category: EXPENSE_CAT, amount: 120 });
  assert.equal(fx.status, 200); assert.ok(fx.json().delta.changes.some((c: any) => c.t === 'expenses'));
  const ch = (await call('ops', 'GET', `/api/changes?since=${v}`)).json();
  assert.ok(ch.changes.some((c: any) => c.t === 'lines') && ch.changes.every((c: any) => c.t !== 'expenses' && c.row.audience !== 'finance' && (c.t !== 'lines' || c.row.unitCost === 0)));
  /* Operations can edit a SKU without seeing its costs, and the costs are kept. */
  const bom = (await pool.query(`SELECT labor, overhead FROM boms WHERE id='TEE-IVR'`)).rows[0], sku = (await pool.query(`SELECT * FROM skus WHERE id='TEE-IVR'`)).rows[0];
  assert.equal((await cmd('ops', 'saveSku', { id: 'TEE-IVR', name: sku.name, variant: sku.variant, price: sku.price, min: sku.min, labor: 0, overhead: 0, bom: [{ material: 'FAB-COT', qty: 1.2 }, { material: 'TRM-KIT', qty: 1 }, { material: 'PKG-KIT', qty: 1 }] })).status, 200);
  assert.deepEqual((await pool.query(`SELECT labor, overhead FROM boms WHERE id='TEE-IVR'`)).rows[0], bom);
  assert.equal((await call('ops', 'GET', '/api/snapshot?table=campaigns&after=0')).json().rows.every((c: any) => c.budget === 0), true);
});
test('the one-request first load returns exactly what table-by-table paging does', async () => {
  for (const who of ['fin', 'ops', 'wh']) {
    const all: Record<string, any[]> = {}; let next: any = { t: '', after: 0 }, requests = 0;
    while (next) { const r = (await call(who, 'GET', `/api/snapshot/batch?t=${next.t}&after=${next.after}`)).json(); requests++; for (const t in r.tables) (all[t] ??= []).push(...r.tables[t]); next = r.next; }
    assert.equal(requests, 1, 'the demo workspace fits in one request');
    for (const t of Object.keys(all)) {
      const paged: any[] = []; let after = 0;
      for (;;) { const r = (await call(who, 'GET', `/api/snapshot?table=${t}&after=${after}`)).json(); paged.push(...r.rows); if (r.next === null) break; after = r.next; }
      assert.deepEqual(all[t], paged, `${who} ${t}`);
    }
  }
  assert.equal((await call('drv', 'GET', '/api/snapshot/batch')).status, 403);
});
test('in-store sales, one-step shipping and staff attendance through the API', async () => {
  const page = async (who: string, t: string) => (await call(who, 'GET', `/api/snapshot?table=${t}&after=0`)).json().rows;
  /* Counter sale: one request, delivered and paid, stock out. */
  const stock = async () => Number((await pool.query(`SELECT sum(qty) AS n FROM movements WHERE item='TOT-NAT'`)).rows[0].n);
  const s0 = await stock();
  assert.equal((await cmd('wh', 'storeSale', { lines: [{ sku: 'TOT-NAT', qty: 1 }], payments: [{ method: 'Cash', amount: 350 }] })).status, 403);
  const sale = await cmd('ops', 'storeSale', { lines: [{ sku: 'TOT-NAT', qty: 1 }], payments: [{ method: 'Cash', amount: 350 }] });
  assert.equal(sale.status, 200, sale.body);
  const so = sale.json().result;
  assert.equal(so.status, 'Delivered'); assert.equal(await stock(), s0 - 1);
  const del = (await pool.query(`SELECT mode, status FROM deliveries WHERE order_id=$1`, [so.id])).rows;
  assert.deepEqual(del, [{ mode: 'store', status: 'Delivered' }]);
  assert.equal((await pool.query(`SELECT holder_key FROM payments WHERE order_id=$1`, [so.id])).rows[0].holder_key, 'business');
  /* Ship in one step, from Ready only. */
  const o = await newOrder(); await cmd('ops', 'confirmOrder', o.id);
  assert.equal((await cmd('ops', 'shipOrder', o.id, 'courier', 'BOSTA', { then: 'picked' })).status, 422);
  await cmd('wh', 'advanceOrder', o.id, 'Ready');
  const sh = await cmd('ops', 'shipOrder', o.id, 'courier', 'BOSTA', { then: 'picked', tracking: 'AWB-API-1' });
  assert.equal(sh.status, 200, sh.body); assert.equal(sh.json().result.status, 'Picked Up');
  assert.equal((await cmd('wh', 'setTracking', sh.json().result.id, 'AWB-API-2')).status, 200);
  assert.equal((await pool.query(`SELECT tracking FROM deliveries WHERE id=$1`, [sh.json().result.id])).rows[0].tracking, 'AWB-API-2');
  /* Attendance: operations records, finance reads, warehouse and drivers never receive it. */
  const emp = (await cmd('ops', 'saveEmployee', { name: 'API Person', shiftStart: '09:00' })).json().result;
  const day = dateKey(new Date().toISOString());
  assert.equal((await cmd('fin', 'recordAttendance', { employeeId: emp, date: day, status: 'Present' })).status, 403);
  assert.equal((await cmd('ops', 'recordAttendanceDay', day, [{ employeeId: emp, status: 'Late', checkIn: '09:25' }])).status, 200);
  assert.equal((await cmd('ops', 'recordAttendance', { employeeId: emp, date: day, status: 'Present', checkIn: '08:55' })).status, 200);
  assert.deepEqual((await pool.query(`SELECT status, check_in FROM attendance WHERE employee_id=$1`, [emp])).rows, [{ status: 'Present', check_in: '08:55' }]);
  assert.ok((await page('fin', 'attendance')).length > 0);
  assert.equal((await page('wh', 'attendance')).length, 0); assert.equal((await page('wh', 'employees')).length, 0);
  const mine = (await call('drv', 'GET', '/api/snapshot/mine')).json();
  assert.equal((mine.tables.attendance || []).length + (mine.tables.employees || []).length, 0);
  await full(); assert.deepEqual(integrity().filter((x: any) => !x.ok), []);
});
test('closing the books locks past figures', async () => {
  await full();
  const yesterday = dateKey(new Date(Date.now() - 864e5).toISOString()), noonYesterday = new Date(yesterday + 'T10:00:00Z').toISOString();
  assert.equal((await cmd('ops', 'closePeriod', yesterday)).status, 403);
  assert.equal((await cmd('fin', 'closePeriod', dateKey(new Date().toISOString()))).status, 422);   // today hasn't ended
  assert.equal((await cmd('fin', 'closePeriod', yesterday)).status, 200);
  assert.equal((await cmd('fin', 'closePeriod', yesterday)).status, 422);
  const late = await cmd('fin', 'addExpense', { name: 'Late invoice', category: EXPENSE_CAT, amount: 50, at: noonYesterday });
  assert.equal(late.status, 422); assert.match(late.json().error, /closed through/);
  assert.equal((await cmd('fin', 'addSpend', { campaignId: (await pool.query('SELECT id FROM campaigns LIMIT 1')).rows[0].id, amount: 10, at: noonYesterday })).status, 422);
  const old = (await pool.query(`SELECT id FROM expenses WHERE at < $1::date ORDER BY at LIMIT 1`, [yesterday])).rows[0];
  assert.equal((await cmd('fin', 'removeExpense', old.id)).status, 422);
  assert.equal((await cmd('fin', 'addExpense', { name: 'Today invoice', category: EXPENSE_CAT, amount: 50 })).status, 200);
  await full();
  const checks = integrity(), closing = checks.find((x: any) => x.name.startsWith('Closed books'));
  assert.ok(closing?.ok); assert.equal(checks.filter((x: any) => !x.ok).length, 0);
  /* Only owner and finance receive the closing figures. */
  assert.ok((await call('fin', 'GET', '/api/version')).json().settings.periodLog.at(-1).figures.profit !== undefined);
  assert.equal((await call('ops', 'GET', '/api/version')).json().settings.periodLog.at(-1).figures, undefined);
  /* Only the owner reopens, with a reason. */
  assert.equal((await cmd('fin', 'reopenPeriod', null, 'Fix')).status, 403);
  assert.equal((await cmd('owner', 'reopenPeriod', null, ' ')).status, 422);
  assert.equal((await cmd('owner', 'reopenPeriod', null, 'Supplier invoice arrived late')).status, 200);
  assert.equal((await cmd('fin', 'addExpense', { name: 'Late invoice', category: EXPENSE_CAT, amount: 50, at: noonYesterday })).status, 200);
  const log = (await pool.query('SELECT settings FROM workspace')).rows[0].settings.periodLog;
  assert.deepEqual(log.map((x: any) => x.kind), ['close', 'reopen']);
});
test('who pays the shipping when a parcel comes back', async () => {
  const backToWarehouse = async (driver = 'DRV-1') => {
    const { o, d } = await readyDelivery(driver);
    assert.equal((await cmd('ops', 'setDeliveryStatus', d.id, 'Out for Delivery', { note: 'round' })).status, 200);
    assert.equal((await cmd('ops', 'setDeliveryStatus', d.id, 'Failed Attempt', { reason: FAILURE_REASONS[0], note: 'no answer' })).status, 200);
    assert.equal((await cmd('ops', 'startReturn', d.id)).status, 200);
    return { o, d };
  };
  /* Customer pays a fee, in cash to the driver: it is revenue, the order is paid, and the driver holds the cash. */
  const a = await backToWarehouse();
  await full(); const heldBefore = driverCash('DRV-1').outstanding;
  assert.equal((await cmd('wh', 'receiveAtWarehouse', a.d.id, '', { reason: 'Nope', shipping: 'business' })).status, 422);
  assert.equal((await cmd('wh', 'receiveAtWarehouse', a.d.id, '', { reason: 'Customer not available', shipping: 'customer', fee: 0 })).status, 422);
  assert.equal((await cmd('wh', 'receiveAtWarehouse', a.d.id, '', { reason: 'Customer not available', shipping: 'customer', fee: 60, paidTo: 'carrier' })).status, 200);
  await full();
  const oa = Repo.get('orders', a.o.id), ca = calc(oa);
  assert.equal(oa.status, 'Returned'); assert.equal(ca.revenue, 60); assert.equal(ca.collected, 60); assert.equal(paymentStatus(oa), 'Paid');
  assert.equal(driverCash('DRV-1').outstanding, heldBefore + 60);
  /* Customer owes the fee: revenue is booked and the order shows as unpaid until they pay. */
  const b = await backToWarehouse();
  assert.equal((await cmd('wh', 'receiveAtWarehouse', b.d.id, '', { reason: 'Customer refused', shipping: 'customer', fee: 50 })).status, 200);
  await full(); assert.equal(paymentStatus(Repo.get('orders', b.o.id)), 'Unpaid');
  /* Carrier waived it: the delivery cost booked at pickup is reversed and no return cost is booked. */
  const c = await backToWarehouse();
  assert.equal((await cmd('wh', 'receiveAtWarehouse', c.d.id, '', { reason: 'Wrong or incomplete address', shipping: 'waived' })).status, 200);
  await full(); assert.equal(calc(Repo.get('orders', c.o.id)).delivery, 0);
  /* Courier version: a waived trip deducts nothing from the courier's settlement. */
  const { o: o2 } = { o: await newOrder() }; await cmd('ops', 'confirmOrder', o2.id); await cmd('ops', 'advanceOrder', o2.id, 'Processing'); await cmd('ops', 'advanceOrder', o2.id, 'Ready');
  const cd = (await cmd('ops', 'assign', o2.id, 'courier', 'BOSTA')).json().result; await cmd('wh', 'pickup', cd.id);
  await cmd('ops', 'setDeliveryStatus', cd.id, 'Out for Delivery', {}); await cmd('ops', 'setDeliveryStatus', cd.id, 'Failed Attempt', { reason: FAILURE_REASONS[0] }); await cmd('ops', 'startReturn', cd.id);
  assert.equal((await cmd('wh', 'receiveAtWarehouse', cd.id, '', { reason: 'Customer not available', shipping: 'waived' })).status, 200);
  await full(); assert.equal(courierDeliveryBalance(Repo.get('deliveries', cd.id)).deductions, 0);
  assert.equal(integrity().filter((x: any) => !x.ok).length, 0, JSON.stringify(integrity().filter((x: any) => !x.ok)));
});
test('campaigns keep their Meta campaign ID', async () => {
  const r = await cmd('fin', 'saveCampaign', { name: 'Winter drop', platform: 'Meta', start: '2026-11-01', end: '2026-11-30', budget: 5000, metaId: '120210000000000001' });
  assert.equal(r.status, 200); assert.equal((await pool.query('SELECT meta_id FROM campaigns WHERE id=$1', [r.json().result])).rows[0].meta_id, '120210000000000001');
  assert.equal((await cmd('fin', 'saveCampaign', { name: 'Bad', platform: 'Meta', start: '2026-11-01', end: '2026-11-30', metaId: 'has spaces in it' })).status, 422);
});
test('team management', async () => {
  assert.equal((await call('owner', 'POST', '/api/users', { email: 'x@t.test', name: 'X', role: 'operations', password: 'short' })).status, 422);
  assert.equal((await call('owner', 'POST', '/api/users', { email: 'd@t.test', name: 'D', role: 'driver', password: PW })).status, 422);
  const r = await call('owner', 'POST', '/api/users', { email: 'new@t.test', name: 'New', role: 'finance', password: PW }); assert.equal(r.status, 201); assert.equal(r.json().user.password_hash, undefined);
  assert.equal((await call('owner', 'POST', '/api/users', { email: 'new@t.test', name: 'New', role: 'finance', password: PW })).status, 409);
  const l = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'new@t.test', password: PW } }); cookies.nw = String(l.headers['set-cookie']).split(';')[0];
  assert.equal((await call('nw', 'GET', '/api/me')).status, 200);
  assert.equal((await call('owner', 'PATCH', `/api/users/${r.json().user.id}`, { active: false })).status, 200);
  assert.equal((await call('nw', 'GET', '/api/me')).status, 401, 'deactivating ends sessions');
  const ownerId = (await call('owner', 'GET', '/api/me')).json().user.id;
  assert.equal((await call('owner', 'PATCH', `/api/users/${ownerId}`, { active: false })).status, 422, 'last owner stays');
});
test('backup, restore and reset', async () => {
  const backup = await call('owner', 'GET', '/api/admin/backup'), n = await dbCount('SELECT count(*)::int n FROM orders'); assert.equal(backup.status, 200);
  assert.equal(JSON.parse(backup.body).tables.orders.length, n);
  assert.ok(!backup.body.includes('scrypt$'), 'no password hashes in backups');
  await newOrder(); assert.equal(await dbCount('SELECT count(*)::int n FROM orders'), n + 1);
  assert.equal((await call('owner', 'POST', '/api/admin/restore', { not: 'a backup' })).status, 422);
  assert.equal(await dbCount('SELECT count(*)::int n FROM orders'), n + 1, 'bad restore changes nothing');
  assert.equal((await call('owner', 'POST', '/api/admin/restore', backup.json())).status, 200);
  assert.equal(await dbCount('SELECT count(*)::int n FROM orders'), n);
  const vr = (await call('ops', 'GET', '/api/version')).json().v; assert.equal((await call('ops', 'GET', `/api/changes?since=${vr - 1}`)).json().resync, true, 'browsers reload after a restore');
  assert.equal((await call('owner', 'POST', '/api/admin/load-test', { orders: 1000 })).status, 200);
  assert.ok(await dbCount('SELECT count(*)::int n FROM orders') > n + 900);
  await full(); assert.deepEqual(integrity().filter((x: any) => !x.ok), [], 'load test data is consistent');
  assert.equal((await call('owner', 'POST', '/api/admin/reset', {})).status, 200);
  assert.ok(await dbCount('SELECT count(*)::int n FROM orders') < 200);
  assert.equal((await call('owner', 'GET', '/api/me')).status, 200, 'logins survive a reset');
});
test('resetting demo data creates one test login per role when a demo password is set', async () => {
  process.env.SEED_PASSWORD = 'demo-password-xyz';
  const r = await call('owner', 'POST', '/api/admin/reset', {}); delete process.env.SEED_PASSWORD;
  assert.equal(r.status, 200); assert.deepEqual(r.json().demoLogins.map((x: any) => x.role), ['owner', 'operations', 'warehouse', 'finance', 'driver']);
  const login = await call(null, 'POST', '/api/auth/login', { email: 'warehouse@nilestudio.example', password: 'demo-password-xyz' });
  assert.equal(login.status, 200); assert.equal(login.json().user.role, 'warehouse');
});
test('test mode empties the workspace and ending it brings every record back', async () => {
  const before = await loadAll(), orders = before!.data.tables.orders.length, users = await dbCount('SELECT count(*)::int AS n FROM users');
  assert.equal((await call('ops', 'POST', '/api/admin/test-mode/start', {})).status, 403);
  assert.equal((await call('owner', 'POST', '/api/admin/test-mode/start', {})).status, 200);
  assert.equal((await call('owner', 'POST', '/api/admin/test-mode/start', {})).status, 422, 'only one test at a time');
  assert.ok((await call('owner', 'GET', '/api/me')).json().testSince);
  const empty = await loadAll(); assert.equal(empty!.data.tables.orders.length, 0); assert.equal(empty!.data.tables.skus.length, 0);
  assert.equal(empty!.data.settings.company, before!.data.settings.company, 'settings are kept');
  assert.equal(await dbCount('SELECT count(*)::int AS n FROM users'), users, 'logins are kept');
  assert.equal((await cmd('owner', 'saveMaterial', { name: 'Test box', unit: 'pcs', category: 'Packaging', cost: 5, min: 0 })).status, 200);
  assert.equal((await call('owner', 'POST', '/api/admin/test-mode/end', {})).status, 200);
  const after = await loadAll(); assert.equal(after!.data.tables.orders.length, orders);
  assert.deepEqual(norm(after!.data.tables), norm(before!.data.tables), 'every record is back exactly');
  assert.equal((await call('owner', 'GET', '/api/me')).json().testSince, null);
  assert.equal((await call('owner', 'POST', '/api/admin/test-mode/end', {})).status, 422);
});
test('a backup from before a column was added still restores', async () => {
  const old = JSON.parse(JSON.stringify((await loadAll())!.data));
  old.tables.boms = old.tables.boms.map(({ buyCost, ...b }: any) => b); old.tables.campaigns = old.tables.campaigns.map(({ closed, ...c }: any) => c);
  assert.equal((await call('owner', 'POST', '/api/admin/restore', old)).status, 200);
  const r = (await loadAll())!.data; assert.equal(Number(r.tables.boms[0].buyCost), 0); assert.equal(r.tables.campaigns[0].closed, false);
});
test('an employee sees only their own page and asks only for their own leave', async () => {
  const snap = (await call('emp', 'GET', '/api/snapshot/mine')).json();
  assert.deepEqual(snap.tables.employees.map((e: any) => e.id), ['EMP-1']);
  assert.equal(snap.tables.orders.length, 0); assert.equal(snap.tables.customers.length, 0);
  assert.ok(snap.tables.attendance.every((a: any) => a.employeeId === 'EMP-1'));
  assert.equal((await call('emp', 'GET', '/api/snapshot')).status, 403, 'no full workspace');
  assert.equal((await cmd('emp', 'createOrder', { customerId: 'C-0001', lines: [{ sku: 'TEE-IVR', qty: 1 }], channel: 'Phone' })).status, 403);
  assert.equal((await cmd('emp', 'requestLeave', { employeeId: 'EMP-2', from: '2027-03-01', to: '2027-03-02', type: 'Annual' })).status, 403, 'not for someone else');
  const r = await cmd('emp', 'requestLeave', { employeeId: 'EMP-1', from: '2027-03-01', to: '2027-03-03', type: 'Annual', reason: 'Family visit' });
  assert.equal(r.status, 200, r.body);
  assert.equal((await cmd('emp', 'decideLeave', r.json().result, 'Approved')).status, 403, 'cannot approve own leave');
  assert.equal((await cmd('ops', 'decideLeave', r.json().result, 'Approved')).status, 200);
  assert.equal((await call('emp', 'GET', '/api/employees/EMP-1/files')).status, 403, 'documents are owner only');
});
test('employee documents: owner uploads, views and removes; type and size are checked', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  assert.equal((await call('owner', 'POST', '/api/employees/EMP-1/files', { kind: 'ID', name: 'id.png', mime: 'image/png', data: png })).status, 201);
  assert.equal((await call('owner', 'POST', '/api/employees/EMP-1/files', { kind: 'ID', name: 'x.svg', mime: 'image/svg+xml', data: png })).status, 422, 'no SVG');
  assert.equal((await call('ops', 'POST', '/api/employees/EMP-1/files', { kind: 'ID', name: 'id.png', mime: 'image/png', data: png })).status, 403);
  const files = (await call('owner', 'GET', '/api/employees/EMP-1/files')).json().files; assert.equal(files.length, 1);
  const f = await call('owner', 'GET', `/api/files/${files[0].id}`); assert.equal(f.status, 200); assert.equal(f.headers['content-type'], 'image/png');
  assert.equal((await call('ops', 'GET', `/api/files/${files[0].id}`)).status, 403);
  assert.equal((await call('owner', 'DELETE', `/api/files/${files[0].id}`)).status, 200);
  assert.equal((await call('owner', 'GET', '/api/employees/EMP-1/files')).json().files.length, 0);
});
test('login attempts are rate limited', async () => {
  let last = 0; for (let i = 0; i < 12; i++) last = (await call(null, 'POST', '/api/auth/login', { email: 'z@t.test', password: 'wrong-password' })).status;
  assert.equal(last, 429);
});
test('shopify: owner connects, signed webhooks import orders once, bad SKUs are listed, secrets stay on the server', async () => {
  const { toGroup, egPhone } = await import('../src/shopify.ts');
  const crypto = await import('node:crypto');
  assert.equal(egPhone('+20 100 123 4567'), '01001234567'); assert.equal(egPhone('00201112223334'), '01112223334'); assert.equal(egPhone('0101 222 3333'), '01012223333');
  const order = (n: number, sku = 'tee-ivr', extra: any = {}) => ({ id: `gid://shopify/Order/${n}`, name: `#${n}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), test: false, cancelledAt: null, displayFinancialStatus: 'PENDING', note: null, phone: null,
    shippingAddress: { name: 'Shop Buyer', phone: '+201001112233', address1: '5 Road 9', address2: '', city: 'maadi', province: 'Cairo' },
    totalDiscountsSet: { shopMoney: { amount: '40.0' } }, totalShippingPriceSet: { shopMoney: { amount: '60.0' } },
    lineItems: { nodes: [{ sku, title: 'Tee', currentQuantity: 2, originalUnitPriceSet: { shopMoney: { amount: '500.0' } } }] }, ...extra });
  const g = toGroup(order(1));
  assert.deepEqual([g.ref, g.phone, g.area, g.paymentMethod, g.discount, g.deliveryFee, g.lines[0]], ['shopify:1', '01001112233', 'Maadi', 'COD', 40, 60, { sku: 'TEE-IVR', qty: 2, price: 500 }]);
  assert.equal(toGroup(order(1, 'x', { shippingAddress: { city: 'Atlantis' } })).area, 'New Cairo');

  /* A stand-in for Shopify's token, GraphQL and webhook endpoints. */
  const store: Record<string, any> = { 101: order(101), 102: order(102, 'NOPE-1'), 103: order(103, 'TEE-BLK', { displayFinancialStatus: 'PAID' }) };
  const realFetch = globalThis.fetch, calls: string[] = [];
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push(String(url));
    if (String(url).endsWith('/admin/oauth/access_token')) return init.body.get('client_secret') === 'shh' ? Response.json({ access_token: 'tok', expires_in: 86399 }) : new Response('no', { status: 400 });
    const { query, variables } = JSON.parse(init.body);
    if (query.includes('shop {')) return Response.json({ data: { shop: { name: 'Test Store' } } });
    if (query.includes('webhookSubscriptionCreate')) { assert.equal(variables.sub.uri, 'https://app.test/api/shopify/webhook'); return Response.json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: 'gid://shopify/WebhookSubscription/1' }, userErrors: [] } } }); }
    if (query.includes('order(id:')) return Response.json({ data: { order: store[variables.id.split('/').pop()] ?? null } });
    if (query.includes('orders(first: 50')) return Response.json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Object.values(store) } } });
    if (query.includes('orders(first: 1)')) return Response.json({ data: { orders: { nodes: [] } } });
    if (query.includes('webhookSubscriptionDelete')) return Response.json({ data: { webhookSubscriptionDelete: { userErrors: [] } } });
    throw new Error('unexpected Shopify call ' + query);
  }) as any;
  try {
    const hook = (id: number, secret = 'shh') => { const body = JSON.stringify({ id, admin_graphql_api_id: `gid://shopify/Order/${id}` }); return app.inject({ method: 'POST', url: '/api/shopify/webhook', headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': crypto.createHmac('sha256', secret).update(body).digest('base64') }, payload: body }); };
    assert.equal((await hook(101)).statusCode, 404);   // nothing connected yet
    assert.equal((await call('ops', 'POST', '/api/shopify', { shop: 'test', clientId: 'id', clientSecret: 'shh' })).status, 403);
    assert.equal((await call('owner', 'POST', '/api/shopify', { shop: 'evil.com/x', clientId: 'id', clientSecret: 'shh' })).status, 422);
    assert.equal((await call('owner', 'POST', '/api/shopify', { shop: 'test', clientId: 'id', clientSecret: 'wrong' })).status, 422);
    const con = await app.inject({ method: 'POST', url: '/api/shopify', headers: { cookie: cookies.owner, 'x-forwarded-proto': 'https', host: 'app.test' }, payload: { shop: 'https://Test.myshopify.com/', clientId: 'id', clientSecret: 'shh' } });
    assert.equal(con.statusCode, 200, con.body);
    assert.ok(!con.body.includes('shh') && !con.body.includes('tok'), 'secret and token never reach the browser');
    assert.equal(JSON.parse(con.body).shop, 'test.myshopify.com');

    assert.equal((await hook(101, 'forged')).statusCode, 401);
    assert.equal((await hook(101)).statusCode, 200);
    assert.equal((await hook(101)).statusCode, 200);   // Shopify retries: still one order
    const o = (await pool.query(`SELECT id, source, channel, area, discount, delivery_fee FROM orders WHERE external_ref='shopify:101'`)).rows;
    assert.deepEqual(o.map(x => [x.source, x.channel, x.area, x.discount, x.delivery_fee]), [['Shopify', 'Website', 'Maadi', 40, 60]]);
    assert.equal((await hook(102)).statusCode, 200);
    let st = (await call('owner', 'GET', '/api/shopify')).json();
    assert.equal(st.skipped.length, 1); assert.match(st.skipped[0].reason, /NOPE-1/);

    const s = (await call('owner', 'POST', '/api/shopify/sync', {})).json();
    assert.deepEqual([s.imported, s.already, s.skipped.length], [1, 1, 1]);
    const paid = (await pool.query(`SELECT p.method, p.amount FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.external_ref='shopify:103'`)).rows;
    assert.deepEqual(paid, [{ method: 'Card', amount: 2 * 500 - 40 + 60 }]);
    await full(); assert.ok(integrity().every(c => c.ok), 'books still balance');

    assert.equal((await call('owner', 'DELETE', '/api/shopify')).json().connected, false);
    assert.ok(calls.some(u => u.includes('graphql')) && (await call('owner', 'GET', '/api/shopify')).json().connected === false);
  } finally { globalThis.fetch = realFetch; }
});
test('shopify: later changes reach the order here once; what the rules forbid is flagged for a person', async () => {
  const crypto = await import('node:crypto');
  const t0 = Date.now(), at = (min: number) => new Date(t0 + min * 60_000).toISOString(), money = (a: number) => ({ shopMoney: { amount: String(a) } });
  const base = (n: number): any => ({ id: `gid://shopify/Order/${n}`, name: `#${n}`, createdAt: at(0), updatedAt: at(0), test: false, cancelledAt: null, displayFinancialStatus: 'PENDING', note: null, phone: null, totalReceivedSet: money(0),
    shippingAddress: { name: 'Shop Buyer', phone: '+201001112233', address1: '5 Road 9', address2: '', city: 'maadi', province: 'Cairo' },
    totalDiscountsSet: money(0), totalShippingPriceSet: money(0), lineItems: { nodes: [{ sku: 'TEE-IVR', title: 'Tee', currentQuantity: 1, originalUnitPriceSet: money(500) }] } });
  const store: Record<string, any> = { 201: base(201), 202: base(202), 203: base(203) }, topics: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    if (String(url).endsWith('/admin/oauth/access_token')) return Response.json({ access_token: 'tok', expires_in: 86399 });
    const { query, variables } = JSON.parse(init.body);
    if (query.includes('shop {')) return Response.json({ data: { shop: { name: 'Test Store' } } });
    if (query.includes('webhookSubscriptionCreate')) { topics.push(variables.topic); return Response.json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: `gid://shopify/WebhookSubscription/${topics.length}` }, userErrors: [] } } }); }
    if (query.includes('webhookSubscriptionDelete')) return Response.json({ data: { webhookSubscriptionDelete: { userErrors: [] } } });
    if (query.includes('order(id:')) return Response.json({ data: { order: store[variables.id.split('/').pop()] ?? null } });
    if (query.includes('orders(first: 50')) { assert.match(variables.q, /^updated_at:>=/); return Response.json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Object.values(store) } } }); }
    if (query.includes('orders(first: 1)')) return Response.json({ data: { orders: { nodes: [] } } });
    throw new Error('unexpected Shopify call ' + query);
  }) as any;
  const hook = (n: number | null, topic = 'orders/updated') => { const body = JSON.stringify(n ? { id: n, admin_graphql_api_id: `gid://shopify/Order/${n}` } : { id: 1, domain: 'test.myshopify.com' }); return app.inject({ method: 'POST', url: '/api/shopify/webhook', headers: { 'content-type': 'application/json', 'x-shopify-topic': topic, 'x-shopify-hmac-sha256': crypto.createHmac('sha256', 'shh').update(body).digest('base64') }, payload: body }); };
  const here = async (n: number) => (await pool.query(`SELECT id, status, notes::text AS notes FROM orders WHERE external_ref=$1`, ['shopify:' + n])).rows[0];
  const shop = async () => (await call('owner', 'GET', '/api/shopify')).json();
  try {
    const con = await app.inject({ method: 'POST', url: '/api/shopify', headers: { cookie: cookies.owner, 'x-forwarded-proto': 'https', host: 'app.test' }, payload: { shop: 'test', clientId: 'id', clientSecret: 'shh' } });
    assert.equal(con.statusCode, 200, con.body);
    assert.deepEqual(topics, ['ORDERS_CREATE', 'ORDERS_UPDATED', 'APP_UNINSTALLED']);
    for (const n of [201, 202, 203]) assert.equal((await hook(n, 'orders/create')).statusCode, 200);

    /* Cancelled on Shopify while still New here: cancelled here too, nothing to flag. A repeat changes nothing. */
    store[201] = { ...store[201], updatedAt: at(1), cancelledAt: at(1) };
    assert.equal((await hook(201)).statusCode, 200); assert.equal((await hook(201)).statusCode, 200);
    assert.equal((await here(201)).status, 'Cancelled');
    assert.equal((await shop()).attention.length, 0);

    /* Paid later while not yet sent: one Card prepayment, however often it is delivered, and an older version arriving late is ignored. */
    const pending202 = store[202];
    store[202] = { ...pending202, updatedAt: at(2), displayFinancialStatus: 'PAID', totalReceivedSet: money(500) };
    assert.deepEqual((await Promise.all([hook(202), hook(202), hook(202)])).map(r => r.statusCode), [200, 200, 200]);   // duplicates arriving at once
    store[202] = pending202; await hook(202); store[202] = { ...pending202, updatedAt: at(2), displayFinancialStatus: 'PAID', totalReceivedSet: money(500) };
    const paid = async () => (await pool.query(`SELECT p.method, p.amount FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.external_ref='shopify:202'`)).rows;
    assert.deepEqual(await paid(), [{ method: 'Card', amount: 500 }]);

    /* Cancelled on Shopify after the parcel left: the parcel is not cancelled here, a person is told on the order and on the card. */
    const o203 = await here(203);
    await cmd('ops', 'confirmOrder', o203.id); await cmd('ops', 'advanceOrder', o203.id, 'Ready');
    const d = (await cmd('ops', 'assign', o203.id, 'driver', 'DRV-1')).json().result; assert.equal((await cmd('wh', 'pickup', d.id)).status, 200);
    store[203] = { ...store[203], updatedAt: at(3), cancelledAt: at(3) };
    await hook(203); await hook(203);
    const after203 = await here(203);
    assert.equal(after203.status, 'Shipped'); assert.match(after203.notes, /Cancelled on Shopify, but not here/);
    let att = (await shop()).attention; assert.equal(att.length, 1); assert.equal(att[0].orderId, o203.id);

    /* Edited and partly refunded on Shopify: flagged with what it is now. */
    store[202] = { ...store[202], updatedAt: at(4), displayFinancialStatus: 'PARTIALLY_REFUNDED', lineItems: { nodes: [{ ...store[202].lineItems.nodes[0], currentQuantity: 2 }] } };
    await hook(202);
    att = (await shop()).attention; assert.equal(att.length, 2); assert.match(att[1].reason, /Refunded on Shopify.*Items changed on Shopify\. Now: 2 × TEE-IVR/);
    assert.deepEqual(await paid(), [{ method: 'Card', amount: 500 }]);

    /* A change Shopify never delivered is caught by the next sync, including the daily scheduled one. */
    store[202] = { ...store[202], updatedAt: at(5), shippingAddress: { ...store[202].shippingAddress, address1: '7 Road 10' } };
    delete process.env.CRON_SECRET;
    assert.equal((await call(null, 'GET', '/api/shopify/cron')).status, 401);   // no secret set: never runs
    process.env.CRON_SECRET = 'cron-secret';
    assert.equal((await app.inject({ method: 'GET', url: '/api/shopify/cron', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
    const cron = await app.inject({ method: 'GET', url: '/api/shopify/cron', headers: { authorization: 'Bearer cron-secret' } });
    assert.equal(cron.statusCode, 200, cron.body); assert.equal(JSON.parse(cron.body).imported, 0);
    att = (await shop()).attention; assert.equal(att.length, 3); assert.match(att[2].reason, /Delivery details changed on Shopify\. Now: .*7 Road 10/);

    /* Dismissing is owner-only and removes just that item. */
    assert.equal((await call('ops', 'DELETE', `/api/shopify/attention/${att[0].id}`)).status, 403);
    assert.deepEqual((await call('owner', 'DELETE', `/api/shopify/attention/${att[0].id}`)).json().attention.map((x: any) => x.id), [att[1].id, att[2].id]);

    /* The app removed from the store: shown on the card, and the daily job stops calling Shopify. */
    assert.equal((await hook(null, 'app/uninstalled')).statusCode, 200);
    const st = await shop(); assert.ok(st.removedAt); assert.equal(st.webhook, false);
    assert.deepEqual(JSON.parse((await app.inject({ method: 'GET', url: '/api/shopify/cron', headers: { authorization: 'Bearer cron-secret' } })).body), { connected: true });

    await full(); assert.ok(integrity().every(c => c.ok), 'books still balance');
    await call('owner', 'DELETE', '/api/shopify');
  } finally { globalThis.fetch = realFetch; delete process.env.CRON_SECRET; }
});
