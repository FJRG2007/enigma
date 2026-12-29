# A headless Chrome captures the user's real mouse

**Symptom.** On 2026-12-29 the user's cursor kept jumping towards the top left of the screen and then could not leave an invisible rectangle. Pressing the Windows key freed it. No window explained it: another agent session was testing a first-person browser game with Puppeteer in a headless Chrome.

## Cause

Full Chrome under `--headless=new` runs the normal browser with real windows that are never shown. When the page calls `requestPointerLock`, Chrome confines the physical cursor to that hidden window with `ClipCursor` and moves it to the centre, exactly as it does for a visible game. The app in the foreground looks guilty and is not.

Measured on Windows 11 with Chromium 1248, a page that takes pointer lock on click, and a poll of `GetClipCursor` every millisecond:

| Browser | Page gets the lock | Real cursor |
| --- | --- | --- |
| `chrome.exe --headless=new`, page focused | yes | moved to 656,436 and confined to 1248x556 in 12 to 120 ms |
| `chrome.exe --headless=new`, page not focused | no (`pointerlockerror`) | untouched |
| `chrome-headless-shell.exe` | yes | untouched |

Once released with `ClipCursor(NULL)`, Chrome does not take the cursor again: none in 1.5 s, and none over 20 simulated mouse moves. The page still holds its lock, so its test carries on.

Playwright's `headless: true` uses the headless shell by default. Puppeteer's `headless: true` starts full Chrome, and so does any script that passes the path of `chrome.exe`.

## Fix

`packages/enigma-cli/src/browser-jail.ts` already watches every browser an agent session starts, every 15 ms. While the session has a headless one, the same tick reads the clip rectangle. If it lies inside a hidden Chromium window owned by one of those browsers, enigma releases the cursor and puts it back where it was. The first release per browser is written to `~/.enigma/browser-jail.log` as `cursor-released`.

A clip set by a game the user is playing is left alone, because it does not lie inside a hidden window of the session's browser.

Verified with a real Chrome under the watcher, 8 runs: the cursor was never held longer than 32 ms and the page kept its lock every time. In 7 of the 8 the log shows enigma released it. In the other it was free again after 18 ms with no log line; the user was moving the mouse and may have changed the active window, which also clears the clip, but this was not confirmed.

The decision (`clipsToWindow`) is covered in `packages/enigma-cli/tests/browser-jail.test.ts`. The run against a real Chrome is manual, because it takes the developer's mouse.

The testing-policy skill also tells agents to use the headless shell for these pages, which avoids the capture instead of undoing it.

## What this does not cover

- A session that was not started through enigma's launcher has no watcher. Only the skill rule applies there.
- Sessions already open when enigma is updated keep the old watcher until they are restarted.
- The cursor can still jump for up to about 30 ms when a page takes the lock.
- A windowed game of the user's that sits entirely inside the hidden window's rectangle, while an agent runs a headless Chrome, would have its cursor released.
- Only Windows and Chromium browsers were measured. Linux, macOS and Firefox were not.
