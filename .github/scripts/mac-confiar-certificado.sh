#!/usr/bin/env bash
# Disgalm uses its own signing certificate (not Apple's): codesign accepts the
# identity only if the system trusts it. GitHub runners have passwordless sudo,
# so trust goes into the system keychain without a prompt.
# electron-builder later imports the .p12 (CSC_LINK) itself.
set -euo pipefail
p12="$RUNNER_TEMP/disgalm-assinatura.p12"
pem="$RUNNER_TEMP/disgalm-assinatura.pem"
printf '%s' "$CSC_LINK" | base64 --decode > "$p12"
openssl pkcs12 -in "$p12" -nokeys -passin env:CSC_KEY_PASSWORD -out "$pem" -legacy 2>/dev/null ||
  openssl pkcs12 -in "$p12" -nokeys -passin env:CSC_KEY_PASSWORD -out "$pem"
sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$pem"
openssl x509 -in "$pem" -noout -subject
rm -f "$p12"
