// Mandate off-chain: two contracts-library Settings instances, a Smart Wallet
// whose only spender is our `settings_bound_limit` rule, the agent's payment,
// and the adversarial transactions the e2e suite proves the rule refuses.
// Every transaction is assembled from the library's MeshJS parts and built
// with a Mesh `TxBuilder`.
export * from "./chain.js";
export * from "./settings.js";
export * from "./wallet.js";
export * from "./spend.js";
export * from "./attacks.js";
export * from "./guard.js";
