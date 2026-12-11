import { defineConfig } from "vitest/config";

// The devnet integration suites share one Yaci faucet; top-ups sent from two
// files at once spend the same faucet UTxO and one of them fails. Run test
// files one after another.
export default defineConfig({
  test: { fileParallelism: false },
});
