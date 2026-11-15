// Settings > Appearance, kept in this browser (localStorage), not with the admin account: each browser chooses for
// itself whether its pages follow the sun or the device's own light/dark setting. `storage` defaults to localStorage
// (tests pass a stand-in); it is looked up inside try because merely reading localStorage throws when site data is
// blocked.
import { validPlace } from "./sun.js";

export const APPEARANCE_KEY = "iris.appearance";
export const NEUTRAL = Object.freeze({ sun_dark: false, latitude: null, longitude: null });

/** Checks and normalises an appearance: a valid place or none, and sun_dark only with a place. Null when invalid. */
export function cleanAppearance(a) {
  if (!a || typeof a !== "object" || typeof a.sun_dark !== "boolean") return null;
  const none = a.latitude === null && a.longitude === null;
  if (!none && !validPlace(a.latitude, a.longitude)) return null;
  if (a.sun_dark && none) return null;
  return { sun_dark: a.sun_dark, latitude: none ? null : a.latitude, longitude: none ? null : a.longitude };
}

/** This browser's appearance; NEUTRAL (follow the device) when nothing valid is stored or storage is blocked. */
export function loadAppearance(storage) {
  try {
    return cleanAppearance(JSON.parse((storage ?? globalThis.localStorage).getItem(APPEARANCE_KEY) || "null")) ?? { ...NEUTRAL };
  } catch {
    return { ...NEUTRAL };
  }
}

/** Stores an appearance for this browser and returns it. Throws on an invalid one or when storage is blocked. */
export function saveAppearance(a, storage) {
  const clean = cleanAppearance(a);
  if (!clean) throw new Error("Enter a latitude from -90 to 90 and a longitude from -180 to 180.");
  try {
    (storage ?? globalThis.localStorage).setItem(APPEARANCE_KEY, JSON.stringify(clean));
  } catch {
    throw new Error("This browser does not let Iris store settings (private window or blocked site data).");
  }
  return clean;
}
