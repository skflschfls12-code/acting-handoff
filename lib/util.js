// 공통 도우미: 응답, 쿠키, 한국 시간, 근무 계산, 암호화

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

export function getCookie(request, name) {
  const all = request.headers.get('Cookie') || '';
  for (const part of all.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return '';
}

export function cookie(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

// ----- 한국 시간 (서버는 UTC라서 +9시간) -----
const KST = 9 * 3600e3;
const pad = n => String(n).padStart(2, '0');
// KST 기준 날짜·시각 필드를 가진 Date (getUTC* 로 읽음)
export const kst = (ms = Date.now()) => new Date(ms + KST);
export const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const stamp = (ms = Date.now()) => { const d = kst(ms); return `${ymd(d)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
export const today = () => ymd(kst());
export function addDays(s, n) { const [y, m, d] = s.split('-').map(Number); return ymd(new Date(Date.UTC(y, m - 1, d + n))); }
// KST 날짜 s의 h시 → 실제 시각(ms). h는 6.5(=6시 30분)처럼 소수도 됨
const kstAt = (s, h) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d, 0, Math.round(h * 60)) - KST; };

// 근무 시작 시각 (화면의 SHIFT_START와 같게)
export const SHIFT_START = { D: 6.5, E: 14.5, N: 22.5 };

// 지금 근무: { date, shift, ends(ms) }. 새벽(07시 전)은 전날 N
export function curShift(ms = Date.now()) {
  const d = kst(ms), h = d.getUTCHours() + d.getUTCMinutes() / 60, t = ymd(d);
  if (h < SHIFT_START.D) return { date: addDays(t, -1), shift: 'N', ends: kstAt(t, SHIFT_START.D) };
  if (h < SHIFT_START.E) return { date: t, shift: 'D', ends: kstAt(t, SHIFT_START.E) };
  if (h < SHIFT_START.N) return { date: t, shift: 'E', ends: kstAt(t, SHIFT_START.N) };
  return { date: t, shift: 'N', ends: kstAt(addDays(t, 1), SHIFT_START.D) };
}

// ----- 암호화 -----
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

export function randomHex(bytes = 24) { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return hex(a); }

export async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}

// 비밀번호: PBKDF2 (무료 요금제 CPU 한도 안에 들도록 반복 횟수를 정함)
const PBKDF2_ITER = 20000;
export async function hashPassword(password, saltHex) {
  const k = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: PBKDF2_ITER, hash: 'SHA-256' }, k, 256));
}

// 시간이 일정한 비교 (비밀번호·코드 비교용)
export function sameText(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// 두 좌표 사이 거리 (m)
export function distanceM(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
