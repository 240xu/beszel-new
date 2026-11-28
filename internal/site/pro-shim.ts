export { describe, it, test, expect, beforeEach, afterEach, beforeAll, afterAll, vi, spyOn } from "vitest"
import { vi } from "vitest"
// Minimal bun:test mock.module adapter: registers a hoisted vi.mock factory.
// Not a perfect emulation (bun swaps modules at import time), but enough for
// the plus-api suite, which only mocks the auth store's token getter.
export const mock = {
  module: (path: string, factory: () => unknown) => vi.mock(path, factory),
  fn: vi.fn,
}
