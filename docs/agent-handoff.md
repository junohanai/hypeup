# Lens 작업 지시서

이 파일은 Codex 등 다른 에이전트가 지금 작업을 이어받을 때 읽는 기준이다. 사용자에게는 한국어로 답한다. 비밀번호, 토큰, DB 접속 문자열, Instagram 앱 시크릿, webhook verify token은 출력하거나 커밋하지 않는다.

## 제품

보이는 이름은 Lens다. 코드와 배포는 기존 Hypeup 하나다. 두 번째 제품을 만들지 않는다.

- 저장소: `https://github.com/alvinsidework/hypeup.git`, 브랜치 `main`
- 공개 사이트·프로필 주소: `https://www.lens4u.here` (`https://lens4u.here`는 이 주소로 연결된다.)
- Vercel 프로젝트 `hypeupinsta`의 기본 주소: `https://hypeupinsta.vercel.app`. Instagram 콜백과 기존 앱 연결은 이 주소를 사용한다.
- `https://hypeup.vercel.app` 는 다른 Next.js 사이트다. 이 앱이 아니다.
- 로컬 미리보기는 포트 8080, `npm run dev`
- 회사 표기: 올인더밸류
- 랜딩 제목 “인스타그램 댓글과 DM, 광고 관리까지 자동화하기” / 연결 제목 “내 인스타그램으로 대시보드 연결”
- 내부 폴더 `src/lib/hypeup`, DB 테이블 `hypeup_*`, 타입 `HypeupUser` 는 이름을 바꾸지 않는다.
- `/Volumes/PortableSSD/Dev/lens` 는 Capacitor 안드로이드 셸이다. 이 깃 저장소가 아니다. `appId` 는 `dev.lens.app`, `server.url` 은 Vercel 기본 주소다. 셸 저장소는 사용자가 시키기 전에는 커밋하지 않는다.
- 워크스페이스 `Agents.md` 의 `/workspace` 샌드박스 절차는 이 맥 작업에 적용하지 않는다.

## 배포

`main` 푸시는 philia3의 `hypeup` 과 `hypeupinsta` 를 같이 배포한다. 로컬 Vercel CLI 팀은 `alvintracers-projects` 라서 그 배포가 안 보인다. 확인은 GitHub 커밋 상태 `Vercel – hypeupinsta` 다. SHA는 40자를 쓴다.

푸시 계정은 `alvinsidework` 다. 토큰을 출력하지 말고, `gh auth token -u alvinsidework` 로 구한 값을 credential helper에만 넣는다. force push 하지 않는다.

커밋하지 말 것: `.env.local`, `Lens_Dev_Spec_v2.md`.

사용자가 “배포해줘”라고 하면 현재 트리를 프로덕션에 올린다. 인스타그램 로그인과 웹훅은 라이브에서만 의미가 있으므로, 그 동작이 라이브에서 깨져 있으면 고친 뒤 `main`에 올린다.

## 데이터베이스

프로덕션은 Supabase 프로젝트 `pddyogjfpizrfxkmpmdw` (도쿄)다. 앱은 IPv4 풀러 `aws-1-ap-northeast-1.pooler.supabase.com:6543` 를 쓴다. 직접 호스트 `db.pddyogjfpizrfxkmpmdw.supabase.co` 는 이 환경에서 쓰지 않는다. 접속 문자열은 `.env.local` 의 `DATABASE_URL` 에만 있다.

마이그레이션은 `migrations/*.sql` 이고 `scripts/migrate.mjs` 가 배포 빌드에서 한 번씩 적용한다. `migrations/auth/` 는 자동 적용되지 않는다. 크리에이터는 Instagram 세션을 쓴다. 브랜드는 별도 Supabase Auth 세션으로 식별한다.

## 브랜드 대시보드

- 기존 문의는 같은 이메일이 인증되면 해당 브랜드에 연결된다. 계약 정보와 서명의 복사본은 브랜드가 제안하거나 수락한 시점에 저장하고, 합의 후 두 당사자에게 표시한다. 계약 정보 수정은 이후 건에만 적용된다.

### 브랜드 이메일 인증 코드

1. Supabase **Authentication → Sign In / Providers** 에서 **Email**, **Confirm Email**, **Allow new users to sign up** 을 켠다. Lens는 최초 코드 요청에서 `shouldCreateUser: true` 로 가입을 허용한다. Email 공급자의 **Email OTP length** 를 Lens 입력 규격인 `6` 으로 설정한다. 코드 유효 시간은 **Email OTP expiration** 에서 관리한다. [Supabase 인증 설정](https://supabase.com/docs/guides/auth/general-configuration) · [OTP 설정](https://supabase.com/docs/guides/auth/auth-email-passwordless#with-otp)
2. Supabase **Email Templates** 에서 **Magic Link** 와 **Confirm signup** 두 항목에 같은 내용을 저장한다. 제목은 `[Lens] 브랜드 로그인 코드` 로 넣고 본문에는 HTML 원본 전체를 붙여 넣는다. 기존 인증 계정은 Magic Link 템플릿, 최초 가입과 미인증 계정은 Confirm signup 템플릿으로 발송된다. 두 본문에서 `{{ .Token }}` 을 사용하고 `{{ .ConfirmationURL }}` 과 `{{ .TokenHash }}` 는 제거한다. [인증 코드 HTML 원본](./supabase-brand-otp-email.html) · [템플릿 설정](https://supabase.com/dashboard/project/_/auth/templates) · [최초 가입 발송 분기](https://github.com/supabase/auth/blob/master/internal/api/magic_link.go#L71-L158)
3. 일반 브랜드 주소에 발송하려면 커스텀 SMTP를 설정한다. Supabase 기본 발송은 프로젝트 팀 주소에 한정된다. Lens 운영 환경에서 `SUPABASE_URL` 과 `SUPABASE_ANON_KEY` 를 사용한다. `BRAND_AUTH_EMAIL_ENABLED=false` 를 설정하면 브랜드 로그인을 끌 수 있다. [SMTP 설정](https://supabase.com/dashboard/project/_/auth/smtp) · [SMTP 안내](https://supabase.com/docs/guides/auth/auth-smtp)
4. 최초 가입 주소와 기존 인증 주소 각각으로 코드를 받아 Lens에서 요청한 화면에 입력해 가입과 로그인을 확인한다. 이메일 코드 로그인은 Lens에서 `verifyOtp` 로 완료된다. [코드 확인 흐름](https://supabase.com/docs/guides/auth/auth-email-passwordless#signing-in-with-email-otp)

## Meta 앱

앱은 하나다.

- Facebook App ID `1446001024053890`, 표시 이름 `hypeup`
- Instagram App ID `1076634118483518`, 표시 이름 `hypeup-IG`
- OAuth `client_id` 는 Instagram App ID다. Facebook App ID를 authorize URL에 넣지 않는다.
- 스코프: `instagram_business_basic`, `instagram_business_manage_comments`, `instagram_business_manage_messages`
- 인가 URL: `https://www.instagram.com/oauth/authorize/#weblink`, `enable_fb_login=0`. 경로 끝 슬래시와 `#weblink` 는 인스타그램 앱 전환을 피하기 위한 것으로, Lens 콜백 주소에는 추가하지 않는다.
- 짧은 토큰: POST `https://api.instagram.com/oauth/access_token`
- 긴 토큰: GET `https://graph.instagram.com/access_token?grant_type=ig_exchange_token`. POST는 지원되지 않아 `Object with ID 'access_token'` 오류가 난다. 그 문장에 permissions가 있어도 테스터 미등록으로 보여주지 않는다. 거절되면 1시간 토큰으로 `/me` 를 계속한다.
- 앱 그래프 버전은 `IG_GRAPH_VERSION=v21.0` 이다. 대시보드 호출 예시는 v26일 수 있다. 버전 때문에 위 POST 오류가 난 것은 아니다.
- Standard Access다. 인스타그램 테스터로 초대를 수락한 프로페셔널 계정만 API가 된다. 개인 계정은 안 된다.
- 인스타그램 앱과 웹사이트의 활성 탭은 OAuth 허용 기록이다. 테스터 수락은 맨 오른쪽 테스터 초대 탭뿐이다. `https://www.instagram.com/accounts/manage_access/#weblink` 의 `#weblink` 는 Instagram이 iOS 유니버설 링크에서 제외한 값이다.
- 역할 확인 시점: Alvin Han 관리자, `text.presso` 와 `taewooet` 는 인스타그램 테스터, `navi_gate_` 는 Pending이었다.

## 공개 Creator Explorer

- `/explore`는 로그인 없이 Instagram 아이디나 프로필 URL을 받는다. 결과는 캐러셀 없이 한 화면에 일곱 지표와 수집 범위를 보여 준다.
- ‘최근 조회된 인플루언서’는 저장된 팔로워 수가 5,000명 이상인 계정만 표시한다. 표시 기준은 목록을 나누어 읽기 전에 적용하며 직접 검색, 저장된 리포트와 비교는 영향을 받지 않는다.
- 같은 계정의 성공한 분석은 Supabase에 최대 24시간 재사용할 수 있는 스냅숏으로 저장한다. 입력을 표준화한 계정명으로 공유하고, 검색한 사용자나 원본 검색어는 기록하지 않는다. 저장된 결과에는 실제 분석 시각을 표시하고 `새로 분석`은 스냅숏을 건너뛴다. 갱신이 실패해도 기존 결과는 만료 전까지 유지하되, 비공개로 확인된 계정은 이전 결과를 제거한다. 탐색 홈은 최신 Instagram 스냅숏에서 프로필 카드만 보여 준다. 카드의 `/explore?creator=<handle>`은 저장된 분석만 열며, 만료된 주소에서 자동으로 새 수집을 시작하지 않는다.
- `분석 공개도`는 프로필에 표시된 게시물 수 중 좋아요·댓글·조회수 중 하나라도 확인한 게시물의 비율이다. 브라우저 스냅숏은 프로필 그리드에서 확인한 게시물만 분자에 넣고, 릴스 탭에서 수집한 지표는 같은 게시물에만 보강한다. 축약된 게시물 수로 계산한 비율은 근삿값으로 표시한다. 범위가 확인되지 않는 스냅숏, 일치하지 않는 게시물 수, 프로필 총수가 없거나 0인 경우는 비율을 표시하지 않는다.
- 게시물 한 건의 참고치는 조회할 수 있는 과거 콘텐츠의 평균, 중앙값, 이상치 제외 평균을 나란히 표시한다. 전체 콘텐츠·게시물·릴스를 나누고 미확인 값은 지표별로 제외한다. 이상치는 8건 이상 확인된 지표에서 1.5 IQR 경계를 벗어난 값이다. 팔로워 1,000명당 중앙 좋아요와 중앙 댓글은 상대적 반응을 보는 지표이며 팔로워의 실제 품질이나 구매 여부, 유료 캠페인의 성과를 판정하지 않는다.
- 단일 계정 리포트는 `전체 성과`와 `상위 10%`를 오간다. 같은 계정의 각 콘텐츠 형식 안에서 댓글 밀도(60%), 댓글 수(30%), 릴스 조회수 또는 게시물 좋아요 수(10%)의 백분위 순위를 합산한다. 댓글 밀도 순위는 작은 분모가 과대평가되지 않도록 같은 형식의 분모 중앙값 25%를 더한 뒤 계산한다. 형식별로 수치가 확인된 콘텐츠가 10개 이상일 때만 순위를 매기고, 순위를 매긴 전체 콘텐츠 10개당 1개를 상위 성과로 집계한다. 노출 대비 댓글 표시는 보정하지 않은 실제 비율이며, 팔로워나 고유 참여자 비율을 뜻하지 않는다.
- `/explore/compare`의 인플루언서 AB 테스트에서 최대 네 계정의 과거 분석을 비교한다. 24시간 내 저장된 분석만 먼저 한 번에 읽고, 사용자가 요청하면 없는 계정만 순서대로 조회한다. 비교 표는 평균·중앙값·이상치 제외 평균으로 바꿔 볼 수 있다. 그래프의 낮은 편, 중앙값, 높은 편은 각각 25·50·75 백분위에 해당한다.
- `/explore` 검색창의 `+`에서 아이디 또는 프로필 링크를 최대 다섯 계정까지 담는다. `/explore/batch` 직접 주소도 유지한다. 24시간 내 저장된 분석은 먼저 표시하고, 새 분석이 필요한 계정은 시작 버튼을 누른 뒤 한 번에 하나씩 조회한다. 페이지를 떠나면 남은 조회는 시작하지 않는다.
- `POST /api/explore/search`는 연결, 프로필 확인, 콘텐츠 수집, 리포트 정리 이벤트를 NDJSON으로 보낸다. 조회 중에는 조립되는 큐브, 실제 단계가 바뀔 때 차오르는 수평 바, 짧은 문구를 보여 준다. 연결을 별도 단계로 표시하지 않으며 진행률 숫자, 체크리스트, 수집 건수도 표시하지 않는다. 프로필에 표시된 게시물 총수는 실제 수집량과 다를 수 있다.
- 각 평균은 해당 수치가 확인된 게시물만 분모에 넣는다. ROP는 좋아요와 댓글을 모두 확인한 게시물의 평균 반응을 팔로워 수로 나눈 값이다. 중복 반응을 세며 고유 반응자 비율이 아니다. 숨겨졌거나 제공되지 않은 수치는 0으로 처리하지 않는다.
- 조회 순서는 Business Discovery, 공개 웹 조회, Lens 공개 포트폴리오다. Business Discovery에는 기존 Instagram Login 토큰이 아닌 별도 `IG_DISCOVERY_ACCOUNT_ID`, `IG_DISCOVERY_ACCESS_TOKEN`이 필요하다. 공식 API는 공개 프로페셔널 계정용이다. Vercel은 서버용 Chromium으로 공개 화면을 읽는다. `IG_DISCOVERY_BROWSER_ENABLED=false`로 웹 조회를 끌 수 있고, `IG_DISCOVERY_BROWSER_CDP_URL`이 설정되어 있으면 해당 전용 브라우저를 사용한다. 로그인 요구나 접근 차단을 우회하지 않는다. [Meta Business Discovery](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login/business-discovery)
- 로그인 조회를 활성화하면 Business Discovery 다음에 운영 전용 Sandbox 브라우저를 사용한다. 운영 변수 `IG_DISCOVERY_SANDBOX_NAME`과 `IG_DISCOVERY_VIEWER_HANDLE`에 워커 이름과 조회 전용 계정의 @아이디를 넣는다. 팔로잉이 0인 계정만 사용하고 브라우저에서 직접 로그인한다. 비밀번호나 인증 코드를 Lens에 입력하지 않는다. 화면 공유가 열려 있는 동안에는 조회가 실행되지 않는다. 다른 계정으로 제한을 회피하지 않는다.
- 스트리밍 브라우저 조회는 프로필과 릴스 양쪽에 수집 시간을 배정한다. 프로필 그리드에서는 좋아요·댓글을 먼저 수집하고, 릴스 그리드에서는 호버 전에 표시된 조회수 배지를 읽는다. 늦게 표시되는 조회수는 기존 수집 시간 안에서 제한적으로 재확인한다. 화면에서 확인한 실제 0과 미확인 값은 구분한다.
- 같은 계정은 한 프로세스에선 진행 중인 결과를 공유하고, 프로세스가 달라도 Supabase 리스로 중복 수집을 막는다. 운영 전용 브라우저는 계정이 달라도 한 번에 한 건만 받으며 조회 사이 최소 2초를 둔다. 비교 화면은 미저장 건을 2.2초 간격으로 순차 시작한다. 점유 중인 경우에만 한 번 재시도하고, 접근 제한이나 요청 한도에 이르면 남은 조회를 중단한다.
- `/admin`의 연결 확인은 `IG_DISCOVERY_ADMIN_IG_IDS`에 등록된 실제 Lens 계정에만 허용된다. 처음 연결하거나 로그인이 끊긴 후에는 연결 확인을 한 번 눌러야 새 브라우저 조회가 시작된다. 점검 시각과 마지막 실제 조회 성공 시각은 별개다. 조회 제한을 만나면 재시도 대기 시간이 지나고 관리자가 확인할 때까지 중단된다. Instagram 로그인 정보는 데이터베이스에 저장하지 않는다.
- 관리자 팔로잉 배치는 별도의 브라우저·대기열·계정 카탈로그를 사용한다. 공개 계정 분석에 성공하면 Explorer와 같은 24시간 스냅숏에 저장되고 최근 조회 목록에서 같은 카드로 열린다. 등록 대상, 팔로잉 출처, 비공개 결과, 관리자용 요약은 공개하지 않는다. 최근 목록은 12명씩 읽고 스크롤이나 `더 보기`로 이어서 볼 수 있다. 별도 계정 연결, 스케줄러 인증, 실행과 재개 절차는 [팔로잉 배치 운영](./lens-discovery-roster.md)을 따른다.

## 폰 로그인

인스타그램 앱 안에 다른 앱의 OAuth 화면은 없다. Lens 웹뷰에서 아이디와 비밀번호를 치면 로그인이 실패한다.

앱의 연결 버튼은 시스템 브라우저를 연다. `client=app` 쿠키 후 콜백이 `dev.lens.app://auth` 으로 돌아오고 `/api/auth/instagram/handoff` 가 세션을 연다. 웹 변경만이면 APK를 다시 만들지 않는다. 커스텀 스킴이나 네이티브 플러그인을 바꾸면 `/Volumes/PortableSSD/Dev/lens` 에서 디버그 APK를 다시 만든다. 사용자가 시키지 않으면 잠금화면 위로 앱을 켜지 않는다. 기기는 Galaxy S23 `R3CW30R1L1M`.

iOS 홈 화면 앱과 `www.lens4u.here`의 웹 연결은 최초 화면에서 인증 요청을 준비한다. Instagram 승인 화면은 Meta에 등록된 콜백 호스트를 경유하고 최초 주소에서 완료 안내를 띄운다. 최초 화면은 요청에 연결된 전용 쿠키로 결과를 확인하고 자신의 호스트에 로그인 세션을 받는다. 앱이 중단되면 다시 열 때 결과를 확인한다. iOS가 띄운 승인 창이 자동으로 닫히지 않으면 창 상단의 X로 닫으면 된다.

## 자동화, 팔로워에게만

기본값은 규칙을 켠 뒤 작성된 새 원댓글이다. 새 규칙을 켜거나 일시정지한 규칙을 다시 켤 때 확인창에서 ‘최근 24시간 댓글도 처리’를 직접 선택할 수 있다. 선택은 저장되지 않는다. 켜 둔 규칙을 저장하거나 댓글함을 새로고침해도 이전 댓글에 발송하지 않는다. ‘이 댓글에 룰 실행’은 댓글 한 건을 직접 선택하는 별도 동작이다.

소급을 선택하면 Instagram에서 켠 시각 기준 직전 24시간의 원댓글을 읽는다. 특정 게시물은 댓글과 답글을 묶어 읽고, 모든 게시물은 계정 미디어에 댓글을 함께 요청한다. 오래된 게시물의 최근 댓글도 포함하며 미디어와 댓글 양쪽의 다음 페이지를 이어서 읽는다. Instagram 작성 시각을 확인한 댓글만 후보이므로 웹훅에 작성 시각이 없거나 렌즈에 없던 댓글도 처리할 수 있다. 내 댓글, 내 답글이나 첫 DM이 확인된 댓글, 이미 처리한 댓글, 작성자를 식별할 수 없는 댓글은 제외한다. 답글이 여러 페이지로 나뉘어 한 번에 확인할 수 없으면 해당 댓글을 건너뛴다. 끄거나 응답 조건·문구를 바꾸면 남은 소급 작업은 취소된다.

운영에서는 Supabase가 소급 기준 시각과 조회 위치를 보관하고 작은 묶음으로 보낸다. 한 번만 쓸 수 있는 작업 티켓으로 `POST /api/cron/comment-backfill`을 호출하며, 중간에 끊기면 `lens-rule-recent-comments` 예약 작업이 이어서 처리한다. Instagram이 조회를 제한하면 대기하고 미확인 댓글에는 보내지 않는다. 룰 목록에 확인 중, 대기, 완료·대상 수, 중단, 실패를 표시한다. 화면을 닫아도 계속되고 대기 중인 작업이 없으면 HTTP를 호출하지 않는다. 인스타그램이 연결되지 않은 데모 계정은 예시 댓글로 같은 흐름을 진행한다.

룰 목록의 보낸 답글·DM은 해당 계정과 룰 ID로 기록된 발송 성공 건수다. 첫 안내, 팔로우 확인 재안내, 최종 DM은 각각 실제로 보낸 한 통으로 센다. 수동 발송, 웹훅 수신, 매칭, 차단·실패는 제외한다. 이전 기록에서는 같은 댓글과 룰로 식별되는 팔로우 버튼 DM, 그리고 완료된 팔로우 확인 DM과 작성자·문구가 일치하는 답글 기록이 함께 있는 경우만 연결한다. 출처가 불분명한 과거 발송을 특정 룰에 더하지 않는다.

알림이 온 시각은 댓글 작성 시각과 다르다. 웹훅과 저장된 댓글 모두에 작성 시각이 없으면, 활성 규칙 조건에 맞는 댓글만 원래 작성 시각을 조회한다. 확인할 수 없으면 발송하지 않는다. 공개 답글 중복 확인은 기존 웹훅·동기화로 저장한 작성자와 원댓글 ID, Lens의 발송 기록만 사용한다. 이 확인을 위한 Instagram API 호출은 없고, 아직 Lens에 들어오지 않은 타 서비스의 답글은 감지할 수 없다.

댓글로 시작하는 첫 DM은 원댓글 ID별로 한 통이다. Meta 오류 `2534023`은 그 댓글에 이미 첫 DM을 보냈다는 뜻이고, `2534014`는 수신자를 찾을 수 없다는 뜻이다. 같은 사용자의 다른 게시물 댓글에 이 상태를 공유하지 않는다.

키워드 룰은 공개 대댓글과 DM을 보낸다. 룰의 `followers_only` 가 꺼져 있으면 댓글 즉시 둘 다 보낸다.

인스타그램은 댓글만으로는 팔로우 여부를 알려주지 않는다. 댓글 `from.id` 에는 `is_user_follow_business` 필드가 없다. 그 필드는 상대가 메시지를 보낸 뒤의 메시지용 IGSID에서만 온다. 댓글 ID와 메시지 IGSID는 다르다. 이 제한은 매니챗도 같다. 매니챗의 팔로워 조건은 첫 DM 다음, 버튼이나 답장 뒤에 검사한다.

`followers_only` 가 켜져 있을 때:

1. 이 계정이 그 사용자 이름을 `hypeup_known_follower` 에 기억하고 있으면, 저장된 메시지 IGSID로 다시 확인한다. 아직 팔로워이거나 확인이 실패하면 버튼 없이 공개 대댓글과 원래 DM을 바로 보낸다. 팔로우를 끊은 것이 확인되면 기억을 지우고 2번으로 간다.
2. 처음 보는 사람이면 본문을 보내지 않는다. 댓글당 하나뿐인 private reply로 짧은 글과 퀵리플라이 버튼 `안내 받기` 를 보낸다. payload는 `hypeup_follow:<gate id>` 다. 게이트는 `hypeup_follow_gate`.
3. 버튼을 누르면 `messages` 웹훅의 `message.quick_reply.payload` 로 온다. 그때 `is_user_follow_business` 를 본다. 팔로워면 공개 대댓글과 룰 DM을 보내고 사용자 이름과 IGSID를 기억한다. 아니면 “아직 팔로우가 확인되지 않습니다”와 같은 버튼을 다시 보낸다. 이 재안내는 6시간에 한 번이다.
4. 버튼을 못 누르고 글을 쳐도, 사용자 이름이 맞거나 대기 중인 게이트가 하나뿐이면 같은 확인을 한다.

퀵리플라이는 인스타그램 데스크톱에서 안 보일 수 있다. 기준은 휴대폰이다. 버튼 템플릿을 먼저 보냈다가 실패하면 private reply 기회가 사라질 수 있으니, 실패했다고 바로 다른 형식을 다시 보내지 않는다.

메시지 웹훅이 구독돼 있어야 버튼이 서버에 도착한다. `subscribed_apps` 필드는 `comments,live_comments,messages` 다. 버튼이 안 먹으면 설정에서 다시 구독한다. Meta 앱 웹훅에도 messages가 있어야 한다.

## 이어서 볼 때

- 라이브 동작의 기준은 `main` 최신 커밋이다. `git log -1` 로 확인한다. 이 파일과 같은 커밋이 안내 받기 버튼과 기억된 팔로워의 기준이다.
- 테스트: `npx tsc --noEmit`, `node --experimental-strip-types --test src/lib/instagram/follow-parse.test.ts src/lib/instagram/webhooks.test.ts src/lib/instagram/engine.test.ts`
- 전체 `npm test` 에는 이 작업과 무관한 기존 실패가 있다. 그 실패를 이 기능의 회귀로 보지 않는다.
- 로그인된 자동화 화면은 인스타그램 세션이 있어야 눌러볼 수 있다.
- 테스터가 아닌 계정, 또는 `/me` 가 계속 거절되는 경우를 액세스 검증 때문이라고 단정하지 않는다. 새 오류 문장이 그 말을 할 때만 그렇게 적는다.
- 브랜드 화면에는 소송, 내용증명, 고소라는 말을 쓰지 않는다. 정산 문구는 “지급했다고 표시”와 “Lens가 입금을 확인한 것은 아닙니다”를 유지한다.
