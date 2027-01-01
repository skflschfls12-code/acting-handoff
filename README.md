# 액팅 인계

응급실 액팅 인계 사이트 (Cloudflare Pages + D1). 병원 PC와 각자 휴대폰에서 같은 인계를 봐요.

## 구조
- 화면: `public/index.html`
- 서버: `functions/api/[[path]].js` (로그인, 인계 저장, 사진) + `lib/`
- 데이터: Cloudflare D1 (`DB` 바인딩). **인계 데이터는 이 저장소에 올라가지 않아요.**

## 들어오는 방법
- **병원 PC**: 관리자가 [데이터] 탭에서 '이 PC를 병원 PC로 등록' → 로그인 없이 열리고 이름을 골라서 씀
- **휴대폰**: 아이디·비밀번호 + 병원 근처인지 위치 확인 → 그 근무가 끝날 때까지 열림
- **관리자**: 위치 확인 없이 로그인 가능 (계정 관리·PC 등록·백업)

## Cloudflare 설정
- Pages 프로젝트: 빌드 명령 없음, 빌드 출력 폴더 `public`
- Settings → Bindings → D1 database, 변수 이름 `DB`
