// 액팅 인계 – Cloudflare Worker
// 화면 파일(public/)은 Cloudflare가 바로 보내주고, /api/ 로 시작하는 요청만 여기서 처리해요.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/ping') return ping(request);
    return env.ASSETS.fetch(request);
  },
};

// 시험용: 병원 PC·휴대폰에서 이 사이트와 데이터를 주고받을 수 있는지 확인
// GET  → 받기 시험 / POST → 보내기 시험 (보낸 내용을 그대로 돌려줌, 저장은 안 함)
async function ping(request) {
  let got = null;
  if (request.method === 'POST') {
    try { got = await request.json(); } catch (e) { got = '(내용을 읽지 못함)'; }
  }
  return json({ ok: true, method: request.method, time: new Date().toISOString(), got });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
