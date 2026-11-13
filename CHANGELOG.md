# 변경 이력

이 파일은 사용자에게 보이는 변경을 기록합니다. 형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를 따릅니다.

## [Unreleased]

- MCP 도구 이름 및 인자 검증 실패를 실행 오류가 아닌 JSON-RPC 잘못된 매개변수 오류(-32602)로 반환 (#867)
- `form_input`이 비활성 select와 fieldset에서 비활성 상태를 상속한 select의 값을 변경하지 않도록 수정 (#826)
- Linux CI를 GitHub 호스티드 러너로 전환하고 워크플로 러너 지정 회귀 검사 추가 (#884)
- 재생 기록에서 복합어를 포함한 민감 경로와 긴 hex 및 일부 base64형 경로를 차단하고, 기존 단축어를 읽을 때 저장된 재생 경로를 정리하며 설정 내보내기에서도 재검증 (#816). UUID 등 정상 ID 경로도 제외될 수 있으며 잘못된 퍼센트 인코딩은 안전을 위해 차단합니다. 긴 일반 슬러그의 오탐을 줄이기 위해 대문자·`+`·`/`·`=`가 없는 비hex 토큰은 탐지하지 않습니다.
- 설정에 **표시 언어**(시스템·한국어·English) 추가. 패널 문자열만 바뀌고 모델 규칙·저장된 기록은 번역하지 않음 (#876)
- LICENSE, CONTRIBUTING.md, CHANGELOG.md 추가 및 `package.json`·`package-lock.json` 버전을 manifest와 맞춤 (#886)
- MCP `run_goal`·`cancel_run`·`get_run_status` 추가: 목표·실행 한도·허용 호스트 지정, 실행별 취소, 본문 없는 상태 조회와 같은 연결의 진행 알림 지원 (#879)
- MCP 기존 조회 도구의 `null` 인자 호환성을 유지하고, 브리지·패널의 목표 액션 정책을 통합했으며 실행 ID 없는 목표 요청을 거절하도록 명확화 (#879)
- MCP 실행이 브리지 응답 제한 시간을 넘으면 해당 패널 실행만 중지하고, 허용 호스트 정책의 폼 제출·빈 목록 제한 사항을 명시 (#879)
- MCP 목표 실행에서 임의 JavaScript와 사이트 도구 호출을 차단하고 오류 메시지 번역 및 취소 경로 검증을 보완 (#879)
- `aria-labelledby`가 참조하는 요소 안의 입력값과 선택된 옵션을 접근 가능한 이름에 포함하고, OTP/PIN 그룹을 포함한 민감 값은 순환 참조에서도 마스킹 (#846)
- 접근 가능 이름의 임베드 값을 민감도 판정에서 제외하고 숨김 컨트롤·숨김 조상의 입력값 노출을 방지 (#846)
- 스크롤 `amount: 0`을 그대로 보존하고 생략 또는 `null`이면 기존대로 300px를 적용하며, 음수·NaN 등 잘못된 값은 `bad_amount`로 거절 (#887)

## [1.0.0]

초기 커밋(`77d4400`) 기준 버전입니다.

### 버전 정책

- 확장 프로그램(`extension/manifest.json`), npm 패키지(`package.json`), MCP 서버(`bridge/mcp-protocol.js`의 `MCP_SERVER_VERSION`)의 버전은 모두 `1.0.0`으로 유지합니다.
- 아직 릴리스마다 버전을 올리지 않습니다. 1.0.0 이후 변경은 `[Unreleased]`에 누적합니다.
- 버전을 올릴 때는 `extension/manifest.json`, `package.json`, `package-lock.json` 루트 `version`, `MCP_SERVER_VERSION`을 함께 바꾸고, 해당 섹션에 버전과 날짜를 적습니다.
- 초기 커밋 이후의 세부 변경은 이 파일에 소급해 기록하지 않습니다. 세부 이력은 `git log`를 봅니다.
