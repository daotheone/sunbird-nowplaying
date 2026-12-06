// Bundles src/index.ts into dist/now-playing.js, one IIFE opened by the `// @` lines
// Sunbird reads from manifest.ts. The daemon embeds this file, so it is committed.
import { build } from "esbuild";

const { default: manifest } = await import("./manifest.ts");
const banner = [
  `// @description ${manifest.description}`,
  `// @version ${manifest.version}`,
  `// @author ${manifest.author}`,
  manifest.platform !== undefined && `// @platform ${[manifest.platform].flat().join(",")}`,
  manifest.minSunbird && `// @min-sunbird ${manifest.minSunbird}`,
  manifest.permissions?.length > 0 && `// @permissions ${manifest.permissions.join(" ")}`,
]
  .filter(Boolean)
  .join("\n");

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "iife",
  target: "es2023",
  logLevel: "warning",
  banner: { js: banner },
  outfile: "dist/now-playing.js",
});
console.log("built dist/now-playing.js");
