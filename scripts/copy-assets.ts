import { copyFile, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { clearBuildRecord, recordBuild } from "./stale-dist.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
clearBuildRecord(root);

const source = new URL("../src/ui/", import.meta.url);
const output = new URL("../dist/ui/", import.meta.url);

// The stylesheet keeps the dark tokens in one :root[data-theme="dark"] block.
// The same block is emitted again under prefers-color-scheme, so dark follows
// the system unless data-theme="light" overrides it.
function withSystemDarkTheme(css: string): string {
  const darkBlock = /^:root\[data-theme="dark"\] \{\n([^}]*)\}\n/m;
  const match = darkBlock.exec(css);
  if (!match?.[1]) throw new Error('styles.css must contain one top-level :root[data-theme="dark"] { ... } token block.');
  if (css.split('[data-theme="dark"]').length !== 2) {
    throw new Error('Only the token block may use [data-theme="dark"]; put dark-only values in it as tokens.');
  }
  const end = match.index + match[0].length;
  const body = match[1].replace(/^(?=.)/gm, "  ");
  const systemBlock = `\n@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n${body}  }\n}\n`;
  return css.slice(0, end) + systemBlock + css.slice(end);
}

// Everything here is served, so tsc's copies of the UI modules go.
await rm(output, { recursive: true, force: true });
await mkdir(new URL("fonts/", output), { recursive: true });

// One script, one stylesheet and the fonts (Fontsource variable woff2 files, bundled because the app runs behind a VPN).
// Their names carry a content hash, so they are cached as immutable and index.html only ever gets the files it was built with.
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ["src/ui/main.ts", "src/ui/styles.css"],
  outdir: "dist/ui",
  publicPath: "/ui",
  entryNames: "[name].[hash]",
  assetNames: "fonts/[name].[hash]",
  loader: { ".woff2": "file" },
  bundle: true,
  minify: true,
  format: "iife",
  write: false,
  plugins: [{
    name: "system-dark-theme",
    setup({ onLoad }) {
      onLoad({ filter: /styles\.css$/ }, async ({ path }) => ({ contents: withSystemDarkTheme(await readFile(path, "utf8")), loader: "css" }));
    },
  }],
});
let html = await readFile(new URL("index.html", source), "utf8");
for (const { path, contents } of outputFiles) {
  await writeFile(path, contents);
  const url = `/${relative(`${root}dist`, path)}`;
  if (url.startsWith("/ui/fonts/")) continue;
  const plain = `"${url.replace(/\.[^.]+(?=\.\w+$)/, "")}"`;
  if (!html.includes(plain)) throw new Error(`index.html does not contain ${plain}.`);
  html = html.replace(plain, `"${url}"`);
}
await writeFile(new URL("index.html", output), html);

for (const family of ["nunito", "figtree"]) {
  await copyFile(new URL(`../node_modules/@fontsource-variable/${family}/LICENSE`, import.meta.url), new URL(`fonts/${family}-OFL.txt`, output));
}
for (const file of ["manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png"]) {
  await copyFile(new URL(file, source), new URL(file, output));
}

await chmod(new URL("../dist/cli.js", import.meta.url), 0o755);
recordBuild(root);
