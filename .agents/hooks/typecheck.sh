#!/usr/bin/env bash
# PostToolUse hook: typecheck the project after edits to .ts files.
# Catches type errors, bad imports, and hallucinated APIs immediately.
# Exit 2 feeds the errors back to Claude so it fixes them before moving on.
set -euo pipefail

payload="$(cat)"
file=$(printf '%s' "$payload" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("tool_input",{}).get("file_path",""))' 2>/dev/null || true)

# Only react to TypeScript edits.
case "$file" in
  *.ts) ;;
  *) exit 0 ;;
esac

cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || true

# Gracefully skip if deps aren't installed yet.
if [ ! -x node_modules/.bin/tsc ]; then
  echo "tsc not installed (run: npm install) — typecheck skipped" >&2
  exit 0
fi

if ! out=$(npm run --silent typecheck 2>&1); then
  {
    echo "Typecheck failed after editing $file:"
    echo "$out"
    echo
    echo "Fix these before continuing. (If you are mid multi-file change, finish the related edits first — transient errors are expected.)"
  } >&2
  exit 2
fi

exit 0
