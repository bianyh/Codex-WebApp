import { ArrowDown, ArrowUp, ChevronsDownUp, ChevronsUpDown, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

const inset = 18;
const selector = "[data-user-message='true']";

export function useMessageNavigation(containerRef: RefObject<HTMLDivElement | null>, items: readonly { kind: string }[], start: number) {
  const positions = useMemo(() => {
    const result: number[] = [];
    items.forEach((item, i) => { if (item.kind === "user") result.push(i); });
    return result;
  }, [items]);
  const count = positions.length;
  // A jump may mount a middle page, with omitted messages on both sides.
  const first = positions.findIndex(position => position >= start);
  const offset = first < 0 ? count : first;
  const [location, setLocation] = useState({ index: 0, previous: -1 });
  const pinned = useRef<{ node: HTMLElement; top: number } | null>(null);
  const [target, setTarget] = useState<{ index: number } | null>(null);

  const handled = useRef<typeof target>(null);
  const update = useCallback(() => {
    const container = containerRef.current;
    if (!container || !count) return;
    const nodes = container.querySelectorAll<HTMLElement>(selector);
    const top = container.getBoundingClientRect().top;
    const pin = pinned.current;
    let index = Math.max(0, offset - 1);
    let previous = offset - 1;
    if (pin && pin.node.isConnected && Math.abs(container.scrollTop - pin.top) < 1) {
      // Short replies near the end cannot be aligned at the top. Repeated
      // clicks should still advance to the next/previous visible question.
      index = offset + Array.prototype.indexOf.call(nodes, pin.node);
      previous = index - 1;
    } else {
      pinned.current = null;
      // Questions are in document order. Avoid forcing layout for every row.
      let low = 0, high = nodes.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (nodes[mid]!.getBoundingClientRect().top - top <= 32) low = mid + 1;
        else high = mid;
      }
      if (low > 0) {
        const y = nodes[low - 1]!.getBoundingClientRect().top - top;
        index = offset + low - 1;
        previous = y < inset - 3 ? index : index - 1;
      } else if (nodes.length && offset && container.scrollTop === 0 && nodes[0]!.getBoundingClientRect().top - top < container.clientHeight) {
        index = offset;
      }
    }
    setLocation(old => old.index === index && old.previous === previous ? old : { index, previous });
  }, [containerRef, count, offset]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !target) return;
    if (handled.current === target) return;
    handled.current = target;
    const nodes = container.querySelectorAll<HTMLElement>(selector);
    const node = nodes[target.index - offset];
    if (!node) return;
    const align = () => {
      const delta = node.getBoundingClientRect().top - container.getBoundingClientRect().top - inset;
      container.scrollTo({ top: container.scrollTop + delta, behavior: "instant" });
      pinned.current = { node, top: container.scrollTop };
      update();
    };
    align();
    // Off-screen content-visibility placeholders acquire real heights after a jump.
    let frame = 0;
    let remaining = 3;
    const settle = () => {
      if (!node.isConnected) return;
      align();
      if (--remaining > 0) frame = requestAnimationFrame(settle);
      else cancel();
    };
    const cancel = () => {
      cancelAnimationFrame(frame);
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) container.removeEventListener(type, cancel);
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) container.addEventListener(type, cancel, { passive: true });
    frame = requestAnimationFrame(settle);
    return cancel;
  }, [target, containerRef, offset, update]);

  return { ...location, count, lastPosition: positions.at(-1), update, request(index: number) {
    const position = positions[index];
    if (position !== undefined) setTarget({ index });
    return position;
  } };
}

export function MessageNavigation({ index, previous, count, jump, replies }: {
  index: number; previous: number; count: number; jump: (index: number) => void;
  replies?: { expanded: boolean; pending: boolean; toggle: () => void };
}) {
  const [editing, setEditing] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!editing) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setEditing(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [editing]);
  const go = (number: number) => {
    setEditing(false);
    jump(number);
  };
  return <div className="message-nav-controls" ref={root} aria-label="用户消息导航">
    {replies && <button className="reply-bulk-toggle" type="button" onClick={replies.toggle}
      title={replies.expanded ? "收起历史长回复" : "展开全部回复"}
      aria-label={replies.expanded ? "收起历史长回复" : "展开全部回复"}
      aria-pressed={replies.expanded} disabled={replies.pending}>
      {replies.pending ? <LoaderCircle className="spin" size={16} /> :
        replies.expanded ? <ChevronsDownUp size={17} /> : <ChevronsUpDown size={17} />}
    </button>}
    {count > 0 && <>
      <button type="button" onClick={() => go(previous)} disabled={previous < 0}
        title={previous === index ? "回到本次提问" : "定位到上一条用户消息"} aria-label="定位到上一条用户消息">
        <ArrowUp size={16} />
      </button>
      <button type="button" className="message-position" title="输入序号跳转" aria-expanded={editing}
        aria-label={`跳转到指定提问，当前第${index + 1}条，共${count}条`} onClick={() => setEditing(!editing)}>
        {index + 1}/{count}
      </button>
      <button type="button" onClick={() => go(index + 1)} disabled={index >= count - 1}
        title="定位到下一条用户消息" aria-label="定位到下一条用户消息">
        <ArrowDown size={16} />
      </button>
      {editing && <form className="message-jump-form" onSubmit={event => {
        event.preventDefault();
        go(Number(new FormData(event.currentTarget).get("number")) - 1);
      }} onKeyDown={event => { if (event.key === "Escape") setEditing(false); }}>
        <label>第 <input name="number" aria-label="提问序号" autoFocus onFocus={event => event.target.select()}
          type="number" inputMode="numeric" min={1} max={count} required defaultValue={index + 1} /> / {count} 条</label>
        <button type="submit">跳转</button>
      </form>}
    </>}
  </div>;
}
