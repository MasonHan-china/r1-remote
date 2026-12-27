import argparse
import asyncio
import os
import struct
from bleak import BleakClient, BleakScanner

DEFAULT_ADDR = os.environ.get("R1_BLE_ADDR") or ""
DEFAULT_NAME_PREFIX = "小帮R1"

UUID_SERVICE = "0000ffff-0000-1000-8000-00805f9b34fb"
UUID_WRITE = "0000ff01-0000-1000-8000-00805f9b34fb"
UUID_NOTIFY = "0000ff02-0000-1000-8000-00805f9b34fb"

VOICES = [
    "longqiang_v2",
    "longxiaochun_v2",
    "longxiaoxia_v2",
    "longwan_v2",
    "longcheng_v2",
    "longhua_v2",
    "longjielidou_v2",
    "longshu_v2",
]


class R1Robot:
    def __init__(self, address: str = DEFAULT_ADDR):
        self.address = address
        self.client: BleakClient | None = None
        self.seq = 0
        self.notifications: list[bytes] = []

    def _build_frame(self, payload: bytes, frame_ctrl: int = 0x00) -> bytes:
        if len(payload) > 255:
            raise ValueError(f"Payload too long ({len(payload)} > 255)")
        frame = bytes([0x4D, frame_ctrl, self.seq & 0xFF, len(payload)]) + payload
        self.seq = (self.seq + 1) & 0xFF
        return frame

    def _on_notify(self, sender, data: bytearray):
        raw = bytes(data)
        self.notifications.append(raw)
        txt = raw.decode("utf-8", errors="ignore")
        print(f"[NOTIFY] hex={raw.hex()} text={txt!r}", flush=True)

    async def __aenter__(self):
        target = self.address
        if target:
            try:
                self.client = BleakClient(target, timeout=10.0)
                await self.client.connect()
            except Exception:
                self.client = None

        if self.client is None or not self.client.is_connected:
            print(f"Scanning for {DEFAULT_NAME_PREFIX}...", flush=True)
            devices = await BleakScanner.discover(timeout=6.0)
            found = next((d for d in devices if (d.name or "").startswith(DEFAULT_NAME_PREFIX)), None)
            if not found:
                raise RuntimeError("未扫描到小帮R1设备，请确认已开机且未被手机占用蓝牙。")
            self.address = found.address
            self.client = BleakClient(found, timeout=10.0)
            await self.client.connect()

        await self.client.start_notify(UUID_NOTIFY, self._on_notify)
        print(f"Connected to {self.address}", flush=True)
        return self

    async def __aexit__(self, exc_type, exc, tb):
        if self.client and self.client.is_connected:
            try:
                await self.client.stop_notify(UUID_NOTIFY)
            except Exception:
                pass
            await self.client.disconnect()

    async def send_payload(self, payload: bytes, frame_ctrl: int = 0x00):
        assert self.client is not None
        frame = self._build_frame(payload, frame_ctrl=frame_ctrl)
        print(f"[SEND] {frame.hex()}", flush=True)
        await self.client.write_gatt_char(UUID_WRITE, frame, response=True)

    async def reset(self):
        await self.send_payload(bytes([0x40]))

    async def motor(self, left: int, right: int, duration: float = 0.0):
        left = max(-100, min(100, int(left)))
        right = max(-100, min(100, int(right)))
        await self.send_payload(struct.pack("<Bbb", 0x41, left, right))
        if duration > 0:
            await asyncio.sleep(duration)
            await self.send_payload(struct.pack("<Bbb", 0x41, 0, 0))

    async def speak(self, text: str, voice: str = "longqiang_v2", wait: float | None = None):
        v_bytes = voice.encode("utf-8")
        t_bytes = text.encode("utf-8")
        payload = bytes([0x43, len(v_bytes)]) + v_bytes + t_bytes
        await self.send_payload(payload)
        delay = wait if wait is not None else max(6.5, 3.0 + len(text) * 0.45)
        print(f"Waiting {delay:.1f}s for speech playback...", flush=True)
        await asyncio.sleep(delay)

    async def clear_screen(self):
        await self.send_payload(bytes([0x44]))

    async def pixel(self, x: int, y: int, on: int = 1):
        await self.send_payload(bytes([0x45, x & 0xFF, y & 0xFF, 1 if on else 0]))

    async def text(self, message: str, brightness: int = 3, wait: float = 2.0):
        payload = bytes([0x46, max(0, min(15, int(brightness)))]) + message.encode("utf-8")
        await self.send_payload(payload)
        if wait > 0:
            await asyncio.sleep(wait)

    async def bitmap(self, cols_15: bytes, brightness: int = 3, wait: float = 1.0):
        if len(cols_15) != 15:
            raise ValueError("Bitmap must be exactly 15 bytes (15 columns x 8 rows)")
        payload = bytes([0x47, max(0, min(15, int(brightness)))]) + cols_15
        await self.send_payload(payload)
        if wait > 0:
            await asyncio.sleep(wait)


async def run_cli(args):
    async with R1Robot(address=args.addr) as r1:
        if args.cmd == "say":
            await r1.speak(args.text, voice=args.voice, wait=args.wait)
        elif args.cmd == "text":
            await r1.text(args.message, brightness=args.brightness, wait=args.wait)
        elif args.cmd == "clear":
            await r1.clear_screen()
            await asyncio.sleep(0.5)
        elif args.cmd == "motor":
            await r1.motor(args.left, args.right, duration=args.duration)
            await asyncio.sleep(0.3)
        elif args.cmd == "reset":
            await r1.reset()
            await asyncio.sleep(0.5)


def main():
    p = argparse.ArgumentParser(description="小帮 R1 蓝牙控制工具")
    p.add_argument("--addr", default=DEFAULT_ADDR, help="BLE address/UUID")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_say = sub.add_parser("say", help="让小帮 R1 说话 (TTS)")
    p_say.add_argument("text", help="要播报的文本")
    p_say.add_argument("--voice", default="longqiang_v2", choices=VOICES, help="CosyVoice 音色名")
    p_say.add_argument("--wait", type=float, default=None, help="播报后保持蓝牙连接的秒数")

    p_txt = sub.add_parser("text", help="点阵屏滚动文字")
    p_txt.add_argument("message", help="显示的文字")
    p_txt.add_argument("--brightness", type=int, default=3, help="亮度 (推荐 3~5)")
    p_txt.add_argument("--wait", type=float, default=2.5, help="等待秒数")

    sub.add_parser("clear", help="清空点阵屏")

    p_mot = sub.add_parser("motor", help="控制左右轮电机")
    p_mot.add_argument("left", type=int, help="左轮速度 (-100~100)")
    p_mot.add_argument("right", type=int, help="右轮速度 (-100~100)")
    p_mot.add_argument("--duration", type=float, default=1.0, help="持续秒数后自动停下")

    sub.add_parser("reset", help="复位")

    args = p.parse_args()
    asyncio.run(run_cli(args))


if __name__ == "__main__":
    main()
