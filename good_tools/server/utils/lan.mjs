import { OutboundBusy } from './outbound.mjs';
import dns from 'node:dns/promises';
import dgram from 'node:dgram';
import { execFile } from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import { resolvePublicTarget, requestPublic } from './ssrf.mjs';

export function buildMagicPacket(macAddress) {
  const clean = String(macAddress || '').trim().replace(/[:-]/g, '');
  if (!/^[0-9a-fA-F]{12}$/.test(clean)) {
    throw new Error('올바른 MAC 주소 형식이 아닙니다 (예: AA:BB:CC:DD:EE:FF)');
  }
  const macBytes = Buffer.from(clean, 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export function isLanAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    // 172.30.32.0/23 is the Supervisor network (Core, Supervisor and other apps).
    if (a === 172 && b === 30 && (c === 32 || c === 33)) return false;
    return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
  }
  return net.isIPv6(ip) && /^f[cd]/i.test(ip);
}

export async function sendWakeOnLan(macAddress, broadcastIp = '255.255.255.255', port = 9) {
  if (typeof macAddress !== 'string') throw new Error('MAC 주소를 입력해 주세요.');
  const packet = buildMagicPacket(macAddress);
  const ip = String(broadcastIp || '255.255.255.255').trim();
  if (!net.isIPv4(ip) || !(ip === '255.255.255.255' || isLanAddress(ip))) {
    throw new Error('브로드캐스트 주소는 올바른 IPv4 형식이어야 합니다.');
  }
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw new Error('포트는 1~65535 사이의 정수여야 합니다.');
  }

  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
      } catch (err) {
        socket.close();
        reject(err);
        return;
      }
      socket.send(packet, 0, packet.length, p, ip, (err) => {
        socket.close();
        if (err) reject(err);
        else resolve({ mac: macAddress.toUpperCase(), broadcastIp: ip, port: p, bytes: packet.length });
      });
    });
  });
}

export async function checkTcpPort(host, port, timeoutMs = 2500) {
  const h = String(host || '').trim();
  if (!h || h.length > 253 || /\s/.test(h)) {
    throw new Error('올바른 호스트명 또는 IP 주소를 입력해 주세요.');
  }
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw new Error('포트는 1~65535 사이의 정수여야 합니다.');
  }

  const records = net.isIP(h) ? [{ address: h }] : await dns.lookup(h, { all: true });
  if (!records.length || records.some(record => !isLanAddress(record.address))) {
    throw new Error('LAN의 사설 주소만 점검할 수 있습니다.');
  }
  const start = Date.now();
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (open, error = '') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ host: h, port: p, open, latencyMs: Date.now() - start, error: error || undefined });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, '연결 시간 초과'));
    socket.once('error', (err) => finish(false, err.code || err.message));
    socket.connect(p, records[0].address);
  });
}

export const MAX_PORTS = 100;

// Accepts [22, 80] or "22, 80, 8000-8010". Same rules as the web UI.
export function parsePorts(input) {
  const parts = Array.isArray(input)
    ? input.map(v => String(v).trim())
    : String(input ?? '').split(/[\s,;]+/);
  const ports = [];
  const seen = new Set();
  for (const part of parts.filter(Boolean)) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part);
    if (!m) throw new Error(`포트 형식을 확인해 주세요: ${part.slice(0, 20)}`);
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (start < 1 || end > 65535 || start > end) throw new Error('포트는 1~65535 사이의 정수여야 합니다.');
    for (let p = start; p <= end; p++) {
      if (seen.has(p)) continue;
      seen.add(p);
      ports.push(p);
      if (ports.length > MAX_PORTS) throw new Error(`한 번에 최대 ${MAX_PORTS}개 포트까지 점검할 수 있습니다.`);
    }
  }
  if (!ports.length) throw new Error('점검할 포트를 입력해 주세요.');
  return ports;
}

function connectOnce(address, port, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (open, error = '') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ port, open, latencyMs: Date.now() - start, error: error || undefined });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, '연결 시간 초과'));
    socket.once('error', (err) => finish(false, err.code || err.message));
    socket.connect(port, address);
  });
}

async function resolveLanHost(host) {
  const h = String(host || '').trim();
  if (!h || h.length > 253 || /\s/.test(h)) {
    throw new Error('올바른 호스트명 또는 IP 주소를 입력해 주세요.');
  }
  const records = net.isIP(h) ? [{ address: h }] : await dns.lookup(h, { all: true });
  if (!records.length || records.some(record => !isLanAddress(record.address))) {
    throw new Error('LAN의 사설 주소만 점검할 수 있습니다.');
  }
  return { host: h, address: records[0].address };
}

// Checks several TCP ports on one LAN host, a few at a time.
export async function checkTcpPorts(host, portsInput, timeoutMs = 2500, concurrency = 20) {
  const ports = parsePorts(portsInput);
  const target = await resolveLanHost(host);
  const results = new Array(ports.length);
  let next = 0;
  const worker = async () => {
    while (next < ports.length) {
      const i = next++;
      results[i] = await connectOnce(target.address, ports[i], timeoutMs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ports.length) }, worker));
  return { ...target, results, openCount: results.filter(r => r.open).length };
}

// Unicast addresses only: no multicast, broadcast or unspecified targets.
export function isPingableAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a] = ip.split('.').map(Number);
    return a !== 0 && a < 224;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return lower !== '::' && !lower.startsWith('ff');
  }
  return false;
}

// Parses busybox ("seq=0 ttl=64 time=0.512 ms") and iputils ("icmp_seq=1 ttl=64 time=0.51 ms") output.
export function parsePingOutput(output, count) {
  const text = String(output);
  // iputils numbers replies from 1, busybox from 0.
  const base = /icmp_seq=/.test(text) ? 1 : 0;
  const bySeq = new Map();
  for (const line of text.split('\n')) {
    const m = /seq=(\d+).*?ttl=(\d+).*?time[=<]([\d.]+)\s*ms/i.exec(line);
    if (m && !bySeq.has(Number(m[1]))) bySeq.set(Number(m[1]), { ttl: Number(m[2]), timeMs: Number(m[3]) });
  }
  const replies = [];
  for (let i = 0; i < count; i++) {
    const r = bySeq.get(base + i);
    replies.push({ seq: i + 1, timeMs: r ? r.timeMs : null, ttl: r ? r.ttl : null });
  }
  return replies;
}

export function summarizePing(host, address, method, replies) {
  const times = replies.map(r => r.timeMs).filter(t => t != null);
  const round = v => Math.round(v * 1000) / 1000;
  return {
    host,
    address,
    method,
    sent: replies.length,
    received: times.length,
    lossPct: replies.length ? Math.round((1 - times.length / replies.length) * 100) : 100,
    minMs: times.length ? round(Math.min(...times)) : null,
    avgMs: times.length ? round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    maxMs: times.length ? round(Math.max(...times)) : null,
    replies,
  };
}

function runPing(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile('ping', args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return reject(new Error('이 시스템에서 ICMP 핑을 보낼 권한이 없습니다.'));
      const out = String(stdout || '');
      // Exit status 1 just means some packets were lost.
      if (err && !/(icmp_)?seq=/.test(out) && /permission|operation not permitted|socket/i.test(String(stderr || ''))) {
        return reject(new Error('이 시스템에서 ICMP 핑을 보낼 권한이 없습니다.'));
      }
      resolve(out);
    });
  });
}

// ICMP echo through the system ping binary (busybox in the app image). Any unicast host,
// LAN or internet, can be pinged: echo requests carry no user data.
export async function pingHost(host, count = 4, timeoutSec = 2) {
  const h = String(host || '').trim();
  if (!h || h.length > 253 || /\s/.test(h) || h.startsWith('-')) {
    throw new Error('올바른 호스트명 또는 IP 주소를 입력해 주세요.');
  }
  const n = Math.min(10, Math.max(1, Math.trunc(Number(count)) || 4));
  let address = h;
  if (!net.isIP(h)) {
    try {
      address = (await dns.lookup(h)).address;
    } catch {
      throw new Error('호스트 이름을 찾을 수 없습니다.');
    }
  }
  if (!isPingableAddress(address)) throw new Error('핑을 보낼 수 없는 주소입니다.');
  const args = ['-n', '-c', String(n), '-W', String(timeoutSec), '-w', String(n + timeoutSec)];
  if (net.isIPv6(address)) args.unshift('-6');
  args.push(address);
  const output = await runPing(args, (n + timeoutSec + 3) * 1000);
  return summarizePing(h, address, 'icmp', parsePingOutput(output, n));
}

export async function inspectSsl(rawHost, port, outbound, userAgent) {
  const input = String(rawHost || '').trim();
  const authority = net.isIPv6(input) ? '[' + input + ']' : input.replace(/^https?:\/\//i, '');
  const cleanHost = new URL('https://' + authority).hostname;
  const p = Number(port);
  if (!cleanHost) throw new Error('도메인을 입력해 주세요.');
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('올바른 포트 번호가 아닙니다.');

  // Enforce SSRF protection on target host
  let target;

  const certInfo = await outbound.run(cleanHost, async () => {
    target = await resolvePublicTarget(`https://${cleanHost}:${p}`);
    return new Promise((resolve, reject) => {
      const socket = tls.connect(
        { host: target.address, port: p, servername: net.isIP(cleanHost.replace(/^\[|\]$/g, '')) ? undefined : cleanHost, rejectUnauthorized: false, timeout: 8000 },
        () => {
          const cert = socket.getPeerCertificate(false);
          const authorized = socket.authorized;
          const authError = socket.authorizationError;
          const protocol = socket.getProtocol();
          const cipher = socket.getCipher();
          socket.destroy();

          if (!cert || !Object.keys(cert).length) {
            return reject(new Error('서버에서 TLS 인증서를 반환하지 않았습니다.'));
          }

          const validToDate = new Date(cert.valid_to);
          const daysRemaining = Math.floor((validToDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24));

          resolve({
            host: cleanHost,
            port: p,
            authorized,
            authError: authError ? String(authError) : null,
            protocol,
            cipher: cipher?.name || '',
            subject: cert.subject?.CN || '',
            issuer: cert.issuer?.O || cert.issuer?.CN || '',
            validFrom: cert.valid_from,
            validTo: cert.valid_to,
            daysRemaining,
            san: cert.subjectaltname || '',
            fingerprint256: cert.fingerprint256 || '',
          });
        }
      );
      socket.once('timeout', () => {
        socket.destroy();
        reject(new Error('TLS 연결 시간이 초과되었습니다.'));
      });
      socket.once('error', (err) => {
        socket.destroy();
        reject(new Error(err.message || 'TLS 연결 오류'));
      });
    });
  });

  // Also inspect HTTP security headers
  let securityHeaders = {};
  let httpStatus = null;
  let headerRetryAfter = null;
  try {
    const resp = await outbound.run(cleanHost, async observe => {
      const response = await requestPublic(target, {
        method: 'HEAD', headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(6000),
      });
      observe(response);
      return response;
    });
    httpStatus = resp.status;
    for (const h of [
      'strict-transport-security',
      'content-security-policy',
      'x-frame-options',
      'x-content-type-options',
      'referrer-policy',
      'permissions-policy',
      'server',
    ]) {
      securityHeaders[h] = resp.headers.get(h) || null;
    }
  } catch (err) {
    if (err instanceof OutboundBusy) headerRetryAfter = err.seconds;
  }

  return { ...certInfo, httpStatus, securityHeaders, headerRetryAfter };
}
