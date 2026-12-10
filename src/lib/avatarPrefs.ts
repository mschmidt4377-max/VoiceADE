import { useCallback, useState } from "react";
import { ACTIVE, STATIONARY, type Variant } from "./faceVariants.ts";

/** One avatar for now. To add more, extend this type and put a choice back in `AvatarSettings`. */
export type AvatarId = "portrait";

export const AVATAR_IDS: readonly AvatarId[] = ["portrait"];

export type AvatarPrefs = {
  avatar: AvatarId;
  /** Off shows the original static face (eyes, mouth and dust only). On plays the animated one. */
  animated: boolean;
};

export const DEFAULT_AVATAR_PREFS: AvatarPrefs = { avatar: "portrait", animated: true };

const KEY = "t3-voice-sidecar.avatar";

function loadPrefs(): AvatarPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<AvatarPrefs> | null;
    return {
      avatar: AVATAR_IDS.find((id) => id === saved?.avatar) ?? DEFAULT_AVATAR_PREFS.avatar,
      animated: typeof saved?.animated === "boolean" ? saved.animated : DEFAULT_AVATAR_PREFS.animated,
    };
  } catch {
    return DEFAULT_AVATAR_PREFS;
  }
}

export function useAvatarPrefs(): [AvatarPrefs, (patch: Partial<AvatarPrefs>) => void] {
  const [prefs, setPrefs] = useState(loadPrefs);
  const update = useCallback((patch: Partial<AvatarPrefs>) => {
    setPrefs((current) => {
      const next = { ...current, ...patch };
      localStorage.setItem(KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  return [prefs, update];
}

export function animationFor(prefs: AvatarPrefs): Variant {
  return prefs.animated ? ACTIVE : STATIONARY;
}

/** Short text for the settings row: the avatar and how it moves. */
export function avatarLabel(prefs: AvatarPrefs): string {
  return `Portrait · ${prefs.animated ? "Animated" : "Static"}`;
}
