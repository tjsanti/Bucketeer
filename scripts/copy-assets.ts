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

// The page arrives whole: its scripts and styles are bundled into index.html. Fonts are bundled too (the app runs
// behind a VPN), as Fontsource variable woff2 files with content-hashed names, so the server can cache them as immutable.
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ["src/ui/app.ts", "src/ui/theme.ts", "src/ui/styles.css"],
  outdir: "dist/ui",
  publicPath: "/ui",
  assetNames: "fonts/[name].[hash]",
  loader: { ".woff2": "file" },
  bundle: true,
  minify: true,
  format: "esm",
  write: false,
  plugins: [{
    name: "system-dark-theme",
    setup({ onLoad }) {
      onLoad({ filter: /styles\.css$/ }, async ({ path }) => ({ contents: withSystemDarkTheme(await readFile(path, "utf8")), loader: "css" }));
    },
  }],
});
let html = await readFile(new URL("index.html", source), "utf8");
function replace(plain: string, built: string): void {
  if (!html.includes(plain)) throw new Error(`index.html does not contain ${plain}.`);
  html = html.replace(plain, () => built);
}
for (const { path, contents, text } of outputFiles) {
  const url = `/${relative(`${root}dist`, path)}`;
  if (url.endsWith(".css")) replace(`<link rel="stylesheet" href="${url}">`, `<style>${text}</style>`);
  else if (url.endsWith(".js")) replace(` src="${url}">`, `>${text}`);
  else await writeFile(path, contents);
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
