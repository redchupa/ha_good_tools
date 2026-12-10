import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createApp } from '../index.mjs';
import { createGuard, MAX_FAILURES, LOCKOUT_MS } from '../utils/direct-access.mjs';

const PASSWORD = 'correct-horse';
const basic = (p) => ({ Authorization: 'Basic ' + Buffer.from('any:' + p).toString('base64') });

async function start(webPassword) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'good-tools-direct-'));
  const app = createApp({ dataDir, ingressOnly: true, webPassword, appVersion: '1.0.0-test' });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { server, dataDir, base: `http://127.0.0.1:${server.address().port}` };
}

describe('direct web port', () => {
  let off, on;
  before(async () => { off = await start(''); on = await start(PASSWORD); });
  after(async () => {
    for (const x of [off, on]) {
      await new Promise(r => x.server.close(r));
      await fs.rm(x.dataDir, { recursive: true, force: true });
    }
  });

  it('is off without a password', async () => {
    const page = await fetch(off.base + '/');
    assert.equal(page.status, 403);
    assert.match(await page.text(), /web_password/);
    assert.equal((await fetch(off.base + '/api/health', { headers: basic(PASSWORD) })).status, 403);
  });

  it('is off with a password shorter than 8 characters', async () => {
    const short = await start('short');
    try { assert.equal((await fetch(short.base + '/api/health', { headers: basic('short') })).status, 403); }
    finally { await new Promise(r => short.server.close(r)); await fs.rm(short.dataDir, { recursive: true, force: true }); }
  });

  it('asks for the password and accepts the right one', async () => {
    const res = await fetch(on.base + '/api/health');
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /Basic/);
    assert.equal((await fetch(on.base + '/api/health', { headers: basic('wrong-password') })).status, 401);
    assert.equal((await fetch(on.base + '/api/health', { headers: basic(PASSWORD) })).status, 200);
    assert.equal((await fetch(on.base + '/api/prefs', { headers: basic(PASSWORD) })).status, 200);
  });

  it('keeps HA access and LAN tools sidebar-only', async () => {
    const h = { ...basic(PASSWORD), 'Content-Type': 'application/json', 'X-Remote-User-Id': 'a'.repeat(32) };
    for (const [method, p] of [['GET', '/api/ha/capabilities'], ['POST', '/api/wol'], ['POST', '/api/port-check'], ['POST', '/api/ping'], ['POST', '/api/ha/template']]) {
      const res = await fetch(on.base + p, { method, headers: h, body: method === 'POST' ? '{}' : undefined });
      assert.equal(res.status, 403, p);
    }
  });

  it('locks an address out after repeated wrong passwords', () => {
    let t = 1000;
    const guard = createGuard(PASSWORD, { now: () => t });
    const bad = basic('nope-nope').Authorization;
    for (let i = 0; i < MAX_FAILURES - 1; i++) assert.equal(guard.check('10.0.0.9', bad), 'denied');
    assert.equal(guard.check('10.0.0.9', bad), 'locked');
    assert.equal(guard.check('10.0.0.9', basic(PASSWORD).Authorization), 'locked');
    assert.equal(guard.check('10.0.0.8', basic(PASSWORD).Authorization), 'ok');
    t += LOCKOUT_MS + 1;
    assert.equal(guard.check('10.0.0.9', basic(PASSWORD).Authorization), 'ok');
    for (let i = 0; i < 50; i++) assert.equal(guard.check('10.0.0.7', undefined), 'denied');
  });
});
