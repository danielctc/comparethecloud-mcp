import { createHash } from 'node:crypto';

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
  console.error('Usage: node scripts/revoke-key.mjs <email>'); process.exit(1);
}
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const denyKey = `deny:k:${createHash('sha256').update(email).digest('hex')}`;
const parseHashesScript = 'let text = ""; for await (const part of process.stdin) text += part; const trimmed = text.trim(); const hex = /^[a-f0-9]{64}$/; const hashes = hex.test(trimmed) ? [trimmed] : JSON.parse(trimmed); if (!Array.isArray(hashes) || hashes.length === 0 || !hashes.every(h => typeof h === "string" && hex.test(h))) throw new Error("No valid key hashes found"); process.stdout.write([...new Set(hashes)].join("\\n") + "\\n");';
const revokeRecordScript = 'let text = ""; for await (const part of process.stdin) text += part; const record = JSON.parse(text); if (record.status !== "active" && record.status !== "revoked") throw new Error("Invalid key record"); record.status = "revoked"; process.stdout.write(JSON.stringify(record));';
console.log(`# Review and run these commands from the repository root. No requests have been sent.
# Deny the email bucket first so active, cached and historical orphaned keys are blocked (a KV ban can take a minute or so to spread), even if a record is missing or unreadable.
sh <<'EOF'
npx wrangler kv key put ${quote(denyKey)} 'revoked' --binding MCP_KEYS --remote </dev/null || exit 1
# Read every recorded hash for this email (legacy single hash or JSON array) and revoke each key record while preserving its details.
ctc_email_value=$(npx wrangler kv key get ${quote(`email:${email}`)} --binding MCP_KEYS --remote --text </dev/null) || exit 1
ctc_key_hashes=$(printf '%s' "$ctc_email_value" | node --input-type=module -e ${quote(parseHashesScript)}) || exit 1
printf '%s\\n' "$ctc_key_hashes" | {
  ctc_revoke_failed=0
  while IFS= read -r ctc_key_hash; do
    [ -n "$ctc_key_hash" ] || continue
    if ctc_key_record=$(npx wrangler kv key get "key:$ctc_key_hash" --binding MCP_KEYS --remote --text </dev/null) &&
       ctc_revoked_record=$(printf '%s' "$ctc_key_record" | node --input-type=module -e ${quote(revokeRecordScript)}) &&
       npx wrangler kv key put "key:$ctc_key_hash" "$ctc_revoked_record" --binding MCP_KEYS --remote </dev/null; then
      :
    else
      echo "Failed to revoke key:$ctc_key_hash (email bucket remains denied)." >&2
      ctc_revoke_failed=1
    fi
  done
  exit "$ctc_revoke_failed"
} || exit 1
EOF
# To allow the legitimate owner to use a replacement key later, before they register again, remove the email bucket deny entry once all compromised keys are revoked.
# Warning: any key missing from the list (for example older keys or keys issued within about a minute of each other) will work again once the ban is lifted.
# npx wrangler kv key delete ${quote(denyKey)} --binding MCP_KEYS --remote`);
