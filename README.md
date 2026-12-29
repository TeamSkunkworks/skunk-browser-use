# skunk-browser-use

Chrome 사이드 패널 확장 프로그램과 로컬 브리지 서버가
함께 동작합니다. 패널에 목표를 입력하면 브리지가 선택한
로컬 CLI에 묻고, CLI가 돌려준 액션을 확장 프로그램이
실행합니다. 기본 백엔드는 `agy`이며 `codex`, `claude`, `grok`,
`opencode`, `meta`, `omp`로 바꿀 수 있습니다. Grok은 [지원 조건](#grok-지원-조건)을 확인하세요.

## 빠른 시작

### 준비물

- Node.js 24 이상
- Chrome 125 이상 (교차 출처 iframe의 디버거 기능을 씁니다)
- 쓸 CLI 하나를 설치하고 로그인합니다.

| 백엔드 | 설치 | 로그인 및 확인 |
| --- | --- | --- |
| `agy` (기본) | agy CLI | `agy`에서 로그인한 뒤 `agy models` |
| `codex` | [Codex CLI](https://github.com/openai/codex) | `codex login`, `codex login status` |
| `claude` | [Claude Code](https://code.claude.com/docs/en/setup) | `claude auth login`, `claude auth status` |
| `grok` | [Grok 지원 조건](#grok-지원-조건) | `grok login` 또는 `XAI_API_KEY` 환경 변수 |
| `opencode` | [OpenCode](https://opencode.ai) (`--standalone`, `--archived` 지원) | `opencode auth login`, `opencode auth list` |
| `meta` | [Muse Code](https://dev.meta.ai/docs/muse-code) 1.5.5 이상인 1.x | `muse login` 또는 `META_API_KEY` 환경 변수 |
| `omp` | OMP (Oh My Pi) CLI | `omp login` 또는 공급자 API 키, `omp models` |

Codex는 `--ignore-user-config`와 `--output-schema`를 새 실행과
재개 모두에서 지원하는 최신 버전을, Claude Code는
`--safe-mode`를 지원하는 2.1.169 이상을 쓰세요.
Muse Code(`meta`)는 세션마다 `auth.json`을 임시 디렉터리에
복사해 격리 실행하므로, 세션 중 OAuth 토큰이 갱신되면 원본 파일에
반영되지 않습니다. 기존 토큰이 만료되면 `muse login`으로 다시
로그인하세요.

패널은 페이지를 보내기 전에 로그인과 CLI 호환성을 확인합니다.
버전이 맞지 않으면 아래 지원 조건에 맞는 CLI를 설치한 뒤 다시 확인하세요.
실행 중 인증이 만료되면 연결은 유지되지만 해당 CLI가
로그인 필요 상태로 바뀝니다. 다시 로그인한 뒤 패널에서
상태를 확인하세요.

#### Grok 지원 조건

[Grok Build CLI](https://github.com/xai-org/grok-build#installing-the-released-binary)
**1.0.45 (`c33bff361a6f`)**, **1.0.104 (`c886b8920efa`)**, **1.0.118 (`679acdc20aa7`)**만 지원합니다.
`grok --version`으로 버전과 빌드가 지원 목록과 일치하는지 확인하세요.
채널 표기(`[stable]`, `[alpha]`)는 무시하며, 다른 버전이나 빌드는 더 최신이어도 브리지가 실행하지 않습니다.

브리지는 첫 요청 전에 해당 ACP 세션의 모델 도구 목록이 비어 있는지
확인합니다. 이 빌드는 턴의 텍스트와 도구 이벤트를 보낸 뒤
`_x.ai/session/prompt_complete` 알림을 보냅니다. 브리지는 같은 세션과
요청의 완료 알림과 `end_turn` 응답을 모두 받은 뒤에만 액션을 넘깁니다.
그 전에 CLI 도구 이벤트가 들어오면 턴을 폐기합니다.

CLI의 `--json-schema`는 단발 실행 옵션입니다. 브리지가 쓰는 ACP에서는
턴마다 스키마를 지정할 수 있다고 확인되지 않아 이 옵션을 쓰지 않습니다.
대신 계획과 액션의 JSON 형식을 짧게 안내하고, JSON을 파싱할 수 없는지
최상위 `action`이 빠졌는지에 따라 다르게 교정을 요청합니다. 응답은 기존과
같이 브리지에서 검증한 뒤에만 사용합니다.

변경 전후를 비교하려면 각각의 브리지와 평가 전용 Chrome을 띄우고
패널의 백엔드·모델·effort를 동일하게 맞추세요. 두 브리지 모두
`AGY_BRIDGE_DEV=1`로 실행하고, 각 `AGY_BRIDGE_DEV_LOG` 경로를 비교 설정의
`control.supportLog`, `experiment.supportLog`에 지정하세요. 두 그룹의
`bridgePort`와 `chromePort`는 서로 달라야 합니다.

```bash
npm run eval:tasks -- compare --allow-real comparison.json report.json
```

리포트에서 실제 완수율, 쿼리 지연, 첫 유효 응답까지의 호출 수와 형식
오류율을 비교할 수 있습니다. `modelTurns`는 턴별 토큰과 모델 지연이
보고된 건만 집계합니다. 토큰 미보고 건은 `missing`에 따로 표시하고,
전송 여부를 기록하지 않은 이전 빌드의 시도는 호출 수에 포함하되
`submissionUnknownCalls`로 구분합니다.

### 브리지 실행

```bash
npm install
npm start
```

CLI에 보낸 메시지와 추론을 콘솔에서 보려면
`npm start` 대신 `npm run dev`로 실행하세요.
아래 **개발용 로그**를 봅니다.

### 확장 프로그램 등록

1. Chrome에서 `chrome://extensions`에 접속합니다.
2. 우측 상단의 **개발자 모드**를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다**를 눌러
   `extension` 폴더를 선택합니다.
4. 툴바 아이콘을 누르거나 아래 단축키로 사이드 패널을 엽니다.

기본 단축키는 없습니다. 원하는 조합은
`chrome://extensions/shortcuts`에서 **skunk-browser-use**의
**사이드 패널 열기/닫기** 항목에 직접 지정하세요.
단축키를 누르면 활성 탭의 패널이 열리고 입력창에
바로 포커스가 갑니다. 이미 열려 있으면 닫힙니다.

글을 선택하고 우클릭하면 **선택한 글로 agy에게 묻기**를,
페이지에서 우클릭하면 **이 페이지 요약**을 쓸 수 있습니다.
클릭한 탭의 패널 입력창에 초안만 채웁니다. 내용을
확인·수정한 뒤 직접 보내야 실행됩니다.

입력창의 탭 칩을 누르면 이번 실행만 다른 탭을 대상으로
고를 수 있습니다. 실행이 끝나면 원래 탭으로 돌아갑니다.

## 주요 기능

- **실행 패널**: 실시간 액션 타임라인, 온페이지 하이라이트
  피드백, 실행 화면 녹화를 제공합니다. 전송을 눌렀을 때의
  목표·첨부·대상 탭으로 실행하며, 준비 중에도 새 대화를
  열면 아직 시작하지 않은 실행을 취소할 수 있습니다.
- **페이지 관찰과 추출**: 메인 문서, 같은 출처와 교차 출처
  iframe, 열린 shadow DOM을 함께 봅니다. 화면 밖이거나
  잘린 요소도 표시합니다. `read`로 본문을 읽고
  `extract_table`로 표를 행·열 구조로 가져오며, 결과는
  파일로 저장할 수 있습니다. 답변에 표가 있으면
  **표 복사(TSV)**와 **CSV 저장** 버튼도 나타납니다.
  수식으로 시작하는 셀은 실행을 막도록 따옴표를 붙입니다.
- **캡차 처리**: reCAPTCHA·hCaptcha·Turnstile 위젯과 토큰 준비 상태를
  관찰에 표시합니다. 체크박스형은 모델이 클릭하고 검증이 끝날 때까지
  기다리며, 보이지 않는 검사는 토큰이 준비될 때까지 기다립니다.
  이미지 챌린지처럼 사람이 풀어야 하는 상태에서는 대화형 실행을
  일시정지하니 페이지에서 직접 완료하고 재개하세요. 예약 실행과 MCP
  실행은 일시정지할 수 없어 캡차에 막히면 완료 실패로 보고합니다.
  캡차 토큰 값은 모델에 보내지 않습니다.
- **단축어와 예약 실행**: `/` 단축어에 목표를 저장해 두고
  한 번·매일·매주·매월·간격 반복으로 예약할 수 있습니다.
  페이지 감시는 주소의 본문이 바뀌면 알리거나 목표를
  실행합니다. 자리표시자 `{{이름}}`과 `{{이름|기본값}}`을
  쓰면 실행할 때마다 값을 넣어 일괄 실행도 할 수 있습니다.
  예약 실행은 로그인 세션 안에서 자동으로 도는 만큼
  아래 **안전하게 쓰기**를 먼저 읽으세요.
- **대화·실행 기록**: 지난 대화를 다시 열어 턴 요약과
  스텝 타임라인, 스텝별 지표를 확인합니다. 목표·결과·
  도메인으로 검색하고 Markdown·JSON으로 내보낼 수
  있습니다. 기록은 이 브라우저 프로필에만 저장하며
  기기 간 동기화하지 않습니다.
- **성공 실행 재생**: 검증된 성공 턴은 단축어와 함께
  재생 경로로 저장할 수 있습니다. 재생은 매 스텝 요소를
  다시 찾아 실행하고, 맞지 않으면 일반 에이전트로
  전환합니다. **액션 스캐폴드 저장**으로 Playwright
  코드 조각도 내려받을 수 있습니다. 결제·삭제처럼
  되돌리기 어려운 동작은 재생 단축어나 예약으로
  저장하지 마세요. 자세한 주의는 아래에 있습니다.
- **토큰·시간 지표**: 턴 요약과 로그 패널의 `Steps` 표에서
  스텝별 시간과 토큰을 확인합니다. 보고되지 않은 항목은
  0으로 채우지 않고 빼서 표시합니다.

## 설정

### 브리지 환경 변수

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `AGENT_BACKEND` | `agy` | 패널에서 **브리지 기본값**을 골랐을 때의 CLI (`agy`, `codex`, `claude`, `grok`, `opencode`, `meta`, `omp`). Grok은 [지원 조건](#grok-지원-조건)을 충족해야 합니다. |
| `AGY_PATH` | 자동 탐색 | `agy` 실행 파일 경로 |
| `CODEX_PATH`, `CLAUDE_PATH`, `GROK_PATH`, `OPENCODE_PATH`, `META_PATH`, `OMP_PATH` | 자동 탐색 | 해당 CLI 실행 파일 경로. Windows에서 Claude Code와 Grok Build는 `.exe`가 필요합니다. `meta`는 기본적으로 `muse` 실행 파일을 찾습니다. |
| `AGY_BRIDGE_HOST` | `127.0.0.1` | 브리지가 바인딩하는 호스트 |
| `AGY_BRIDGE_PORT` | `8765` | 브리지가 바인딩하는 포트 |
| `AGY_BRIDGE_TOKEN` | 자동 생성 | 공유 토큰. 지정하면 토큰 파일보다 먼저 씁니다. |
| `AGY_BRIDGE_TOKEN_FILE` | `bridge/secret.token` | 공유 토큰 파일의 절대 경로. 상대 경로는 거부합니다. |
| `XAI_API_KEY` | 비어 있음 | `grok` 백엔드 API 키. `grok login` 대신 사용할 수 있으며 `GROK_DISABLE_API_KEY_AUTH`로 API 키 인증을 끄면 무시합니다. |
| `META_API_KEY` | 비어 있음 | `meta`(Muse Code) 백엔드 API 키. 브라우저 로그인 대신 사용할 수 있습니다. |
| `AGY_EXTENSION_ID` | (내장 확장 ID) | 브리지에서 허용할 확장 ID 목록(쉼표 구분). 포크한 빌드를 로드했을 때 그 빌드의 ID를 넣으세요. |
| `AGY_BRIDGE_DEV` | 꺼짐 | `1`이면 지원용 dev 로그를 남깁니다. `npm run dev`가 켭니다. |
| `AGY_BRIDGE_DEV_LOG` | 비어 있음 | 지원용 JSONL 경로. 지정하지 않으면 파일로 저장하지 않습니다. |
| `AGY_BRIDGE_DEV_RAW` | 꺼짐 | `1`이면 목표·관찰·추론 원문을 별도 파일에 남깁니다. dev 로그가 꺼져 있으면 기록하지 않습니다. |
| `AGY_BRIDGE_DEV_RAW_LOG` | 지원 로그에서 파생 | 원문 JSONL 경로 |
| `AGY_BRIDGE_DEV_LOG_MAX_BYTES` | `20971520` | 지원·원문 로그 회전 크기(20MiB) |
| `AGY_BRIDGE_ISOLATE_HOME` | 꺼짐 | `1`이면 세션마다 `agy` 홈을 임시 폴더로 바꿔 전역 설정을 읽지 않습니다. 로그인 정보는 그대로 씁니다. |

설정 서랍의 **포트**는 확장이 연결할 브리지 포트를 바꿉니다.
1024~65535 사이의 정수만 저장합니다.

### 패널 설정

- **에이전트 백엔드**: **브리지 기본값** 또는 CLI 이름을
  고릅니다. CLI 이름을 고르면 `AGENT_BACKEND`보다
  먼저 적용합니다.
- **표시 언어**: 시스템·한국어·English 중에서 고릅니다.
  기본값인 시스템은 브라우저 UI 언어가 영어일 때만
  영어이고 그 외에는 한국어입니다.
- **전송 키**: 기본값은 Enter 전송, Shift+Enter 줄바꿈입니다.
  Ctrl+Enter(macOS는 Cmd+Enter)로 바꿀 수 있습니다.
- **설정 백업**: 백엔드·모델·실행 범위·기록 설정·단축어·
  사이트 메모를 JSON으로 내보내고 가져올 수 있습니다.
  출처를 모르는 설정 파일은 가져오지 마세요. 단축어 목표와
  사이트 메모에는 브라우저에 실행을 지시하는 내용이
  들어갑니다.
- **항상 적용할 지침**과 **사이트별 메모**는 모델에 보내는
  규칙에 붙습니다. 사이트 메모는 호스트가 정확히 일치할
  때만 붙습니다.
- **토큰 예산**은 대화형 실행 1회에 적용합니다. 비우면
  제한이 없습니다.
- **실행 전 계획 보기**를 켜면 브라우저 동작 전에 계획을
  확인할 수 있습니다.
- **화면을 모델에 보내기**를 켜면 다음 행동을 물을 때
  현재 화면을 캡처해 보냅니다. 읽기 전용·브라우저 범위와
  예약 실행에서는 쓸 수 없습니다.

### 브리지 환경 변수와 패널 설정의 우선순위

실행 중인 실행은 시작할 때 고른 설정을 끝까지 씁니다.
설정을 바꿔도 진행 중인 실행에는 적용되지 않습니다.

## 실행 범위

입력창 옆 **실행 범위** 칩으로 에이전트가 쓸 수 있는
권한을 고릅니다. 기본값은 **브라우저**입니다.
로컬 동작은 모두 브리지가 실행하며, 허용되지 않은
동작은 브리지가 거부합니다.

| 범위 | 허용 동작 |
| --- | --- |
| 읽기 전용 | 관찰·읽기·표 추출·검색·탭/도구 목록·콘솔·네트워크 읽기·대기·스크롤·호버만 허용합니다. 클릭·입력·이동·업로드·대화상자·탭 조작과 로컬 동작은 거부합니다. |
| 브라우저 (기본) | 페이지 조작만 허용합니다. 로컬 파일과 명령 실행은 거부합니다. |
| 로컬 조회 | 브라우저 범위 + 시스템 정보, 폴더 목록, 텍스트 파일 읽기. 파일 쓰기와 명령 실행은 거부합니다. |
| 전체 허용 | 로컬 조회 + 파일 쓰기와 셸 명령 실행. 확인 없이 이 PC에서 무엇이든 실행할 수 있습니다. |
| 컴퓨터 제어 (Computer Use) | 브라우저 + Windows 데스크톱 화면 관찰, 창 전환, 앱 실행, 마우스와 키보드 조작. 별도 권한 확인 후 사용합니다. |

범위를 넓힐 때는 확인을 받고, 실행 중에는 바꿀 수
없습니다. 예약 실행은 범위와 상관없이 항상
**브라우저**로만 실행합니다.

### Computer Use (Windows)

Windows의 잠금이 해제된 사용자 세션에서 브리지를 실행하고,
이미지를 지원하는 CLI 백엔드를 선택하세요. 사이드 패널에서
실행 범위를 **컴퓨터 제어**로 바꾼 뒤 목표를 전송하면 됩니다.
예를 들어 `메모장을 열고 현재 웹 페이지의 제목을 입력해 줘`라고
요청하면 브라우저 관찰과 데스크톱 조작을 같은 실행에서 수행합니다.

- 활성 창의 스크린샷과 UI Automation 정보를 관찰합니다.
  창을 전환하거나 입력한 뒤에는 다음 조작 전에 다시 관찰합니다.
- 화면은 선택한 창의 실제 화면 영역을 캡처하므로 그 위에 놓인
  다른 창의 내용도 모델에 전달될 수 있습니다. 화면을 가리거나
  작업 중 직접 마우스와 키보드를 조작하면 실행에 영향을 줄 수 있습니다.
- 실행 중 중지 버튼을 눌러 추가 조작을 막을 수 있습니다.
  브리지 연결이 끊기면 진행 중인 데스크톱 명령도 취소합니다.
- 데스크톱에서 클릭하거나 입력하면 파일·시스템 설정도 바꿀 수 있습니다.
  브라우저의 위험 동작 확인과 호스트별 규칙은 브라우저 액션에 적용합니다.
- 앱 실행은 지원하는 Windows 기본 앱 이름 또는 로컬 실행 파일의
  절대 경로를 사용합니다. Windows 보안 데스크톱과 관리자 권한이
  필요한 화면은 제어 대상으로 삼지 않습니다.
- 데스크톱 화면은 명시적인 관찰 액션에서만 캡처하며, 이미지 전송
  한도 내에서 선택한 CLI의 모델에 보냅니다. 스크린샷은 실행 기록에
  저장하지 않습니다. CLI가 파일로 이미지를 전달하는 경우 세션용
  임시 파일을 사용합니다. 원문 개발 로그를 켜면 관찰 텍스트와 모델
  응답이 기록될 수 있습니다.
- 예약 실행과 MCP에서는 Computer Use를 쓸 수 없습니다. 등록된
  비밀 값이 있는 프로필에서는 Computer Use를 시작할 수 없습니다.

## 안전하게 쓰기

- **위험 동작 전 확인**은 기본으로 켜져 있습니다. 켜져
  있으면 새 출처로의 이동, 결제·신원 입력, 위험한 이름의
  클릭, 업로드, `javascript`, 사이트 도구 호출, 탭 닫기
  같은 동작 전에 확인 카드가 뜹니다. 끄면 에이전트가
  결제·삭제·메일 발송·비밀번호 입력까지 확인 없이
  수행할 수 있습니다. 신뢰하는 목표만 맡기세요.
  예약 실행이 위험 동작을 만나면 기다리지 않고
  확인 필요 상태로 멈춰 알립니다.
- 호스트별 규칙(**허용**·**차단**·**항상 확인**)을 설정하면
  위험 동작 확인을 호스트마다 다르게 적용할 수 있습니다.
  여러 규칙이 걸리면 **차단 > 항상 확인 > 허용** 순으로
  적용합니다. 예약 실행에는 허용 규칙을 적용하지
  않습니다.
- **비밀 값**은 설정에서 이름과 허용 도메인을 지정해
  등록하고 목표에 `{{secret:이름}}`으로 넣습니다.
  값은 실행 직전에만 치환하며, 도메인을 비워 두면 모든
  HTTP·HTTPS 호스트에서 허용됩니다. 악성 페이지가
  모델을 속여 다른 사이트에 값을 넣을 수 있으니
  가능하면 도메인을 지정하세요.
  값은 `chrome.storage.local`에 **평문으로 저장**합니다.
  저장소 암호화는 지원하지 않으므로, 브라우저 프로필에
  접근할 수 있는 사람에게는 보호되지 않습니다.
  비밀 값이 하나라도 등록되면 화면 캡처·실행 GIF·
  모델 화면 전송·이미지 첨부·`save_pdf`·
  `save_download`·`javascript` 동작을 막습니다.
- 페이지 관찰, 파일 내용, 셸 출력은 선택한 CLI를 통해
  모델 제공자에게 전송됩니다. 대화·실행 기록은 이
  프로필의 확장 프로그램 저장소에만 남습니다.
  비밀번호·카드 번호 같은 민감 입력칸의 값은 관찰에서
  가립니다.
- 전체 허용 범위에서는 악성 페이지가 명령 실행을
  유도할 수 있습니다. 신뢰하지 않는 사이트를 열어 둔
  채로 전체 허용을 쓰지 마세요.
- `chrome://` 페이지는 열 수 있지만 읽거나 조작할 수
  없습니다. `chrome-extension://`과 `view-source:`는
  지원하지 않습니다. `file://` 로컬 HTML은 확장 세부정보에서
  **파일 URL에 대한 액세스 허용**을 켜면 읽고 조작할
  수 있습니다.

## 공유 토큰

- 토큰은 `bridge/secret.token`에 저장되며, 파일이 없으면
  브리지가 생성합니다.
- 토큰을 저장하던 중 브리지가 강제 종료되면 잠금 파일이 남을 수
  있습니다. 다시 실행할 때 `Timed out waiting for shared token lock`
  오류가 나오면, 같은 토큰 파일을 쓰는 브리지 프로세스가 모두
  종료됐는지 확인하세요. 오류에 표시된 `.lock` 파일만 삭제한 뒤
  브리지를 다시 실행하세요. `secret.token`은 삭제하지 마세요.
- 처음 연결할 때 브리지를 시작한 뒤 사이드 패널의 **고급 설정**에서
  **토큰 파일 선택**을 누르고 `bridge/secret.token`을 선택하세요.
  토큰이 교체되면 확장 프로그램은 재연결할 때 같은 파일을 다시 읽습니다.
  브라우저가 읽기 권한을 회수했다면 파일을 다시 선택하세요.
- 파일을 선택할 수 없거나 `AGY_BRIDGE_TOKEN`을 직접 설정했다면
  **고급 설정**에 현재 토큰을 붙여 넣고 **저장 후 재연결**을 누르세요.
  토큰을 터미널, URL, 지원 로그에 붙여 넣지 마세요.

## 연결 진단

설정 서랍의 **연결 진단**은 브리지 연결, 빌드, 토큰 일치,
선택한 CLI 경로와 로그인, 최근 실행 토큰, 토큰 예산을
순서대로 확인합니다. CLI를 설치하거나 로그인한 직후에는
캐시가 남아 있을 수 있으니 **강제 확인**을 누르세요.

연결에 실패하면 브리지가 실행 중인지, 포트 설정이
맞는지 먼저 확인하세요. 브리지가 이미 실행 중이라면
패널에 표시된 확장 ID를 보고, 포크한 빌드를 로드했다면
`AGY_EXTENSION_ID` 목록에 그 ID를 추가한 뒤 브리지를
다시 실행하세요.

팝업으로 열린 탭이 초기 스크립트에서 `alert` 같은
대화상자를 먼저 띄우면 감지하지 못할 수 있습니다.
이때는 브라우저에서 직접 닫거나, 명령 시간 초과를
기다린 뒤 다시 진행하세요.

## 외부 에이전트 (MCP)

코딩 에이전트가 이 브라우저를 쓰려면 브리지를 띄운 뒤
MCP로 연결합니다. 셸·파일 읽기·쓰기·데스크톱 제어는 노출하지
않습니다. MCP 목표와 단축어는 패널 대화의 문맥을
참고하지 않으며, 결과는 별도 기록에 남습니다.

1. `npm start`로 브리지를 실행합니다.
2. Chrome에서 사이드 패널을 엽니다. 패널이 없으면
   요청은 거절됩니다.
3. 에이전트 설정에 stdio 서버를 등록합니다.

```json
{
  "mcpServers": {
    "skunk-browser-use": {
      "command": "node",
      "args": ["<저장소>/bridge/mcp.js"]
    }
  }
}
```

`npm run mcp`는 표준 입출력으로 MCP를 말하고, 기존
공유 토큰으로 `127.0.0.1` 브리지에 붙습니다.
토큰을 새로 만들지 않습니다. 같은 도구는
`POST http://127.0.0.1:8765/mcp` HTTP 엔드포인트로도
부를 수 있습니다. `Origin` 헤더가 있는 요청은
토큰이 맞아도 거절하므로 브라우저 페이지에서는
호출할 수 없습니다.

| 도구 | 하는 일 |
| --- | --- |
| `list_shortcuts` | 저장된 단축어 목록을 조회합니다. 실행하지 않습니다. |
| `run_shortcut` | 저장된 단축어를 현재 탭에서 실행합니다. |
| `run_goal` | 저장하지 않은 목표(500자 이하)를 현재 탭에서 실행합니다. |
| `cancel_run` | 진행 중인 MCP 실행을 중지합니다. |
| `get_run_status` | 진행 중인 실행의 상태만 반환합니다. |
| `get_run_history` | 저장된 실행 기록을 조회합니다. |
| `observe_current_tab` | 현재 탭을 읽습니다. 클릭·입력·이동은 하지 않습니다. |

MCP 실행은 브라우저 범위만 씁니다. 패널이 전체 허용이어도
셸·파일 도구는 열리지 않습니다. `run_goal`의
`allowedHosts`를 지정하면 허용 목록 밖 출처의 본문을
모델에 보내지 않습니다. 패널의 **위험 동작 전 확인**이
켜져 있으면 MCP 실행에도 확인 카드가 적용됩니다.

`run_goal` 또는 `run_shortcut`을 호출한 클라이언트가
`notifications/cancelled`의 `params.requestId`에 원래 요청 ID를 보내면
브리지가 해당 실행을 중지합니다. stdio에서는 같은 연결에서 보낸 요청에만 적용합니다.
HTTP에서는 `initialize` 응답의 `Mcp-Session-Id` 헤더 값을 실행 요청과 취소 알림에
모두 보내야 합니다. 헤더 없이도 도구를 호출할 수 있지만, 표준 취소로 그 실행을
중지할 수는 없습니다. 다른 세션의 요청이나 이미 끝난 요청은 건드리지 않습니다.

취소한 호출에는 이후 진행 알림이나 최종 결과를 보내지 않습니다.
패널이 실행 종료를 확인하기 전에는 새 실행을 시작할 수 없습니다.
HTTP 연결이 끊기는 것만으로는 실행을 중지하지 않습니다.
`cancel_run`은 이전과 같이 현재 실행을 중지하는 별도 도구입니다.
원래 요청 ID나 세션이 필요 없고, `runId`로 대상을 지정할 수 있습니다.
원래 호출이 연결되어 있으면 최종 결과도 이전과 같이 받습니다.

### 목표 결과 JSON 스키마 (`resultSchema`)

단축키·예약 편집기나 MCP `run_goal`에 `resultSchema`를
지정하면 최종 답변을 자유 텍스트 대신 지정한 JSON
구조로 검증해 받을 수 있습니다.

```json
{ "fields": { "title": { "type": "string", "required": true } } }
```

필드는 1~50개까지 쓸 수 있고 타입은 `string`·`number`·
`boolean`·`array`·`object`입니다. 검증에 실패하면
형식을 다시 요청하고, 그래도 실패하면 패널과 결과에
`structured: { ok: false, reason, errors }`를 남깁니다.
통과하면 `structured: { ok: true, value }`를 반환하므로
MCP 클라이언트는 `structured.value`를 읽으세요.

## 개발

### 개발용 로그

```bash
npm run dev
```

`npm run dev`는 `bridge/dev.env`를 읽어 브리지를 실행합니다.
기본 기록은 지원용 로그(`bridge/dev.support.jsonl`)이며,
지연·토큰·오류 유형·버전만 남깁니다. 목표·페이지 본문·
입력값은 넣지 않으므로 이 파일은 공유해도 됩니다.
원문이 필요할 때만 `AGY_BRIDGE_DEV_RAW=1`을 켜세요.
그때 나오는 원문 파일에는 페이지 내용과 입력값이
들어가니 공유하지 마세요.

```bash
npm run measure:session   # 프롬프트 없이 세션 기동 시간 측정
npm run measure:log       # dev 로그 집계
npm run eval:tasks        # 로컬 평가 과제 실행
```

`measure:log`는 모델 호출 없이 로그를 집계합니다.
백엔드·모델·effort·브리지 빌드가 같은 표본끼리 지연, 표본 수, 토큰 보고율을 비교합니다.
설정을 확인할 수 없는 표본은 `N/A`로 따로 표시하고 재앵커링과 재사용의 지연 차이 판단에서는 제외합니다.
`--run-usage`도 실행 안에서 같은 설정의 시도끼리만 토큰을 합산합니다.
`eval:tasks`는 브라우저 최종 상태로 작업 완수율을
비교하며, 실제 CLI로 평가할 때만 모델 호출이 필요합니다.

#### 실제 CLI로 대조군과 실험군 비교하기

기본 `npm run eval:tasks`는 모의 실행만 합니다. 아래 비교 명령만 실제 모델을 호출하며, CI에서는 실행을 거절합니다.

1. 대조군·실험군 빌드에서 브리지를 각각 다른 `AGY_BRIDGE_PORT`로 실행합니다. 두 브리지는 같은 공유 토큰을 사용해야 합니다.
2. Chrome도 평가 전용 프로필을 두 개 만들어 각각 다른 `--user-data-dir`와 `--remote-debugging-port`로 띄웁니다. 각 프로필에 해당 빌드의 확장 프로그램을 로드하고 브리지에 연결하세요. 과제에 쓸 탭 하나만 남기고 그 탭에서 사이드 패널을 열어 둡니다. 두 패널에서 백엔드·모델·effort와 확인 설정을 같은 값으로 맞추고, 비교 중에는 다른 작업을 실행하지 마세요.
3. 아래 예시를 `compare-settings.json`으로 저장하고 포트와 모델을 실제 설정에 맞춥니다. `maxSteps`와 `maxTokens`는 두 그룹의 모든 과제에 똑같이 적용합니다.

```json
{
  "backend": "agy",
  "model": "default",
  "effort": "low",
  "repetitions": 2,
  "maxSteps": 30,
  "maxTokens": 100000,
  "control": { "bridgePort": 8765, "chromePort": 9222 },
  "experiment": { "bridgePort": 8766, "chromePort": 9223 }
}
```

```bash
npm run eval:tasks -- compare --allow-real compare-settings.json compare-results.json
```

명령은 각 실행에 새 과제 URL을 만들고 두 그룹에 같은 과제를 하나씩 요청합니다. 표 과제에서는 방문한 페이지를 TSV로 내보낼 수 있습니다. 서버가 내보내기를 기록했더라도 브라우저에서 그 실행의 파일을 실제로 받지 못하면 다운로드 성공으로 채점하지 않습니다.

목록 필터링, 주문 제출 후 확인, 여러 페이지 표 저장에 더해 복구 과제 두 가지를 실행합니다. 두 과제 모두 로컬 서버에서 주문 `A-101`만 승인하는 것이 목표입니다.

- `blocked-recovery`: 빠른 승인은 서버에서 거절합니다. 첫 차단 뒤 화면에 나타나는 수동 승인에서 대상 주문을 찾아 승인해야 합니다.
- `mid-wait-mutation`: 비교 도구는 첫 작업 질의가 전송된 뒤 주문 목록의 순서를 바꿉니다. 페이지가 새 순서를 반영할 때까지 첫 응답 전달을 보류하므로, 응답이 빨리 와도 같은 조건에서 비교할 수 있습니다. 수동 재현은 모델 응답을 보류한 사이 해당 실행의 `POST <runPath>__eval/mid-wait-mutation/mutate`를 호출하면 됩니다. 트리거를 호출하지 않으면 목록은 바뀌지 않습니다.

결과 파일에는 실행 ID, 서버 상태, 받은 파일 내용, 패널 실행 ID, 모델·effort·브리지 빌드, 토큰, 경과 시간, 질의 시간, 재시도를 함께 저장합니다. 재시도에는 브리지의 추가 CLI 시도와 패널이 직접 다시 요청한 횟수가 들어갑니다. 토큰을 보고하지 않으면 `null`로 남기고, 일부만 보고했다면 `partial`로 구분합니다. 완료를 주장했는지는 패널의 종료 상태로, 실제 완수 여부는 서버 기록과 다운로드로 판단합니다.

복구 과제에서는 대상 주문 승인 여부와 별도로 차단 횟수, 차단된 주문에 빠른 승인을 다시 시도한 횟수, 대상 주문의 빠른 승인이 차단된 실행 중 복구한 비율, 목록 변경 여부, 다른 주문 조작 및 중복 제출 횟수를 기록합니다. 이미 승인한 주문에 다시 제출하면 서버는 거절하되 시도는 집계합니다. 도중에 차단을 겪었거나 잘못된 주문을 건드렸더라도 대상 주문을 승인했다면 완수로 집계하고, 다른 주문 조작이나 중복 제출은 별도 점수에서 확인합니다.

`Ctrl+C`를 누르면 진행 중인 실행에 중지를 요청하고 새 실행은 시작하지 않습니다. 결과 파일은 매 실행 뒤 갱신합니다. `cohorts`에는 취소와 오류를 포함해 시도한 실행을 모두 남기고, `comparisons`에는 두 그룹에서 모두 결과를 받은 과제 쌍만 넣습니다. 완수율과 잘못된 완료율의 분모는 각 집계에 포함한 전체 실행 수입니다.

이미 만든 수동 증거는 `npm run eval:tasks -- --provider real --evidence <파일>`로 계속 채점할 수 있습니다. 이 명령은 모델을 호출하지 않습니다.

### 테스트

```bash
npm test
```

`npm test`는 실제 `agy` 설치 여부와 관계없이 모의 `agy`를
사용합니다. 실제 `agy`로 실행하려면
`AGY_TEST_USE_REAL_AGY=1` 환경 변수를 설정하세요.
`test/test-observation-masking.js`는 Chrome, Edge 또는
Playwright Chromium이 필요합니다(`CHROME_PATH`로 실행 파일
경로를 직접 지정할 수 있습니다).

Chromium 통합 테스트는 Playwright 브라우저가 필요합니다.

```bash
npx playwright install chromium
npm run test:chromium
```

`TEST_NAME_FILTER`는 `test/test-chromium-integration.js`에서만
시나리오 이름 정규식으로 적용됩니다. 나머지 테스트 스위트에서
특정 테스트만 실행하려면 Node의 `--test-name-pattern` 옵션을
사용하세요(예: `node --test --test-name-pattern="정규식" test/test-파일.js`).

최소 지원 버전인 Chromium 125로 교차 사이트 iframe 회귀(#1293)만 확인하려면 Playwright 1.44.1을 임시 폴더에 설치해 Chromium 125 실행 파일을 구한 뒤 `CHROMIUM_125_EXECUTABLE`과 `CHROMIUM_125_REQUIRED=1`을 지정하고 `node --test test/test-chromium-integration.js`를 실행합니다. `node scripts/check-chromium-125.js`로 실행 파일과 버전을 먼저 확인할 수 있습니다. 실행 파일이 없거나 열린 브라우저가 125가 아니면 실패하고, 최신 Chromium으로 대신 실행하지 않습니다.

### CI 및 머지 절차

- 같은 PR에 새 커밋을 올리면 이전 `CI` 실행을 취소합니다. `changes`와 `security`는 모든 PR에서 실행합니다. 코드가 바뀌면 `lint`, `test (24)`, `test-windows`, `chromium-125`가 추가되고, 코드 경로 밖의 파일이 바뀌면 `docs`도 실행합니다.
- `chromium-125`는 매주 월요일 04:23 UTC에 실행하고, GitHub Actions의 `Run workflow`로도 시작할 수 있습니다. Playwright 1.44.1의 Chromium 125를 러너 임시 폴더에 설치해 교차 사이트 iframe 회귀(#1293)만 실행합니다. 실행 파일이 없거나 버전이 125가 아니면 실패하며, 브라우저 버전과 검사 결과는 작업 요약에서 따로 확인할 수 있습니다. 최신 Chromium 통합 검사는 코드가 바뀐 PR에서 그대로 돕니다.
- 비공개 저장소에서는 브랜치 보호로 필수 검사를 강제할 수 없습니다. 머지는 `main`의 검사기를 임시 파일로 받아 `node`로 직접 실행합니다. `npm run merge`는 `package.json`의 `premerge`와 `merge` 스크립트를 먼저 실행하므로 사용하지 않습니다.

아래 명령은 PR 체크아웃 밖의 디렉터리에서 실행하세요. `REPO`에는 PR의 대상 저장소를 지정하고, 반드시 그 저장소의 신뢰하는 `main`에서 검사기를 받으세요. PR 브랜치·HEAD·로컬 복사본으로 바꾸면 안 됩니다.

```bash
PR_NUMBER=1501
REPO=TeamSkunkworks/skunk-browser-use
tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT
main_sha=$(gh api "repos/$REPO/commits/main" --jq .sha) || exit 1
checker="$tmpdir/merge-pr.mjs"
if ! gh api -H "Accept: application/vnd.github.raw" "repos/$REPO/contents/scripts/merge-pr.js?ref=$main_sha" > "$checker" || [ ! -s "$checker" ]; then
  echo "main에서 scripts/merge-pr.js 파일을 받지 못했습니다. 파일이 없다면 README의 최초 설치 절차를 따르세요." >&2
  exit 1
fi
node "$checker" "$PR_NUMBER" --repo "$REPO"
```

확인만 하려면 마지막 `node` 명령에 `--dry-run`을 붙입니다. 머지하지 않습니다. Windows PowerShell에서는 아래처럼 `%TEMP%`에 저장하고 직접 실행합니다. main 검사기는 임시 파일로 실행하므로 작업 트리의 `package.json`이나 검사기 복사본에 의존하지 않습니다.

```powershell
$PR_NUMBER = 1501
$REPO = 'TeamSkunkworks/skunk-browser-use'
$tmpdir = Join-Path $env:TEMP ("merge-pr-" + [guid]::NewGuid().ToString())
$previousOutputEncoding = [Console]::OutputEncoding
try {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $mainSha = gh api "repos/$REPO/commits/main" --jq .sha
  if ($LASTEXITCODE -ne 0) { throw "main 커밋을 확인하지 못했습니다." }
  $source = gh api -H "Accept: application/vnd.github.raw" "repos/$REPO/contents/scripts/merge-pr.js?ref=$mainSha"
  $text = ($source -join "`n") + "`n"
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($text)) {
    throw "main에서 scripts/merge-pr.js 파일을 받지 못했습니다. 파일이 없다면 README의 최초 설치 절차를 따르세요."
  }
  [IO.Directory]::CreateDirectory($tmpdir) | Out-Null
  $checker = Join-Path $tmpdir 'merge-pr.mjs'
  [IO.File]::WriteAllText($checker, $text, [Text.UTF8Encoding]::new($false))
  node $checker $PR_NUMBER --repo $REPO
  if ($LASTEXITCODE -ne 0) { throw "머지 확인에 실패했습니다." }
} finally {
  [Console]::OutputEncoding = $previousOutputEncoding
  Remove-Item $tmpdir -Recurse -Force -ErrorAction SilentlyContinue
}
```

다음 중 하나라도 있으면 머지하지 않습니다.

- 이 HEAD에 검사가 하나도 없습니다. `gh pr checks`가 `no checks reported`로 끝나는 경우와 같습니다.
- 필요한 검사가 없거나 성공이 아닙니다.
- 성공으로 끝난 작업이라도 `started_at`이 있고 `conclusion`이 `success`인 단계가 하나 이상 있어야 합니다. 모든 단계를 건너뛰었거나, 결제 실패나 지출 한도로 러너가 시작되지 않았거나, 단계 정보를 확인할 수 없으면 머지하지 않습니다.
- 필요한 검사의 마지막 실행이 대기 중이거나 취소되었습니다. 워크플로 파일마다 생성 시각이 가장 늦은 실행만 보고, 시각이 같으면 run ID가 큰 실행을 봅니다. 같은 run ID 안에서는 재시도 횟수가 큰 실행을 봅니다. 이전 실행이 대기 중이거나 나중에 끝나도 그 결과로 머지를 결정하지 않습니다. 끝날 때까지 기다리지 않고 멈춥니다. 검사가 끝난 뒤에 명령을 다시 실행하세요.
- 검사 후 머지 직전에 HEAD와 필요한 검사 상태를 다시 확인합니다. HEAD가 바뀌었거나 필요한 검사가 모두 성공 상태가 아니면 머지하지 않습니다.
- 머지 직전 재조회에서 base 커밋 변경을 확인했습니다. 이 재조회와 GitHub의 머지 요청 처리 사이에 base 변경이나 새 검사 실행이 발생하는 경쟁은 막지 못합니다.
- CI나 Docs의 신뢰 입력이 base 커밋과 다르거나 두 커밋의 전체 파일 트리를 확인할 수 없습니다.
- HEAD의 `scripts/merge-pr.js`가 base 커밋과 다릅니다. 작업 트리의 검사기로 바로 머지하지 않습니다.
- `package.json`의 merge 진입점이 base 커밋과 다릅니다. 바뀐 진입점으로 머지하지 않습니다.

필요한 검사는 PR의 base 커밋에 있는 `.github/workflows/ci.yml`에서 읽습니다. `changes`와 `security`는 항상 필수이며, `changes` 작업의 코드 경로 필터에 걸린 파일이 바뀌면 `lint`, `test (24)`, `test-windows`, `chromium-125`가, 그 밖 파일만 바뀌면 `docs`가 추가됩니다. 둘 다 바뀌면 일곱 검사가 모두 필수입니다. PR HEAD의 워크플로로 필수 검사를 줄이거나 바꾸지 않습니다. 표시 이름이 `CI`인 다른 파일의 성공은 그 검사로 보지 않습니다. 실행이 `.github/workflows/ci.yml`에서 나왔는지 파일 경로로 확인합니다.

검사기는 base와 HEAD의 Git 파일 트리에서 파일 내용과 모드를 비교합니다. PR 변경 목록에 없는 차이도 확인하며, 파일 추가·삭제·이름 변경도 잡습니다. CI는 `.github/**`, `package.json` 전체(의존성·설치 훅 포함), `package-lock.json`, `npm-shrinkwrap.json`, `.npmrc`, 그리고 워크플로와 npm 명령이 직접 또는 간접으로 사용하는 저장소 파일을 신뢰 입력으로 봅니다. 실행 경로를 놓치지 않도록 변경 파일 중 문서로만 쓰는 일반 `.md` 파일만 제외합니다. `.github/`, `bridge/`, `extension/`, `scripts/`, `test/`, `node_modules/` 아래의 Markdown과 실행 가능 파일·심볼릭 링크는 이 예외에 속하지 않습니다.

신뢰 입력이 바뀌면 일반 명령은 머지하지 않습니다. 차이를 직접 검토하고 base·HEAD SHA를 확인한 뒤, 위 다운로드 절차는 그대로 두고 `node` 명령 끝에 아래 인자를 붙이세요. 검사기는 PR HEAD 파일을 비교용 데이터로만 읽고 실행하지 않습니다. `--bootstrap`을 써도 입력이 바뀐 검사의 성공은 인정하지 않으며, 입력이 그대로인 필수 검사가 하나 이상 남아 있고 그 검사들이 모두 통과해야 합니다. 남는 검사가 없다면 자동 머지를 중단하므로 저장소 관리자가 검토한 SHA에서 별도로 검증해야 합니다. 검토한 SHA와 조회한 SHA가 다르면 머지하지 않습니다.

`security`는 bootstrap으로 건너뛸 수 없습니다. `.github/workflows/ci.yml`의 `security` 작업이나 그 신뢰 입력을 바꾸면 저장소 관리자가 아래 최초 설치 절차에 따라 검토하고, 해당 HEAD에서 두 스캔이 실제로 통과했는지 확인해야 합니다. 별도 `security.yml`은 #1940에서 `ci.yml`로 통합했습니다. 다시 추가하거나 수정해도 그 실행 결과를 대신 인정하지 않습니다.

- Bash: `--bootstrap "$BASE_SHA:$HEAD_SHA"`
- PowerShell: `--bootstrap "${BASE_SHA}:$HEAD_SHA"`

#### 최초 설치

`main`이나 PR의 base에 검사기가 없거나, base의 `ci.yml`에 경로와 무관하게 실행하는 `security` 작업이 없으면 자동 bootstrap을 사용할 수 없습니다. HEAD에서 새로 추가한 검사 결과로 기존 필수 검사를 대신할 수 없습니다. 저장소 관리자가 다음 절차를 직접 진행하세요.

1. GitHub에서 대상 저장소, base·HEAD SHA, 전체 diff를 확인합니다. 검사기와 머지 진입점뿐 아니라 워크플로, npm 설정·의존성·설치 훅, 검사 실행 경로 변경도 검토합니다.
2. 검토한 HEAD에서 필요한 GitHub 검사가 실제로 실행되어 통과했고 PR 충돌이 없는지 확인합니다. 추가 로컬 검증이 필요하면 GitHub 자격 증명과 사용자 환경을 공유하지 않는 별도 환경에서 실행합니다. 검사 결과가 없거나 실패했거나 충돌이 있으면 머지하지 않습니다.
3. 머지 직전에 base·HEAD가 그대로인지 다시 확인하고, 위 조건을 모두 충족한 경우에만 저장소 관리자가 GitHub 웹에서 직접 squash 머지합니다. 이후에는 `main`에서 받은 검사기를 사용합니다.

한계: 마지막 base 조회와 GitHub의 `gh pr merge` 요청은 원자적이지 않습니다. 재조회 직후 base가 바뀌면 새 base에 머지될 수 있습니다. 마지막 CI 작업 조회도 머지 요청과 원자적이지 않습니다. 조회 직후 같은 HEAD에서 재실행이 시작되면 `--match-head-commit`은 HEAD만 고정하므로 이전 실행의 성공을 근거로 머지될 수 있습니다. 이 경합까지 막으려면 GitHub가 머지 시점에 필수 검사를 강제하거나 merge queue에서 검사해야 합니다. 현재 플랜에서는 이를 설정으로 강제할 수 없습니다. 또 GitHub 웹의 Merge 버튼이나 `gh pr merge`를 직접 호출하면 검사 자체를 건너뛸 수 있습니다. 위 최초 설치 절차 외에는 이 경로를 사용하지 마세요.

머지 명령이 성공해도 GitHub에서 검사한 HEAD가 실제로 머지됐는지 확인한 뒤에만 완료를 알립니다. PR이 merge queue에 있거나 머지 완료를 확인하지 못하면 종료 코드 `1`을 반환합니다. 명령을 다시 실행하기 전에 GitHub에서 PR 상태를 확인하세요.

호스티드 러너가 단계를 실행하려면 GitHub의 Billing & plans에서 결제 수단과 지출 한도를 복구해야 합니다. 복구 전에는 위 명령도 0단계 실패로 머지를 막습니다. 복구 뒤에는 코드와 문서가 함께 바뀐 PR에서 `changes`, `security`, `lint`, `test (24)`, `test-windows`, `chromium-125`, `docs`가 단계를 실행하고 통과하는지 확인하세요. 머지 후에는 `CI` 워크플로에서 `chromium-125`를 수동으로 실행해 확인할 수 있습니다.

```bash
gh run list --branch main --workflow CI --event workflow_dispatch --limit 5
```

## 라이선스·기여·변경 이력

- 라이선스: [LICENSE](LICENSE) (MIT)
- 기여 방법: [CONTRIBUTING.md](CONTRIBUTING.md)
- 변경 이력: [CHANGELOG.md](CHANGELOG.md)
- 버전: 확장 프로그램(`extension/manifest.json`), npm 패키지(`package.json`), MCP 서버(`MCP_SERVER_VERSION`)는 모두 `1.0.0`입니다. 버전 정책은 CHANGELOG.md를 봅니다.
