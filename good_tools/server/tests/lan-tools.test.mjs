import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { parsePorts, parsePingOutput, summarizePing, isPingableAddress, checkTcpPorts, pingHost } from '../utils/lan.mjs';
import { isLanAddress } from '../utils/lan.mjs';

describe('Port list parsing', () => {
  it('accepts arrays, lists and ranges', () => {
    assert.deepEqual(parsePorts([22, '80']), [22, 80]);
    assert.deepEqual(parsePorts('22, 80 443;8000-8002'), [22, 80, 443, 8000, 8001, 8002]);
    assert.deepEqual(parsePorts('80,80,79-81'), [80, 79, 81]);
    assert.equal(parsePorts('1-100').length, 100);
  });
  it('rejects bad input', () => {
    for (const bad of ['', [], 'http', '0', '70000', '90-80', '1-101', [1.5]]) {
      assert.throws(() => parsePorts(bad), String(bad));
    }
  });
});

describe('Multi-port check', () => {
  it('only allows LAN hosts', async () => {
    await assert.rejects(() => checkTcpPorts('8.8.8.8', [53]), /LAN/);
    await assert.rejects(() => checkTcpPorts('127.0.0.1', [80]), /LAN/);
  });

  const lanIp = Object.values(os.networkInterfaces()).flat()
    .find(i => i && i.family === 'IPv4' && isLanAddress(i.address))?.address;
  it('reports open and closed ports', { skip: !lanIp && 'no LAN address' }, async () => {
    const server = net.createServer(s => s.destroy());
    await new Promise(r => server.listen(0, lanIp, r));
    const open = server.address().port;
    const closedServer = net.createServer();
    await new Promise(r => closedServer.listen(0, lanIp, r));
    const closed = closedServer.address().port;
    await new Promise(r => closedServer.close(r));
    try {
      const res = await checkTcpPorts(lanIp, `${open}, ${closed}`, 1000);
      assert.equal(res.openCount, 1);
      assert.deepEqual(res.results.map(r => [r.port, r.open]), [[open, true], [closed, false]]);
    } finally {
      await new Promise(r => server.close(r));
    }
  });
});

describe('Ping', () => {
  it('parses busybox output', () => {
    const out = 'PING 1.1.1.1 (1.1.1.1): 56 data bytes\n64 bytes from 1.1.1.1: seq=0 ttl=57 time=3.123 ms\n64 bytes from 1.1.1.1: seq=2 ttl=57 time=4.5 ms\n';
    const replies = parsePingOutput(out, 3);
    assert.deepEqual(replies, [
      { seq: 1, timeMs: 3.123, ttl: 57 },
      { seq: 2, timeMs: null, ttl: null },
      { seq: 3, timeMs: 4.5, ttl: 57 },
    ]);
    const s = summarizePing('one.one', '1.1.1.1', 'icmp', replies);
    assert.equal(s.received, 2);
    assert.equal(s.lossPct, 33);
    assert.equal(s.minMs, 3.123);
    assert.equal(s.maxMs, 4.5);
  });
  it('parses iputils output', () => {
    const out = '64 bytes from 192.168.1.1: icmp_seq=1 ttl=64 time=0.51 ms\n64 bytes from 192.168.1.1: icmp_seq=2 ttl=64 time=0.62 ms\n';
    assert.deepEqual(parsePingOutput(out, 2).map(r => r.timeMs), [0.51, 0.62]);
  });
  it('reports total loss', () => {
    const s = summarizePing('x', '10.0.0.9', 'icmp', parsePingOutput('', 2));
    assert.equal(s.received, 0);
    assert.equal(s.lossPct, 100);
    assert.equal(s.avgMs, null);
  });
  it('only pings unicast addresses', async () => {
    assert.equal(isPingableAddress('8.8.8.8'), true);
    assert.equal(isPingableAddress('192.168.1.1'), true);
    assert.equal(isPingableAddress('0.0.0.0'), false);
    assert.equal(isPingableAddress('224.0.0.1'), false);
    assert.equal(isPingableAddress('255.255.255.255'), false);
    assert.equal(isPingableAddress('ff02::1'), false);
    await assert.rejects(() => pingHost('-c'), /호스트/);
    await assert.rejects(() => pingHost('224.0.0.1'), /핑을 보낼 수 없는/);
  });
});
