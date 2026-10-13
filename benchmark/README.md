# 벤치마크 러너

`extension/`의 실제 에이전트 루프(`AgentLoop`, `CdpController`, `BridgeClient`)를 확장이 로드된 Chromium에서 실행하고, 태스크별 결과를 JSON으로 저장합니다.

## 실행

```bash
npm run benchmark
npm run benchmark -- --only click-confirm,form-save-email
npm run benchmark -- --max-steps 20 --max-minutes 5 --model <모델명>
npm run benchmark -- --bridge-port 8765
```

- 기본은 러너가 브리지를 자체로 띄우고 `agy`를 호출합니다. 실제 모델 호출이므로 시간과 비용이 듭니다.
- `--bridge-port`는 이미 떠 있는 브리지(예: `npm run dev`)에 붙습니다. 토큰은 `AGY_BRIDGE_TOKEN` 또는 `bridge/secret.token`에서 읽습니다.
- 기본값은 태스크당 `--max-steps 15`, `--max-minutes 3`입니다.

## 태스크 파일 (`tasks.json`)

| 필드 | 설명 |
| --- | --- |
| `id` | 고유 식별자 |
| `goal` | 에이전트에 그대로 전달되는 목표 문장 |
| `start` | `fixtures/` 안의 시작 페이지 경로 |
| `check` | 목표 달성 여부를 판정하는 JavaScript 식. 시작 탭의 페이지에서 평가하며 `true`여야 통과 |

판정은 에이전트의 자기 보고가 아니라 `check`로 합니다.

## 결과 (`results/benchmark-results.json`)

`results/`는 git에서 제외됩니다.

- `status`: `pass`(check 통과), `fail`(check 실패), `error`(실행 중 예외)
- `agent.success`: 에이전트가 완료를 보고했는지
- `summary.agentClaimedButFailed`: 에이전트는 완료라고 했지만 check가 실패한 건수
- `metrics`: 단계 수, 토큰, 단계별 타이밍

## 현재 한계

- 태스크는 `fixtures/`의 로컬 페이지만 사용합니다. 실제 사이트 태스크는 아직 없습니다.
- 대화상자(`confirm`, `alert`) 태스크는 없습니다. Playwright가 기본으로 대화상자를 닫아서 에이전트의 처리와 충돌할 수 있어 따로 검토가 필요합니다.
- LLM 판정(judge)은 구현하지 않았습니다. `check`로 판정할 수 없는 태스크가 생기면 그때 추가합니다.
