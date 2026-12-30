/**
 * The personas a tester can play (personas.json), and the checks that refuse a bad one with
 * what to fix, before a browser starts.
 */
import { deviceEngine } from "./compile";
import { isBrowser, type Browser } from "./trace";

export interface Persona {
  id: string;
  profile: string;
  goal: string;
  locale?: string;
  device: string;
  /** The engine to run instead of the device's own (each Playwright device opens in one engine). */
  browser?: Browser;
  theme?: "light" | "dark";
  reduce_motion?: boolean;
  increase_contrast?: boolean;
}

/** What the checks read in Playwright's device list. */
export type Devices = Record<string, { defaultBrowserType: string; isMobile: boolean }>;

const FIELDS = ["id", "profile", "goal", "device", "browser", "locale", "theme", "reduce_motion", "increase_contrast"];

/** The engine a persona's browser runs: its `browser`, or the one Playwright opens its device in. */
export function engineOf(persona: { device: string; browser?: Browser }): Browser {
  return persona.browser ?? deviceEngine(persona.device);
}

function isLocale(value: unknown): boolean {
  try {
    return typeof value === "string" && Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false; // not a language tag
  }
}

/**
 * What is wrong with a persona, each in words that say what to change; empty when nothing is.
 * `devices` is Playwright's device list. Without it (before "enigma testers setup") devices are not looked up.
 */
export function personaProblems(value: unknown, devices?: Devices): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return ["a persona is an object with an id, a profile, a goal and a device"];
  const p = value as Record<string, unknown>;
  const problems = Object.keys(p)
    .filter((key) => !FIELDS.includes(key))
    .map((key) => `unknown field "${key}" (the fields are ${FIELDS.join(", ")})`);
  if (typeof p.id !== "string" || !/^[a-z0-9-]+$/.test(p.id)) problems.push("needs an id of lowercase letters, digits and dashes");
  for (const key of ["profile", "goal", "device"]) if (typeof p[key] !== "string" || !p[key]) problems.push(`needs a ${key}, as a text`);
  if (p.browser !== undefined && !isBrowser(p.browser)) problems.push('browser is "chromium", "webkit" or "firefox"');
  if (p.locale !== undefined && !isLocale(p.locale)) problems.push('locale is a language tag, such as "en-GB"');
  if (p.theme !== undefined && p.theme !== "light" && p.theme !== "dark") problems.push('theme is "light" or "dark"');
  for (const key of ["reduce_motion", "increase_contrast"]) if (p[key] !== undefined && typeof p[key] !== "boolean") problems.push(`${key} is true or false`);
  if (typeof p.device === "string" && p.device) {
    if (devices && !devices[p.device]) problems.push(`unknown device "${p.device}": use a Playwright device name, such as "iPhone 15" or "Desktop Chrome"`);
    // Playwright's only devices that are not phones or tablets are the "Desktop ..." ones
    const mobile = devices?.[p.device]?.isMobile ?? !p.device.startsWith("Desktop ");
    if (p.browser === "firefox" && mobile) {
      problems.push(`browser "firefox" needs a desktop device: Playwright does not support phone emulation in Firefox (use "Desktop Firefox", or another browser for ${p.device})`);
    }
  }
  return problems;
}

/** One line that names the persona and says what to fix, or undefined when it is fine. */
export function personaError(value: unknown, devices?: Devices): string | undefined {
  const problems = personaProblems(value, devices);
  if (!problems.length) return undefined;
  const id = (value as { id?: unknown } | null)?.id;
  return `persona ${typeof id === "string" && id ? `"${id}"` : "with no id"}: ${problems.join("; ")}`;
}
