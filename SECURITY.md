# 보안 정책

## 지원 버전

현재 보안 패치는 `main` 브랜치의 최신 버전만 대상으로 제공합니다.

| 버전 | 지원 여부 |
| --- | --- |
| `1.0.x` (`main`) | 지원 |
| 그 외 이전 버전 | 미지원 |

## 취약점 제보 절차

보안 취약점을 발견했다면 공개 이슈나 풀 리퀘스트에 내용을 올리지 마세요. 대신 아래 경로로 비공개 제보해 주세요.

1. 현재 이 저장소는 비공개이므로 GitHub의 Private Vulnerability Reporting을 이용할 수 없습니다. 저장소 관리자(GitHub `@ImKunYoung`)에게 GitHub을 통해 비공개로 직접 연락해 제보해 주세요. 이후 저장소가 공개로 전환되고 Private Vulnerability Reporting이 활성화되면 GitHub **Security** 탭의 **Report a vulnerability** 경로로도 제보할 수 있습니다.
2. 제보 내용에는 다음 정보를 가능한 한 구체적으로 적어 주세요.
   - 영향받는 구성 요소(예: `extension/`, `bridge/`, `scripts/`, 특정 실행 범위나 MCP 도구)
   - 재현 단계 또는 최소한의 PoC
   - 예상 영향(예: 권한 우회, 임의 명령 실행, 토큰·비밀 값 노출)
   - 확인한 환경(확장 프로그램 버전, Chrome 버전, Node.js 버전, 운영체제)
3. 제보 시 실제 사용자 토큰(`bridge/secret.token`), API 키(`XAI_API_KEY` 등), 비밀번호, 실행 기록 원문(`dev.raw.jsonl`)은 절대 포함하지 마세요.

## 주의 사항

- 이 프로젝트는 로컬 브리지와 Chrome 확장 프로그램을 연결하며, **전체 허용** 실행 범위에서는 셸 명령을 실행할 수 있습니다. 보안 위험과 권장 설정은 [README.md](README.md#안전하게-쓰기)를 참고하세요.
- `CI` 워크플로의 `security` 작업은 모든 `main` 대상 PR에서 TruffleHog 시크릿 스캔과 OSV-Scanner 의존성 검사를 실행합니다.
- PR 머지 및 신뢰 입력 보호 규칙은 [CONTRIBUTING.md](CONTRIBUTING.md)와 [README.md](README.md#ci-및-머지-절차)를 따릅니다.
