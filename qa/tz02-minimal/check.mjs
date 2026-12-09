import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { patchBytes, digest } from './prepare.mjs';

const [inputPath, migrationDir] = process.argv.slice(2);
assert(inputPath && migrationDir, 'Usage: node check.mjs ORIGINAL_BUNDLE MIGRATION_DIR');
globalThis.crypto ??= webcrypto;
globalThis.fetch = () => { throw new Error('Network access is forbidden in local checks'); };
const root = mkdtempSync(join(tmpdir(), 'tz02-'));
let assertions = 0;
const check = (actual, expected) => { assert.deepEqual(actual, expected); assertions++; };
try {
  const originalBytes = readFileSync(inputPath);
  const patchedBytes = patchBytes(originalBytes);
  assert.throws(() => patchBytes(Buffer.concat([originalBytes, Buffer.from('\n')])));
  assert.throws(() => patchBytes(patchedBytes));
  check(patchedBytes.equals(patchBytes(originalBytes)), true);
  for (const [name, bytes] of [['original', originalBytes], ['patched', patchedBytes]]) {
    const path = join(root, name + '.mjs');
    writeFileSync(path, bytes);
    const syntax = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  const original = (await import(pathToFileURL(join(root, 'original.mjs')).href)).default;
  const patched = (await import(pathToFileURL(join(root, 'patched.mjs')).href)).default;
  check(original.scheduled.toString(), patched.scheduled.toString());
  const hmacKey = 'a'.repeat(64);
  const passengerKey = 'b'.repeat(64);
  const orderId = 'tz02_qa_synthetic_order';
  const url = 'https://uber-v3-staging.lobanov0710.workers.dev/v2/order-status';
  const now = Math.floor(Date.now() / 1000);
  const env = {
    APP_ENV: 'staging', ADMIN_PHONE_TEST_ONLY: 'true',
    TZ02_QA_UNTIL: String(Date.now() + 60000),
    TZ02_QA_HMAC: hmacKey, TZ02_QA_PASSENGER: passengerKey,
    PROXY_HMAC_SECRET: 'c'.repeat(64), PASSENGER_ORDER_SECRET: 'd'.repeat(64),
    JWT_SECRET: 'e'.repeat(64), ADMIN_MFA_ENCRYPTION_KEY: 'f'.repeat(64)
  };
  const jwt = (payload = {}, key = passengerKey) => {
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub: orderId, scope: 'passenger_order:read', iat: now, exp: now + 600, ...payload })).toString('base64url');
    return head + '.' + body + '.' + createHmac('sha256', key).update(head + '.' + body).digest('base64url');
  };
  const request = (options = {}) => {
    const method = options.method ?? 'POST';
    const body = options.raw ?? JSON.stringify(options.body ?? { accessToken: jwt() });
    const timestamp = String(options.timestamp ?? now);
    const headers = {
      'Content-Type': 'application/json', 'X-Proxy-Timestamp': timestamp,
      'X-Proxy-Signature': createHmac('sha256', options.key ?? hmacKey)
        .update(timestamp + '\n/v2/order-status\n' + body).digest('hex'),
      ...options.headers
    };
    return new Request(options.url ?? url, { method, headers, ...(['GET', 'HEAD'].includes(method) ? {} : { body }) });
  };
  const fixture = {
    id: orderId, status: 'taken', route: 'synthetic route', from_place: 'A', to_place: 'B',
    trip_date: '2099-01-01', tariff: 'comfort', distance_km: 10, duration_minutes: 20,
    price_rub: 1000, created_at: 1, updated_at: 2, revision: 3, visible_assignment: 1,
    make: 'Test', model: 'Synthetic', color: 'black', plate: 'QA0000',
    phone: 'private', vin: 'private', driver_id: 'private', document_id: 'private'
  };
  let query;
  async function run(options = {}, changes = {}, row = fixture) {
    let reads = 0;
    const DB = { prepare(sql) {
      reads++;
      assert.match(sql, /^\s*SELECT\b/);
      query = sql;
      return { bind(...args) {
        check(args.length, 2); check(args[0], orderId);
        assert(Number.isSafeInteger(args[1]));
        return { async first() { if (row instanceof Error) throw row; return row; } };
      } };
    } };
    const response = await patched.fetch(request(options), { ...env, DB, ...changes }, {});
    check(response.headers.get('cache-control'), 'no-store');
    return { response, body: await response.json(), reads };
  }
  const ok = await run();
  check(ok.response.status, 200); check(ok.reads, 1);
  check(ok.response.headers.get('x-transfer-test-scope'), 'owner_phone');
  check(Object.keys(ok.body), ['ok', 'order']);
  check(Object.keys(ok.body.order).sort(), ['id','status','route','from','to','date','tariff','distance','duration','price','createdAt','updatedAt','revision','assignment'].sort());
  check(ok.body.order.assignment, { driverDisplayName: null, vehicle: { make: 'Test', model: 'Synthetic', color: 'black', plate: 'QA0000' } });
  check(JSON.stringify(ok.body).includes('private'), false);

  for (const changes of [
    { TZ02_QA_UNTIL: undefined }, { TZ02_QA_UNTIL: String(Date.now() - 1) },
    { TZ02_QA_UNTIL: String(Date.now() + 25 * 3600000) }, { TZ02_QA_UNTIL: 'invalid' },
    { TZ02_QA_HMAC: undefined }, { TZ02_QA_HMAC: 'short' }, { TZ02_QA_PASSENGER: 'B'.repeat(64) },
    { TZ02_QA_PASSENGER: hmacKey },
    ...['PROXY_HMAC_SECRET','PASSENGER_ORDER_SECRET','JWT_SECRET','ADMIN_MFA_ENCRYPTION_KEY']
      .flatMap(name => [{ [name]: hmacKey }, { [name]: passengerKey }]),
    { APP_ENV: 'production' }, { ADMIN_PHONE_TEST_ONLY: 'false' },
    { ADMIN_PHONE_TEST_ONLY: undefined }
  ]) {
    const result = await run({}, changes);
    check(result.response.status >= 400, true); check(result.reads, 0);
  }
  for (const options of [
    { url: url + '?id=other' }, { url: url.replace('uber-v3-staging', 'other') },
    { url: url.replace('https:', 'http:') }, { url: url + '/' },
    { method: 'GET' }, { method: 'PUT' }, { method: 'OPTIONS' },
    { url: url.replace('/v2/order-status', '/order-status') },
    { url: url.replace('/v2/order-status', '/v2/orders') },
    { key: env.PROXY_HMAC_SECRET }, { headers: { 'X-Proxy-Signature': 'invalid' } },
    { timestamp: now - 600 }, { timestamp: now + 600 },
    { body: { accessToken: jwt({ sub: 'another_order' }) } },
    { body: { accessToken: jwt({}, env.PASSENGER_ORDER_SECRET) } },
    { body: { accessToken: jwt({ exp: now - 1 }) } },
    { body: { accessToken: jwt({ scope: 'admin' }) } },
    { body: { accessToken: jwt(), id: orderId } },
    { body: { accessToken: '' } }, { body: [] }, { raw: '{bad' }
  ]) {
    const result = await run(options);
    check(result.response.status >= 400, true); check(result.reads, 0);
  }
  for (const status of ['new', 'done', 'canceled']) {
    const result = await run({}, {}, { ...fixture, status, visible_assignment: 0 });
    check(result.body.order.assignment, null); check(result.reads, 1);
  }
  const missing = await run({}, {}, null);
  check(missing.response.status, 404); check(missing.reads, 1);
  const failed = await run({}, {}, new Error('PRIVATE_DATABASE_DETAIL'));
  check(failed.response.status, 500); check(failed.reads, 1);
  check(JSON.stringify(failed.body).includes('PRIVATE_DATABASE_DETAIL'), false);

  for (const path of ['/health', '/v1/admin/me', '/v1/admin/registrations', '/v2/order-status']) {
    const options = { url: new URL(path, url).href, method: 'GET' };
    const DB = { prepare() { throw new Error('Unexpected database access'); } };
    const before = await original.fetch(request(options), { ...env, DB }, {});
    const after = await patched.fetch(request(options), { ...env, DB }, {});
    check(after.status, before.status);
    check([...after.headers], [...before.headers]);
    const beforeBody = await before.json();
    const afterBody = await after.json();
    if ('requestId' in beforeBody) {
      assert.match(beforeBody.requestId, /^req_[a-f0-9-]{36}$/);
      assert.match(afterBody.requestId, /^req_[a-f0-9-]{36}$/);
      delete beforeBody.requestId;
      delete afterBody.requestId;
    }
    check(afterBody, beforeBody);
  }
  const sql = spawnSync('python3', [new URL('./check_sql.py', import.meta.url).pathname, resolve(migrationDir)], {
    input: JSON.stringify({ query }), encoding: 'utf8'
  });
  assert.equal(sql.status, 0, sql.stderr || sql.stdout);
  console.log(sql.stdout.trim());
  console.log(JSON.stringify({ result: 'LOCAL_PASS', assertions, inputSha256: digest(originalBytes), outputSha256: digest(patchedBytes), networkRequests: 0 }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
