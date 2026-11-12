# 변경 이력

이 파일은 사용자에게 보이는 변경을 기록합니다. 형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를 따릅니다.

## [Unreleased]

- 재생 기록에서 비밀번호 재설정·인증 등 민감 경로를 차단하고, 설정 내보내기에서도 기존 재생 경로를 재검증하여 경로 토큰 유출을 방지 (#816)

- LICENSE, CONTRIBUTING.md, CHANGELOG.md 추가 및 `package.json`·`package-lock.json` 버전을 manifest와 맞춤 (#886)

## [1.0.0]

초기 커밋(`77d4400`) 기준 버전입니다.

### 버전 정책

- 확장 프로그램(`extension/manifest.json`), npm 패키지(`package.json`), MCP 서버(`bridge/mcp-protocol.js`의 `MCP_SERVER_VERSION`)의 버전은 모두 `1.0.0`으로 유지합니다.
- 아직 릴리스마다 버전을 올리지 않습니다. 1.0.0 이후 변경은 `[Unreleased]`에 누적합니다.
- 버전을 올릴 때는 `extension/manifest.json`, `package.json`, `package-lock.json` 루트 `version`, `MCP_SERVER_VERSION`을 함께 바꾸고, 해당 섹션에 버전과 날짜를 적습니다.
- 초기 커밋 이후의 세부 변경은 이 파일에 소급해 기록하지 않습니다. 세부 이력은 `git log`를 봅니다.
