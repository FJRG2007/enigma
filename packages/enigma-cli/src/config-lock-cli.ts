/**
 * `enigma config lock|unlock` and the PIN prompt that guards a write to a locked setting.
 * The lock itself (storage, hashing, write gate) lives in config-lock.ts; this is the
 * terminal surface over it. Every PIN is read from the terminal with a masked prompt, never
 * from an argument or an environment variable, so it does not end up in a shell history,
 * a transcript, or within reach of an agent's non-interactive shell.
 */

import * as p from "@clack/prompts";
import * as lock from "./config-lock";
import { VALUE_CONFIG_KEYS } from "./settings";
import { ALL_SETTINGS, valueLabel, type Setting } from "./settings-registry";
import { configFieldOf, readGlobalConfig, setEnigmaValue, type EnigmaConfigKey } from "./config";

/** Wait after a wrong PIN, so a scripted terminal cannot try PINs quickly. */
const WRONG_PIN_DELAY_MS = 2000;

/**
 * The .enigma.json field a kebab-case `enigma config` key stores, or null when it cannot be locked:
 * only keys `enigma config` lists, never an internal map such as tool paths or pack accounts.
 */
function lockFieldOf(key: string): EnigmaConfigKey | null {
    const listed = ALL_SETTINGS.some((s) => s.key === key) || VALUE_CONFIG_KEYS.includes(key);
    return listed ? configFieldOf(key) : null;
}

/** Whether `key` names a setting that is locked right now. */
export function isKeyLocked(key: string): boolean {
    const field = lockFieldOf(key);
    return field !== null && lock.isFieldLocked(field);
}

/** The `enigma config` key of a field (camel to kebab, the inverse of configFieldOf). */
function keyOfField(field: string): string {
    return field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** A setting's current value as `enigma config <key>` shows it; a secret shows only whether it is set. */
function shownValue(key: string, field: EnigmaConfigKey): string {
    const setting: Setting | undefined = ALL_SETTINGS.find((s) => s.key === key);
    if (setting?.secret) return setting.readValue?.("global") ? "(set)" : "(not set)";
    if (setting?.readValue) return setting.readValue("global") || setting.unsetLabel || "(default)";
    if (setting?.readChoice) return setting.readChoice("global");
    if (setting) return valueLabel(setting.read("global"));
    return JSON.stringify(readGlobalConfig()[field]);
}

/**
 * Ask for the PIN and unlock this process. Returns false on cancel or a wrong PIN (after a
 * delay). Callers check `interactive` first: without a terminal there is nobody to ask.
 */
export async function promptPin(reason: string): Promise<boolean> {
    if (lock.isUnlocked()) return true;
    const pin = await p.password({ message: `PIN to ${reason}`, mask: "*" });
    if (p.isCancel(pin)) return false;
    if (lock.unlockWithPin(pin)) return true;
    await new Promise((resolve) => setTimeout(resolve, WRONG_PIN_DELAY_MS));
    console.error("Wrong PIN. Nothing was changed.");
    return false;
}

/** Ask for a new PIN twice. Returns it, or null on cancel or a mismatch. */
async function promptNewPin(): Promise<string | null> {
    const first = await p.password({
        message: `New PIN (${lock.MIN_PIN_LENGTH}-${lock.MAX_PIN_LENGTH} characters; it will be asked for every change to a locked setting)`,
        mask: "*",
        validate: (v) => {
            const length = (v ?? "").length;
            return length < lock.MIN_PIN_LENGTH || length > lock.MAX_PIN_LENGTH ? `${lock.MIN_PIN_LENGTH}-${lock.MAX_PIN_LENGTH} characters.` : undefined;
        },
    });
    if (p.isCancel(first)) return null;
    const second = await p.password({ message: "Repeat the PIN", mask: "*" });
    if (p.isCancel(second)) return null;
    if (first !== second) { console.error("The PINs do not match. Nothing was changed."); return null; }
    return first;
}

/**
 * Write each locked field's pinned value into the global file before its lock goes. The file may
 * hold something else (an edit made while the lock hid it), which would otherwise take effect the
 * moment the pin is released. Needs an unlocked process.
 */
function keepPinnedValues(fields: readonly EnigmaConfigKey[]): void {
    const pinned = lock.lockedValues();
    for (const field of fields) if (Object.hasOwn(pinned, field)) setEnigmaValue(field, pinned[field] as never, "global");
}

/** Print what is locked. */
function printLockStatus(): void {
    const values = lock.lockedValues();
    const fields = Object.keys(values);
    if (!fields.length) {
        console.log(lock.hasPin() ? "A PIN is set; nothing is locked." : "Nothing is locked.");
        console.log("Lock a setting with: enigma config lock <key> [<key>...]");
        return;
    }
    console.log("Locked with a PIN:");
    for (const field of fields) {
        const key = keyOfField(field);
        console.log(`  ${key}: ${shownValue(key, field as EnigmaConfigKey)}`);
    }
    console.log("Change one with `enigma config <key> <value>` (asks for the PIN), release it with `enigma config unlock <key>`, or everything with `enigma config unlock all`.");
}

/**
 * `enigma config lock [<key>...]` and `enigma config unlock <key>...|all`. With no key,
 * `lock` prints what is locked. Locking needs a terminal; the first lock sets the PIN.
 * Returns a process exit code.
 */
export async function runLockCli(command: "lock" | "unlock", keys: string[], interactive: boolean): Promise<number> {
    if (command === "lock" && !keys.length) { printLockStatus(); return 0; }
    if (command === "unlock" && !keys.length) { console.error("Usage: enigma config unlock <key> [<key>...] | all"); return 1; }
    if (!interactive) {
        console.error(`enigma config ${command} asks for a PIN, so it runs only in an interactive terminal.`);
        return 1;
    }

    if (command === "unlock" && keys.length === 1 && keys[0] === "all") {
        if (!lock.hasPin()) { console.log("Nothing is locked."); return 0; }
        if (!(await promptPin("remove every lock"))) return 1;
        keepPinnedValues(Object.keys(lock.lockedValues()) as EnigmaConfigKey[]);
        lock.removeLock();
        console.log("Removed every lock and the PIN.");
        return 0;
    }

    const fields = new Map<string, EnigmaConfigKey>();
    const unknown: string[] = [];
    for (const key of keys) {
        const field = lockFieldOf(key);
        if (field) fields.set(key, field); else unknown.push(key);
    }
    if (unknown.length) {
        console.error(`Cannot ${command} ${unknown.join(", ")}: not a setting stored in .enigma.json. See \`enigma config\` for the keys.`);
        return 1;
    }

    if (command === "unlock") {
        const notLocked = [...fields].filter(([, f]) => !lock.isFieldLocked(f)).map(([k]) => k);
        if (notLocked.length === fields.size) { console.log(`Not locked: ${notLocked.join(", ")}.`); return 0; }
        if (!(await promptPin(`unlock ${keys.join(", ")}`))) return 1;
        keepPinnedValues([...fields.values()]);
        lock.unlockFields([...fields.values()]);
        console.log(`Unlocked ${[...fields.keys()].filter((k) => !notLocked.includes(k)).join(", ")}.`);
        return 0;
    }

    if (lock.hasPin()) {
        if (!(await promptPin(`lock ${keys.join(", ")}`))) return 1;
    } else {
        const pin = await promptNewPin();
        if (!pin) return 1;
        lock.createPin(pin);
    }
    const config = readGlobalConfig();
    lock.lockFields(Object.fromEntries([...fields.values()].map((f) => [f, config[f]])));
    for (const [key, field] of fields) console.log(`Locked ${key} = ${shownValue(key, field)}.`);
    console.log("Agents can no longer change these; `enigma config <key> <value>` in your terminal asks for the PIN.");
    return 0;
}
