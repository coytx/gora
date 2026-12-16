/**
 * The shell the setup runs on the VDS. Every script is idempotent (a second run changes nothing), starts with a
 * `# gora-vds:<name>` marker (the tests and the logs tell scripts apart by it) and is fed to `bash -s` over stdin,
 * so no secret ever appears in a process list. Values are single-quoted by `q`; the proxy password is alphanumeric.
 */

export function q(value: string | number): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

const HEAD = (name: string) => `#!/bin/bash\n# gora-vds:${name}\nset -eu\nexport DEBIAN_FRONTEND=noninteractive\n`

const APT = `APT="apt-get -o DPkg::Lock::Timeout=240 -o Dpkg::Options::=--force-confold -o Dpkg::Options::=--force-confdef -y -qq"\n`

/** Which script a command is (for logs and tests). */
export function scriptName(script: string): string {
  const match = /^# gora-vds:([a-z-]+)$/m.exec(script)
  return match?.[1] ?? "unknown"
}

/** Facts: uid, OS, who connected (= the address the proxy must accept). */
export function detectScript(): string {
  return [
    HEAD("detect"),
    'echo "uid=$(id -u)"',
    'echo "home=$HOME"',
    '( . /etc/os-release 2>/dev/null; echo "os_id=${ID:-}"; echo "os_like=${ID_LIKE:-}"; echo "os_version=${VERSION_ID:-}"; echo "os_name=${PRETTY_NAME:-}" ) || true',
    'echo "ssh_client=$(echo "${SSH_CONNECTION:-}" | cut -d" " -f1)"',
    'echo "apt=$(command -v apt-get || true)"',
    "",
  ].join("\n")
}

export interface ProxyScriptInput { user: string; password: string; port: number; egressIp: string }

export function proxyScript(input: ProxyScriptInput): string {
  return HEAD("proxy") + APT + `U=${q(input.user)}; P=${q(input.password)}; PORT=${q(input.port)}; EGRESS=${q(input.egressIp)}\n` + String.raw`
# a port something else listens on is not ours to take (ours: the config Gora wrote already names it)
OURS=0
if grep -qs 'managed by Gora' /etc/danted.conf && grep -qs "^internal: 0.0.0.0 port = $PORT\$" /etc/danted.conf; then OURS=1; fi
if grep -qs 'managed by Gora' /etc/gora-microsocks.env && grep -qs "^PORT=$PORT\$" /etc/gora-microsocks.env; then OURS=1; fi
if [ "$OURS" = 0 ] && ss -H -ltn "sport = :$PORT" 2>/dev/null | grep -q .; then echo "PORT_BUSY"; exit 20; fi
HAD_DANTE=0
dpkg -s dante-server >/dev/null 2>&1 && HAD_DANTE=1
MADE_POLICY=0
if [ ! -e /usr/sbin/policy-rc.d ]; then printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d; chmod 755 /usr/sbin/policy-rc.d; MADE_POLICY=1; fi
cleanup() { [ "$MADE_POLICY" = 1 ] && rm -f /usr/sbin/policy-rc.d; return 0; }
trap cleanup EXIT
$APT update
# dante when the distro has it (or it is already here); microsocks otherwise (Debian 13 has no dante-server)
CHOICE=dante
CAND=$(apt-cache policy dante-server 2>/dev/null | awk '/Candidate:/ {print $2}')
if [ "$HAD_DANTE" = 0 ] && { [ -z "$CAND" ] || [ "$CAND" = "(none)" ] || [ -f /etc/gora-microsocks.env ]; }; then CHOICE=microsocks; fi
if [ "$CHOICE" = microsocks ]; then
  $APT install microsocks iproute2 curl ca-certificates util-linux
else
  $APT install dante-server iproute2 curl ca-certificates
fi
cleanup; MADE_POLICY=0
if [ "$CHOICE" = dante ]; then
id "$U" >/dev/null 2>&1 || useradd -r -M -s /usr/sbin/nologin "$U"
echo "$U:$P" | chpasswd
IFACE=$(ip -o -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1)
[ -n "$IFACE" ] || IFACE=$(ip -o -4 route show default | awk '{print $5; exit}')
[ -n "$IFACE" ] || { echo "NO_IFACE"; exit 21; }
# a dante config of the owner's own (the package was there before us) is kept to be restored on removal
if [ "$HAD_DANTE" = 1 ] && [ -f /etc/danted.conf ] && ! grep -q 'managed by Gora' /etc/danted.conf && [ ! -f /etc/danted.conf.gora-orig ]; then cp /etc/danted.conf /etc/danted.conf.gora-orig; fi
cat > /etc/danted.conf <<EOF
# managed by Gora (automatic VDS setup)
logoutput: syslog
user.privileged: root
user.unprivileged: nobody
internal: 0.0.0.0 port = $PORT
external: $IFACE
socksmethod: username
clientmethod: none
client pass {
    from: $EGRESS/32 to: 0.0.0.0/0
    log: error
}
socks pass {
    from: $EGRESS/32 to: 0.0.0.0/0
    command: bind connect udpassociate
    log: error
}
EOF
chmod 644 /etc/danted.conf
if [ -d /run/systemd/system ]; then
  systemctl enable danted >/dev/null 2>&1 || true
  systemctl restart danted
else
  pkill -x danted 2>/dev/null || true; sleep 1; setsid danted -D -f /etc/danted.conf < /dev/null > /dev/null 2>&1
fi
else
# microsocks: SOCKS5 with username/password, run by a dedicated nologin user; the port is firewalled to one client
SVC=gora-socks
id "$SVC" >/dev/null 2>&1 || useradd -r -M -s /usr/sbin/nologin "$SVC"
BIN=$(command -v microsocks)
[ -n "$BIN" ] || { echo "NO_MICROSOCKS"; exit 25; }
# the package's own unit must not fight ours for the port
systemctl disable --now microsocks >/dev/null 2>&1 || true
( umask 077
cat > /etc/gora-microsocks.env <<EOF
# managed by Gora (automatic VDS setup)
PORT=$PORT
SOCKS_USER=$U
SOCKS_PASS=$P
EOF
)
chown root:root /etc/gora-microsocks.env; chmod 600 /etc/gora-microsocks.env
if [ -d /run/systemd/system ]; then
cat > /etc/systemd/system/gora-microsocks.service <<EOF
# managed by Gora (automatic VDS setup)
[Unit]
Description=Gora SOCKS5 proxy (microsocks)
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC
EnvironmentFile=/etc/gora-microsocks.env
ExecStart=$BIN -i 0.0.0.0 -p \${PORT} -u \${SOCKS_USER} -P \${SOCKS_PASS}
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
chmod 644 /etc/systemd/system/gora-microsocks.service
systemctl daemon-reload
systemctl enable gora-microsocks >/dev/null 2>&1 || true
systemctl restart gora-microsocks
else
pkill -x microsocks 2>/dev/null || true; sleep 1
setsid runuser -u "$SVC" -- "$BIN" -i 0.0.0.0 -p "$PORT" -u "$U" -P "$P" < /dev/null > /dev/null 2>&1 &
fi
fi
for i in 1 2 3 4 5 6 7 8 9 10; do ss -H -ltn "sport = :$PORT" | grep -q . && { echo "listening=$PORT"; echo "server=$CHOICE"; exit 0; }; sleep 1; done
echo "NOT_LISTENING"; exit 22
`
}

export interface FirewallScriptInput { sshPort: number; proxyPort: number; egressIp: string }

export function firewallScript(input: FirewallScriptInput): string {
  return HEAD("firewall") + APT + `SSHPORT=${q(input.sshPort)}; PORT=${q(input.proxyPort)}; EGRESS=${q(input.egressIp)}\n` + String.raw`
$APT install ufw unattended-upgrades
cat > /etc/apt/apt.conf.d/20auto-upgrades <<EOF
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
SSH_PORTS="$SSHPORT"
for p in $( (sshd -T 2>/dev/null || true) | awk '$1=="port"{print $2}'); do SSH_PORTS="$SSH_PORTS $p"; done
SSH_PORTS=$(echo $SSH_PORTS | tr ' ' '\n' | sort -un | tr '\n' ' ')
WAS_ACTIVE=0
ufw status | grep -q '^Status: active' && WAS_ACTIVE=1
if [ "$WAS_ACTIVE" = 0 ]; then
  # a firewall that was off must not close what already listens
  ss -H -ltn | awk '{print $4}' | grep -v -E '^(127\.|\[::1\]:)' | sed 's/.*://' | sort -un | while read -r lp; do
    [ "$lp" = "$PORT" ] || ufw allow "$lp/tcp" >/dev/null || true
  done
fi
for p in $SSH_PORTS; do ufw allow "$p/tcp" >/dev/null; done
ufw --force delete allow "$PORT/tcp" >/dev/null 2>&1 || true
# every proxy rule Gora made earlier (another port or another client address) goes
ufw status | awk '/gora-vds-proxy/ { port=$1; sub(/\/tcp$/, "", port); ip=($3=="IN") ? $4 : $3; print port, ip }' | while read -r rp rip; do
  if [ "$rp" != "$PORT" ] || [ "$rip" != "$EGRESS" ]; then ufw --force delete allow from "$rip" to any port "$rp" proto tcp >/dev/null || true; fi
done
ufw allow from "$EGRESS" to any port "$PORT" proto tcp comment 'gora-vds-proxy' >/dev/null
if [ "$WAS_ACTIVE" = 0 ]; then
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null
fi
ufw status | grep -q '^Status: active' || { echo "UFW_INACTIVE"; exit 23; }
for p in $SSH_PORTS; do ufw status | grep -q "^$p/tcp.*ALLOW" || { echo "SSH_NOT_ALLOWED"; exit 24; }; done
echo "ssh_ports=$SSH_PORTS"
`
}

/** Appends the public key to the login user's authorized_keys (700/600 on ~/.ssh and the file only). */
export function authorizeKeyScript(publicKey: string): string {
  return HEAD("authorize-key") + `KEY=${q(publicKey)}\n` + String.raw`
umask 077
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
F="$HOME/.ssh/authorized_keys"
touch "$F"
chmod 600 "$F"
if ! grep -qxF "$KEY" "$F"; then
  if [ -s "$F" ] && [ -n "$(tail -c1 "$F")" ]; then echo >> "$F"; fi
  printf '%s\n' "$KEY" >> "$F"
fi
grep -qxF "$KEY" "$F"
echo "key=installed"
`
}

/** Switches password login off; only ever sent after the key login was verified on a fresh connection. */
export function disablePasswordScript(): string {
  return HEAD("disable-password") + String.raw`
CONF=/etc/ssh/sshd_config.d/00-gora-keys-only.conf
MAIN=/etc/ssh/sshd_config
mkdir -p /etc/ssh/sshd_config.d
cat > "$CONF" <<EOF
# Written by Gora: key-only SSH login
PasswordAuthentication no
ChallengeResponseAuthentication no
PermitRootLogin prohibit-password
EOF
chmod 644 "$CONF"
ADDED_INCLUDE=0
if ! grep -qiE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' "$MAIN"; then
  cp -n "$MAIN" "$MAIN.gora-bak"
  sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' "$MAIN"
  ADDED_INCLUDE=1
fi
if ! sshd -t; then
  rm -f "$CONF"
  if [ "$ADDED_INCLUDE" = 1 ]; then cp "$MAIN.gora-bak" "$MAIN"; fi
  echo "SSHD_TEST_FAILED"; exit 30
fi
if [ -d /run/systemd/system ]; then
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
elif [ -f /run/sshd.pid ]; then
  kill -HUP "$(cat /run/sshd.pid)"
fi
sleep 1
sshd -T 2>/dev/null | grep -qi '^passwordauthentication no$' || { echo "PASSWORD_STILL_ON"; exit 31; }
echo "password_login=off"
`
}

export function removeProxyScript(input: { user: string; port: number }): string {
  return HEAD("remove-proxy") + APT + `U=${q(input.user)}; PORT=${q(input.port)}\n` + String.raw`
if [ -d /run/systemd/system ]; then
  systemctl disable --now danted >/dev/null 2>&1 || true
  systemctl disable --now gora-microsocks >/dev/null 2>&1 || true
else
  pkill -x danted 2>/dev/null || true
  pkill -x microsocks 2>/dev/null || true
fi
if grep -qs 'managed by Gora' /etc/gora-microsocks.env; then
  rm -f /etc/gora-microsocks.env /etc/systemd/system/gora-microsocks.service
  [ -d /run/systemd/system ] && systemctl daemon-reload || true
  if dpkg -s microsocks >/dev/null 2>&1; then $APT purge microsocks; fi
  if id gora-socks >/dev/null 2>&1; then userdel gora-socks 2>/dev/null || true; fi
fi
if dpkg -s dante-server >/dev/null 2>&1; then $APT purge dante-server; fi
if [ -f /etc/danted.conf.gora-orig ]; then mv -f /etc/danted.conf.gora-orig /etc/danted.conf; elif grep -qs 'managed by Gora' /etc/danted.conf; then rm -f /etc/danted.conf; fi
if id "$U" >/dev/null 2>&1; then userdel "$U" 2>/dev/null || true; fi
echo "proxy=removed"
`
}

export function removeFirewallScript(input: { port: number }): string {
  return HEAD("remove-firewall") + `PORT=${q(input.port)}\n` + String.raw`
if command -v ufw >/dev/null 2>&1; then
  ufw status | awk '/gora-vds-proxy/ { port=$1; sub(/\/tcp$/, "", port); ip=($3=="IN") ? $4 : $3; print port, ip }' | while read -r rp rip; do
    ufw --force delete allow from "$rip" to any port "$rp" proto tcp >/dev/null || true
  done
  ufw --force delete allow "$PORT/tcp" >/dev/null 2>&1 || true
fi
echo "firewall=cleaned"
`
}

/** `key=value` lines of a script's output. */
export function parseFacts(stdout: string): Record<string, string> {
  const facts: Record<string, string> = {}
  for (const line of stdout.split("\n")) {
    const index = line.indexOf("=")
    if (index > 0 && /^[a-z_]+$/.test(line.slice(0, index))) facts[line.slice(0, index)] = line.slice(index + 1).trim()
  }
  return facts
}
