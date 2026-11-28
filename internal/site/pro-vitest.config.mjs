import { defineConfig } from "vitest/config"
import path from "node:path"
export default defineConfig({
  resolve: { alias: { "bun:test": path.resolve(process.cwd(), "pro-shim.ts"), "@": path.resolve(process.cwd(), "src") } },
  test: { include: ["src/lib/*.test.ts"], environment: "node" },
})
