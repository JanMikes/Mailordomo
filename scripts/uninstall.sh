#!/usr/bin/env bash
# Removes what scripts/install.sh installed: the launchd agent, the rendered skill, the CLI links and
# the notifier app, plus what is left of a previous install named in config.json "install.legacy"
# (its agents stopped and their plists moved to <home>/legacy-backup/, its skill and CLI symlinks).
# Keeps the home folder (config.json, secrets, signatures, data), legacy data folders and the Keychain
# entries. Works without a (valid) config.json too; then only Mailordomo's own items are removed.
# Overrides for a test run: SKILL_DIR, BIN_DIR (as in install.sh).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.mailordomo.server"
AGENTS="$HOME/Library/LaunchAgents"
GUI="gui/$(id -u)"
HOME_DIR="${MAILORDOMO_HOME:-$HOME/Library/Application Support/Mailordomo}"
SKILL_DIR="${SKILL_DIR:-$HOME/.claude/skills/mailordomo}"
SKILLS_ROOT="$(dirname "$SKILL_DIR")"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
removed=()

# The legacy names come from the private config; without one there's nothing legacy to look for.
LEGACY_LABELS=() LEGACY_SKILLS=() LEGACY_CLIS=()
if INFO="$(MAILORDOMO_HOME="$HOME_DIR" node "$ROOT/scripts/install-helper.ts" info 2>/dev/null)"; then
  while IFS=$'\t' read -r key value _; do
    case "$key" in
      legacy-label) LEGACY_LABELS+=("$value") ;;
      legacy-skill) LEGACY_SKILLS+=("$value") ;;
      legacy-cli) LEGACY_CLIS+=("$value") ;;
    esac
  done <<< "$INFO"
else
  echo "Note: $HOME_DIR/config.json is missing or invalid; only Mailordomo's own items are removed (no legacy install)." >&2
fi

# A link into some repo's CLI script (…/<repo>/bin/<name>.ts, the repo having package.json or .git).
repo_link() {
  local target repo
  [[ -L "$1" ]] || return 1
  target="$(readlink "$1")"
  [[ "$target" == /*/bin/*.ts ]] || return 1
  repo="$(dirname "$(dirname "$target")")"
  [[ -e "$repo/package.json" || -e "$repo/.git" ]]
}

stop() {
  if launchctl print "$GUI/$1" >/dev/null 2>&1; then
    launchctl bootout "$GUI/$1" 2>/dev/null || true
    removed+=("launchd agent $1")
  fi
}

stop "$LABEL"
if [[ -f "$AGENTS/$LABEL.plist" ]]; then
  rm "$AGENTS/$LABEL.plist"
  removed+=("$AGENTS/$LABEL.plist")
fi
for label in "${LEGACY_LABELS[@]+"${LEGACY_LABELS[@]}"}"; do
  stop "$label"
  plist="$AGENTS/$label.plist"
  [[ -f "$plist" ]] || continue
  mkdir -p "$HOME_DIR/legacy-backup"
  target="$HOME_DIR/legacy-backup/$label.plist"
  [[ -e "$target" ]] && target="$HOME_DIR/legacy-backup/$label.$(date +%Y%m%d-%H%M%S).plist"
  mv "$plist" "$target"
  removed+=("$plist (moved to $target)")
done

# The rendered skill: only a folder install.sh made (it has the marker), or a link.
if [[ -L "$SKILL_DIR" ]]; then
  rm "$SKILL_DIR"
  removed+=("skill link $SKILL_DIR")
elif [[ -f "$SKILL_DIR/.mailordomo-skill" ]]; then
  rm -r "$SKILL_DIR"
  removed+=("skill $SKILL_DIR")
fi
for name in "${LEGACY_SKILLS[@]+"${LEGACY_SKILLS[@]}"}"; do
  if [[ -L "$SKILLS_ROOT/$name" ]]; then
    rm "$SKILLS_ROOT/$name"
    removed+=("legacy skill link $SKILLS_ROOT/$name")
  fi
done

# CLI links: every link to this repo's CLI (mailordomo and its aliases), and the legacy CLI names that
# are links into a repo.
for link in "$BIN_DIR"/*; do
  [[ -L "$link" ]] || continue
  if [[ "$(readlink "$link")" == "$ROOT/bin/mailordomo.ts" ]]; then
    rm "$link"
    removed+=("CLI link $link")
  fi
done
for name in "${LEGACY_CLIS[@]+"${LEGACY_CLIS[@]}"}"; do
  if repo_link "$BIN_DIR/$name"; then
    rm "$BIN_DIR/$name"
    removed+=("legacy CLI link $BIN_DIR/$name")
  fi
done

if [[ -d "$ROOT/build" ]]; then
  rm -r "$ROOT/build"
  removed+=("$ROOT/build (notifier app)")
fi

if [[ ${#removed[@]} -gt 0 ]]; then
  echo "Removed:"
  printf '  - %s\n' "${removed[@]}"
else
  echo "Nothing to remove."
fi
echo "Kept: the home folder ($HOME_DIR) and the Keychain entries (service \"mailordomo\")."
