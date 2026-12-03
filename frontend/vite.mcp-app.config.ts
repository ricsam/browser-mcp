import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

/**
 * Builds the MCP App (`ui://browser-mcp/live-view`) as one self-contained HTML
 * document: dist/web/mcp-app/live-view.html with inline JS and CSS. MCP hosts
 * load it from `resources/read` into a sandboxed iframe, so it may not fetch
 * any other file. Runs after the dashboard build (which empties dist/web).
 */
function inlineSingleFile(): Plugin {
  return {
    name: "browser-mcp-inline-single-file",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const html of Object.values(bundle)) {
        if (html.type !== "asset" || !html.fileName.endsWith(".html")) continue;
        let source = String(html.source);
        for (const [fileName, output] of Object.entries(bundle)) {
          const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (output.type === "chunk") {
            // Keep "</script" out of the inline script body.
            const code = output.code.replace(/<\/script/gi, "<\\/script");
            const tag = new RegExp(`<script type="module"[^>]*src="[^"]*${escaped}"[^>]*></script>`);
            if (!tag.test(source)) continue;
            source = source.replace(tag, () => `<script type="module">${code}</script>`);
            delete bundle[fileName];
          } else if (fileName.endsWith(".css")) {
            const tag = new RegExp(`<link rel="stylesheet"[^>]*href="[^"]*${escaped}"[^>]*>`);
            if (!tag.test(source)) continue;
            const css = String(output.source).replace(/<\/style/gi, "<\\/style");
            source = source.replace(tag, () => `<style>${css}</style>`);
            delete bundle[fileName];
          }
        }
        if (/<script[^>]+src=|<link[^>]+rel="(?:stylesheet|modulepreload)"/.test(source))
          throw new Error("MCP App HTML still references external files.");
        html.source = source;
      }
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  publicDir: false,
  plugins: [inlineSingleFile()],
  build: {
    outDir: "../dist/web",
    emptyOutDir: false,
    copyPublicDir: false,
    modulePreload: false,
    cssCodeSplit: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    chunkSizeWarningLimit: 1024,
    rolldownOptions: {
      input: fileURLToPath(new URL("./mcp-app/live-view.html", import.meta.url)),
    },
  },
});
