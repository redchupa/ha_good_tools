// Password gate for the optional direct web port (access without Home Assistant Ingress).
// Ingress requests are authenticated by Home Assistant. A request on the published host port
// skips the HA login, so it must carry its own credential:
// - no web_password (or shorter than 8)  -> direct access off (403 page)
// - web_password set -> HTTP Basic, user name ignored; 10 wrong tries per address -> 15 min lockout
import crypto from 'node:crypto';

export const INGRESS_PROXY_IP = '172.30.32.2';
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_FAILURES = 10;
export const FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const LOCKOUT_MS = 15 * 60 * 1000;
const MAX_TRACKED = 4096;
export const REALM = 'Basic realm="Direct access (password)", charset="UTF-8"';
// Paths a direct (password) user may not use: HA access and LAN tools stay sidebar-only.
export const DIRECT_BLOCKED = [/^\/api\/ha(\/|$)/, /^\/api\/wol\/?$/, /^\/api\/port-check\/?$/, /^\/api\/ping\/?$/];

export const DISABLED_PAGE = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>직접 접속 꺼짐</title></head>
<body style="font-family:sans-serif;max-width:40em;margin:3em auto;padding:0 1em;line-height:1.6">
<h1>직접 접속이 꺼져 있습니다</h1>
<p>이 포트로 바로 들어오면 Home Assistant 로그인을 거치지 않습니다. 그래서 비밀번호를 정하기 전에는 열리지 않습니다.</p>
<p>Home Assistant 사이드바에서 열거나, 앱의 <b>구성</b> 탭에서 <code>web_password</code>(외부 접속 비밀번호, 8자 이상)를 정한 뒤 앱을 다시 시작하세요.</p>
<hr><p>Direct access is off. Open the app from the Home Assistant sidebar, or set <code>web_password</code>
(at least 8 characters) in the app configuration and restart the app.</p>
</body></html>`;

export function normalizePassword(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  return v.length >= MIN_PASSWORD_LENGTH ? v : '';
}

function passwordFromHeader(header) {
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return null;
  const b64 = header.slice(6).trim();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const raw = Buffer.from(b64, 'base64').toString('utf8');
  const i = raw.indexOf(':');
  return i < 0 ? null : raw.slice(i + 1);
}

function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function createGuard(password, { now = () => Date.now() } = {}) {
  const secret = normalizePassword(password);
  const failures = new Map();
  const lockedUntil = new Map();
  return {
    enabled: Boolean(secret),
    check(address, header) {
      if (!secret) return 'disabled';
      const key = address || '?';
      const t = now();
      const until = lockedUntil.get(key) || 0;
      if (until > t) return 'locked';
      if (until) lockedUntil.delete(key);
      const provided = passwordFromHeader(header);
      if (provided === null) return 'denied';
      if (sameSecret(provided, secret)) { failures.delete(key); return 'ok'; }
      if (failures.size >= MAX_TRACKED && !failures.has(key)) failures.clear();
      const recent = (failures.get(key) || []).filter(x => t - x < FAILURE_WINDOW_MS);
      recent.push(t);
      if (recent.length >= MAX_FAILURES) {
        failures.delete(key);
        if (lockedUntil.size >= MAX_TRACKED) lockedUntil.clear();
        lockedUntil.set(key, t + LOCKOUT_MS);
        return 'locked';
      }
      failures.set(key, recent);
      return 'denied';
    },
  };
}

// Express middleware: Ingress passes; direct requests need the password and skip HA/LAN tools.
export function directAccessMiddleware(guard) {
  return (req, res, next) => {
    const address = req.socket.remoteAddress || '';
    if (address === INGRESS_PROXY_IP) return next();
    const result = guard.check(address, req.get('Authorization'));
    res.set('Cache-Control', 'no-store');
    if (result === 'disabled') {
      if (req.path.startsWith('/api/')) return res.status(403).json({ error: '직접 접속이 꺼져 있습니다. 사이드바를 쓰거나 web_password를 정하세요. / Direct access is off.' });
      return res.status(403).type('html').send(DISABLED_PAGE);
    }
    if (result === 'locked') return res.status(429).json({ error: '비밀번호를 여러 번 틀려 15분 동안 막혔습니다. / Too many wrong passwords.' });
    if (result !== 'ok') return res.status(401).set('WWW-Authenticate', REALM).type('text').send('Password required.');
    if (DIRECT_BLOCKED.some(re => re.test(req.path))) {
      return res.status(403).json({ error: '이 기능은 HA 사이드바에서만 쓸 수 있습니다. / Sidebar only.' });
    }
    req.directAccess = true;
    next();
  };
}
