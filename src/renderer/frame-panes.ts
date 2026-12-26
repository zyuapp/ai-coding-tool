/**
 * What floats on the frame with nothing of the page behind it: the two sidebars. Each gets a pane of
 * the platform's glass under the page, where it is.
 */
const FRAME_PANES = ".sidebar, .settings-sidebar";

/** Keeps a pane of glass under each of the frame's panes as they come, go and are resized. */
export function followFramePanes() {
  let frame = 0;
  let told = "";
  const report = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const regions = [...document.querySelectorAll<HTMLElement>(FRAME_PANES)].flatMap((pane) => {
        if (!pane.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [];
        /** The platform's pane cannot slide with the page's, so it waits for one that is moving to come to rest. */
        if (pane.classList.contains("hidden") || pane.getAnimations().length > 0) return [];
        const box = pane.getBoundingClientRect();
        if (box.width === 0) return [];
        return [{ x: box.left, y: box.top, width: box.width, height: box.height, radius: Number.parseFloat(getComputedStyle(pane).borderTopLeftRadius) || 0 }];
      });
      /** A zoom moves every pane on the screen without moving any on the page, so the page's scale is part of what is told. */
      const telling = JSON.stringify([devicePixelRatio, regions]);
      if (telling === told) return;
      told = telling;
      void window.desktop.setWindowGlassRegions(regions);
    });
  };
  const watched = new WeakSet<Element>();
  const sides = new MutationObserver(report);
  const watch = () => {
    for (const side of document.querySelectorAll(FRAME_PANES)) {
      if (watched.has(side)) continue;
      watched.add(side);
      sides.observe(side, { attributes: true, attributeFilter: ["class"] });
      new ResizeObserver(report).observe(side);
    }
    report();
  };
  /** The sidebars come and go with the views that own them, so the page is watched only for that. */
  const shell = () => document.querySelector(".app-shell");
  const mounted = new MutationObserver(() => {
    const within = shell();
    if (within && !watched.has(within)) {
      watched.add(within);
      new MutationObserver(watch).observe(within, { childList: true });
    }
    watch();
  });
  mounted.observe(document.body, { childList: true, subtree: false });
  const root = document.getElementById("root");
  if (root) mounted.observe(root, { childList: true });
  window.addEventListener("resize", report);
  document.addEventListener("transitionrun", report);
  document.addEventListener("transitionend", report);
}
