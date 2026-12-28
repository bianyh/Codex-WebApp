import { useLayoutEffect, useRef } from "react";

type Draft = { subscribe: (fn: () => void) => () => void };

export function ComposerGrip({ draft, thread }: { draft: Draft; thread: string | null | undefined }) {
  const grip = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = grip.current!;
    const wrap = button.closest<HTMLElement>(".composer-wrap")!;
    const column = wrap.parentElement!;
    const field = wrap.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    const native = CSS.supports("field-sizing", "content");
    let manual = false;
    let frame = 0;
    let drag: { id: number; y: number; height: number } | undefined;
    let moved = false;

    function fit() {
      cancelAnimationFrame(frame);
      if (manual) return;
      field.style.removeProperty("height");
      if (!native && field.value) {
        const scroll = field.scrollTop;
        field.style.height = field.scrollHeight + "px";
        field.scrollTop = scroll;
      }
    }
    function size(height?: number) {
      manual = height !== undefined;
      field.toggleAttribute("data-manual", manual);
      button.setAttribute("aria-pressed", String(manual));
      button.title = manual ? "拖动调整高度，点击恢复自动高度" : "拖动调整高度，点击展开输入框";
      if (height === undefined) fit();
      else field.style.height = Math.max(0, height) + "px";
    }
    function down(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      moved = false;
      drag = { id: event.pointerId, y: event.clientY, height: field.offsetHeight };
      button.setPointerCapture(event.pointerId);
    }
    function move(event: PointerEvent) {
      if (drag?.id !== event.pointerId) return;
      const delta = drag.y - event.clientY;
      if (!moved && Math.abs(delta) < 3) return;
      moved = true;
      size(drag.height + delta);
    }
    function click(event: MouseEvent) {
      if (!moved || event.detail === 0) size(manual ? undefined : window.innerHeight * .55);
    }
    const end = () => { drag = undefined; };
    const events = new AbortController();
    const options = { signal: events.signal };
    button.addEventListener("pointerdown", down, options);
    button.addEventListener("pointermove", move, options);
    button.addEventListener("lostpointercapture", end, options);
    button.addEventListener("click", click, options);
    size();
    const unsubscribe = draft.subscribe(() => {
      // Read after the parent has synchronized programmatic edits to the textarea.
      if (!native || manual) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          if (!field.value) size();
          else if (!native) fit();
        });
      }
    });
    let width = 0;
    const observer = new ResizeObserver(() => {
      if (!native && width !== field.offsetWidth) {
        width = field.offsetWidth;
        fit();
      }
      const timeline = column.querySelector<HTMLElement>(":scope > .timeline");
      const pinned = timeline && timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 3;
      column.style.setProperty("--composer-space", wrap.offsetHeight + "px");
      if (pinned) timeline.scrollTop = timeline.scrollHeight;
    });
    observer.observe(wrap);
    if (!native) observer.observe(field);
    return () => {
      observer.disconnect();
      unsubscribe();
      events.abort();
      cancelAnimationFrame(frame);
    };
  }, [thread, draft]);
  return <button className="composer-grip" type="button" ref={grip} aria-label="调整输入框高度" />;
}
