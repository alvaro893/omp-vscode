#!/usr/bin/env bash
# Make omp.chat usable in a VS Code Remote-SSH window on one host.
#
#   ./setup-remote.sh <ssh-host>
#
# Does three things, all idempotent: installs the extension into the VS Code
# server's registry, grants the proposed APIs in that server's product.json, and
# installs the omp binary if the host has none. Re-run after a VS Code update —
# the update installs a new ~/.vscode-server/cli/servers/Stable-<commit> dir and
# the grant is gone with the old one.
set -euo pipefail

HOST="${1:?usage: setup-remote.sh <ssh-host>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VSIX="$HERE/omp-chat/chat-0.1.0.vsix"
RELEASES="https://github.com/can1357/oh-my-pi/releases/latest/download"

[[ -f "$VSIX" ]] || {
	echo "missing $VSIX"
	echo "build it: (cd omp-chat && npx --yes @vscode/vsce package --allow-missing-repository)"
	exit 1
}

echo "== $HOST"
ssh -o BatchMode=yes -o ConnectTimeout=8 "$HOST" 'echo "   reachable: $(uname -sr)"'

scp -q "$HERE/remote-setup.py" "$HOST:remote-setup.py"
scp -q "$VSIX" "$HOST:omp-chat.vsix"

status=0
ssh "$HOST" 'python3 remote-setup.py omp-chat.vsix' || status=$?

# The python step exits 1 when omp is missing; install it and re-check.
if [[ "$status" -ne 0 ]]; then
	ssh "$HOST" "set -e
		libc=glibc
		grep -qi 'musl' /etc/os-release 2>/dev/null && libc=musl
		arch=\$(uname -m)
		case \"\$arch\" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; esac
		asset=omp-linux-\$arch
		[[ \"\$libc\" == musl ]] && asset=omp-linux-musl-\$arch
		echo \"   installing \$asset\"
		cd \$(mktemp -d)
		curl -fsSL --retry 3 -o \$asset '$RELEASES/'\"\$asset\"
		curl -fsSL --retry 3 -o SHA256SUMS.txt '$RELEASES/SHA256SUMS.txt'
		grep \" \$asset\$\" SHA256SUMS.txt | sha256sum -c -
		install -m 755 \$asset /usr/local/bin/omp
		rm -f \$asset SHA256SUMS.txt
		echo \"   omp \$(omp --version 2>&1 | head -1)\""
fi

echo "== verify"
ssh "$HOST" 'python3 remote-setup.py --verify'

echo
echo "now: connect to $HOST in VS Code, then run \"Developer: Reload Window\"."
echo "omp reads its config from ~/.omp on this host, so point it at your gateway there."
