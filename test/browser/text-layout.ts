import assert from "node:assert/strict";
import type { Locator } from "playwright-core";

/** Measures painted text, including wrapped fragments, rather than trusting the absence of page overflow. */
export async function assertFullText(nodes: Locator, where: string): Promise<void> {
  const layouts = await nodes.evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const room = {
      left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight),
      top: box.top, bottom: box.bottom,
    };
    const fragments: { text: string; left: number; right: number; top: number; bottom: number; clips: string[] }[] = [];
    const moneyLines: number[] = [];
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode;
      if (!text.parentElement?.getClientRects().length || text.parentElement.closest(".sr-only")) continue;
      for (const word of (text.textContent ?? "").matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(text, word.index);
        range.setEnd(text, word.index + word[0].length);
        const rects = [...range.getClientRects()];
        if (/^[+−-]?\$?[\d,]+\.\d{2}$/.test(word[0])) {
          const font = getComputedStyle(text.parentElement);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = `${font.fontStyle} ${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
          if (context.measureText(word[0]).width <= room.right - room.left + 1) moneyLines.push(rects.length);
        }
        for (const rect of rects) {
          const clips: string[] = [];
          for (let parent: HTMLElement | null = text.parentElement; parent; parent = parent.parentElement) {
            const css = getComputedStyle(parent);
            const edges = parent.getBoundingClientRect();
            if ((["hidden", "clip"].includes(css.overflowX) && (rect.left < edges.left - 1 || rect.right > edges.right + 1))
              || (["hidden", "clip"].includes(css.overflowY) && (rect.top < edges.top - 1 || rect.bottom > edges.bottom + 1))) {
              clips.push(parent.className);
            }
          }
          fragments.push({ text: word[0], left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, clips });
        }
      }
    }
    return { text: node.textContent, shown: node.getClientRects().length ? (node as HTMLElement).innerText.trim() : "", room, fragments, moneyLines };
  }));
  assert.ok(layouts.some((layout) => layout.shown), `${where}: text is present and visible`);
  for (const { text, shown, room, fragments, moneyLines } of layouts) {
    if (!shown) continue;
    assert.ok(fragments.length, `${where}: "${text}" is visible`);
    for (const lines of moneyLines) assert.equal(lines, 1, `${where}: each monetary amount stays on one line`);
    for (const [index, fragment] of fragments.entries()) {
      assert.ok(fragment.left >= room.left - 1 && fragment.right <= room.right + 1
        && fragment.top >= room.top - 1 && fragment.bottom <= room.bottom + 1,
      `${where}: "${fragment.text}" stays in its content area (${JSON.stringify(fragment)} vs ${JSON.stringify(room)})`);
      assert.deepEqual(fragment.clips, [], `${where}: "${fragment.text}" is not clipped`);
      for (const other of fragments.slice(index + 1)) {
        const overlap = Math.min(fragment.right, other.right) - Math.max(fragment.left, other.left) > 1
          && Math.min(fragment.bottom, other.bottom) - Math.max(fragment.top, other.top) > 1;
        assert.equal(overlap, false, `${where}: "${fragment.text}" and "${other.text}" do not overlap`);
      }
    }
  }
}
