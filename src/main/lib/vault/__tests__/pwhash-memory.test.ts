import { expect, it } from "vitest"
import { VaultCrypto, PRODUCTION_KDF } from "../crypto"
it("a derived key does not keep its 256 MB", async () => {
  const c = await VaultCrypto.create() as unknown as { passwordKey(p: string, s: Uint8Array, k: typeof PRODUCTION_KDF): Uint8Array }
  const salt = new Uint8Array(16).fill(7), out: string[] = []
  const before = process.memoryUsage().external
  for (let i = 0; i < 3; i++) { out.push(Buffer.from(c.passwordKey("тест", salt, PRODUCTION_KDF)).toString("hex")); await new Promise((r) => setTimeout(r, 1600)) }
  const { setFlagsFromString } = await import("node:v8"); const { runInNewContext } = await import("node:vm"); setFlagsFromString("--expose-gc"); const gc = runInNewContext("gc") as () => void
  gc(); await new Promise((r) => setTimeout(r, 200)); gc()
  expect(new Set(out).size).toBe(1)
  expect((process.memoryUsage().external - before) / 1048576).toBeLessThan(60)
}, 60000)
