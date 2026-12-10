import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { FACE_SIZE } from "./lib/face.ts";

/** A card that pops up over the face. The window keeps its size. A click outside the card, or Escape, closes it. */
export function Modal({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div style={{ height: FACE_SIZE }} className="absolute inset-x-0 top-0 z-10 flex items-end bg-black/55 p-3 backdrop-blur-[2px]" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
        className="max-h-full w-full overflow-y-auto rounded-2xl border border-white/10 bg-zinc-900/95 text-[12px] text-zinc-300 shadow-2xl"
      >
        {children}
      </div>
    </div>
  );
}

/** Title row for a modal: an optional back button on the left, a close button on the right. */
export function ModalHeader({ title, onBack, onClose }: { title: string; onBack?: () => void; onClose: () => void }) {
  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-1">
        {onBack && (
          <button onClick={onBack} aria-label="Back to settings" title="Back" className="-ml-1 rounded-full px-1.5 text-[15px] leading-6 text-zinc-400 hover:bg-white/10 hover:text-zinc-100">
            ‹
          </button>
        )}
        <p className="text-[13px] font-medium text-zinc-100">{title}</p>
      </div>
      <button aria-label={`Close ${title.toLowerCase()}`} title="Close" onClick={onClose} className="grid size-6 place-items-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-zinc-100">
        <X size={14} />
      </button>
    </div>
  );
}
