export const EXEC_SCOPES = Object.freeze(['browser', 'local-read', 'full']);

export const DEFAULT_EXEC_SCOPE = 'browser';

export const EXEC_SCOPE_CONFIRMS = Object.freeze({
  'local-read': '로컬 조회 모드를 켜면 에이전트가 이 PC의 시스템 정보와 폴더·파일 내용을 읽을 수 있습니다. 브리지는 파일 쓰기와 명령 실행을 거부하지만, agy 내장 도구에는 이 제한이 걸려 있지 않습니다. 계속할까요?',
  full: '전체 허용 모드를 켜면 에이전트가 이 PC에서 파일을 쓰고 셸 명령을 실행할 수 있습니다. 확인 없이 실행되므로 신뢰할 수 있는 목표만 맡기세요. 계속할까요?',
});

const LOCAL_READ_ACTIONS = Object.freeze(['system_info', 'list_dir', 'read_file']);
const LOCAL_WRITE_ACTIONS = Object.freeze(['write_file', 'shell']);

export const LOCAL_ACTIONS = Object.freeze([...LOCAL_READ_ACTIONS, ...LOCAL_WRITE_ACTIONS]);

const LOCAL_ACTIONS_BY_SCOPE = Object.freeze({
  browser: Object.freeze([]),
  'local-read': LOCAL_READ_ACTIONS,
  full: LOCAL_ACTIONS,
});

export function normalizeExecScope(value) {
  return EXEC_SCOPES.includes(value) ? value : DEFAULT_EXEC_SCOPE;
}

export const IMAGE_ATTACHMENT_SCOPE_MESSAGE = '이미지 첨부는 로컬 조회 또는 전체 허용 범위에서만 쓸 수 있습니다. 실행 범위를 바꾸거나 첨부를 뺀 뒤 다시 보내 주세요.';

export function imageAttachmentsAllowed(scope) {
  return normalizeExecScope(scope) !== 'browser';
}

export function localActionsFor(scope) {
  return LOCAL_ACTIONS_BY_SCOPE[normalizeExecScope(scope)];
}

export function isWiderScope(next, current) {
  return EXEC_SCOPES.indexOf(normalizeExecScope(next)) > EXEC_SCOPES.indexOf(normalizeExecScope(current));
}
