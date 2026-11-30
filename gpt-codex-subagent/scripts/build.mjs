import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "server.ts")],
  outfile: path.join(distDir, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  banner: {
    js: 'import { createRequire as __bundleCreateRequire } from "node:module"; const require = __bundleCreateRequire(import.meta.url);',
  },
  sourcemap: false,
});

// 2. Bundle the MCP App UI script into a single IIFE string and inline CSS + JS into dist/panel.html
const uiBundle = await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "ui", "panel.ts")],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  target: "es2022",
  minify: true,
});

const jsCode = uiBundle.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const cssCode = fs.readFileSync(path.join(rootDir, "src", "ui", "panel.css"), "utf8");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GPT 子代理模型面板</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

fs.writeFileSync(path.join(distDir, "panel.html"), html, "utf8");

console.log(
  `Built dist/server.mjs and dist/panel.html (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KB)`,
);
