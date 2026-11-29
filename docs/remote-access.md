# Remote access to devcontainer services (Tailscale)

Web services started in this devcontainer are reachable from your own devices
(e.g. iPhone on cellular) through a Tailscale mesh node running inside the
container. No ports are opened on the host, nothing is exposed to the public
internet, and no paid infrastructure is involved. Tracked as issue #2.

**Scope:** additional web services only. Orca server access is untouched —
the iPhone's Orca pairing continues through the desktop app's Orca Cloud relay.

## How it works

- `tailscaled` runs in the container in **userspace-networking mode** (the
  container has `/dev/net/tun` but no `CAP_NET_ADMIN`). It dials outbound
  only, so CGNAT on the host network does not matter.
- Any service listening on the container's localhost is reachable from your
  tailnet at `http://orca-devcontainer.<tailnet>.ts.net:<port>`
  (or the node's `100.x.y.z` address if MagicDNS is off).
- Traffic is WireGuard-encrypted end to end; the coordination server only
  brokers introductions. If direct P2P fails (carrier NAT), Tailscale's DERP
  relays carry the encrypted traffic as fallback.

## One-time setup

1. Create a free Tailscale account (Google sign-in) and install the Tailscale
   app on the iPhone. Keep MagicDNS enabled (default).
2. In the container, run `bash .devcontainer/start-tailscaled.sh` (already
   automatic via `postStartCommand`) and open the printed
   `https://login.tailscale.com/a/...` URL to approve this machine.
3. Done. Login state lives in the home volume (`~/.local/share/tailscale`)
   and survives container rebuilds — you will not be asked again.

## Daily use

- Health check (auto-started, no real service needed):
  `http://orca-devcontainer.<tailnet>.ts.net:16768` shows live tailnet status.
- Start any service in the container, e.g. `python3 -m http.server 3000`.
- On the iPhone (Tailscale app active, works on cellular and Wi-Fi):
  open `http://orca-devcontainer.<tailnet>.ts.net:3000`.
- `tailscale status` shows the node and your other devices;
  `tailscale ip -4` prints the node's `100.x` address.

## Constraints

- **The node is online only while the MacBook is awake.** The Orca desktop
  app's keep-awake assertion (`caffeinate`) covers the devcontainer while
  Orca runs; when the Mac sleeps, this node and Orca's own relay access go
  dark together.
- iOS allows one active VPN profile — Tailscale conflicts with other VPN
  apps on the phone.

## Troubleshooting

- Daemon: `pgrep -x tailscaled`, logs at `~/.tailscaled.log`.
- Restart: `pkill -x tailscaled && bash .devcontainer/start-tailscaled.sh`.
- Login expired/lost: `tailscale up --hostname=orca-devcontainer` and approve
  the printed URL again.
