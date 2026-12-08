import { gui } from "@opencode/plugin/gui/vite"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [gui({ entry: "quota-header.tsx" })],
  build: { minify: false, commonjsOptions: { include: [/node_modules/, /rune\/quota-/] } },
})
