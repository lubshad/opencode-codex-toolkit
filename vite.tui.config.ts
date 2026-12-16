import { isBuiltin } from "node:module"
import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

export default defineConfig({
  plugins: [solid({ solid: { generate: "universal", moduleName: "@opentui/solid" } })],
  build: {
    target: "esnext", minify: false, emptyOutDir: false,
    commonjsOptions: { include: [/node_modules/, /rune\/quota-/] },
    lib: { entry: "src/tui/index.tsx", formats: ["es"], fileName: () => "tui.js" },
    rollupOptions: { external: id => isBuiltin(id) || /^(solid-js|@opencode\/|@opentui\/)/.test(id) },
  },
})
