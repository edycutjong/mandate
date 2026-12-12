import { defineConfig } from "vitest/config";

// The devnet integration suites share one Yaci faucet; top-ups sent from two
// files at once spend the same faucet UTxO and one of them fails. Run test
// files one after another. The dashboard's render tests (../frontend) run
// here too: the frontend has no dependencies of its own.
export default defineConfig({
  test: {
    fileParallelism: false,
    dir: "..",
    include: ["off-chain/src/**/*.test.ts", "frontend/src/**/*.test.ts"],
  },
});
