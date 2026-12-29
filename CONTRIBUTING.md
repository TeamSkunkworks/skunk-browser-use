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
  - `CI` 워크플로(`.github/workflows/ci.yml`)의 `security` 작업은 모든 `main` 대상 PR에서 TruffleHog 시크릿 스캔과 OSV-Scanner 의존성 검사를 실행하고, `codeql` 작업(`Analyze (actions)`, `Analyze (javascript-typescript)`)은 CodeQL 보안 스캔을 실행합니다. `npm run lint`는 `eval`, 비리터럴 `child_process.exec()` 등 `eslint-plugin-security` 규칙도 함께 검사합니다.
- 보안 린트 경고 규칙(`security/detect-possible-timing-attacks`, `security/detect-unsafe-regex`, `security/detect-non-literal-regexp`)은 아래 기준으로 관리합니다.
  - **경고 유지 기준**: 오탐을 검토할 수 있도록 세 규칙은 `warn`으로 유지합니다. PR에서 `npm run lint`에 새 경고가 생기면 비밀 값 비교인지, 외부 입력으로 정규식을 만들거나 긴 문자열에 적용하는지 확인합니다. 실제 위험은 수정하고, 오탐은 PR 본문에 판단 근거를 남깁니다.
  - **분기 점검 기준**: 보안 린트 규칙이나 플러그인을 변경할 때와 분기마다 전체 경고를 다시 검토합니다. 기존 오탐을 파일별로 설명할 수 있고 새 경고를 실패로 처리해도 될 때 `error` 승격과 명시적 예외를 검토합니다.
  - **`security/detect-possible-timing-attacks` 기존 오탐 3건**: `bridge-client.js`의 토큰 교체 전 동일 값 확인, `agent-loop.js`의 CDP 세션 토큰 `null` 확인, `test/run-tests.js`의 `*` 셀렉터 비교입니다(정규식 규칙 경고를 제외한 타이밍 규칙 한정).
- `.github/workflows/ci.yml`의 `changes`, `security`, `codeql`(`Analyze (actions)`, `Analyze (javascript-typescript)`) 작업은 모든 `main` 대상 PR에서 실행합니다. `changes`의 코드 경로 필터에 해당하는 파일을 수정하면 `lint`, `test (24)`, `test-windows`, `chromium-125`가 추가되고, 필터 밖 파일만 수정하면 `docs`가 실행됩니다. 두 범위 모두 바꾸면 모든 검사를 실행합니다.
- 공개 저장소이므로 별도의 로컬 머지 스크립트를 두지 않고 GitHub Branch Protection / Rulesets로 필수 검사를 강제합니다. 최신 HEAD에서 필수 검사가 통과했는지 확인한 뒤 GitHub에서 머지합니다.
- `chromium-125`와 `codeql` 작업은 매주 월요일 04:23 UTC(`cron: '23 4 * * 1'`)와 `workflow_dispatch`에서도 실행합니다.
- PR 본문에는 실행한 로컬 명령과 결과를 적습니다.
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
