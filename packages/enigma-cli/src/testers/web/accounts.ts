/**
 * Test accounts, for a site with a sign-in. enigma-testers/accounts.json names each account,
 * its fields, and the environment variable that holds each field:
 *
 *   { "shopper": { "email": { "env": "SHOP_EMAIL" }, "password": { "env": "SHOP_PASSWORD" } } }
 *
 * It holds names, never values: it can be shared and reviewed like code, and enigma testers refuses a value
 * in it. `enigma testers fill N --account shopper.password` types the value of $SHOP_PASSWORD, and the trace
 * and the test keep the name only, as with --secret.
 *
 * A one-time code is a field whose variable holds a command that prints the code, such as the
 * latest one in a test mailbox: { "env": "SHOP_CODE_COMMAND", "command": true }. enigma testers runs it when
 * the tester types the field, and the compiled test runs it again at replay: no code is stored.
 */
import { existsSync, readFileSync } from "node:fs";

export interface Field {
  /** The environment variable that holds the field's value, or with `command`, a command that prints it. */
  env: string;
  command?: boolean;
}

export const CODE_EXAMPLE = '{ "env": "SHOP_CODE_COMMAND", "command": true }';

export type Accounts = Record<string, Record<string, Field>>;

export const ACCOUNTS_EXAMPLE = '{ "shopper": { "email": { "env": "SHOP_EMAIL" }, "password": { "env": "SHOP_PASSWORD" } } }';
const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
// In capitals: a value written here by mistake (most have lowercase letters) is refused, not quoted back
const VARIABLE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * What is wrong in an accounts file, each in words that say what to change. A value is never
 * quoted back: it may be a secret written there by mistake.
 */
export function accountsProblems(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [`it is an object of accounts, such as ${ACCOUNTS_EXAMPLE}`];
  const problems: string[] = [];
  for (const [account, fields] of Object.entries(value)) {
    if (!NAME.test(account)) problems.push(`account "${account}": a name is lowercase letters, digits, dashes and underscores`);
    if (fields === null || typeof fields !== "object" || Array.isArray(fields) || !Object.keys(fields).length) {
      problems.push(`account "${account}" is an object of fields, such as { "password": { "env": "SHOP_PASSWORD" } }`);
      continue;
    }
    for (const [field, spec] of Object.entries(fields as Record<string, unknown>)) {
      const where = `${account}.${field}`;
      if (!NAME.test(field)) problems.push(`field "${where}": a name is lowercase letters, digits, dashes and underscores`);
      if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
        problems.push(`${where} is not { "env": "NAME" }: the file holds the names of environment variables, never values`);
        continue;
      }
      for (const key of Object.keys(spec)) {
        if (key !== "env" && key !== "command") problems.push(`${where}: unknown key "${key}" (a field is { "env": "NAME" }, or ${CODE_EXAMPLE})`);
      }
      const { env, command } = spec as Record<string, unknown>;
      if (typeof env !== "string" || !VARIABLE.test(env)) problems.push(`${where}: "env" is the name of an environment variable, in capitals, such as SHOP_PASSWORD`);
      if (command !== undefined && typeof command !== "boolean") problems.push(`${where}: "command" is true or false`);
    }
  }
  return problems;
}

/** The accounts of a file, undefined when there is no file. Throws with what to fix. */
export function readAccounts(file: string): Accounts | undefined {
  if (!existsSync(file)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    // Not JSON.parse's message: it quotes a piece of the file, which may hold a value by mistake
    const where = /line \d+ column \d+/.exec((e as Error).message)?.[0];
    throw new Error(`${file} is not valid JSON${where ? ` (${where})` : ""}: fix it in an editor`);
  }
  const problems = accountsProblems(value);
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  return value as Accounts;
}

/** The variables that hold the accounts' values, which a page may show: not those that hold a command. */
export function accountVariables(accounts: Accounts | undefined): string[] {
  return Object.values(accounts ?? {}).flatMap((fields) => Object.values(fields).flatMap((f) => (f.command ? [] : [f.env])));
}

/** The field that "shopper.password" names. Throws with what to type instead. */
export function accountField(accounts: Accounts | undefined, ref: string, file: string): { account: string; field: string; env: string; command?: true } {
  if (!accounts) throw new Error(`No test accounts: ${file} does not exist ("enigma testers accounts" says how to write it)`);
  const [account = "", field = ""] = ref.split(".", 2);
  const fields = accounts[account];
  if (!fields) throw new Error(`No account "${account}" in ${file}. The accounts: ${Object.keys(accounts).join(", ")}`);
  const spec = fields[field];
  if (!spec) throw new Error(`--account takes an account and one of its fields: ${Object.keys(fields).map((f) => `${account}.${f}`).join(", ")}`);
  return { account, field, env: spec.env, ...(spec.command ? { command: true as const } : {}) };
}
