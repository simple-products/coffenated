#!/bin/sh
# Coffenated worker node installer, served by the coordinator.
# Usage: curl -fsSL <coordinator>/node/v1/install.sh | sh [-s -- --slots N | --uninstall]
set -eu

URL=__HUB_URL__
API="$URL__API__"
SLOTS=2
UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --slots) SLOTS="${2:-}"; shift 2 ;;
    --slots=*) SLOTS="${1#*=}"; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) printf 'unknown option: %s\n' "$1" >&2; exit 2 ;;
  esac
done
case "$SLOTS" in ''|*[!0-9]*) printf -- '--slots must be a number\n' >&2; exit 2 ;; esac

HOME_DIR="${HUB_NODE_HOME:-$HOME/.coffenated-node}"
CONF_DIR="$HOME/.config/coffenated"
ENV_FILE="$CONF_DIR/node.env"
OS=$(uname -s)
ARCH=$(uname -m)
LABEL=com.coffenated.node
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT_NAME=coffenated-node.service
UNIT="$HOME/.config/systemd/user/$UNIT_NAME"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1; fi
}
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

stop_service() {
  if [ "$OS" = Darwin ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  elif command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now "$UNIT_NAME" 2>/dev/null || true
  fi
}

# Before the rename to Coffenated the node used development-hub names: keep its folder and token under the new
# names, and remove the old service so only one node runs.
OLD_HOME="$HOME/.development-hub-node"
OLD_CONF="$HOME/.config/development-hub"
OLD_LABEL=com.development-hub.node
OLD_UNIT=development-hub-node.service
if [ "$OS" = Darwin ] && [ -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist" ]; then
  launchctl bootout "gui/$(id -u)/$OLD_LABEL" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
  say "Removed the old service $OLD_LABEL"
elif [ -f "$HOME/.config/systemd/user/$OLD_UNIT" ]; then
  systemctl --user disable --now "$OLD_UNIT" 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/$OLD_UNIT"
  systemctl --user daemon-reload 2>/dev/null || true
  say "Removed the old service $OLD_UNIT"
fi
if [ -d "$OLD_HOME" ] && [ ! -e "$HOME_DIR" ]; then mv "$OLD_HOME" "$HOME_DIR" && say "Moved $OLD_HOME to $HOME_DIR"; fi
if [ -f "$OLD_CONF/node.env" ] && [ ! -f "$ENV_FILE" ]; then
  mkdir -p "$CONF_DIR" && mv "$OLD_CONF/node.env" "$ENV_FILE" && chmod 600 "$ENV_FILE"
fi
rmdir "$OLD_CONF" 2>/dev/null || true

if [ "$UNINSTALL" = 1 ]; then
  stop_service
  rm -f "$PLIST" "$UNIT" "$ENV_FILE"
  command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload 2>/dev/null || true
  rm -rf "$HOME_DIR"
  say "Removed the Coffenated node (service, token file and $HOME_DIR)."
  exit 0
fi

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
case "$OS" in Darwin|Linux) ;; *) die "unsupported system: $OS (macOS and Linux only)" ;; esac
mkdir -p "$HOME_DIR/bin" "$HOME_DIR/data" "$CONF_DIR"

# 1. git and Claude Code: the node's agents use this machine's own login and git credentials.
GIT=$(command -v git 2>/dev/null || true)
if [ -z "$GIT" ] || ! "$GIT" --version >/dev/null 2>&1; then
  [ "$OS" = Darwin ] && die "git is missing: run  xcode-select --install  then run this again"
  die "git is missing: install it, then run this again"
fi
CLAUDE=$(command -v claude 2>/dev/null || true)
for c in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
  [ -n "$CLAUDE" ] && break
  [ -x "$c" ] && CLAUDE="$c"
done
[ -n "$CLAUDE" ] || die "Claude Code is not installed: install it (https://claude.com/claude-code), run  claude  once to log in, then run this again"
say "✓ git: $("$GIT" --version)"
say "✓ claude: $("$CLAUDE" --version 2>/dev/null || echo "$CLAUDE")"

# 2. Node.js 26 or newer (node:sqlite).
node_ok() { "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 26 ? 0 : 1)' >/dev/null 2>&1; }
NODE=""
if [ -x "$HOME_DIR/node/bin/node" ] && node_ok "$HOME_DIR/node/bin/node"; then NODE="$HOME_DIR/node/bin/node"
elif command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then NODE=$(command -v node); fi
if [ -z "$NODE" ]; then
  case "$OS" in Darwin) P=darwin ;; *) P=linux ;; esac
  case "$ARCH" in arm64|aarch64) A=arm64 ;; x86_64|amd64) A=x64 ;; *) die "unsupported CPU: $ARCH" ;; esac
  BASE=https://nodejs.org/dist/latest-v26.x
  say "Installing Node.js 26 from nodejs.org into $HOME_DIR/node"
  TMP=$(mktemp -d)
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt" || die "could not reach nodejs.org"
  LINE=$(grep " node-v26[0-9.]*-$P-$A\.tar\.gz\$" "$TMP/SHASUMS256.txt" | head -n 1 || true)
  [ -n "$LINE" ] || die "no Node.js 26 build for $P-$A"
  SUM=${LINE%% *}
  FILE=${LINE##* }
  curl -fsSL "$BASE/$FILE" -o "$TMP/$FILE" || die "Node.js download failed"
  [ "$(sha256 "$TMP/$FILE")" = "$SUM" ] || die "Node.js download checksum mismatch"
  rm -rf "$HOME_DIR/node"
  mkdir -p "$HOME_DIR/node"
  tar -xzf "$TMP/$FILE" -C "$HOME_DIR/node" --strip-components 1
  rm -rf "$TMP"
  NODE="$HOME_DIR/node/bin/node"
fi
say "✓ node: $("$NODE" --version) ($NODE)"

# 3. The node token: from HUB_NODE_TOKEN, the existing env file, or asked on the terminal (never echoed).
TOKEN="${HUB_NODE_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$ENV_FILE" ]; then TOKEN=$(sed -n 's/^HUB_NODE_TOKEN=//p' "$ENV_FILE" | head -n 1); fi
if [ -z "$TOKEN" ]; then
  { [ -r /dev/tty ] && [ -w /dev/tty ]; } || die "no terminal to ask for the token on: set HUB_NODE_TOKEN"
  printf 'Node token (hubn_..., from  hub nodes add <name>  on the coordinator): ' > /dev/tty
  stty -echo < /dev/tty 2>/dev/null || true
  IFS= read -r TOKEN < /dev/tty || true
  stty echo < /dev/tty 2>/dev/null || true
  printf '\n' > /dev/tty
fi
case "$TOKEN" in hubn_*) ;; *) die "that is not a node token (node tokens start with hubn_)" ;; esac
OLD_UMASK=$(umask)
umask 077
printf 'HUB_NODE_TOKEN=%s\n' "$TOKEN" > "$ENV_FILE"
HDR=$(mktemp)
printf 'Authorization: Bearer %s\n' "$TOKEN" > "$HDR"
umask "$OLD_UMASK"
chmod 600 "$ENV_FILE"

# 4. The agent, from the coordinator (checked against the version it names).
AGENT="$HOME_DIR/bin/hub-node.mjs"
HEADERS=$(mktemp)
CODE=$(curl -sS -o "$AGENT.download" -D "$HEADERS" -w '%{http_code}' -H "@$HDR" "$API/agent.mjs" || echo 000)
rm -f "$HDR"
case "$CODE" in
  200) ;;
  401) rm -f "$AGENT.download" "$HEADERS"; die "the coordinator refused this token (make a new one with  hub nodes rotate <name>)" ;;
  000) rm -f "$AGENT.download" "$HEADERS"; die "could not reach the coordinator at $URL" ;;
  *) rm -f "$AGENT.download" "$HEADERS"; die "agent download failed (HTTP $CODE)" ;;
esac
WANT=$(tr -d '\r' < "$HEADERS" | sed -n 's/^[Xx]-[Hh]ub-[Aa]gent-[Vv]ersion: *//p' | head -n 1)
rm -f "$HEADERS"
GOT=$(sha256 "$AGENT.download" | cut -c1-16)
[ -z "$WANT" ] || [ "$WANT" = "$GOT" ] || { rm -f "$AGENT.download"; die "agent download is corrupt (version $GOT, expected $WANT)"; }
mv "$AGENT.download" "$AGENT"
"$NODE" "$AGENT" --version >/dev/null || die "the agent does not run on this Node.js"
say "✓ agent: $GOT"

# 5. The launcher the service runs.
SANDBOX=none
[ "$OS" = Darwin ] && SANDBOX=seatbelt
RUN="$HOME_DIR/bin/run.sh"
cat > "$RUN" <<EOF
#!/bin/sh
# Starts the Coffenated worker node. Written by the installer: run the installer again to change it.
set -eu
export PATH="$(dirname "$NODE"):$(dirname "$CLAUDE"):$(dirname "$GIT"):$PATH:/usr/bin:/bin:/usr/sbin:/sbin"
set -a
. "$ENV_FILE"
set +a
exec "$NODE" "$AGENT" --coordinator "$URL" --slots $SLOTS --sandbox $SANDBOX --data "$HOME_DIR/data"
EOF
chmod 755 "$RUN"

# 6. The service: starts at login, restarts on exit (crash or self-update).
stop_service
if [ "$OS" = Darwin ]; then
  LOG="$HOME/Library/Logs/coffenated-node.log"
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$(xml "$RUN")</string></array>
  <key>WorkingDirectory</key><string>$(xml "$HOME_DIR")</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
EOF
  launchctl bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl bootstrap failed"
  LOGS="tail -f \"$LOG\""
  STOP="launchctl bootout gui/\$(id -u)/$LABEL"
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$(dirname "$UNIT")"
  cat > "$UNIT" <<EOF
[Unit]
Description=Coffenated worker node
After=network-online.target

[Service]
ExecStart=/bin/sh "$RUN"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now "$UNIT_NAME"
  LOGS="journalctl --user -u $UNIT_NAME -f"
  STOP="systemctl --user disable --now $UNIT_NAME"
  say "(To keep it running while you are logged out:  loginctl enable-linger $(id -un))"
else
  say "No launchd or systemd user session: start the node yourself with  $RUN"
  exit 0
fi

sleep 5
say ""
say "The node is installed and running ($SLOTS slot(s), sandbox $SANDBOX), working for $URL."
[ "$OS" = Darwin ] && { say "Last log lines:"; tail -n 5 "$LOG" 2>/dev/null || true; }
say ""
say "Logs:       $LOGS"
say "Stop:       $STOP"
say "Reinstall:  curl -fsSL $API/install.sh | sh -s -- --slots $SLOTS"
say "Remove:     curl -fsSL $API/install.sh | sh -s -- --uninstall"
say "The agent updates itself when the coordinator's hub changes."
