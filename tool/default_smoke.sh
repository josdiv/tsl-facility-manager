#!/usr/bin/env bash
# Runs tool/default_smoke.mjs on fresh local emulators, with the app's
# functions managing sign-in accounts and the bridge off. Never touches the
# live project.
set -euo pipefail
cd "$(dirname "$0")/.."
npm --prefix functions run build >/dev/null
# Emulator-only settings go in functions/.env.local for this run; the
# repo's own copy is put back afterwards.
saved=$(mktemp)
cp functions/.env.local "$saved"
trap 'cp "$saved" functions/.env.local; rm -f "$saved"' EXIT
printf 'APP_MANAGES_ACCOUNTS=true\nBRIDGE_ENABLED=false\n' > functions/.env.local
firebase emulators:exec --config tool/default_smoke/firebase.json --project demo-tsl-smoke --only auth,firestore,functions,storage "node tool/default_smoke.mjs"
