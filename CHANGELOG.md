# 변경 이력

이 파일은 사용자에게 보이는 변경을 기록합니다. 형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를 따릅니다.

## [Unreleased]

- LICENSE, CONTRIBUTING.md, CHANGELOG.md 추가 및 `package.json`·`package-lock.json` 버전을 manifest와 맞춤 (#886)
- MCP `run_goal`·`cancel_run`·`get_run_status` 추가: 목표·실행 한도·허용 호스트 지정, 실행별 취소, 본문 없는 상태 조회와 같은 연결의 진행 알림 지원 (#879)
- MCP 기존 조회 도구의 `null` 인자 호환성을 유지하고, 브리지·패널의 목표 액션 정책을 통합했으며 실행 ID 없는 목표 요청을 거절하도록 명확화 (#879)
- 스크롤 `amount: 0`을 그대로 보존하고 생략 또는 `null`이면 기존대로 300px를 적용하며, 음수·NaN 등 잘못된 값은 `bad_amount`로 거절 (#887)

## [1.0.0]

초기 커밋(`77d4400`) 기준 버전입니다.

### 버전 정책

- 확장 프로그램(`extension/manifest.json`), npm 패키지(`package.json`), MCP 서버(`bridge/mcp-protocol.js`의 `MCP_SERVER_VERSION`)의 버전은 모두 `1.0.0`으로 유지합니다.
- 아직 릴리스마다 버전을 올리지 않습니다. 1.0.0 이후 변경은 `[Unreleased]`에 누적합니다.
- 버전을 올릴 때는 `extension/manifest.json`, `package.json`, `package-lock.json` 루트 `version`, `MCP_SERVER_VERSION`을 함께 바꾸고, 해당 섹션에 버전과 날짜를 적습니다.
- 초기 커밋 이후의 세부 변경은 이 파일에 소급해 기록하지 않습니다. 세부 이력은 `git log`를 봅니다.
