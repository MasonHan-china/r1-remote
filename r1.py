import argparse
import asyncio
import os
import struct
from bleak import BleakClient, BleakScanner

from bridge.blufi import (
    SAFE_TTS_SEGMENT_BYTES,
    encode_blufi_frames,
    max_chunk_for_mtu,
    split_tts_segments,
)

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

    def _max_chunk(self) -> int:
        mtu = getattr(self.client, "mtu_size", None) if self.client else None
        return max_chunk_for_mtu(mtu)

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

    async def send_payload(self, payload: bytes, max_chunk: int | None = None):
        assert self.client is not None
        chunk_limit = max_chunk if max_chunk is not None else self._max_chunk()
        frames = encode_blufi_frames(payload, self.seq, max_chunk=chunk_limit)
        for idx, frame in enumerate(frames):
            if len(frames) > 1:
                print(
                    f"[SEND frag {idx + 1}/{len(frames)} seq={frame[2]} ctrl=0x{frame[1]:02x} len={frame[3]}] {frame.hex()}",
                    flush=True,
                )
            else:
                print(f"[SEND] {frame.hex()}", flush=True)
            await self.client.write_gatt_char(UUID_WRITE, frame, response=True)
            self.seq = (self.seq + 1) & 0xFF

    async def reset(self):
        await self.send_payload(bytes([0x40]))

    async def motor(self, left: int, right: int, duration: float = 0.0):
        left = max(-100, min(100, int(left)))
        right = max(-100, min(100, int(right)))
        await self.send_payload(struct.pack("<Bbb", 0x41, left, right))
        if duration > 0:
            await asyncio.sleep(duration)
            await self.send_payload(struct.pack("<Bbb", 0x41, 0, 0))

    @staticmethod
    def _estimate_segment_wait(seg: str) -> float:
        cjk = sum(1 for ch in seg if "\u2e80" <= ch <= "\u9fff" or "\uf900" <= ch <= "\ufaff")
        ascii_alnum = sum(1 for ch in seg if ch.isascii() and ch.isalnum())
        strong_p = sum(1 for ch in seg if ch in "。！？；!?;.\n")
        minor_p = sum(1 for ch in seg if ch in "，、：,:…")
        other = max(0, len(seg.strip()) - cjk - ascii_alnum - strong_p - minor_p)
        sec = 2.0 + cjk * 0.27 + ascii_alnum * 0.09 + other * 0.12 + strong_p * 0.35 + minor_p * 0.18
        return max(3.0, min(60.0, sec))

    async def speak(self, text: str, voice: str = "longqiang_v2", wait: float | None = None):
        v_bytes = voice.encode("utf-8")
        segments = split_tts_segments(text, max_bytes=SAFE_TTS_SEGMENT_BYTES)
        if not segments:
            raise ValueError("播报文本不能为空")
        total = len(segments)
        for idx, seg in enumerate(segments):
            t_bytes = seg.encode("utf-8")
            payload = bytes([0x43, len(v_bytes)]) + v_bytes + t_bytes
            if total > 1:
                print(f"[TTS {idx + 1}/{total}] ({len(t_bytes)}B) {seg}", flush=True)
            await self.send_payload(payload)
            if idx < total - 1:
                seg_delay = self._estimate_segment_wait(seg)
                print(f"Waiting {seg_delay:.1f}s before next segment...", flush=True)
                await asyncio.sleep(seg_delay)
            else:
                delay = wait if wait is not None else max(6.5, self._estimate_segment_wait(seg))
                print(f"Waiting {delay:.1f}s for speech playback...", flush=True)
                await asyncio.sleep(delay)

    async def clear_screen(self):
        await self.send_payload(bytes([0x44]))

    async def pixel(self, x: int, y: int, on: int = 1):
        await self.send_payload(bytes([0x45, x & 0xFF, y & 0xFF, 1 if on else 0]))

    async def text(self, message: str, brightness: int = 3, wait: float = 2.0):
        msg_bytes = message.encode("utf-8")
        if len(msg_bytes) > 253:
            raise ValueError(f"滚动文字超过 253 字节上限（当前 {len(msg_bytes)} 字节）")
        payload = bytes([0x46, max(1, min(15, int(brightness)))]) + msg_bytes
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
