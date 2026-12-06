# Lens 팔로잉 배치 운영

`/admin`에서 `hseoww`, `navi_gate_`, `hxe_rini` 팔로잉을 확인하고 중복 계정을 합쳐 조회한다. 일반 Explorer 브라우저와 별도 브라우저를 사용한다. 배치에서 공개 상태와 분석을 확인한 계정은 Explorer 갤러리에서도 최근 조회 카드와 리포트가 열린다. 팔로잉 출처와 배치 계정, 미완료·비공개 대상은 갤러리에 공개하지 않는다.

## 배치 브라우저 연결

1. 일반 Explorer와 다른 Instagram 계정을 준비한다. 기존 조회 브라우저와 동일하게 팔로잉 0인 계정으로 로그인한다.
2. 운영자 도구 `node scripts/lens-discovery-operator.mjs --batch prepare`로 `lens-ig-batch-worker`를 준비한다. 배치 이름은 일반 워커 이름과 분리되어 있다.
3. 같은 도구의 `--batch login`으로 열린 브라우저에서 계정 소유자가 직접 로그인한다. 로그인 후 `--batch seal`로 화면 공유를 닫고 브라우저를 저장한다. 비밀번호, 인증 코드, 세션 쿠키를 Lens에 붙여넣지 않는다.
4. 운영 환경에 `IG_DISCOVERY_BATCH_SANDBOX_NAME=lens-ig-batch-worker`, `IG_DISCOVERY_BATCH_VIEWER_HANDLE`에 해당 계정 이름을 설정한다. 스케줄러에 별도의 `IG_DISCOVERY_BATCH_TICK_SECRET`를 설정한다. Lens의 기존 `CRON_SECRET`도 Vercel Cron 요청에 사용할 수 있다.
5. `/admin`에서 **수집 브라우저 확인**으로 연결을 확인한다. 별도 스케줄러가 준비되면 **수집 시작**을 누른다.

연결 오류가 나면 `/admin`에서 배치가 일시 중지되고 진행 중인 작업이 끝난 상태에서 **수집 브라우저 열기**를 선택한다. 배치에 저장된 브라우저가 실제로 연 화면을 읽기 전용으로 보여준다. 열기나 `화면 다시 보기`를 눌렀을 때만 화면을 확인하고, 로그인 입력란을 가리며, 이미지는 보관하지 않는다. 화면 확인만으로 수집을 재개하거나 브라우저의 연결 상태나 접근 제한을 풀지 않는다. 수집을 다시 시작하기 전에는 기존 **수집 브라우저 확인**으로 연결을 점검한다.

스냅숏 복원 뒤 이전 Chrome 프로세스의 잠금이 남아 있으면 새 브라우저를 열기 전에 사용 중이 아닌 잠금 링크만 제거한다. 로그인 정보와 작업 결과는 보존한다. 실제 Instagram 제한이나 인증 화면은 그대로 표시하며 자동으로 조작하지 않는다.

## 백그라운드 스케줄러

현재 운영 스케줄러는 `junohanai/hypeup`의 GitHub Actions `Lens roster scheduler`다. 기본 브랜치에서 5분 간격으로 실행하며, 저장소의 `LENS_DISCOVERY_BATCH_TICK_SECRET`과 Vercel의 `IG_DISCOVERY_BATCH_TICK_SECRET`에는 같은 값을 배치 전용 비밀로 등록한다. 매 호출은 새 배치를 시작하지 않고 진행 중인 대기열만 확인한다. [GitHub 예약 실행](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

예약 호출이 오지 않으면, 기존 배치를 재개한 뒤 Actions의 수동 실행에서 `continue_queue`를 선택할 수 있다. 이 모드는 같은 대기열을 한 작업씩 이어서 확인하고, 대기열이 비었거나 일시 중지됐거나 실행 시간 상한에 닿으면 멈춘다. 수동 옵션을 선택하지 않은 호출은 기존대로 한 작업만 확인한다.

별도 상시 실행 환경이 필요한 경우의 대안은 `node scripts/run-lens-discovery-roster.mjs`다. 이 프로세스에도 위와 같은 배치 시크릿을 `IG_DISCOVERY_BATCH_TICK_SECRET` 환경 변수로 주입한다. 한 번만 실행하는 옵션은 `--once`다. 기본 대상은 `https://www.lens4u.here/api/cron/discovery-roster`이며, 운영자가 명시적으로 지정한 `LENS_DISCOVERY_ROSTER_ORIGIN`으로 바꿀 수 있다. 인증 토큰은 요청 헤더로만 보내고 리디렉션을 따라가지 않는다.

프로젝트에서 분 단위 예약이 가능하면 같은 엔드포인트를 Vercel Cron에 연결할 수도 있다. 기존 예약은 변경하지 않고, 계정·실행 환경을 확인한 뒤 지속 실행 수단을 하나 연결한다. [Vercel Cron 실행 간격](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)

예약 실행은 한 번에 소스 계정의 팔로잉 목록 하나 또는 후보 계정 하나만 처리한다. 대기열과 작업 잠금은 DB에 남아 관리자 페이지를 닫아도 실행 상태가 유지된다. 일시 중지하면 새 작업을 시작하지 않고 이미 진행 중인 작업은 결과를 저장할 수 있다. 접근 제한이나 로그인 문제가 있으면 배치를 멈추고 관리자가 연결을 확인한 뒤 재개한다. 일반 브라우저로 자동 전환하지 않는다.

Instagram이 목록을 일부만 표시하면 해당 소스는 `일부 수집`으로 남는다. 24시간 이내의 공개 리포트가 이미 있으면 공유해서 재사용한다. 조회에 성공하면 업데이트 시각과 지표 합계는 관리자 카탈로그에 별도로 남는다. 공개 스냅숏은 최근 목록과 리포트에 쓰이고, 관리자 요약만 저장된 과거 계정은 다음 조회에서 공개 상태와 분석이 확인된 뒤 반영된다. 비공개로 확인한 계정의 저장된 공개 스냅숏은 제거한다.

후보 목록은 팔로워 수로 삭제하거나 줄이지 않는다. 후보를 분석할 차례에 팔로워가 5,000명 이상으로 확인된 경우만 게시물과 릴스를 수집한다. 5,000명 미만이나 표시된 수만으로 기준 충족을 확인하지 못한 계정은 사유를 남기고 다음 계정으로 넘어간다. 기존 분석과 일반 Explorer 검색에는 영향을 주지 않는다.
