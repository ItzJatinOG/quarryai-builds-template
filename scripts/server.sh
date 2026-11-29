#!/usr/bin/env bash
# scripts/server.sh
# start: downloads the latest STABLE Paper build for MC_VERSION, installs the built plugin and starts the server.
# stop:  asks the server to stop and waits for it.
# Console commands are sent through the pipe server/cmd.fifo (the bot uses it to op itself and run setup commands).
set -uo pipefail
ROOT="$(pwd)"

if [ "${1:-}" = "stop" ]; then
  [ -p server/cmd.fifo ] && timeout 5 bash -c 'echo stop > server/cmd.fifo'
  for _ in $(seq 1 40); do pgrep -f "paper.jar" >/dev/null || break; sleep 1; done
  pkill -f "paper.jar" 2>/dev/null || true
  pkill -f "tail -f cmd.fifo" 2>/dev/null || true
  exit 0
fi

[ "${EULA:-}" = "true" ] || { echo "EULA not accepted in QuarryAI" >&2; exit 3; }
mkdir -p server/plugins && cd server
UA="quarryai-test/1.0 (https://quarryai.dpdns.org)"
URL=$(curl -fsSL -H "User-Agent: $UA" "https://fill.papermc.io/v3/projects/paper/versions/${MC_VERSION}/builds" \
  | jq -r 'first(.[] | select(.channel == "STABLE") | .downloads."server:default".url) // empty')
[ -n "$URL" ] || { echo "No stable Paper build for ${MC_VERSION}" >&2; exit 2; }
curl -fsSL -H "User-Agent: $UA" -o paper.jar "$URL"

JAR=$(ls "$ROOT"/plugin/target/*.jar | grep -v '/original-' | head -n1)
cp "$JAR" plugins/
echo "$JAR" > "$ROOT/jar.path"

echo "eula=true" > eula.txt
cat > server.properties <<'PROPS'
online-mode=false
server-port=25565
level-type=minecraft\:flat
generate-structures=false
spawn-protection=0
spawn-monsters=false
spawn-animals=false
difficulty=peaceful
gamemode=survival
allow-flight=true
view-distance=6
simulation-distance=4
motd=QuarryAI test
enable-command-block=true
PROPS

rm -f cmd.fifo && mkfifo cmd.fifo
JH="JAVA_HOME_${JAVA_VERSION}_X64"
JAVA_BIN="${!JH:-$JAVA_HOME}/bin/java"
nohup bash -c "tail -f cmd.fifo | '$JAVA_BIN' -Xmx2G -jar paper.jar --nogui > '$ROOT/server.log' 2>&1" >/dev/null 2>&1 &

for i in $(seq 1 150); do
  grep -q 'Done (' "$ROOT/server.log" 2>/dev/null && { echo "server up after ${i}s"; exit 0; }
  sleep 1
done
echo "the server did not finish starting" >&2
exit 1
