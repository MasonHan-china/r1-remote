"""LAN IP selection helper that avoids FlClash TUN (198.18.0.0/15) and virtual interfaces."""

from __future__ import annotations

import ipaddress
import re
import socket
import subprocess

_EXCLUDED_NETS = [
    ipaddress.ip_network("198.18.0.0/15"),  # FlClash / benchmark TUN virtual range
    ipaddress.ip_network("127.0.0.0/8"),    # Loopback
    ipaddress.ip_network("169.254.0.0/16"), # Link-local
    ipaddress.ip_network("100.64.0.0/10"),  # CGNAT / Tailscale
]

_PRIVATE_NETS = [
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
]


def is_valid_lan_ipv4(ip_str: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str.strip())
    except ValueError:
        return False
    if not isinstance(addr, ipaddress.IPv4Address):
        return False
    if any(addr in net for net in _EXCLUDED_NETS):
        return False
    return any(addr in net for net in _PRIVATE_NETS)


def parse_ifconfig_ipv4(ifconfig_output: str) -> list[tuple[str, str]]:
    """Extract (iface, ipv4) pairs from macOS/BSD ifconfig output."""
    results: list[tuple[str, str]] = []
    current_iface = ""
    for line in ifconfig_output.splitlines():
        if line and not line[0].isspace() and ":" in line:
            current_iface = line.split(":", 1)[0].strip()
            continue
        m = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)\b", line)
        if m and current_iface:
            results.append((current_iface, m.group(1)))
    return results


def select_best_lan_ip(candidates: list[tuple[str, str]]) -> str | None:
    """Prefer en0/en1 physical private LAN IPs while rejecting virtual/TUN ranges."""
    valid = [(iface, ip) for iface, ip in candidates if is_valid_lan_ipv4(ip)]
    if not valid:
        return None

    def score(item: tuple[str, str]) -> tuple[int, int]:
        iface, ip = item
        iface_rank = 0 if iface == "en0" else (1 if iface.startswith("en") else 2)
        net_rank = 0 if ip.startswith("192.168.") else (1 if ip.startswith("10.") else 2)
        return (iface_rank, net_rank)

    valid.sort(key=score)
    return valid[0][1]


def pick_lan_ip(override: str | None = None) -> str:
    if override:
        return override.strip()

    # 1. Try macOS en0 directly first
    for iface in ("en0", "en1"):
        try:
            out = subprocess.check_output(
                ["ipconfig", "getifaddr", iface],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=1.5,
            ).strip()
            if is_valid_lan_ipv4(out):
                return out
        except Exception:
            pass

    # 2. Parse full ifconfig output
    try:
        out = subprocess.check_output(
            ["ifconfig"], stderr=subprocess.DEVNULL, text=True, timeout=2.0
        )
        chosen = select_best_lan_ip(parse_ifconfig_ipv4(out))
        if chosen:
            return chosen
    except Exception:
        pass

    # 3. Last-resort UDP probe (still filtered against 198.18.0.0/15)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("223.5.5.5", 80))
            ip = s.getsockname()[0]
            if is_valid_lan_ipv4(ip):
                return ip
    except Exception:
        pass

    return "127.0.0.1"
