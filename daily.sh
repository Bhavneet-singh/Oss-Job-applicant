#!/bin/bash
# Started by cron every day. Runs the full daily job (scrape, apply, emails, follow-ups) unless a run is already going.
export PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
cd "$(dirname "$0")" || exit 1
mkdir -p data
exec flock -n data/daily.lock sh -c 'NODE_NO_WARNINGS=1 npx tsx src/run.ts daily >> data/run.log 2>&1; NODE_NO_WARNINGS=1 npx tsx src/run.ts retry --limit 60 >> data/retry.log 2>&1'
