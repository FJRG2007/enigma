/**
 * Shell command splitting shared by the command guards (browser, push, worktree): heredoc bodies
 * dropped, segments split at unquoted separators, words with quotes removed, program names.
 */

/**
 * The command without heredoc and here-string bodies: they are data written to a file or a
 * pipe (a script, a doc saying "open http://localhost:3000"), never a command that runs.
 */
export function withoutHeredocs(command: string): string {
    return command
        .replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1[ \t]*(?=\n|$)/g, "")
        .replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "''");
}

/** The command split at unquoted `;`, `|`, `||`, `&&` and line breaks, heredoc bodies left out. */
export function commandSegments(raw: string): string[] {
    const command = withoutHeredocs(raw);
    const out: string[] = [];
    let current = "";
    for (let i = 0; i < command.length; i++) {
        const c = command[i]!;
        if (c === "'" || c === "\"") {
            const close = command.indexOf(c, i + 1);
            const end = close === -1 ? command.length : close + 1;
            current += command.slice(i, end);
            i = end - 1;
        } else if (c === ";" || c === "|" || c === "\n" || c === "\r" || (c === "&" && command[i + 1] === "&")) {
            if (current.trim()) out.push(current.trim());
            current = "";
            if (command[i + 1] === c) i++;
        } else {
            current += c;
        }
    }
    if (current.trim()) out.push(current.trim());
    return out;
}

/** The words of one segment, quotes removed. */
export function words(segment: string): string[] {
    return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
}

/** A path or command word reduced to its program name: `C:\...\chrome.exe` -> `chrome`. */
export function programName(word: string): string {
    return (word.split(/[\\/]/).pop() ?? word).replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
}
