# Verifying a change as a user

Use the change in a running test copy the way a user would, then put the proof in the PR. Done means: every behaviour the PR claims has a recording or screenshot that shows it, and every page the change could reach has been compared with `main`.

## 1. Start a test copy

From the branch's worktree, run `npm run demo` in the background and open the URL it prints. It runs that worktree's own build, unchanged, building first if `dist` is stale: verify the code that will ship, never a copy patched for testing. The copy is the fixed sample budget (`scripts/sample-budget.ts`) and its today is always 2026-10-15. Each copy picks its own free port, so copies of several branches run beside the real app at once. Rebuild and restart it after changing `src`; its data resets on every start. Options: `npm run demo -- --help`.

## 2. Use the change

Walk every path the issue and PR describe, at phone width (390) and desktop width (1280), and in dark mode wherever the look changed. Record each path.

- **Interactively**, with the preview browser: `preview_open` the URL, act with `preview_act`, record with `preview_recording_start` and `preview_recording_stop`, and save stills with `preview_snapshot` and `save: true`. The user can watch the tab while you work.
- **Scripted**, when the path needs what the preview browser can't do, such as a failing request: a Playwright script in the scratchpad. A context made with `recordVideo` saves a video, and `page.route` fails or delays chosen requests. Import `startDemo` from `scripts/demo-server.ts` to run the copy inside the script. A script outside the repo can't resolve `playwright-core` by name, so import it by its absolute path: `<worktree>/node_modules/playwright-core/index.mjs`.

## 3. Compare with main

Run `npm run screenshot` with the same options in this worktree and in a worktree of `origin/main`, for every route the change could reach, at both widths and both themes. The data and date are fixed, so any difference between a pair is the change. Look at every pair; a difference the PR doesn't claim is a regression.

## 4. Attach the evidence

Convert each recording to MP4, which GitHub plays inline:

```sh
ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p -movflags +faststart -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" out.mp4
```

Write the PR body's Evidence section with local references, such as `![Phone, dark: the failed save's note](./evidence/phone-dark.png)` in a before/after table. Reference a video the same way on a line of its own, `![](./evidence/save-fails.mp4)`; it becomes a bare attachment URL, which GitHub shows as a player. Then upload and rewrite them in one command:

```sh
gh pr edit <number> --body-file body.md --attach ./evidence/phone-dark.png --attach ./evidence/save-fails.mp4
```

`gh` resolves paths against the body file's directory, swaps each reference for its uploaded `github.com/user-attachments` URL, and appends any attachment the body doesn't reference. Read the posted body back with `gh pr view` to check every reference was rewritten. Show the same screenshots and recordings in the thread too, embedded by their absolute paths.
