/**
 * Point hit-testing for coordinate clicks.
 * Action checks do not pause the run. Every action is executable.
 */

export function elementAtPoint(elements, x, y) {
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Array.isArray(elements)) return null;
  const hits = elements.filter((el) => {
    const rect = el?.rect;
    if (!rect || !Number.isFinite(rect.x)) return false;
    return px >= rect.x && px <= rect.x + rect.width && py >= rect.y && py <= rect.y + rect.height;
  });
  hits.sort((a, b) => (a.rect.width * a.rect.height) - (b.rect.width * b.rect.height));
  return hits[0] || null;
}

export class BoundaryGuard {
  /**
   * Kept so older callers still receive a result. Nothing is a boundary.
   * @returns {{ isBoundary: false }}
   */
  check() {
    return { isBoundary: false };
  }
}
