# 기여 안내

이 저장소는 이슈와 풀 리퀘스트(PR)만 받습니다.

## 이슈

- 재현 단계, 기대 동작, 실제 동작을 적어 주세요.
- 확장 프로그램 버전(`extension/manifest.json`), Chrome 버전, Node.js 버전, 실행 방식(`npm start` 또는 `npm run dev`)을 함께 적어 주세요.
- 토큰, 비밀번호, 실행 기록 원문 등 개인정보나 비밀 값은 이슈에 붙이지 마세요.

## 풀 리퀘스트

- PR 제목과 본문은 한국어로 작성합니다.
- 본문에 해결하는 이슈를 연결합니다. 예: `Closes #<이슈번호>`
- 관련 라벨(`bug`, `enhancement`, `documentation` 등)을 지정합니다.
- 변경 범위에 맞는 검사를 실행합니다.
  - `npm run lint` (기존 미사용 바인딩은 `eslint-suppressions.json`에 기록되어 있으며 새 문제는 수정하고, 기존 미사용 바인딩을 정리한 경우 `npx eslint --prune-suppressions bridge extension scripts test`로 기준선을 갱신합니다)
  - `npm test`
  - 크롬 통합 테스트가 영향을 받으면 `npm run test:chromium`
  - 마크다운만 바꾼 경우 `node scripts/check-docs.js`
- `.github/workflows/ci.yml`의 `paths`에 있는 파일이 바뀌면 `lint`, `test (24)`, `test-windows`가 통과해야 머지합니다. 그 경로 밖 파일만 바뀌면 이 세 검사는 시작되지 않고 `docs`가 필수 검사입니다. 둘 다 바뀌면 네 검사가 모두 통과해야 합니다. 검사가 없으면 머지하지 않습니다. 단계를 실행하지 않은 0단계 실패, 마지막 실행의 대기·취소, 워크플로 정의가 base와 다른 경우, 검사기나 `package.json`의 merge 진입점이 base와 다른 경우, 머지 직전 재조회에서 HEAD나 base 커밋 변경을 확인한 경우에도 머지하지 않습니다. 필요한 검사는 base 커밋의 워크플로로 정합니다. 표시 이름이 같은 다른 워크플로 파일은 검사로 보지 않습니다.
- 머지는 README의 "CI 및 머지 절차"에서 안내하는 명령만 사용합니다. 일반 명령은 `main`의 검사기를 임시 파일로 내려받아 `node`로 직접 실행하므로 작업 트리의 `package.json`에 있는 `premerge`와 `merge` 스크립트는 실행하지 않습니다. `npm run merge`나 `gh pr merge`를 직접 호출하지 마세요. 워크플로, 검사기, merge 진입점을 바꾸거나 base에 검사기가 없는 첫 설치라면 차이를 검토한 뒤 README의 `scripts/bootstrap-merge-pr.js` 명령에 `--bootstrap <baseSHA>:<headSHA>`를 전달합니다. 이 도구는 지정한 PR HEAD의 검사기를 받아 실행하며 다운로드 실패나 빈 응답이면 중단합니다. 바뀌지 않은 워크플로의 검사는 그대로 통과해야 하고, 바뀐 워크플로의 성공은 검사로 보지 않습니다. 절차는 README의 "CI 및 머지 절차"를 따릅니다.
- 비공개 저장소의 현재 플랜은 브랜치 보호로 필수 검사를 강제할 수 없습니다. 머지 직전 base 재조회와 GitHub 머지 요청은 원자적이지 않아, 재조회 뒤 base가 바뀌는 경쟁은 막지 못합니다. 이 경쟁을 막으려면 서버 측 merge queue나 필수 검사가 필요합니다. GitHub 웹의 Merge 버튼이나 `gh pr merge`를 직접 호출하면 검사도 건너뛸 수 있습니다. 이 경로로 머지하지 마세요. PR 본문에는 위에서 실행한 로컬 명령과 결과를 적습니다.
- `bridge/`와 `extension/`의 코드에는 TODO를 제외한 설명 주석을 달지 않습니다. `test/test-comment-policy.js`가 이를 검사합니다.

## 라이선스

기여물은 저장소의 [LICENSE](LICENSE)(MIT)에 따라 배포됩니다.
