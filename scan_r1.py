import asyncio
import sys
from bleak import BleakScanner, BleakClient

KEYWORDS = ("r1", "xb", "bang", "zyb", "blufi", "esp", "robot", "xiaolu", "bb")

async def main():
    print("Scanning BLE devices for 8 seconds...", flush=True)
    devices = await BleakScanner.discover(timeout=8.0, return_adv=True)
    print(f"Found {len(devices)} BLE devices:", flush=True)

    candidates = []
    for addr, (dev, adv) in sorted(devices.items(), key=lambda x: (x[1][1].rssi or -999), reverse=True):
        name = dev.name or adv.local_name or ""
        uuids = [u.lower() for u in (adv.service_uuids or [])]
        has_ffff = any("ffff" in u for u in uuids)
        kw_hit = any(k in name.lower() for k in KEYWORDS)
        mfg = {hex(k): v.hex() for k, v in (adv.manufacturer_data or {}).items()}
        tag = ""
        if has_ffff or kw_hit:
            tag = "  <-- [CANDIDATE]"
            candidates.append((dev, adv, name, uuids))
        if name or has_ffff or (adv.rssi is not None and adv.rssi > -75):
            print(f"  RSSI={adv.rssi:>4} | {addr} | name={name!r} | uuids={uuids} | mfg={mfg}{tag}", flush=True)

    if not candidates:
        print("\nNo obvious R1 candidate found by name or 0000ffff UUID.", flush=True)
        return

    print(f"\nFound {len(candidates)} candidate(s), probing GATT services...", flush=True)
    for dev, adv, name, uuids in candidates:
        print(f"\nConnecting to {name!r} ({dev.address})...", flush=True)
        try:
            async with BleakClient(dev, timeout=10.0) as client:
                print(f"  CONNECTED! is_connected={client.is_connected}", flush=True)
                for svc in client.services:
                    print(f"  Service: {svc.uuid} ({svc.description})", flush=True)
                    for ch in svc.characteristics:
                        print(f"    Char: {ch.uuid} props={ch.properties}", flush=True)
        except Exception as e:
            print(f"  Failed to connect/inspect {dev.address}: {type(e).__name__}: {e}", flush=True)

if __name__ == "__main__":
    asyncio.run(main())
