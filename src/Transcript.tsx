import { useEffect, useRef, type CSSProperties } from "react";
import type { TranscriptEntry } from "../src-orchestrator/protocol.ts";
import { ModalHeader } from "./Modal.tsx";
import { FACE_SIZE } from "./lib/face.ts";

const BOTTOM_SLACK = 24;

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The chat bubbles, oldest first. Follows new lines until you scroll up to reread.
 *  If the newest line is taller than the list, it opens at the start of that line, so a long reply begins at its first word. */
export function TranscriptList({ entries, className = "", style }: { entries: TranscriptEntry[]; className?: string; style?: CSSProperties }) {
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const placed = useRef(false);

  useEffect(() => {
    const el = list.current;
    if (!el || !following.current) return;
    const last = el.lastElementChild as HTMLElement | null;
    if (!placed.current && last && last.offsetHeight > el.clientHeight) {
      el.scrollTop = last.offsetTop;
      following.current = false;
    } else {
      el.scrollTop = el.scrollHeight;
    }
    placed.current = true;
  }, [entries]);

  const onScroll = () => {
    const el = list.current;
    if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
  };

  return (
    <div ref={list} onScroll={onScroll} style={style} className={`relative flex flex-col gap-2 overflow-y-auto pr-1 ${className}`} aria-live="polite">
      {entries.length === 0 ? (
        <p className="m-auto text-zinc-500">Nothing yet. Say something.</p>
      ) : (
        entries.map((e) => (
          <div key={e.id} className={`flex flex-col gap-0.5 ${e.role === "user" ? "items-end" : "items-start"}`}>
            <span className="text-[10px] text-zinc-500">
              {e.role === "user" ? "You" : "Assistant"} · {time(e.at)}
            </span>
            <p
              className={`max-w-[90%] select-text rounded-2xl px-3 py-1.5 text-[13px] leading-snug whitespace-pre-wrap ${
                e.role === "user" ? "bg-white/90 text-zinc-900" : "bg-white/8 text-zinc-100"
              }`}
            >
              {e.text}
            </p>
          </div>
        ))
      )}
    </div>
  );
}

/** Modal page: the whole voice conversation. */
export function Transcript({ entries, onClose }: { entries: TranscriptEntry[]; onClose: () => void }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <ModalHeader title="Conversation" onClose={onClose} />
      <TranscriptList entries={entries} style={{ height: FACE_SIZE - 110 }} />
    </div>
  );
}

/** Hover card over the face: the recent conversation, newest at the bottom. It stays open while the pointer is on it. */
export function ReplyPeek({ entries, onPointerEnter, onPointerLeave }: { entries: TranscriptEntry[]; onPointerEnter: () => void; onPointerLeave: () => void }) {
  return (
    <div
      style={{ height: FACE_SIZE }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className="peek-in absolute inset-x-0 top-0 z-20 flex flex-col gap-2 rounded-t-[26px] border-b border-white/10 bg-zinc-950/80 px-4 pt-3 pb-3 text-[12px] text-zinc-300 backdrop-blur-md"
    >
      <p className="text-[11px] font-medium tracking-wide text-zinc-400 uppercase">Conversation</p>
      <TranscriptList entries={entries} className="min-h-0 flex-1" />
    </div>
  );
}
