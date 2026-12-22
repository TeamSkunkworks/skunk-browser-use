# 기여 안내

이 저장소는 이슈와 풀 리퀘스트(PR)만 받습니다.

## 이슈

- 재현 단계, 기대 동작, 실제 동작을 적어 주세요.
- 확장 프로그램 버전(`extension/manifest.json`), Chrome 버전, Node.js 버전, 실행 방식(`npm start` 또는 `npm run dev`)을 함께 적어 주세요.
- 토큰, 비밀번호, 실행 기록 원문 등 개인정보나 비밀 값은 이슈에 붙이지 마세요.
- 보안 취약점은 공개 이슈 대신 [SECURITY.md](SECURITY.md) 절차에 따라 제보해 주세요.

## 풀 리퀘스트

- PR 제목과 본문은 한국어로 작성합니다.
- 본문에 해결하는 이슈를 연결합니다. 예: `Closes #<이슈번호>`
- 관련 라벨(`bug`, `enhancement`, `documentation` 등)을 지정합니다.
- 변경 범위에 맞는 검사를 실행합니다.
  - `npm run lint`
  - `npm test`
  - 크롬 통합 테스트가 영향을 받으면 `npm run test:chromium`
  - 마크다운만 바꾼 경우 `node scripts/check-docs.js`
  - `CI` 워크플로(`.github/workflows/ci.yml`)의 `security` 작업은 모든 `main` 대상 PR에서 TruffleHog 시크릿 스캔과 OSV-Scanner 의존성 검사를 실행하며, `scripts/merge-pr.js`의 필수 검사에 포함됩니다. `npm run lint`는 `eval`, 비리터럴 `child_process.exec()` 등 `eslint-plugin-security` 규칙도 함께 검사합니다.
- 보안 린트 경고 규칙(`security/detect-possible-timing-attacks`, `security/detect-unsafe-regex`, `security/detect-non-literal-regexp`)은 아래 기준으로 관리합니다.
  - **경고 유지 기준**: 오탐을 검토할 수 있도록 세 규칙은 `warn`으로 유지합니다. PR에서 `npm run lint`에 새 경고가 생기면 비밀 값 비교인지, 외부 입력으로 정규식을 만들거나 긴 문자열에 적용하는지 확인합니다. 실제 위험은 수정하고, 오탐은 PR 본문에 판단 근거를 남깁니다.
  - **분기 점검 기준**: 보안 린트 규칙이나 플러그인을 변경할 때와 분기마다 전체 경고를 다시 검토합니다. 기존 오탐을 파일별로 설명할 수 있고 새 경고를 실패로 처리해도 될 때 `error` 승격과 명시적 예외를 검토합니다.
  - **`security/detect-possible-timing-attacks` 기존 오탐 3건**: `bridge-client.js`의 토큰 교체 전 동일 값 확인, `agent-loop.js`의 CDP 세션 토큰 `null` 확인, `test/run-tests.js`의 `*` 셀렉터 비교입니다(정규식 규칙 경고를 제외한 타이밍 규칙 한정).
- `.github/workflows/ci.yml`의 `changes`와 `security`는 항상 필수이며, `changes` 작업의 코드 경로 필터에 걸린 파일이 바뀌면 `lint`, `test (24)`, `test-windows`, `chromium-125`가 통과해야 머지합니다. 그 경로 밖 파일만 바뀌면 이 네 검사는 시작되지 않고 `docs`가 필수 검사입니다. 둘 다 바뀌면 일곱 검사가 모두 통과해야 합니다. 검사가 없으면 머지하지 않습니다. 단계를 실행하지 않은 0단계 실패, 마지막 실행의 대기·취소, 워크플로 정의나 CI가 실행하는 npm 스크립트가 base와 다른 경우, 검사기나 `package.json`의 merge 진입점이 base와 다른 경우, 머지 직전 재조회에서 HEAD나 base 커밋 변경을 확인한 경우에도 일반 명령은 머지하지 않습니다. 필요한 검사는 base 커밋의 워크플로로 정합니다. 표시 이름이 같은 다른 워크플로 파일은 검사로 보지 않습니다.
- 머지는 README의 "CI 및 머지 절차"를 따릅니다. PR 체크아웃 밖에서 신뢰하는 `main`의 검사기를 임시 파일로 내려받아 `node`로 직접 실행합니다. 워크플로, 검사기, merge 진입점 또는 CI가 실행하는 npm 스크립트가 바뀌면 차이를 검토한 뒤 같은 명령에 `--bootstrap <baseSHA>:<headSHA>`를 전달합니다. 바뀐 CI 스크립트로 실행한 검사는 bootstrap에서도 인정하지 않습니다. PR HEAD 검사기는 실행하지 않습니다. base에 검사기가 없는 최초 설치는 자동 머지하지 않고 저장소 관리자가 README의 최초 설치 절차를 따릅니다.
- bootstrap으로 `security`를 건너뛸 수 없습니다. 통합 `security` 작업이나 신뢰 입력을 바꾸거나 base에 항상 실행하는 `security` 작업이 없으면 README의 최초 설치 절차를 따릅니다. 별도 `.github/workflows/security.yml`을 추가하거나 바꿔도 그 결과는 `ci.yml`의 `security` 결과를 대신하지 않습니다.
- 워크플로 전환 PR이나 `scripts/*`, `test/*`, `.github/workflows/ci.yml` 공통부(`changes` 잡 등)처럼 신뢰 입력이 바뀌어 `--bootstrap` 실행 시 `no-unchanged-checks`로 중단되는 경우, 저장소 관리자가 아래 검증을 직접 확인한 뒤 `gh pr merge <PR번호> --squash --match-head-commit <headSHA>`(또는 GitHub 웹의 Merge 버튼)로 수동 머지합니다.
  1. PR의 변경 차이를 검토하고 GitHub Actions `CI` 워크플로의 모든 해당 잡(`changes`, `security`, 변경 범위에 따른 `lint`/`test (24)`/`test-windows`/`chromium-125`/`docs`)이 현재 HEAD에서 통과했는지 확인합니다.
  2. 로컬에서 변경 범위에 맞는 검증(`node --test test/test-check-docs.js test/test-workflow-pinning.js test/test-merge-pr.js`, `node scripts/check-docs.js`, 필요 시 `npm run lint`·`npm test`)을 실행해 통과를 확인합니다.
- 비공개 저장소의 현재 플랜은 브랜치 보호로 필수 검사를 강제할 수 없습니다. 마지막 base·CI 작업 조회와 GitHub 머지 요청은 원자적이지 않습니다. 조회 직후 base가 바뀌거나 같은 HEAD에서 CI 재실행이 시작되면, `--match-head-commit`은 HEAD만 고정하므로 새 base에 머지되거나 이전 CI 성공으로 머지될 수 있습니다. 이 경합까지 막으려면 GitHub가 머지 시점에 필수 검사를 강제하거나 merge queue에서 검사해야 합니다. GitHub 웹의 Merge 버튼이나 `gh pr merge`를 직접 호출하면 검사도 건너뛸 수 있습니다. README의 최초 설치 절차와 위의 `no-unchanged-checks` 관리자 수동 머지 절차 외에는 이 경로를 사용하지 마세요. PR 본문에는 실행한 로컬 명령과 결과를 적습니다.
- `bridge/`와 `extension/`의 코드에는 TODO를 제외한 설명 주석을 달지 않습니다. `test/test-comment-policy.js`가 이를 검사합니다.

## 모듈 분리 기준

파일을 나누더라도 아래 진입 경로와 기존 호출자가 사용하는 export를 유지합니다. 내부 구현은 새 모듈로 옮겨도 됩니다.

| 진입점 | 실행 경로 | 유지할 export |
| --- | --- | --- |
| [bridge/server.js](bridge/server.js) | `npm start`, `npm run bridge`, `npm run dev`. 로컬 HTTP·WebSocket 서버를 시작합니다. | 서버: `startBridge`, `shutdownBridge`, `installBridgeShutdown`, `wss`, `WS_MAX_PAYLOAD_BYTES` |
| [bridge/mcp.js](bridge/mcp.js) | `npm run mcp`. stdio MCP 요청을 브리지의 `/mcp`로 전달합니다. | `runMcpStdio`, `postRpc`, `takeStdioMessages`, `STDIO_BODY_LIMIT`, `STDIO_HEADER_LIMIT` |
| [extension/background.js](extension/background.js) | [manifest.json](extension/manifest.json)이 지정한 MV3 서비스 워커입니다. | 없음. Chrome 이벤트 핸들러와 사이드 패널 간 런타임 메시지 계약은 유지합니다. |
| [extension/sidepanel.js](extension/sidepanel.js) | [sidepanel.html](extension/sidepanel.html)이 모듈 스크립트로 불러옵니다. | 없음. 패널 초기화와 브리지 연결은 이 진입점에서 시작합니다. |

`bridge/server.js`에서 기존 호출자가 가져다 쓰는 나머지 export도 분리 전후 동일하게 유지합니다.

- 인증·요청 검사: `loadSharedToken`, `getOrCreateSharedToken`, `restrictTokenFile`, `DEFAULT_EXTENSION_ID`, `AUTH_SUBPROTOCOL`, `AUTH_TOKEN_PREFIX`, `getAllowedExtensionOrigins`, `isAllowedExtensionOrigin`, `tokensMatch`, `maskToken`, `extractWsToken`, `isAllowedHost`, `extractHttpToken`
- 실행 세션: `sessions`, `SESSION_IDLE_LIMIT_MS`, `armIdleClose`, `rememberSession`, `closeSession`, `closeRunSession`, `closeAllSessions`, `setSessionFactory`, `resetSessionFactory`, `askSession`, `summarizeTurnMetrics`
- 대기 세션: `standbySessions`, `STANDBY_IDLE_LIMIT_MS`, `armStandbySession`, `claimStandbySession`, `closeStandbySession`, `closeAllStandbySessions`
- 실행 이미지: `rememberRunImages`, `armRunImagesIdle`, `runImagesFor`, `forgetRunImages`, `forgetClientRunImages`

### import와 직렬화 경계

- ESLint는 동적 `import()`의 인수가 문자열 리터럴이거나 `${…}` 보간이 없는 템플릿 리터럴일 때만 아래 경계를 검사합니다. 변수나 문자열 결합으로 만든 경로는 검사하지 않으므로 동적 import 경로는 리터럴로 작성합니다.
- MV3 패키지 루트는 `extension/`입니다. 확장 모듈에서 `bridge/`나 `node:*`를 import하지 않습니다. 예외는 [extension/build-identity.js](extension/build-identity.js)의 Node 테스트 경로에서만 실행하는 `node:fs`, `node:path`, `node:url`, `node:crypto` 동적 import입니다.
- 브리지는 UI, 서비스 워커, 에이전트 루프, CDP 컨트롤러를 import하지 않습니다. `extension/`에서 가져올 수 있는 모듈은 [BRIDGE_SHARED_SOURCES](extension/build-constants.js)에 등록한 공유 모듈로 한정합니다. 현재 `dom-snapshot.js`, `page-tools.js`, `i18n.js`처럼 페이지·UI용 코드와 공유 함수가 한 파일에 있는 경우에도 브리지에서 브라우저 API가 필요한 함수를 호출하지 않습니다. 분리할 때는 브라우저 런타임에 의존하지 않는 공유 모듈만 이 목록에 남깁니다.
- 확장 파일을 옮기거나 추가·삭제하면 `EXTENSION_SOURCES`를 갱신합니다. 브리지가 가져오는 공유 모듈이나 그 하위 의존성이 바뀌면 `BRIDGE_SHARED_SOURCES`도 함께 갱신합니다. [bridge/build-identity.js](bridge/build-identity.js)는 `bridge/`와 하위 디렉터리의 모든 `.js` 파일을 해시 수집합니다.
- [dom-snapshot.js](extension/agent/snapshot/dom-snapshot.js)의 `getSnapshotScript`, `getFrameContextScript`, `customRolePagePrelude`와 [page-tools.js](extension/agent/page-tools.js)의 `textHelpersSource`가 만든 문자열은 페이지에서 실행합니다. `.toString()`으로 옮긴 함수가 모듈의 import나 클로저에 기대지 않도록, 필요한 함수와 값도 주입 코드에 넣습니다.
- 브리지와 확장 프로그램 사이의 메시지 계약에 호환되지 않는 변경을 하면 [extension/build-constants.js](extension/build-constants.js)의 `MESSAGE_CONTRACT_ID`(`bridge-messages-N`)를 올립니다. 예를 들어 메시지 `type`을 바꾸거나 필수 필드를 추가하는 변경이 해당합니다. 기존 메시지와 호환되는 내부 수정과 파일 이동에서는 바꾸지 않습니다. 브리지는 상태 응답의 `messageContract`로 버전을 알리고 확장 프로그램은 연결 진단에서 비교합니다.

### 테스트 그룹과 파일 분리 기준

- 테스트 파일을 추가하거나 옮기면 [test/manifest.json](test/manifest.json)만 수정합니다. 브라우저를 띄우지 않는 테스트는 `unit`, 실제 브라우저가 필요한 테스트는 `chromium`에 넣습니다. `separate`는 CI에서 이름을 지정해 따로 실행하는 검사이고, `aliases`는 이미 등록한 테스트를 로컬에서 골라 실행하는 그룹입니다. 직접 실행하지 않는 공용 코드는 `helpers`에 넣습니다.
- [test/run-tests.js](test/run-tests.js)에서 다루는 기능을 수정할 때는 관련 회귀 테스트를 브리지 연결, 에이전트 실행, MCP 도구 등 기능별 파일로 옮깁니다. 입출력과 자원을 독립적으로 준비하고 정리할 수 있는 묶음부터 옮기고, 여러 구성 요소를 함께 검증해야 하는 시나리오는 통합 테스트로 남깁니다.
- 새 회귀 테스트는 이슈 번호로 파일을 만들기보다 해당 기능의 기존 파일에 추가합니다. 같은 기능의 `test-issue-*` 파일을 수정할 때는 기능별 파일로 합치고, 이슈 번호는 테스트 이름에 남깁니다. 같은 동작을 검증하는 케이스만 합치고, 다른 입력이나 실패 경로를 검증하는 케이스는 유지합니다.
- [Chromium 통합 테스트](test/test-chromium-integration.js)와 [사이드패널 UI 테스트](test/test-sidepanel-ui.js)도 탐색, 스냅샷, 입력, 대화 기록, 설정처럼 기능 단위로 옮깁니다. 새 파일은 브라우저와 임시 자원을 자체적으로 정리해야 합니다. 공유 자원을 바꾸거나 짧은 시간 제한을 검증하는 Chromium 시나리오는 `{ serial: true }`로 표시합니다.

## 라이선스

기여물은 저장소의 [LICENSE](LICENSE)(MIT)에 따라 배포됩니다.
