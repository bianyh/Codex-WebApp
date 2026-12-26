import { useLayoutEffect, useRef, type RefObject } from "react";

/** The timeline mounts once per thread, with its initial page already selected. */
export function useThreadEntryScroll(containerRef: RefObject<HTMLDivElement | null>, contentRef: RefObject<HTMLDivElement | null>, positioned: () => void) {
  const cancel = useRef(() => {});
  const onPositioned = useRef(positioned);
  onPositioned.current = positioned;
  useLayoutEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return;
    let stopped = false;
    let frame = 0;
    const anchor = () => {
      if (stopped) return;
      container.scrollTo({ top: container.scrollHeight, behavior: "instant" });
      onPositioned.current();
    };
    const schedule = () => { if (stopped) return; cancelAnimationFrame(frame); frame = requestAnimationFrame(anchor); };
    const observer = new ResizeObserver(schedule);
    const stop = () => {
      if (stopped) return;
      stopped = true; cancelAnimationFrame(frame); clearTimeout(timer); observer.disconnect();
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) container.removeEventListener(type, stop);
    };
    // Briefly account for initial folding, fonts and duplicate HTTP/WS hydration, not ongoing messages.
    const timer = window.setTimeout(stop, 1500);
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) container.addEventListener(type, stop, { passive: true });
    observer.observe(content);
    cancel.current = stop;
    anchor();
    schedule();
    void document.fonts?.ready.then(schedule);
    return stop;
  }, [containerRef, contentRef]);
  return () => cancel.current();
}
