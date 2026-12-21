export const RESULT_TARGET_LENGTH = 200;
export const LOCAL_BATCH_RESULT_CAP = 20000;

export function batchDetailLimit(count, labelsLength) {
  return Math.floor((LOCAL_BATCH_RESULT_CAP - labelsLength) / count);
}
