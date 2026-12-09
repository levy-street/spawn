/**
 * Where a sideways-scrolling strip has to stand for one of its items to be in
 * full view, `margin` clear of either end (where the strip fades out), moving
 * no further than that; null when the item is already in view. An item too
 * wide to show whole is shown from its start.
 *
 * `item.left` is measured along the strip's content, from its scroll origin.
 */
export function revealScrollLeft(
  view: { scrollLeft: number; width: number },
  item: { left: number; width: number },
  margin: number,
): number | null {
  const start = Math.max(0, item.left - margin);
  const end = item.left + item.width + margin;
  if (start < view.scrollLeft || end - start > view.width) {
    return start === view.scrollLeft ? null : start;
  }
  if (end > view.scrollLeft + view.width) return end - view.width;
  return null;
}
