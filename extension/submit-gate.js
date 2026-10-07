export function createSubmitGate() {
  let locked = false;
  return {
    tryEnter() {
      if (locked) return false;
      locked = true;
      return true;
    },
    leave() {
      locked = false;
    },
  };
}
