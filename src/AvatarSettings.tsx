import { ModalHeader } from "./Modal.tsx";
import { AVATAR_IDS, type AvatarId, type AvatarPrefs } from "./lib/avatarPrefs.ts";

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? "bg-listening" : "bg-zinc-700"}`}
    >
      <span className={`absolute top-0.5 size-4 rounded-full bg-white transition-all ${on ? "left-[18px]" : "left-0.5"}`} />
    </button>
  );
}

const AVATAR_NAMES: Record<AvatarId, string> = { portrait: "Portrait" };

function animatedNote(prefs: AvatarPrefs): string {
  return prefs.animated ? "Hair, brows and head move" : "Static: just talking and blinking";
}

/** Modal page: pick the avatar, switch animation on or off. Sits inside a `Modal`. */
export function AvatarSettings({ prefs, onChange, onBack, onClose }: { prefs: AvatarPrefs; onChange: (patch: Partial<AvatarPrefs>) => void; onBack: () => void; onClose: () => void }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <ModalHeader title="Avatar" onBack={onBack} onClose={onClose} />

      <div role="radiogroup" aria-label="Avatar" className="flex flex-col gap-1">
        {AVATAR_IDS.map((id) => (
          <button
            key={id}
            role="radio"
            aria-checked={prefs.avatar === id}
            onClick={() => onChange({ avatar: id })}
            className={`flex items-center justify-between rounded-lg px-3 py-1.5 text-left ${prefs.avatar === id ? "bg-white/10 text-zinc-100" : "bg-white/5 text-zinc-400 hover:bg-white/10"}`}
          >
            {AVATAR_NAMES[id]}
            {prefs.avatar === id && <span className="text-[11px] text-zinc-400">Selected</span>}
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between rounded-lg bg-white/5 px-3 py-1.5">
        <span>
          Animated
          <span className="block text-[11px] text-zinc-500">{animatedNote(prefs)}</span>
        </span>
        <Switch on={prefs.animated} label="Animated" onChange={(animated) => onChange({ animated })} />
      </div>
    </div>
  );
}
