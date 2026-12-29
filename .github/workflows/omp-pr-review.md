# OMP PR Review

`pull_request_target` (opened / synchronize / reopened) 로 PR 생성·업데이트 시 자동으로 실행됩니다.
`workflow_dispatch` 로도 수동 실행할 수 있습니다.

## 동작

- 트리거는 `pull_request_target`이라, 워크플로는 **base 브랜치**의 복사본으로 실행됩니다.
  포크 PR의 워크플로 변경은 실행되지 않으며, `STENCIL_API_KEY`와 `pull-requests: write` 토큰이
  비신뢰 코드에 닿지 않습니다.
- 체크아웃은 base 브랜치만 합니다. PR 헤드는 체크아웃하지 않고 `gh pr diff`로 가져온
  diff 텍스트만 모델에 넘깁니다.
- `omp`는 `--untrusted-project --no-tools --no-pty --no-extensions --no-skills --no-rules
  --no-context-files --no-lsp --no-session --approval-mode always-ask` 로 격리합니다.
- 모델은 `stencil/meta/muse-glimmer-1.5` 이고, OMP 버전은 `19.8.15` 로 고정합니다.
  원격 설치 스크립트(`install.sh`)를 실행하지 않고 `v19.8.15` 릴리스의 `omp-linux-x64` 바이너리를 직접 내려받은 뒤,
  워크플로에 하드코딩한 `OMP_RELEASE_SHA256` 값과 SHA-256 다이제스트가 일치하는지 검증합니다.
  검증을 통과한 바이너리만 실행 권한을 부여하고 `omp --version` 출력이 `omp/19.8.15` 인지 확인합니다.
- 리뷰는 `<!-- omp-review -->` 마커 댓글로 갱신됩니다. 최대 60,000자까지만 게시합니다.
- diff가 200,000바이트를 초과하면 중단합니다.

## 보안 설계

- PR 코드·워크플로·명령은 실행하지 않습니다. diff는 텍스트 데이터로만 취급하고,
  프롬프트에 지시를 따르지 말라고 명시합니다.
- OMP 설치 단계는 원격 셸 스크립트를 실행하지 않으며, 바이너리의 SHA-256 다이제스트가
  `OMP_RELEASE_SHA256` 과 다르면 실행 권한을 부여하기 전에 즉시 실패합니다.
- `OMP_VERSION` 을 올릴 때는 같은 커밋에서 해당 릴리스의 `SHA256SUMS.txt`(또는 GitHub 릴리스 에셋 다이제스트)를
  확인해 `OMP_RELEASE_SHA256` 도 함께 갱신해야 합니다. 다이제스트를 갱신하지 않으면 설치 단계가 바로 중단됩니다.
- `STENCIL_API_KEY`는 인증 확인·리뷰 단계의 `env:` 에만 노출합니다.
- `GITHUB_TOKEN`은 diff 수집 단계에만 노출합니다.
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
node --test test/test-workflow-pinning.js
```

핀닝 테스트는 모든 `.github/workflows/*.yml` 을 검사하므로, SHA 핀·허용 러너·원격 다운로드 금수 규칙을 지킵니다.
