// `just -f off-chain/Justfile preprod-check`: preprod tip via Koios and the
// tADA balance of each role address. Prints addresses only, never keys.

import { createPreprodProvider, koiosTip, ROLES, roleAddress } from "./preprod.js";

const tip = await koiosTip();
console.log(`preprod tip (Koios keyless): epoch ${tip.epoch}, slot ${tip.slot}, block ${tip.block}`);
const { provider, kind } = createPreprodProvider();
console.log(`provider: ${kind}`);
for (const role of ROLES) {
  const address = roleAddress(role);
  if (!address) {
    console.log(`${role.padEnd(8)} no key file`);
    continue;
  }
  const utxos = await provider.fetchAddressUTxOs(address);
  const lovelace = utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === "lovelace")
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
  console.log(`${role.padEnd(8)} ${address}  ${Number(lovelace) / 1e6} tADA in ${utxos.length} UTxO(s)`);
}
