# OMP PR Review

`CI` 워크플로가 PR 검사를 마치면 자동으로 실행됩니다. 취소된 CI 실행은 제외합니다.
`workflow_dispatch` 로도 수동 실행할 수 있습니다.

## 동작

- `workflow_run` 트리거는 기본 브랜치의 워크플로로 실행됩니다.
  포크 PR의 워크플로 변경은 실행되지 않으며, `STENCIL_API_KEY`와 `pull-requests: write` 토큰이
  비신뢰 코드에 닿지 않습니다.
- CI 실행의 헤드 저장소·브랜치·커밋으로 열린 PR을 찾으므로 포크 PR 연결 목록이 비어 있어도 검색합니다. 일치하는 PR이 없거나 드래프트만 있으면 로그를 남기고 건너뜁니다.
- 수동 실행과 자동 실행 모두 리뷰 전후에 PR 상태와 커밋을 확인합니다. 서로 다른 커밋의 리뷰는 별도로 실행해 오래된 CI가 새 리뷰를 취소하지 않도록 합니다.
- 체크아웃은 기본 브랜치만 합니다. PR 헤드는 체크아웃하지 않고 `gh pr diff`로 가져온
  diff 텍스트만 모델에 넘깁니다.
- `omp`는 `--untrusted-project --no-tools --no-pty --no-extensions --no-skills --no-rules
  --no-context-files --no-lsp --no-session --approval-mode always-ask` 로 격리합니다.
- 모델은 `stencil/meta/muse-glimmer-1.5` 이고, OMP 버전은 `19.8.15` 로 고정됩니다.
  설치는 `v19.8.15` 태그의 `scripts/install.sh` 를 받아 `--binary --ref v19.8.15` 로 실행하고,
  설치 후 `omp --version` 이 `omp/19.8.15` 인지 확인합니다.
- 리뷰는 `<!-- omp-review -->` 마커 댓글로 갱신됩니다. 최대 60,000자까지만 게시합니다.
- diff가 200,000바이트를 초과하면 중단합니다.

## 보안 설계

- PR 코드·워크플로·명령은 실행하지 않습니다. diff는 텍스트 데이터로만 취급하고,
  프롬프트에 지시를 따르지 말라고 명시합니다.
- `STENCIL_API_KEY`는 인증 확인·리뷰 단계의 `env:` 에만 노출합니다.
- `GITHUB_TOKEN`은 PR 검색, diff 수집, 댓글 게시에만 사용합니다.
- 모든 잡은 GitHub-hosted 러너(`ubuntu-latest`)만 사용합니다.

## 인증

- GitHub Actions 시크릿 `STENCIL_API_KEY` 가 필요합니다.
  `packages/coding-agent/src/stencil/credential.ts` 는 `STENCIL_API_KEY` 를 가장 먼저 읽고,
  없으면 `/login` 으로 저장된 `stencil` 자격증명을 사용합니다.
- `stencil.kdl` 에 따르면 키는 `sk-omp-…` 형식의 개인 키입니다.
- `meta/muse-glimmer-1.5` 는 `pricing-status "free"`, seed 비용 0 입니다.
  Cloud 의 실시간 roster 에서 무료 풀에 계속 속하는지는 키가 있는 환경에서만 확인할 수 있습니다.
  초안은 `--max-cost 0` 을 유지해 OMP 가 거부하면 중단되도록 했습니다.

## 로컬 검증

```sh
node -e "JSON.parse(require('node:fs').readFileSync('.github/workflows/omp-review-schema.json','utf8')); console.log('schema JSON OK')"
node --test test/test-workflow-pinning.js test/test-omp-review-workflow.js
```

핀닝 테스트는 모든 `.github/workflows/*.yml` 을 검사하므로, SHA 핀·허용 러너·원격 다운로드 금수 규칙을 지킵니다.
