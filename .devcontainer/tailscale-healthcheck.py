#!/usr/bin/env python3
"""Tailscale health-check endpoint for the devcontainer node (issue #2).

Serves a small page at http://orca-devcontainer.<tailnet>.ts.net:16768 so you
can verify tailnet reachability from a remote device without having any real
service running. Reports live `tailscale status` output. No dependencies.
"""

import datetime
import http.server
import subprocess

PORT = 16768  # Orca's 6768 + 10000; uncommon, self-documenting


def run(cmd: list[str]) -> str:
	try:
		out = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
		return (out.stdout or out.stderr).strip() or f"exit {out.returncode}"
	except Exception as e:
		return f"unavailable: {e}"


class Handler(http.server.BaseHTTPRequestHandler):
	def do_GET(self) -> None:
		ip4 = run(["tailscale", "ip", "-4"])
		status = run(["tailscale", "status"])
		now = datetime.datetime.now().isoformat(timespec="seconds")
		body = f"""<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>orca-devcontainer tailnet health</title>
<h1>orca-devcontainer tailnet node</h1>
<p>container time: {now}</p>
<p>tailnet address: {ip4}</p>
<h2>tailscale status</h2>
<pre>{status}</pre>
"""
		data = body.encode()
		self.send_response(200)
		self.send_header("Content-Type", "text/html; charset=utf-8")
		self.send_header("Content-Length", str(len(data)))
		self.end_headers()
		self.wfile.write(data)

	def log_message(self, *_args) -> None:
		pass


if __name__ == "__main__":
	http.server.HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
