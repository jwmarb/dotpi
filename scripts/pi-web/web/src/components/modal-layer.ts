/**
 * Shared background-inertness for modal layers.
 *
 * Inerts every sibling along the dialog-to-body path (the dialog itself and
 * its ancestors are never inerted). Overlapping modals share a refcounted
 * registry keyed by element, and each element's prior `inert` state is
 * preserved: an element that was already inert (e.g. a hidden stage) stays
 * inert after every overlay releases it, and an element inerted by two
 * overlays stays inert until the last one releases it.
 *
 * Radix focus guards (`[data-radix-focus-guard]`) and elements that are
 * part of another active modal (`[role="dialog"][aria-modal="true"]`,
 * including a portal wrapper containing one) are never inerted: inerting
 * a guard breaks FocusScope edge handling, and inerting a sibling dialog
 * would strand its focus containment when modals overlap.
 */

interface InertRecord {
  count: number;
  hadInert: boolean;
}

const records = new Map<Element, InertRecord>();

function acquire(el: Element): void {
  const existing = records.get(el);
  if (existing) {
    existing.count += 1;
    return;
  }
  records.set(el, { count: 1, hadInert: el.hasAttribute("inert") });
  if (!el.hasAttribute("inert")) el.setAttribute("inert", "");
}

function release(el: Element): void {
  const existing = records.get(el);
  if (!existing) return;
  existing.count -= 1;
  if (existing.count > 0) return;
  records.delete(el);
  if (!existing.hadInert) el.removeAttribute("inert");
}

function isFocusGuard(el: Element): boolean {
  return el.hasAttribute("data-radix-focus-guard");
}

function isPartOfAnotherModal(el: Element, root: HTMLElement): boolean {
  if (el === root) return false;
  if (el.matches('[role="dialog"][aria-modal="true"]')) return true;
  const nested = el.querySelector?.('[role="dialog"][aria-modal="true"]');
  return nested !== null && nested !== undefined && nested !== root;
}

function shouldSkip(el: Element, root: HTMLElement): boolean {
  return isFocusGuard(el) || isPartOfAnotherModal(el, root);
}
/**
 * Inert the siblings of `root` and of every ancestor up to (and including
 * the children of) `document.body`. Returns an idempotent release function.
 */
export function inertBackground(root: HTMLElement): () => void {
  const targets: Element[] = [];
  let node: Element | null = root;
  while (node !== null && node !== document.body) {
    const parent: HTMLElement | null = node.parentElement;
    if (parent === null) break;
    for (const sibling of Array.from(parent.children)) {
      if (sibling !== node && !shouldSkip(sibling, root)) targets.push(sibling);
    }
    node = parent;
  }
  for (const target of targets) acquire(target);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const target of targets) release(target);
  };
}
