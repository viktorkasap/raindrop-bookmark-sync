#!/usr/bin/env bash
# Raindrop API helper for integration-testing the sync engine.
# Uses RAINDROP_TEST_TOKEN from the project-root .env (gitignored).
# All test data uses the AITEST_ prefix so it can NEVER touch real collections.
#
#   .agents/skills/writing-tests/scripts/raindrop.sh tree     # print the whole collection tree
#   .agents/skills/writing-tests/scripts/raindrop.sh seed     # create a known nested AITEST_ tree (+ a raindrop each)
#   .agents/skills/writing-tests/scripts/raindrop.sh clean    # delete every AITEST_* collection
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
PREFIX="AITEST_"
case "${1:-}" in tree|seed|clean) ;; *) echo "usage: $0 {tree|seed|clean}" >&2; exit 1 ;; esac
TOKEN=$(grep -m1 '^RAINDROP_TEST_TOKEN=' "$ROOT/.env" 2>/dev/null | cut -d= -f2- | tr -d "'\"")
[ -z "$TOKEN" ] && { echo "no test token found" >&2; exit 1; }
API="https://api.raindrop.io/rest/v1"

api() { # method path [json]
  local method=$1 path=$2 body=${3:-}
  if [ -n "$body" ]; then
    curl -s -X "$method" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$body" "$API$path"
  else
    curl -s -X "$method" -H "Authorization: Bearer $TOKEN" "$API$path"
  fi
}

all_collections() { # echoes merged root+children as a JSON array
  local root kids
  root=$(api GET /collections)
  kids=$(api GET /collections/childrens)
  ROOT_JSON="$root" KIDS_JSON="$kids" python3 <<'PY'
import os, json
def items(s):
    s = (s or "").strip()
    try:
        return json.loads(s).get("items", []) if s else []
    except Exception:
        return []
seen, out = set(), []
for c in items(os.environ["ROOT_JSON"]) + items(os.environ["KIDS_JSON"]):
    if c["_id"] not in seen:        # dedup by _id (root + childrens overlap)
        seen.add(c["_id"]); out.append(c)
print(json.dumps(out))
PY
}

new_collection() { # title [parentId] -> echoes new _id
  local title=$1 parent=${2:-}
  local body
  if [ -n "$parent" ]; then
    body="{\"title\":\"$title\",\"parent\":{\"\$id\":$parent}}"
  else
    body="{\"title\":\"$title\"}"
  fi
  api POST /collection "$body" | python3 -c 'import sys,json; print(json.load(sys.stdin)["item"]["_id"])'
}

new_raindrop() { # collectionId link title
  api POST /raindrop "{\"link\":\"$2\",\"title\":\"$3\",\"collection\":{\"\$id\":$1}}" >/dev/null
}

cmd_tree() {
  local data; data=$(all_collections)
  DATA="$data" python3 <<'PY'
import os, json
items = json.loads(os.environ["DATA"])
by_parent = {}
for c in items:
    p = (c.get("parent") or {}).get("$id")
    by_parent.setdefault(p, []).append(c)
def walk(pid, depth):
    for c in sorted(by_parent.get(pid, []), key=lambda x: x["title"].lower()):
        print("  " * depth + f'- {c["title"]}  (#{c["_id"]})')
        walk(c["_id"], depth + 1)
print(f"{len(items)} collections:")
walk(None, 0)
PY
}

cmd_seed() {
  echo "Seeding ${PREFIX}* nested tree…"
  local r1 r2
  r1=$(new_collection "${PREFIX}Root");        echo "  ${PREFIX}Root = #$r1"
  r2=$(new_collection "${PREFIX}Level1" "$r1"); echo "  ${PREFIX}Level1 = #$r2 (under Root)"
  new_collection "${PREFIX}Level2" "$r2" >/dev/null; echo "  ${PREFIX}Level2 (under Level1)"
  new_raindrop "$r1" "https://example.com/root"   "${PREFIX}root-link"
  new_raindrop "$r2" "https://example.com/level1" "${PREFIX}l1-link"
  echo "Done. Map ${PREFIX}Root in the extension and verify the tree mirrors into the browser."
}

cmd_clean() {
  local data ids; data=$(all_collections)
  ids=$(DATA="$data" PREFIX="$PREFIX" python3 -c 'import os,json; [print(c["_id"]) for c in json.loads(os.environ["DATA"]) if c["title"].startswith(os.environ["PREFIX"])]')
  if [ -z "$ids" ]; then echo "nothing to clean"; return; fi
  for id in $ids; do echo "deleting #$id"; api DELETE "/collection/$id" >/dev/null; done
  echo "cleaned ${PREFIX}* collections (raindrops moved to Trash)."
}

case "${1:-}" in
  tree)  cmd_tree ;;
  seed)  cmd_seed ;;
  clean) cmd_clean ;;
esac
