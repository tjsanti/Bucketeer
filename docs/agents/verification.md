# Verifying a change as a user

Use the change in a running test copy the way a user would, then put the proof in the PR. Done means: every behaviour the PR claims has a recording or screenshot that shows it, and every page the change could reach has been compared with `main`.

## 1. Start a test copy

From the branch's worktree, run `npm run demo` in the background and open the URL it prints. It runs that worktree's own build, unchanged, building first if `dist` is stale: verify the code that will ship, never a copy patched for testing. The copy is the fixed sample budget (`scripts/sample-budget.ts`) and its today is always 2026-10-15. Each copy picks its own free port, so copies of several branches run beside the real app at once. Rebuild and restart it after changing `src`; its data resets on every start. Options: `npm run demo -- --help`.

## 2. Use the change

Walk every path the issue and PR describe, at phone width (390) and desktop width (1280), and in dark mode wherever the look changed. Record each path.

- **Interactively**, with the preview browser: `preview_open` the URL, act with `preview_act`, record with `preview_recording_start` and `preview_recording_stop`, and save stills with `preview_snapshot` and `save: true`. The user can watch the tab while you work.
- **Scripted**, when the path needs what the preview browser can't do, such as a failing request: a Playwright script in the scratchpad. A context made with `recordVideo` saves a video, and `page.route` fails or delays chosen requests. Import `startDemo` from `scripts/demo-server.ts` to run the copy inside the script. A script outside the repo can't resolve `playwright-core` by name, so import it by its absolute path: `<worktree>/node_modules/playwright-core/index.mjs`.

## 3. Check on a real phone

When the change touches what an emulated phone can't show (touch gestures, the on-screen keyboard, layout only Safari draws, the notch and home-bar safe areas), walk its paths again in mobile Safari on the iOS Simulator. Done means each of those paths has a simulator recording.

1. **Open the phone.** `device_list`, then `device_open` the iPhone with its `hostId` and `deviceId`; the user watches it in the Device panel. It returns an `agent-device` command bound to that phone: run every launch, tap, keystroke, still and recording through it. Its first use builds a runner for a couple of minutes. If `device_list` reports `unable to find utility "simctl"`, the Mac's developer directory is the Command Line Tools: stop and ask the user to point it at Xcode (`sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`), then call `device_list` again.
2. **Open the test copy.** The simulator shares the Mac's network, so the URL from step 1 works as printed: `<agent-device> open com.apple.mobilesafari <url>`.
3. **Start recording** before the first tap: `<agent-device> record start <evidence>/<name>.mp4 --scope device`.
4. **Use the change.** `<agent-device> snapshot -i` lists the page's controls by their accessible names. Tap one with `press 'label="Electricity"' --settle`; its output shows what changed. A focused field raises the on-screen keyboard, and `type "25" --delay-ms 120` types into it. Look with `device_screenshot`; save a still with `<agent-device> screenshot <file>.png --pixel-density 3`. To make a request fail or come back malformed, which Safari can't route, run a small proxy in the scratchpad between Safari and the test copy and open the copy through it; the app stays unchanged.
5. **Stop recording**: `<agent-device> record stop`. Check what it caught with `<agent-device> record contact-sheet <name>.mp4 --out <sheet>.png`, a grid of the frames where the screen changed.

When you're done, `device_close` with `shutdown: true`.

## 4. Compare with main

Run `npm run screenshot` with the same options in this worktree and in a worktree of `origin/main`, for every route the change could reach, at both widths and both themes. The data and date are fixed, so any difference between a pair is the change. Look at every pair; a difference the PR doesn't claim is a regression.

## 5. Attach the evidence

Convert each recording to MP4, which GitHub plays inline. A simulator recording is MP4 already; convert it anyway, which shrinks it about sixfold:

```sh
ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p -movflags +faststart -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" out.mp4
```

Attach only the recordings and screenshots that prove the PR's main claims, in proportion to its size, and keep the rest locally. Write the PR body's Evidence section with local references, such as `![Phone, dark: the failed save's note](./evidence/phone-dark.png)` in a before/after table. Reference a video the same way on a line of its own, `![](./evidence/save-fails.mp4)`; it becomes a bare attachment URL, which GitHub shows as a player. Then upload and rewrite them in one command:

```sh
gh pr edit <number> --body-file body.md --attach ./evidence/phone-dark.png --attach ./evidence/save-fails.mp4
```

`gh` resolves paths against the body file's directory, swaps each reference for its uploaded `github.com/user-attachments` URL, and appends any attachment the body doesn't reference. Read the posted body back with `gh pr view` to check every reference was rewritten. Show the same screenshots and recordings in the thread too, embedded by their absolute paths.
