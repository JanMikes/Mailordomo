#!/usr/bin/env bash
# Installs Mailordomo for the current user (macOS). Safe to re-run; it replaces previous installs.
#   - checks the home folder (MAILORDOMO_HOME, default ~/Library/Application Support/Mailordomo)
#   - renders the Claude Code skill into ~/.claude/skills/mailordomo (a real folder, not a symlink)
#   - links the CLI: ~/.local/bin/mailordomo plus one link per CLI alias (config.json cliAliases / aliases)
#   - builds the notifier app (build/Mailordomo.app) and installs the launchd agent com.mailordomo.server
#   - replaces a previous install named in config.json "install.legacy" (launchd agents, skill and CLI
#     links, data folders), in an order that never runs two senders and never loses a mail:
#       1. stops the legacy agents and waits until they're gone (an in-flight send can take a minute)
#       2. copies a legacy data folder into the data folder, only when that has no mails yet
#       3. installs and starts the new agent
#       4. only once it answers: removes the legacy skill and CLI links, moves the legacy plists to
#          <home>/legacy-backup/. If it doesn't answer, the legacy items stay and the rollback is printed.
#
# Overrides for a test run: SKILL_DIR (where the skill goes), BIN_DIR (where the CLI links go).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.mailordomo.server"
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
GUI="gui/$(id -u)"
NODE="$(command -v node)"
HOME_DIR="${MAILORDOMO_HOME:-$HOME/Library/Application Support/Mailordomo}"
SKILL_DIR="${SKILL_DIR:-$HOME/.claude/skills/mailordomo}"
SKILLS_ROOT="$(dirname "$SKILL_DIR")"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
CLI="$ROOT/bin/mailordomo.ts"
# How long a stopping agent may take (polled every 0.5 s): the server waits up to 60 s for a send to finish.
STOP_POLLS=180

if [[ ! -f "$HOME_DIR/config.json" ]]; then
  cat >&2 <<EOF
No configuration at $HOME_DIR/config.json. Create the home folder first, either:
  - from a legacy .env (the single-file setup before profiles):
      node scripts/migrate-env.ts /path/to/legacy/.env --profile <id>
  - or from the example:
      mkdir -p "$HOME_DIR" && cp -R "$ROOT/examples/home/." "$HOME_DIR/"   # then edit config.json
Then store each mailbox password: mailordomo secret set <mailbox>   (or ./bin/mailordomo.ts secret set <mailbox>)
EOF
  exit 1
fi

# Validates config.json (fails here, not in a crash-looping agent) and reads what install needs. Read-only.
INFO="$(MAILORDOMO_HOME="$HOME_DIR" "$NODE" "$ROOT/scripts/install-helper.ts" info)"
DATA_DIR="" PORT=""
ALIASES=() LEGACY_LABELS=() LEGACY_SKILLS=() LEGACY_CLIS=() LEGACY_DATA=()
while IFS=$'\t' read -r key value _; do
  case "$key" in
    data) DATA_DIR="$value" ;;
    port) PORT="$value" ;;
    alias) ALIASES+=("$value") ;;
    legacy-label) LEGACY_LABELS+=("$value") ;;
    legacy-skill) LEGACY_SKILLS+=("$value") ;;
    legacy-cli) LEGACY_CLIS+=("$value") ;;
    legacy-data) LEGACY_DATA+=("$value") ;;
  esac
done <<< "$INFO"
if [[ -z "$DATA_DIR" || -z "$PORT" ]]; then
  echo "install: could not read the data folder or port from the configuration" >&2
  exit 1
fi
LOG="$DATA_DIR/logs/server.log"
NOTIFY_DIR="$DATA_DIR/notifications"
removed=()
in_list() { local wanted="$1" x; shift; for x in "$@"; do [[ "$x" == "$wanted" ]] && return 0; done; return 1; }
# A link into some repo's CLI script (…/<repo>/bin/<name>.ts, the repo having package.json or .git).
repo_link() {
  local target
  [[ -L "$1" ]] || return 1
  target="$(readlink "$1")"
  [[ "$target" == /*/bin/*.ts ]] || return 1
  local repo
  repo="$(dirname "$(dirname "$target")")"
  [[ -e "$repo/package.json" || -e "$repo/.git" ]]
}
# A link to a Mailordomo CLI (this repo's or another checkout's).
our_link() { [[ -L "$1" && "$(readlink "$1")" == */bin/mailordomo.ts ]]; }
loaded() { launchctl print "$GUI/$1" >/dev/null 2>&1; }
# Stops an agent and waits until launchd has really let it go; fails if it's still there.
stop_agent() {
  local label="$1"
  loaded "$label" || return 0
  launchctl bootout "$GUI/$label" 2>/dev/null || true
  for _ in $(seq 1 "$STOP_POLLS"); do
    loaded "$label" || return 0
    sleep 0.5
  done
  echo "install: the agent $label is still running after $((STOP_POLLS / 2)) s; nothing was changed after stopping it." >&2
  return 1
}
dir_empty() { [[ ! -e "$1" ]] || [[ -d "$1" && -z "$(ls -A "$1")" ]]; }
has_mails() { [[ -d "$1/mails" && -n "$(ls -A "$1/mails")" ]]; }
same_dir() { [[ -d "$1" && -d "$2" && "$(cd "$1" && pwd -P)" == "$(cd "$2" && pwd -P)" ]]; }

# ---- which legacy data folder to copy (decided before anything changes) ----
# Written into the data folder after a copy: a later run can tell whether the legacy data changed since.
MARKER="$DATA_DIR/.copied-from-legacy"
COPY_FROM=""
if ! has_mails "$DATA_DIR"; then
  sources=()
  for dir in "${LEGACY_DATA[@]+"${LEGACY_DATA[@]}"}"; do
    same_dir "$dir" "$DATA_DIR" && continue
    has_mails "$dir" && sources+=("$dir")
  done
  if [[ ${#sources[@]} -gt 1 ]]; then
    echo "install: several legacy data folders have mails (${sources[*]}); keep one in install.legacy.dataDirs and re-run. Nothing was changed." >&2
    exit 1
  fi
  if [[ ${#sources[@]} -eq 1 ]]; then
    if ! dir_empty "$DATA_DIR"; then
      echo "install: the data folder $DATA_DIR has no mails but isn't empty, so the legacy data (${sources[0]}) isn't copied into it. Move it away (or empty it) and re-run. Nothing was changed." >&2
      exit 1
    fi
    COPY_FROM="${sources[0]}"
  fi
elif [[ ${#LEGACY_DATA[@]} -gt 0 ]]; then
  for dir in "${LEGACY_DATA[@]}"; do
    same_dir "$dir" "$DATA_DIR" && continue
    has_mails "$dir" || continue
    # Copied by an earlier run, and the legacy install ran again since (a rollback): the copy is stale,
    # and starting on it could send a mail the legacy install already sent.
    if [[ -f "$MARKER" && -n "$(find "$dir" -newer "$MARKER" -print -quit)" ]]; then
      echo "install: the legacy data in $dir changed after it was copied into $DATA_DIR, so that copy is stale. Move it aside (mv \"$DATA_DIR\" \"$DATA_DIR.stale-$(date +%Y%m%d-%H%M%S)\") and re-run to copy the current data. Nothing was changed." >&2
      exit 1
    fi
    echo "Data: $DATA_DIR already has mails and so does the legacy $dir: assuming it was migrated already; nothing is copied."
  done
fi

# ---- 1. stop the legacy agents (before anything else changes) ----
# From here until the legacy install is retired, a failure prints how to go back to it: on this run's
# first attempt (it stopped the agents) and on a later one too (their plists are still in place).
ARMED=1 COPIED=0
legacy_plists() {
  local label
  for label in "${LEGACY_LABELS[@]+"${LEGACY_LABELS[@]}"}"; do
    [[ -f "$AGENTS/$label.plist" ]] && printf '%s\n' "$AGENTS/$label.plist"
  done
  return 0
}
rollback_hint() {
  local plists
  plists="$(legacy_plists)"
  [[ -n "$plists" || $COPIED -eq 1 ]] || return 0
  echo >&2
  echo "The legacy install is still in place. To go back to it:" >&2
  loaded "$LABEL" && echo "  launchctl bootout $GUI/$LABEL" >&2
  # The copy must not be reused once the legacy install runs again (it would be stale).
  [[ $COPIED -eq 1 ]] && echo "  mv \"$DATA_DIR\" \"$DATA_DIR.failed-$(date +%Y%m%d-%H%M%S)\"" >&2
  while IFS= read -r plist; do
    [[ -n "$plist" ]] && echo "  launchctl bootstrap $GUI \"$plist\"" >&2
  done <<< "$plists"
  return 0
}
on_exit() {
  local status=$?
  if [[ $status -ne 0 && $ARMED -eq 1 ]]; then rollback_hint; fi
}
trap on_exit EXIT
for label in "${LEGACY_LABELS[@]+"${LEGACY_LABELS[@]}"}"; do
  if loaded "$label"; then
    stop_agent "$label"
    echo "Stopped the legacy agent $label."
  fi
done

# ---- 2. the data, while nothing runs ----
if [[ -n "$COPY_FROM" ]]; then
  # The new agent too, if it was running on the (empty) data folder.
  stop_agent "$LABEL"
  mkdir -p "$DATA_DIR"
  if ! dir_empty "$DATA_DIR"; then
    echo "install: $DATA_DIR is no longer empty; not copying into it." >&2
    exit 1
  fi
  COPIED=1
  cp -Rp "$COPY_FROM/." "$DATA_DIR/"
  printf '%s\n' "$COPY_FROM" > "$MARKER"
  echo "Data: copied $COPY_FROM → $DATA_DIR ($(find "$DATA_DIR/mails" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ') mail files). The legacy folder is kept."
fi

# ---- 3. install and start the new agent ----
[[ -f "$HOME_DIR/.env" ]] && chmod 600 "$HOME_DIR/.env"
(cd "$ROOT" && pnpm install --frozen-lockfile --silent)
mkdir -p "$DATA_DIR/logs" "$BIN_DIR" "$AGENTS"

# skill
"$NODE" "$ROOT/scripts/install-helper.ts" skill "$SKILL_DIR"

# CLI links. A name is (re)linked only when it's free or already a link to a Mailordomo CLI: never over a
# real file or someone else's link (e.g. ~/.local/bin/claude). A legacy CLI link of the same name is
# replaced only after the new server answers (step 4), so a failed install leaves it working.
link_cli() {
  local link="$BIN_DIR/$1"
  if [[ -e "$link" || -L "$link" ]] && ! our_link "$link"; then
    if in_list "$1" "${LEGACY_CLIS[@]+"${LEGACY_CLIS[@]}"}" && repo_link "$link"; then
      echo "  $link: the legacy CLI link, replaced once the new server answers"
      return
    fi
    echo "  skipped $link: it exists and isn't a Mailordomo link" >&2
    return
  fi
  ln -sfn "$CLI" "$link"
  echo "  $link → bin/mailordomo.ts"
}
echo "CLI:"
link_cli mailordomo
for alias in "${ALIASES[@]+"${ALIASES[@]}"}"; do link_cli "$alias"; done
# Links to this repo's CLI under a name that is no longer an alias.
for link in "$BIN_DIR"/*; do
  [[ -L "$link" && "$(readlink "$link")" == "$CLI" ]] || continue
  name="$(basename "$link")"
  [[ "$name" == mailordomo ]] && continue
  if ! in_list "$name" "${ALIASES[@]+"${ALIASES[@]}"}"; then
    rm "$link"
    removed+=("old alias link $link")
  fi
done

# notifier app: notifications show the Mailordomo icon, and a click opens the UI
APP="$ROOT/build/Mailordomo.app"
rm -rf "$ROOT/build" && mkdir -p "$ROOT/build"
osacompile -o "$APP" "$ROOT/notifier/notifier.applescript"
PLIST_APP="$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string com.mailordomo.notifier" "$PLIST_APP"
/usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$PLIST_APP"
# Modern macOS prefers the compiled asset catalog (default script icon) over applet.icns.
rm -f "$APP/Contents/Resources/Assets.car"
/usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" "$PLIST_APP" 2>/dev/null || true
cp "$ROOT/notifier/AppIcon.icns" "$APP/Contents/Resources/applet.icns"
# Where the server leaves notifications (src/notify.ts uses the app only when this matches its own folder).
printf '%s\n' "$NOTIFY_DIR" > "$APP/Contents/Resources/notifications-dir"
printf '%s\n' "http://localhost:$PORT/" > "$APP/Contents/Resources/default-url"
codesign --force --sign - "$APP" 2>/dev/null

# launchd agent
xml() { local s="${1//&/&amp;}"; s="${s//</&lt;}"; printf '%s' "${s//>/&gt;}"; }
EXTRA_ENV=""
# A data folder set in the shell decides the log path above, so the agent gets it too.
[[ -n "${MAILER_DATA_DIR:-}" ]] && EXTRA_ENV="    <key>MAILER_DATA_DIR</key><string>$(xml "$MAILER_DATA_DIR")</string>"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$NODE")</string>
    <string>$(xml "$ROOT/src/server.ts")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$ROOT")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MAILORDOMO_HOME</key><string>$(xml "$HOME_DIR")</string>
$EXTRA_ENV
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null

# bootout is asynchronous; bootstrapping before the old instance is gone fails with error 5.
stop_agent "$LABEL"
launchctl bootstrap "$GUI" "$PLIST"

up=0
for _ in $(seq 1 60); do
  if curl -sf -o /dev/null "http://localhost:$PORT/api/status"; then up=1; break; fi
  sleep 0.5
done

if [[ $up -eq 0 ]]; then
  echo "The server did not answer on port $PORT; see $LOG" >&2
  [[ ${#LEGACY_LABELS[@]} -gt 0 ]] && echo "Legacy items (agents' plists, skill and CLI links) were left in place." >&2
  exit 1
fi

# ---- 4. the new server answers: retire the legacy install ----
for name in "${LEGACY_SKILLS[@]+"${LEGACY_SKILLS[@]}"}"; do
  path="$SKILLS_ROOT/$name"
  if [[ -L "$path" ]]; then
    rm "$path"
    removed+=("legacy skill link $path")
  elif [[ -e "$path" ]]; then
    echo "  kept $path: it isn't a symlink (remove it by hand if it's the old skill)" >&2
  fi
done
for name in "${LEGACY_CLIS[@]+"${LEGACY_CLIS[@]}"}"; do
  link="$BIN_DIR/$name"
  if ! repo_link "$link" || our_link "$link"; then continue; fi
  if in_list "$name" "${ALIASES[@]+"${ALIASES[@]}"}"; then
    ln -sfn "$CLI" "$link"
    removed+=("legacy CLI link $link (now the alias → bin/mailordomo.ts)")
  else
    rm "$link"
    removed+=("legacy CLI link $link")
  fi
done
for label in "${LEGACY_LABELS[@]+"${LEGACY_LABELS[@]}"}"; do
  plist="$AGENTS/$label.plist"
  [[ -f "$plist" ]] || continue
  backup="$HOME_DIR/legacy-backup"
  mkdir -p "$backup"
  target="$backup/$label.plist"
  [[ -e "$target" ]] && target="$backup/$label.$(date +%Y%m%d-%H%M%S).plist"
  mv "$plist" "$target"
  removed+=("$plist (moved to $target)")
done
ARMED=0

echo
echo "Mailordomo installed."
echo "  Home:   $HOME_DIR"
echo "  UI:     http://localhost:$PORT"
echo "  CLI:    mailordomo help   (mailordomo context shows the profiles)"
echo "  Skill:  $SKILL_DIR"
echo "  Logs:   $LOG"
echo "  Node:   $NODE (re-run this script if the node path changes)"
if [[ ${#removed[@]} -gt 0 ]]; then
  echo "Removed or replaced:"
  printf '  - %s\n' "${removed[@]}"
fi
if [[ ${#LEGACY_DATA[@]} -gt 0 ]]; then
  echo "Legacy data folders are kept as they were: ${LEGACY_DATA[*]}"
fi
