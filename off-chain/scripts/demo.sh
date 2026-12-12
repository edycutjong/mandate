# `just demo [--cap ADA] [--preprod | --preprod-eval]`: the Mandate agent demo.
# Devnet (default): reuse a running Yaci devnet (`just -f devnet/Justfile dev`)
# if one answers on localhost:8080, otherwise start a throwaway one for the run.
# Preprod: Koios keyless, the recorded deployment, keys from ~/.config/cardano/.
# Preprod-eval: preprod's evaluator over an in-memory ledger; no tADA, nothing submitted.
set -eu
cd "$(dirname "$0")/.."
npm run --silent bundle-blueprint >/dev/null
case " $* " in
  *" --preprod "*|*" --network preprod "*|*" --preprod-eval "*|*" --network preprod-eval "*) exec npx tsx src/demo/main.ts "$@" ;;
esac
if [ "${CARDANO_NETWORK:-}" = "preprod" ] && [ -z "${MANDATE_DEMO_DEVNET:-}" ]; then
  exec npx tsx src/demo/main.ts --preprod "$@"
fi
API="http://localhost:8080/api/v1/"
if curl -sf -m 3 "${API}blocks/latest" >/dev/null 2>&1; then
  echo "Using the running devnet at $API"
  INDEXER_URL="$API" exec npx tsx src/demo/main.ts "$@"
fi
OFFCHAIN="$(pwd)"
cd ../devnet
exec sh scripts/devnet-test.sh sh -c 'cd "$0" && npx tsx src/demo/main.ts "$@"' "$OFFCHAIN" "$@"
