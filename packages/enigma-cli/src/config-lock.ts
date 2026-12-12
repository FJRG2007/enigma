/**
 * PIN lock for .enigma.json settings.
 *
 * Why: an agent runs `enigma config` (or edits .enigma.json) on its own - most often to raise
 * its own subagent budget - and nothing told the user. A locked setting is pinned to the value
 * it had when it was locked: reads take the pinned value whatever the config files say (global,
 * repo-local or a project's), and a write that would change it is refused unless this process
 * was unlocked with the PIN. The agent's shell has no terminal, so it cannot be prompted for
 * the PIN, and it never learns it.
 *
 * Limits, stated: the lock file lives in the user's home like everything else enigma keeps, so
 * a process running as the user can delete it. The lock stops an agent changing a setting as a
 * side effect of its work and makes the refusal explicit; it is not a privilege boundary.
 *
 * File: ~/.enigma/config-lock.json - { version, salt, hash, values: { <field>: <pinned value> } }.
 * The PIN is stored as a scrypt hash with a random salt, compared in constant time.
 */

import { join } from "node:path";
import { enigmaHome, isDir, readJson } from "./util";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const LOCK_FILE = "config-lock.json";
const SALT_BYTES = 16;
const HASH_BYTES = 32;
export const MIN_PIN_LENGTH = 4;
/** Bounds the scrypt input; a longer value is refused, never hashed. */
export const MAX_PIN_LENGTH = 256;

interface LockFile {
    version: 1;
    salt: string;
    hash: string;
    values: Record<string, unknown>;
}

/** Set once this process verified the PIN; writes to locked fields are then allowed. */
let unlocked = false;

/** Path of the lock file, in enigma's state dir beside the dashboard token and the projects list. */
export function lockFilePath(): string {
    return join(enigmaHome(), ".enigma", LOCK_FILE);
}

/** The lock file, or null when none exists or it is not one of ours. */
function readLock(): LockFile | null {
    const raw = readJson<Partial<LockFile>>(lockFilePath());
    if (!raw || typeof raw.salt !== "string" || typeof raw.hash !== "string") return null;
    const values = raw.values && typeof raw.values === "object" && !Array.isArray(raw.values) ? raw.values : {};
    return { version: 1, salt: raw.salt, hash: raw.hash, values };
}

function writeLock(lock: LockFile): void {
    const dir = join(lockFilePath(), "..");
    if (!isDir(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(lockFilePath(), `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
}

function hashPin(pin: string, salt: string): Buffer {
    return scryptSync(pin, Buffer.from(salt, "hex"), HASH_BYTES);
}

/** Whether a PIN has been set (a lock file exists). */
export function hasPin(): boolean {
    return readLock() !== null;
}

/** The pinned values, keyed by .enigma.json field. Empty when nothing is locked. */
export function lockedValues(): Record<string, unknown> {
    return readLock()?.values ?? {};
}

/** Whether `field` is locked. */
export function isFieldLocked(field: string): boolean {
    return Object.hasOwn(lockedValues(), field);
}

/** Whether this process was unlocked with the PIN. */
export function isUnlocked(): boolean {
    return unlocked;
}

/**
 * Check `pin` against the stored hash and, when it matches, unlock this process.
 * Returns false on a wrong PIN or when no PIN is set.
 */
export function unlockWithPin(pin: string): boolean {
    const lock = readLock();
    if (!lock || pin.length > MAX_PIN_LENGTH) return (unlocked = false);
    const expected = Buffer.from(lock.hash, "hex");
    const actual = hashPin(pin, lock.salt);
    unlocked = expected.length === actual.length && timingSafeEqual(expected, actual);
    return unlocked;
}

/** Create the lock file with a new PIN and no locked fields. Refuses to replace an existing PIN. */
export function createPin(pin: string): void {
    if (hasPin()) throw new Error("a PIN is already set");
    if (pin.length < MIN_PIN_LENGTH || pin.length > MAX_PIN_LENGTH) throw new Error(`the PIN needs ${MIN_PIN_LENGTH}-${MAX_PIN_LENGTH} characters`);
    const salt = randomBytes(SALT_BYTES).toString("hex");
    writeLock({ version: 1, salt, hash: hashPin(pin, salt).toString("hex"), values: {} });
    unlocked = true;
}

function requireUnlocked(): LockFile {
    const lock = readLock();
    if (!lock) throw new Error("no PIN is set");
    if (!unlocked) throw new Error("the PIN was not entered");
    return lock;
}

/** Pin each field to the given value (its current effective value). Needs an unlocked process. */
export function lockFields(values: Record<string, unknown>): void {
    const lock = requireUnlocked();
    writeLock({ ...lock, values: { ...lock.values, ...values } });
}

/** Release the given fields. Needs an unlocked process. */
export function unlockFields(fields: readonly string[]): void {
    const lock = requireUnlocked();
    const values = { ...lock.values };
    for (const field of fields) delete values[field];
    writeLock({ ...lock, values });
}

/** Remove the PIN and every lock. Needs an unlocked process. */
export function removeLock(): void {
    requireUnlocked();
    rmSync(lockFilePath(), { force: true });
}

/** Raised when a write would change a locked field without the PIN. */
export class ConfigLockedError extends Error {
    constructor(readonly fields: string[], detail?: string) {
        super(`locked with a PIN (${fields.join(", ")}). ${detail ?? `Only the user can change it: \`enigma config <key> <value>\` in an interactive terminal asks for the PIN. Do not edit or remove ${LOCK_FILE} to get around it`}`);
        this.name = "ConfigLockedError";
    }
}

/**
 * Gate a write of `next` over `current` into a .enigma.json file. A locked field that changes is
 * refused unless the process is unlocked and the file is the global one - then the pinned value
 * follows the write. Dropping a locked field from a non-global file is allowed: that file's value
 * is ignored anyway. Dropping it from the global file is refused even when unlocked, since the
 * pin would silently go with it; `enigma config unlock` releases a field. Throws ConfigLockedError.
 */
export function checkConfigWrite(current: Record<string, unknown>, next: Record<string, unknown>, isGlobal: boolean): void {
    const lock = readLock();
    if (!lock) return;
    const changed = Object.keys(lock.values).filter((field) => JSON.stringify(current[field]) !== JSON.stringify(next[field]));
    if (!changed.length) return;
    const allowed = (field: string): boolean => isGlobal ? unlocked && next[field] !== undefined : next[field] === undefined;
    const refused = changed.filter((field) => !allowed(field));
    if (refused.length) throw new ConfigLockedError(refused, unlocked ? "A locked setting has one value everywhere: change it in the global scope (-g), or release it first with `enigma config unlock`" : undefined);
    if (!isGlobal) return;
    const values = { ...lock.values };
    for (const field of changed) values[field] = next[field];
    writeLock({ ...lock, values });
}
