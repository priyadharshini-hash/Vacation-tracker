#!/bin/sh
# Run every test file at once; each has its own database and ports. Fails if any of them fails.
cd "$(dirname "$0")" || exit 1
pids=
for file in *.test.mjs; do
  node "$file" & pids="$pids $!"
done
failed=0
for pid in $pids; do wait "$pid" || failed=1; done
exit $failed
