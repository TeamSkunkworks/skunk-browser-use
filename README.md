# agy-browser-use

Chrome MV3 사이드 패널 확장과 로컬 WebSocket 브리지 기반의 브라우저 사용 자동화 에이전트입니다.
**Claude in Chrome** 및 **Perplexity Browser Use**와 동일한 대화형 컴패니언 UI와 온페이지(On-page) 비주얼 피드백을 제공하며, 이 머신에 로그인된 로컬 **agy CLI**를 두뇌로 사용합니다. 확인 카드 없이 바로 실행합니다.

---

## 🌟 핵심 특징 & 설계 원칙

1. **로컬 전용 아키텍처 (No External Data Leak)**:
   - 외부 클라우드 브라우저, 격리 프로필, 터미널 실행, 캡차 우회를 사용하지 않습니다.
   - 크롬 확장은 직접 프로세스를 띄울 수 없으므로 `127.0.0.1:8765` WebSocket 브리지를 통해서만 통신합니다.
   - 브리지 연결은 생성된 **공유 비밀 토큰(Shared Secret Token)**이 일치하는 연결만 수락합니다.
   - 페이지 내용과 쿠키는 외부 서버로 전송되지 않으며 로컬 브리지와 agy CLI 프로세스 내에서만 처리됩니다.

2. **바로 실행**:
   - 호스트 승인, 은행/결제/비밀번호 관리자 차단, 제출·삭제·업로드·다운로드·메일·탭 닫기 확인을 하지 않습니다.
   - 작업은 사용자가 보고 있던 **현재 탭**에서 시작합니다. 명령만으로 빈 탭을 열지 않습니다.
   - 스텝 상한은 없습니다. 모델이 `done`을 말하거나 사용자가 중지를 누를 때까지 이어갑니다.
   - `chrome://` 페이지와 확장 페이지도 이동합니다.

3. **페이지 스크립트, 콘솔, 네트워크**:
   - `javascript` 액션은 페이지 안에서 스크립트를 한 번 실행하고 반환값을 다음 관찰에 넣습니다. 모델에게 셸은 주지 않습니다.
   - 콘솔과 네트워크 로그는 실행 중 사이드 패널에 쌓이고, 관찰에도 최근 줄이 들어갑니다.
   - 네트워크 주소에서는 쿼리와 해시를 뺍니다.

4. **실행 GIF**:
   - 스텝마다 받은 화면을 모아 실행이 끝나면 사이드 패널에 GIF로 보여 줍니다.

5. **페이지 값 그대로 전달**:
   - 비밀번호, 카드번호, 주민등록번호, 토큰을 바꾸지 않고 관찰에 넣습니다.
   - 로그인 화면에서도 멈추지 않고 이어서 입력하고 진행합니다.

6. **엄격한 Debugger 라이프사이클 & 최소 권한**:
   - 권한은 `sidePanel`, `tabs`, `tabGroups`, `debugger`, `storage`, `alarms` 입니다. `alarms`는 예약이 서비스 워커 수면 중에도 깨어나게 합니다.
   - `chrome.debugger`는 한 실행 동안만 대상 탭에 붙어 있고, 종료·중지·오류 때 `finally`에서 떼어냅니다. 대기 중에는 붙어 있지 않습니다.
   - 에이전트가 연 탭은 보라색 탭 그룹(`agy-browser-use`)으로 분리 관리됩니다.

7. **Claude in Chrome / Perplexity 스타일 대화형 컴패니언 UI**:
   - 딱딱한 디버거 로그가 아닌 대화형 어시스턴트 피드로 작동합니다.
   - 한 번의 작업은 agy 프로세스 하나를 유지합니다. 관찰은 접근성 역할·이름·값·상태·ref가 한 목록입니다. 화면은 패널용이고, 모델에게는 보내지 않습니다. agy는 이미지 입력을 받지 않아 파일을 읽게 하면 모델 호출이 한 번 더 생깁니다.
   - 모델을 고르지 않으면 `gemini-3.8-flash-low`를 씁니다. 추론 강도 기본값은 low입니다. 더 느린 모델은 설정에서만 고릅니다.
   - 클릭은 ref를 다시 찾은 뒤, 그 요소가 포인터 아래에 있을 때만 뷰포트 좌표로 마우스 이벤트를 보냅니다. 포인터는 목표까지 몇 걸음 이동한 뒤 누르고, `modifiers`로 Ctrl·Meta 클릭을 보냅니다. `double_click`, `right_click`, `drag`도 같은 좌표를 씁니다. `form_input`은 select·체크박스·입력값을 확정하고, `upload`는 파일 입력에 절대 경로를 넣습니다. `scroll`은 ref가 있으면 그 요소를 스크롤합니다. `find`는 텍스트로 스크롤합니다. `list_tabs`, `switch_tab`, `new_tab`, `close_tab`으로 탭을 옮깁니다. `dialog`는 alert·confirm·prompt를 모델이 고릅니다. `click_at`은 좌표를 바로 클릭합니다. `javascript`는 페이지 스크립트입니다. 다운로드는 관찰에 파일 이름과 상태가 붙습니다.
   - **긴 글, 대기, 검색, 사이트 도구**: `read`는 화면에 그려진 글을 문장 단위로 이어서 읽습니다. 이미 읽은 부분이 바뀌면 `stale`이 되고 처음부터 다시 읽습니다. `wait`는 글, ref, 주소가 보이거나 사라질 때까지 기다립니다. `history`는 뒤로, 앞으로, 새로고침입니다. `find_search`는 검색창과 `{query}` 주소 틀만 보고하고 입력하거나 이동하지 않습니다. 페이지가 WebMCP 도구를 등록하면 관찰에 이름이 붙고, `list_tools`와 `call_tool`로 그 도구를 부릅니다. 요소 줄의 `region=`은 같은 이름이 내비게이션과 본문에 같이 있을 때 구분합니다.
   - **온페이지 비주얼 피드백**: 클릭/타이핑 시 대상 웹 요소에 보라색 글로우 하이라이트를 표시하여 에이전트의 실시간 조작을 시각적으로 보여줍니다.
   - **사고 과정(Reasoning)** 접기/펼치기 아코디언 제공.
   - **실시간 액션 타임라인 알약(Action Pills)**: 각 스텝을 `👆 Clicked`, `⌨️ Typed`, `🔍 Snapshot` 등 깔끔한 타임라인 알약으로 렌더링.
   - **인-스레드 보기**: 콘솔, 네트워크, 실행 GIF가 대화 안에 붙습니다.

8. **단축키 & 반복 예약 (Daily / Weekly / Monthly)**:
   - 입력창에서 `/`를 입력하면 저장된 단축키 목록이 플로팅 팝업으로 자동 완성됩니다.
   - 성공한 프롬프트는 단축키로 등록하고 매일, 매주, 매월 단위로 반복 실행을 예약할 수 있습니다.
   - 예약은 `chrome.alarms`로 깨어납니다. 사이드 패널이 닫혀 있으면 그 회차는 실행하지 않고, 패널을 여는 순간 같은 규칙으로 이어서 실행합니다.
   - 예약 실행도 그 순간 보고 있던 탭에서 확인 없이 진행합니다.
---

## 📁 디렉터리 구조

```
agy-browser-use/
├── bridge/
│   ├── server.js          # 127.0.0.1 WebSocket 브리지 서버 (토큰 인증)
│   ├── agy-client.js      # agy CLI 프로세스 래퍼와 관찰 프롬프트
│   ├── agy-session.js     # 실행당 stream-json 세션 하나 (빈 임시 폴더)
│   └── secret.token       # 생성된 공유 비밀 토큰
├── extension/
│   ├── manifest.json      # Chrome MV3 매니페스트 (sidePanel, tabs, tabGroups, debugger, storage, alarms)
│   ├── background.js      # 백그라운드 서비스 워커 (예약 타이머, 사이드 패널 바인딩)
│   ├── sidepanel.html     # 사이드 패널 UI 마크업
│   ├── sidepanel.css      # 사이드 패널 스타일시트
│   ├── sidepanel.js       # 사이드 패널 컨트롤러 & 로그 표시
│   ├── bridge-client.js   # 브리지 WebSocket 클라이언트
│   ├── icons/             # 16, 48, 128 크기 아이콘
│   └── agent/
│       ├── agent-loop.js      # 에이전트 실행 루프 오케스트레이션
│       ├── domain-manager.js  # 모든 주소 허용
│       ├── boundary-guard.js  # 좌표 hit-test (실행을 멈추지 않음)
│       ├── gif-encoder.js     # 실행 화면 GIF 인코더
│       ├── dom-snapshot.js    # DOM 스냅샷 (페이지 값 그대로, 랜드마크)
│       ├── page-tools.js      # 긴 글 커서, 검색·사이트 도구 요약
│       ├── cdp-controller.js  # CDP 디버거 붙이기-실행-떼어내기 라이프사이클
│       └── scheduler.js       # 단축키 및 매일/매주/매월 스케줄러
├── test/
│   ├── run-tests.js       # 단위 및 통합 테스트 러너
│   ├── test-agent-e2e.js  # 에이전트 루프 E2E 시나리오 시뮬레이션
│   └── test-bridge.js     # 브리지 서버 및 토큰 인증 테스트
└── package.json
```

---

## 🚀 빠른 시작 (Quick Start)

### 1. 사전 요구 사항
- Node.js (v18 이상, 본 머신 v26.4.0)
- Chrome 브라우저
- 로컬에 설치되고 로그인된 `agy` CLI (`agy models` 정상 응답 확인)

### 2. 패키지 설치 & 브리지 실행
```bash
# 종속성 설치
npm install

# 브리지 서버 시작 (127.0.0.1:8765)
npm start
# 또는
npm run bridge
```

콘솔에 브리지 주소와 공유 비밀 토큰이 출력됩니다:
```text
=================================================
agy-browser-use Bridge Server
Listening on: ws://127.0.0.1:8765
Shared Token: agy-ec2718905cba113752594cbefc353369...
=================================================
```

### 3. 크롬 확장에 로드
1. Chrome 브라우저를 열고 `chrome://extensions`로 이동합니다.
2. 우측 상단의 **개발자 모드 (Developer mode)**를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다 (Load unpacked)** 버튼을 클릭합니다.
4. `C:/Users/Admin/Downloads/agy-browser-use/extension` 폴더를 선택합니다.
5. 브라우저 툴바에서 `agy-browser-use` 아이콘을 클릭하여 사이드 패널을 엽니다.

---

## 🧪 테스트 실행

```bash
npm test
```

검증 항목:
- `[TEST 1]`: Manifest V3 유효성 및 권한(`sidePanel, tabs, tabGroups, debugger, storage, alarms`) 정확성
- `[TEST 2]`: 은행, 결제, 비밀번호 관리자, `chrome://`, 확장 페이지를 포함한 모든 주소 허용
- `[TEST 3]`: 제출, 삭제, 비밀번호, 결제, 다른 호스트 이동을 확인 없이 통과
- `[TEST 4]`: 비밀번호, 카드번호, 주민등록번호, 토큰을 관찰에 그대로 유지
- `[TEST 5]`: 단축키(`/` 검색) 및 매일/매주/매월 반복 예약
- `[TEST 6]`: WebSocket 브리지 토큰 인증, 세션 관찰 프롬프트, 허용 행동(`javascript`, `read`, `wait`, `history`, `find_search`, `list_tools`, `call_tool` 포함)
- `[TEST 9]`: 긴 글 커서, 검색 주소 틀, 랜드마크, WebMCP 도구 호출
- `[TEST 8]`: 실행 GIF 인코딩
- `[E2E]`: 현재 탭에서 시작, 은행 호스트 스냅샷, 제출/삭제/비밀번호 실행, 로그인 벽 무정지, 반복 클릭 실행과 같은 화면 반복 안내, 페이지 스크립트와 대화상자 선택, 실행 예외 후 계속, `chrome://` 스냅샷, `ask_user` 무대기
