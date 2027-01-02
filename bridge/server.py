"""Mac BLE Bridge Server for 小帮 R1 Dual-Mode PWA Remote.

Architecture & Security guarantees (Gate 1 + Gate 2):
- Authoritative BluFi seq (0..255) owned exclusively by this BLE holder; reset on connect,
  incremented ONLY after write succeeds.
- Lightweight opcode & frame-structure whitelist (0x40..0x49) prevents
  unauthorized commands, out-of-range motor speeds, or malformed 0x41 frames bypassing watchdog.
- Atomic lock-guarded estop_epoch + estop_until check eliminates TOCTOU races.
- 600ms motor watchdog + active_driver_id disconnect stop + SIGINT/SIGTERM stop.
- 500ms global emergency-stop cooldown + broadcast to all WS clients.
- 1500ms BLE write timeout tears down stale BLE connection and broadcasts disconnect.
- 60s idle BLE auto-disconnect when all WS clients leave (releases R1 for direct phone BLE).
- Startup 6-char random token auth, Origin check (CSWSH protection), max_msg_size,
  client cap, per-IP auth failure rate limit, security headers, and minimal /api/health.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import secrets
import signal
import string
import time
from collections import deque
from pathlib import Path
from typing import Awaitable, Callable, Protocol
from urllib.parse import urlparse

from aiohttp import WSMsgType, web

from bridge.blufi import (
    DEFAULT_BLUFI_MAX_CHUNK,
    MAX_FRAGMENTED_PAYLOAD_BYTES,
    encode_blufi_frames,
    max_chunk_for_mtu,
    wrap_blufi_frame,
)
from bridge.net import pick_lan_ip

UUID_SERVICE = "0000ffff-0000-1000-8000-00805f9b34fb"
UUID_WRITE = "0000ff01-0000-1000-8000-00805f9b34fb"
UUID_NOTIFY = "0000ff02-0000-1000-8000-00805f9b34fb"
DEFAULT_NAME_PREFIX = "小帮R1"
DEFAULT_CACHED_ADDR: str | None = None

ALLOWED_OPCODES = frozenset({0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49})
STOP_PAYLOAD = bytes([0x41, 0x00, 0x00])
MOTOR_WATCHDOG_SEC = 0.6
ESTOP_COOLDOWN_SEC = 0.5
BLE_WRITE_TIMEOUT_SEC = 1.5
MAX_FRAGMENT_TOTAL_SEC = 12.0
IDLE_DISCONNECT_SEC = 60.0
MAX_WS_CLIENTS = 8
MAX_WS_MSG_BYTES = 4096
MAX_WS_PENDING_COMMANDS = 16
MAX_WS_PRIORITY_TASKS = 8
AUTH_FAIL_WINDOW_SEC = 60.0
AUTH_FAIL_LIMIT = 10


def _to_signed_int8(b: int) -> int:
    return b - 256 if b >= 128 else b


def validate_payload(payload: bytes) -> None:
    """Validate allowed opcodes, fixed lengths, and safety bounds without duplicating encoding."""
    n = len(payload)
    if n < 1:
        raise ValueError("Payload 长度必须大于 0")

    op = payload[0]
    if op not in ALLOWED_OPCODES:
        raise ValueError(f"不允许的指令操作码: 0x{op:02x}")

    if op == 0x43:
        if n > MAX_FRAGMENTED_PAYLOAD_BYTES:
            raise ValueError(
                f"语音指令 0x43 长度超出上限 {MAX_FRAGMENTED_PAYLOAD_BYTES} 字节（当前 {n}）"
            )
        if n < 4:
            raise ValueError("语音指令 0x43 长度不足")
        voice_len = payload[1]
        if not (1 <= voice_len <= 64) or n <= 2 + voice_len:
            raise ValueError("语音指令音色长度或文本字段无效")
        return

    if n > 255:
        raise ValueError(f"指令 0x{op:02x} 长度必须在 1..255 字节之间（当前 {n}）")

    if op in (0x40, 0x44, 0x48, 0x49):
        if n != 1:
            raise ValueError(f"指令 0x{op:02x} 必须为 1 字节")
    elif op == 0x41:
        if n != 3:
            raise ValueError("电机指令 0x41 必须严格为 3 字节")
        left = _to_signed_int8(payload[1])
        right = _to_signed_int8(payload[2])
        if not (-100 <= left <= 100 and -100 <= right <= 100):
            raise ValueError(f"电机速度超出安全范围 -100..100: ({left}, {right})")
    elif op == 0x42:
        if n != 2:
            raise ValueError("AI 对话指令 0x42 必须为 2 字节（含角色号）")
    elif op == 0x45:
        if n != 4:
            raise ValueError("单点指令 0x45 必须为 4 字节")
        x, y, on = payload[1], payload[2], payload[3]
        if not (0 <= x < 15 and 0 <= y < 8 and on in (0, 1)):
            raise ValueError("单点指令坐标或开关值越界")
    elif op == 0x46:
        if n < 3:
            raise ValueError("滚动文字指令 0x46 长度不足")
        if not (1 <= payload[1] <= 15):
            raise ValueError("滚动文字亮度须在 1..15 之间")
    elif op == 0x47:
        if n != 17:
            raise ValueError("点阵图案指令 0x47 必须为 17 字节")
        if not (1 <= payload[1] <= 15):
            raise ValueError("点阵亮度须在 1..15 之间")


def generate_access_token(length: int = 6) -> str:
    alphabet = string.ascii_lowercase + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def is_same_origin(origin: str | None, request_host: str) -> bool:
    """CSWSH guard: if Origin header is present, require http(s) and exact host match."""
    if not origin:
        return True
    parsed = urlparse(origin)
    return parsed.scheme in ("http", "https") and parsed.netloc.lower() == request_host.lower()


class BleAdapter(Protocol):
    @property
    def is_connected(self) -> bool: ...

    @property
    def device_name(self) -> str | None: ...

    async def connect(
        self,
        on_notify: Callable[[bytes], None],
        on_disconnect: Callable[[], None],
    ) -> str: ...

    async def disconnect(self) -> None: ...

    async def write_frame(self, frame: bytes) -> None: ...


class BleakR1Adapter:
    """Real macOS Bleak adapter for 小帮 R1."""

    def __init__(
        self,
        cached_addr: str | None = DEFAULT_CACHED_ADDR,
        name_prefix: str = DEFAULT_NAME_PREFIX,
    ):
        self._cached_addr = cached_addr
        self._name_prefix = name_prefix
        self._client = None
        self._device_name: str | None = None

    @property
    def is_connected(self) -> bool:
        return bool(self._client and self._client.is_connected)

    @property
    def device_name(self) -> str | None:
        return self._device_name

    @property
    def mtu_size(self) -> int | None:
        if self._client and self._client.is_connected:
            val = getattr(self._client, "mtu_size", None)
            if isinstance(val, int) and val >= 23:
                return val
        return None

    async def connect(
        self,
        on_notify: Callable[[bytes], None],
        on_disconnect: Callable[[], None],
    ) -> str:
        from bleak import BleakClient, BleakScanner

        if self.is_connected:
            return self._device_name or self._name_prefix

        def _disc(disconnected_client):
            # Ignore stale disconnect callbacks from superseded BleakClient instances
            if disconnected_client is not self._client:
                return
            self._client = None
            self._device_name = None
            on_disconnect()

        target = None
        name = self._name_prefix
        devices = await BleakScanner.discover(timeout=4.0)
        for dev in devices:
            if (dev.name or "").startswith(self._name_prefix):
                target = dev
                name = dev.name or self._name_prefix
                break

        connect_timeout = 8.0
        if target is None and self._cached_addr:
            target = self._cached_addr
            name = f"{self._name_prefix} (cached)"
            connect_timeout = 5.0

        if target is None:
            raise RuntimeError("未扫描到小帮 R1，请确认已开机且未被手机占用蓝牙")

        client = BleakClient(target, timeout=connect_timeout, disconnected_callback=_disc)
        await client.connect()
        try:
            await client.start_notify(
                UUID_NOTIFY, lambda _sender, data: on_notify(bytes(data))
            )
        except BaseException:
            try:
                await client.disconnect()
            except Exception:
                pass
            raise

        if not client.is_connected:
            raise RuntimeError("连接后设备已断开，请重试")

        self._client = client
        self._device_name = name
        return name

    async def disconnect(self) -> None:
        client = self._client
        self._client = None
        self._device_name = None
        if client and client.is_connected:
            try:
                await client.stop_notify(UUID_NOTIFY)
            except Exception:
                pass
            await client.disconnect()

    async def write_frame(self, frame: bytes) -> None:
        if not self._client or not self._client.is_connected:
            raise RuntimeError("小帮 R1 尚未连接")
        await self._client.write_gatt_char(UUID_WRITE, frame, response=True)


class R1BridgeCore:
    """Stateful BLE session coordinator with atomic watchdog, authoritative seq, and global estop."""

    def __init__(
        self,
        ble: BleAdapter,
        *,
        watchdog_sec: float = MOTOR_WATCHDOG_SEC,
        estop_cooldown_sec: float = ESTOP_COOLDOWN_SEC,
        write_timeout_sec: float = BLE_WRITE_TIMEOUT_SEC,
        max_fragment_total_sec: float = MAX_FRAGMENT_TOTAL_SEC,
        idle_disconnect_sec: float = IDLE_DISCONNECT_SEC,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.ble = ble
        self.watchdog_sec = watchdog_sec
        self.estop_cooldown_sec = estop_cooldown_sec
        self.write_timeout_sec = write_timeout_sec
        self.max_fragment_total_sec = max_fragment_total_sec
        self.idle_disconnect_sec = idle_disconnect_sec
        self.clock = clock

        self.seq = 0
        self.active_driver_id: str | None = None
        self.estop_until = 0.0
        self._estop_epoch = 0
        self._preempt_epoch = 0

        self._ble_lock = asyncio.Lock()
        self._clients: dict[str, Callable[[dict], Awaitable[None]]] = {}
        self._watchdog_task: asyncio.Task | None = None
        self._idle_task: asyncio.Task | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    @property
    def client_count(self) -> int:
        return len(self._clients)

    def status_dict(self, message: str | None = None, client_id: str | None = None) -> dict:
        data: dict = {
            "type": "status",
            "bleConnected": self.ble.is_connected,
            "deviceName": self.ble.device_name,
            "clientCount": len(self._clients),
        }
        if client_id is not None:
            data["clientId"] = client_id
        if message:
            data["message"] = message
        return data

    def register_client(
        self, client_id: str, sender: Callable[[dict], Awaitable[None]]
    ) -> None:
        self._loop = asyncio.get_running_loop()
        self._clients[client_id] = sender
        self._cancel_idle_disconnect()

    def begin_preempt(self) -> None:
        """Synchronously signal any in-flight multi-fragment write to abort remaining fragments."""
        self._preempt_epoch += 1

    def begin_emergency_preempt(self) -> None:
        """Synchronously advance estop + preempt epochs and cooldown before acquiring _ble_lock."""
        self._estop_epoch += 1
        self._preempt_epoch += 1
        self.estop_until = self.clock() + self.estop_cooldown_sec

    async def unregister_client(self, client_id: str) -> None:
        self._clients.pop(client_id, None)
        if self.active_driver_id == client_id:
            self._preempt_epoch += 1
        async with self._ble_lock:
            # Only stop robot if the ACTIVE driver disconnected (observer leaving never interrupts)
            if self.active_driver_id == client_id:
                self.active_driver_id = None
                await self._safe_stop_unlocked(
                    "控车端断连后停车写入失败，已安全断开蓝牙", raise_on_fail=False
                )
            if not self._clients and self.ble.is_connected:
                self._schedule_idle_disconnect()
        await self.broadcast(self.status_dict())

    async def connect_ble(self) -> str:
        self._loop = asyncio.get_running_loop()
        async with self._ble_lock:
            if self.ble.is_connected:
                return self.ble.device_name or DEFAULT_NAME_PREFIX
            name = await self.ble.connect(
                on_notify=self._handle_ble_notify,
                on_disconnect=self._handle_ble_disconnect,
            )
            self.seq = 0
            self.active_driver_id = None
        await self.broadcast(self.status_dict("已连接小帮 R1"))
        return name

    async def disconnect_ble(self, reason: str = "已断开释放蓝牙") -> None:
        self._preempt_epoch += 1
        async with self._ble_lock:
            self._cancel_watchdog()
            self._cancel_idle_disconnect()
            self.active_driver_id = None
            if self.ble.is_connected:
                try:
                    await self._write_payload_unlocked(STOP_PAYLOAD)
                except Exception:
                    pass
                await self.ble.disconnect()
            self.seq = 0
        await self.broadcast(self.status_dict(reason))

    async def send_payload(self, client_id: str, payload: bytes) -> None:
        validate_payload(payload)
        is_motor = payload[0] == 0x41
        is_nonzero_motor = is_motor and (payload[1] != 0 or payload[2] != 0)
        is_normal_stop = is_motor and not is_nonzero_motor
        is_control_interrupt = payload[0] in (0x40, 0x42, 0x48, 0x49)

        # Double-check cooldown BEFORE acquiring lock so a frame submitted during cooldown
        # cannot wait out the lock and execute after estop_until expires.
        if is_nonzero_motor and self.clock() < self.estop_until:
            return
        if (is_normal_stop and self.active_driver_id == client_id) or (
            is_control_interrupt and self.active_driver_id is not None
        ):
            self._preempt_epoch += 1
        req_epoch = self._estop_epoch
        req_preempt = self._preempt_epoch
        broadcast_estop_source: str | None = None

        try:
            async with self._ble_lock:
                # Atomic lock-guarded cooldown & epoch check eliminates TOCTOU races
                if is_nonzero_motor and (
                    req_epoch != self._estop_epoch or self.clock() < self.estop_until
                ):
                    return

                # If another (or any) client is actively driving when reset/AI command arrives,
                # atomically stop motors, invalidate stale motor heartbeats, and broadcast estop first.
                if is_control_interrupt and self.active_driver_id is not None:
                    self._estop_epoch += 1
                    self._preempt_epoch += 1
                    self.estop_until = self.clock() + self.estop_cooldown_sec
                    self.active_driver_id = None
                    broadcast_estop_source = f"{client_id}_control"
                    await self._safe_stop_unlocked(
                        "切换 AI/复位前停车失败，已安全断开蓝牙", raise_on_fail=True
                    )
                    self._estop_epoch += 1
                    self.estop_until = self.clock() + self.estop_cooldown_sec

                try:
                    abort_fn = (
                        (
                            lambda: req_epoch != self._estop_epoch
                            or req_preempt != self._preempt_epoch
                        )
                        if broadcast_estop_source is None and not is_motor
                        else None
                    )
                    await self._write_payload_unlocked(payload, abort_check=abort_fn)
                finally:
                    # If this control command interrupted an active driver and the control write itself
                    # outlasted cooldown, re-advance epoch & refresh cooldown BEFORE releasing lock!
                    if broadcast_estop_source is not None:
                        self._estop_epoch += 1
                        self.estop_until = self.clock() + self.estop_cooldown_sec

                if is_nonzero_motor:
                    self.active_driver_id = client_id
                    self._reset_watchdog()
                elif is_motor:
                    # Normal explicit stop (0, 0) — clears watchdog without starting estop cooldown
                    self.active_driver_id = None
                    self._cancel_watchdog()
        finally:
            if broadcast_estop_source is not None:
                await self.broadcast(
                    {"type": "emergency_stop", "source": broadcast_estop_source}
                )

    async def emergency_stop(self, source: str) -> None:
        # Advance epoch & cooldown BEFORE acquiring lock so queued motor frames are rejected
        # and any in-flight multi-fragment write aborts immediately
        self.begin_emergency_preempt()
        try:
            async with self._ble_lock:
                self.active_driver_id = None
                await self._safe_stop_unlocked(
                    "急停写入失败，已安全断开蓝牙", raise_on_fail=True
                )
                # Re-advance epoch and start full cooldown AFTER STOP finishes writing
                self._estop_epoch += 1
                self.estop_until = self.clock() + self.estop_cooldown_sec
        finally:
            # Always broadcast emergency_stop to all online clients even if BLE write threw
            await self.broadcast({"type": "emergency_stop", "source": source})

    async def _safe_stop_unlocked(
        self, disconnect_reason: str, *, raise_on_fail: bool
    ) -> bool:
        """Write STOP while keeping watchdog alive; retry once, else safe-disconnect BLE."""
        if not self.ble.is_connected:
            self._cancel_watchdog()
            return True

        try:
            await self._write_payload_unlocked(STOP_PAYLOAD)
        except Exception:
            if self.ble.is_connected:
                try:
                    await self._write_payload_unlocked(STOP_PAYLOAD)
                except Exception:
                    self._cancel_watchdog()
                    self.active_driver_id = None
                    self.seq = 0
                    try:
                        await self.ble.disconnect()
                    except Exception:
                        pass
                    if self._loop and self._loop.is_running():
                        asyncio.create_task(
                            self.broadcast(self.status_dict(disconnect_reason))
                        )
                    if raise_on_fail:
                        raise
                    return False
            else:
                self._cancel_watchdog()
                if raise_on_fail:
                    raise
                return False

        self._cancel_watchdog()
        return True

    async def shutdown(self) -> None:
        await self.disconnect_ble("桥接服务已关闭")

    async def broadcast(self, msg: dict) -> None:
        dead: list[str] = []
        for cid, sender in list(self._clients.items()):
            try:
                await sender(msg)
            except Exception:
                dead.append(cid)
        for cid in dead:
            self._clients.pop(cid, None)

    def _max_chunk(self) -> int:
        return max_chunk_for_mtu(getattr(self.ble, "mtu_size", None))

    async def _teardown_on_ble_fault_unlocked(self, reason: str) -> None:
        self._cancel_watchdog()
        self.active_driver_id = None
        self.seq = 0
        try:
            await self.ble.disconnect()
        except Exception:
            pass
        if self._loop and self._loop.is_running():
            asyncio.create_task(self.broadcast(self.status_dict(reason)))

    async def _write_payload_unlocked(
        self,
        payload: bytes,
        abort_check: Callable[[], bool] | None = None,
    ) -> None:
        if not self.ble.is_connected:
            raise RuntimeError("小帮 R1 尚未连接")

        frames = encode_blufi_frames(payload, self.seq, max_chunk=self._max_chunk())
        is_multi = len(frames) > 1
        started = self.clock() if is_multi else 0.0
        for idx, frame in enumerate(frames):
            if not self.ble.is_connected:
                if idx > 0:
                    self._cancel_watchdog()
                    self.active_driver_id = None
                    self.seq = 0
                raise RuntimeError("小帮 R1 尚未连接")

            if is_multi and abort_check is not None and abort_check():
                if idx > 0:
                    await self._teardown_on_ble_fault_unlocked(
                        "分片发送中途被安全指令中止，已安全重置蓝牙连接"
                    )
                raise RuntimeError("分片发送已被安全指令中止")

            step_timeout = self.write_timeout_sec
            if is_multi:
                remaining = self.max_fragment_total_sec - (self.clock() - started)
                if remaining <= 0:
                    await self._teardown_on_ble_fault_unlocked(
                        "多分片写入总耗时超时，已安全断开蓝牙"
                    )
                    raise TimeoutError("多分片写入总耗时超时，已安全断开蓝牙")
                step_timeout = min(step_timeout, remaining)

            try:
                await asyncio.wait_for(
                    self.ble.write_frame(frame), timeout=step_timeout
                )
            except asyncio.CancelledError:
                # Must shield cleanup because CancelledError inherits from BaseException (not Exception)
                if is_multi or idx > 0:
                    self._cancel_watchdog()
                    self.active_driver_id = None
                    self.seq = 0
                    try:
                        await asyncio.shield(
                            self._teardown_on_ble_fault_unlocked(
                                "分片发送因连接取消中止，已安全重置蓝牙连接"
                            )
                        )
                    except BaseException:
                        pass
                raise
            except asyncio.TimeoutError:
                reason = (
                    "多分片写入总耗时超时，已安全断开蓝牙"
                    if is_multi and (self.clock() - started) >= self.max_fragment_total_sec
                    else "蓝牙写入超时，已断开连接"
                )
                await self._teardown_on_ble_fault_unlocked(reason)
                raise TimeoutError(reason) from None
            except Exception:
                if idx > 0:
                    await self._teardown_on_ble_fault_unlocked(
                        "分片中途写入失败，已安全重置蓝牙连接"
                    )
                raise

            # Increment seq ONLY after each fragment write succeeds
            self.seq = (self.seq + 1) & 0xFF

    def _handle_ble_notify(self, data: bytes) -> None:
        if self._loop and self._loop.is_running():
            self._loop.call_soon_threadsafe(
                lambda: asyncio.create_task(
                    self.broadcast({"type": "notify", "hex": data.hex()})
                )
            )

    def _handle_ble_disconnect(self) -> None:
        def _on_loop():
            self._cancel_watchdog()
            self.active_driver_id = None
            self.seq = 0
            asyncio.create_task(
                self.broadcast(self.status_dict("小帮 R1 蓝牙已断开"))
            )

        if self._loop and self._loop.is_running():
            self._loop.call_soon_threadsafe(_on_loop)
        else:
            self._cancel_watchdog()
            self.active_driver_id = None
            self.seq = 0

    def _reset_watchdog(self) -> None:
        self._cancel_watchdog()
        self._watchdog_task = asyncio.create_task(self._watchdog_fire())

    def _cancel_watchdog(self) -> None:
        task = self._watchdog_task
        self._watchdog_task = None
        if task and not task.done():
            # Never self-cancel when called from inside _watchdog_fire itself
            try:
                if task is asyncio.current_task():
                    return
            except RuntimeError:
                pass
            task.cancel()

    async def _watchdog_fire(self) -> None:
        try:
            await asyncio.sleep(self.watchdog_sec)
            # Preempt any in-flight multi-fragment write BEFORE acquiring _ble_lock
            self._preempt_epoch += 1
            async with self._ble_lock:
                self.active_driver_id = None
                await self._safe_stop_unlocked(
                    "看门狗停车写入失败，已安全断开蓝牙", raise_on_fail=False
                )
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    def _schedule_idle_disconnect(self) -> None:
        self._cancel_idle_disconnect()
        self._idle_task = asyncio.create_task(self._idle_disconnect_fire())

    def _cancel_idle_disconnect(self) -> None:
        task = self._idle_task
        self._idle_task = None
        if task and not task.done():
            try:
                if task is asyncio.current_task():
                    return
            except RuntimeError:
                pass
            task.cancel()

    async def _idle_disconnect_fire(self) -> None:
        try:
            await asyncio.sleep(self.idle_disconnect_sec)
        except asyncio.CancelledError:
            return
        # Re-check under lock so a newly arriving client cannot be cut mid-disconnect
        should_broadcast = False
        async with self._ble_lock:
            if not self._clients and self.ble.is_connected:
                self._cancel_watchdog()
                self.active_driver_id = None
                try:
                    await self._write_payload_unlocked(STOP_PAYLOAD)
                except Exception:
                    pass
                await self.ble.disconnect()
                self.seq = 0
                should_broadcast = True
        if should_broadcast:
            await self.broadcast(self.status_dict("无设备在线超过 60 秒，已自动释放蓝牙"))


CORE_KEY = web.AppKey("core", R1BridgeCore)
TOKEN_KEY = web.AppKey("token", str)


_CSP_HEADER = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:* ws: wss:; "
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
)


def _apply_security_headers(headers) -> None:
    headers.setdefault("X-Content-Type-Options", "nosniff")
    headers.setdefault("X-Frame-Options", "DENY")
    headers.setdefault("Referrer-Policy", "no-referrer")
    headers.setdefault("Content-Security-Policy", _CSP_HEADER)


@web.middleware
async def security_headers_middleware(
    request: web.Request, handler: Callable[[web.Request], Awaitable[web.StreamResponse]]
) -> web.StreamResponse:
    try:
        resp = await handler(request)
    except web.HTTPException as exc:
        _apply_security_headers(exc.headers)
        raise
    _apply_security_headers(resp.headers)
    return resp


def create_app(
    core: R1BridgeCore,
    *,
    token: str,
    dist_dir: Path,
    max_clients: int = MAX_WS_CLIENTS,
) -> web.Application:
    app = web.Application(middlewares=[security_headers_middleware])
    app[CORE_KEY] = core
    app[TOKEN_KEY] = token
    auth_failures: dict[str, deque[float]] = {}
    ws_cleanup_tasks: set[asyncio.Task] = set()

    def _record_and_check_auth_limit(ip: str) -> bool:
        now = time.monotonic()
        q = auth_failures.setdefault(ip, deque())
        while q and now - q[0] > AUTH_FAIL_WINDOW_SEC:
            q.popleft()
        return len(q) >= AUTH_FAIL_LIMIT

    async def health_handler(_request: web.Request) -> web.Response:
        # Minimal unauthenticated payload; device metadata is sent only over authenticated WS
        return web.json_response(
            {"ok": True, "mode": "bridge"}, headers={"Cache-Control": "no-store"}
        )

    async def ws_handler(request: web.Request) -> web.StreamResponse:
        if not is_same_origin(request.headers.get("Origin"), request.host):
            raise web.HTTPForbidden(text="Origin not allowed")

        peer_ip = request.remote or "unknown"
        if _record_and_check_auth_limit(peer_ip):
            raise web.HTTPTooManyRequests(text="Too many invalid token attempts")

        req_token = request.query.get("token", "")
        if not secrets.compare_digest(req_token, token):
            auth_failures.setdefault(peer_ip, deque()).append(time.monotonic())
            raise web.HTTPForbidden(text="Invalid bridge token")

        if core.client_count >= max_clients:
            raise web.HTTPTooManyRequests(text="Too many connected remote clients")

        ws = web.WebSocketResponse(heartbeat=20.0, max_msg_size=MAX_WS_MSG_BYTES)
        await ws.prepare(request)
        client_id = secrets.token_hex(4)

        send_lock = asyncio.Lock()

        async def _send(msg: dict) -> None:
            async with send_lock:
                if not ws.closed:
                    await ws.send_json(msg)

        core.register_client(client_id, _send)
        await _send(core.status_dict(client_id=client_id))

        cmd_queue: asyncio.Queue[tuple[object, str, bytes | None]] = asyncio.Queue(
            maxsize=MAX_WS_PENDING_COMMANDS
        )
        priority_tasks: set[asyncio.Task] = set()

        async def _drain_cmd_queue(cancel_reason: str) -> None:
            while True:
                try:
                    q_req_id, _q_type, _q_raw = cmd_queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
                cmd_queue.task_done()
                await _send(
                    {
                        "type": "ack",
                        "id": q_req_id,
                        "ok": False,
                        "error": cancel_reason,
                    }
                )

        async def _drop_queued_nonzero_motors() -> None:
            kept: list[tuple[object, str, bytes | None]] = []
            dropped_ids: list[object] = []
            while True:
                try:
                    item = cmd_queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
                cmd_queue.task_done()
                q_req_id, q_type, q_raw = item
                is_nonzero_m = (
                    q_type == "payload"
                    and q_raw is not None
                    and len(q_raw) == 3
                    and q_raw[0] == 0x41
                    and (q_raw[1] != 0 or q_raw[2] != 0)
                )
                if is_nonzero_m:
                    dropped_ids.append(q_req_id)
                else:
                    kept.append(item)
            for item in kept:
                cmd_queue.put_nowait(item)
            for q_req_id in dropped_ids:
                await _send({"type": "ack", "id": q_req_id, "ok": True})

        async def _run_guarded(req_id: object, coro: Awaitable[dict]) -> None:
            try:
                ack_msg = await coro
                await _send(ack_msg)
            except (ValueError, RuntimeError, TimeoutError, asyncio.TimeoutError) as exc:
                await _send(
                    {
                        "type": "ack",
                        "id": req_id,
                        "ok": False,
                        "error": str(exc),
                    }
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                await _send(
                    {
                        "type": "ack",
                        "id": req_id,
                        "ok": False,
                        "error": "桥接服务内部错误",
                    }
                )

        def _spawn_priority(req_id: object, coro: Awaitable[dict]) -> None:
            t = asyncio.create_task(_run_guarded(req_id, coro))
            priority_tasks.add(t)
            t.add_done_callback(priority_tasks.discard)

        async def _exec_connect(req_id: object) -> dict:
            name = await core.connect_ble()
            return {
                "type": "ack",
                "id": req_id,
                "ok": True,
                "bleConnected": True,
                "deviceName": name,
            }

        async def _exec_disconnect(req_id: object) -> dict:
            await core.disconnect_ble()
            return {
                "type": "ack",
                "id": req_id,
                "ok": True,
                "bleConnected": False,
                "deviceName": None,
            }

        async def _exec_payload(req_id: object, raw: bytes) -> dict:
            await core.send_payload(client_id, raw)
            return {"type": "ack", "id": req_id, "ok": True}

        async def _exec_estop(req_id: object) -> dict:
            await core.emergency_stop(client_id)
            return {
                "type": "ack",
                "id": req_id,
                "ok": True,
                "bleConnected": core.ble.is_connected,
            }

        async def _cmd_worker() -> None:
            try:
                while True:
                    req_id, mtype, raw = await cmd_queue.get()
                    try:
                        if mtype == "connect_ble":
                            await _run_guarded(req_id, _exec_connect(req_id))
                        elif mtype == "payload" and raw is not None:
                            await _run_guarded(req_id, _exec_payload(req_id, raw))
                    finally:
                        cmd_queue.task_done()
            except asyncio.CancelledError:
                pass

        worker_task = asyncio.create_task(_cmd_worker())

        async def _cleanup_connection() -> None:
            if core.active_driver_id == client_id:
                core.begin_preempt()
            worker_task.cancel()
            await asyncio.gather(worker_task, return_exceptions=True)
            await core.unregister_client(client_id)
            if priority_tasks:
                await asyncio.gather(*list(priority_tasks), return_exceptions=True)

        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    data = json.loads(msg.data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(data, dict):
                    continue

                req_id = data.get("id")
                mtype = data.get("type")
                if mtype == "emergency_stop":
                    # Never blocked by in-flight multi-fragment send_payload on this same WS
                    core.begin_emergency_preempt()
                    await _drain_cmd_queue("已被急停取消")
                    if len(priority_tasks) >= MAX_WS_PRIORITY_TASKS * 2:
                        await _send(
                            {
                                "type": "ack",
                                "id": req_id,
                                "ok": False,
                                "error": "急停请求过于频繁，请稍候",
                            }
                        )
                    else:
                        _spawn_priority(req_id, _exec_estop(req_id))
                elif mtype == "disconnect_ble":
                    core.begin_preempt()
                    await _drain_cmd_queue("已断开释放蓝牙")
                    if len(priority_tasks) >= MAX_WS_PRIORITY_TASKS:
                        await _send(
                            {
                                "type": "ack",
                                "id": req_id,
                                "ok": False,
                                "error": "优先指令队列繁忙，请稍后再试",
                            }
                        )
                    else:
                        _spawn_priority(req_id, _exec_disconnect(req_id))
                elif mtype == "connect_ble":
                    try:
                        cmd_queue.put_nowait((req_id, "connect_ble", None))
                    except asyncio.QueueFull:
                        await _send(
                            {
                                "type": "ack",
                                "id": req_id,
                                "ok": False,
                                "error": "指令队列繁忙，请稍后再试",
                            }
                        )
                elif mtype == "payload":
                    hex_str = data.get("hex")
                    if not isinstance(hex_str, str) or not hex_str:
                        await _send(
                            {
                                "type": "ack",
                                "id": req_id,
                                "ok": False,
                                "error": "缺少有效的 hex 载荷",
                            }
                        )
                        continue
                    try:
                        raw = bytes.fromhex(hex_str)
                    except ValueError as exc:
                        await _send(
                            {
                                "type": "ack",
                                "id": req_id,
                                "ok": False,
                                "error": str(exc),
                            }
                        )
                        continue
                    is_normal_stop = (
                        len(raw) == 3
                        and raw[0] == 0x41
                        and raw[1] == 0
                        and raw[2] == 0
                    )
                    if is_normal_stop:
                        # Remove any older queued non-zero motor frames so they can never run AFTER this stop!
                        await _drop_queued_nonzero_motors()
                        # Only preempt in-flight multi-fragment writes when THIS client is actively driving
                        if core.active_driver_id == client_id:
                            core.begin_preempt()
                        if len(priority_tasks) < MAX_WS_PRIORITY_TASKS:
                            _spawn_priority(req_id, _exec_payload(req_id, raw))
                        else:
                            await _send(
                                {
                                    "type": "ack",
                                    "id": req_id,
                                    "ok": False,
                                    "error": "优先指令队列繁忙，请稍后再试",
                                }
                            )
                    else:
                        try:
                            cmd_queue.put_nowait((req_id, "payload", raw))
                        except asyncio.QueueFull:
                            await _send(
                                {
                                    "type": "ack",
                                    "id": req_id,
                                    "ok": False,
                                    "error": "指令队列繁忙，请稍后再试",
                                }
                            )
                else:
                    await _send(
                        {
                            "type": "ack",
                            "id": req_id,
                            "ok": False,
                            "error": f"未知指令类型: {mtype}",
                        }
                    )
        finally:
            # Always run full cleanup in a shielded background task so aiohttp task cancellation
            # on abrupt disconnect can NEVER skip worker teardown or core.unregister_client().
            cleanup_task = asyncio.create_task(_cleanup_connection())
            ws_cleanup_tasks.add(cleanup_task)
            cleanup_task.add_done_callback(ws_cleanup_tasks.discard)
            await asyncio.shield(cleanup_task)

        return ws

    async def index_handler(_request: web.Request) -> web.StreamResponse:
        index_file = dist_dir / "index.html"
        if not index_file.exists():
            return web.Response(
                text="Frontend not built yet. Run: cd web && npm run build",
                status=503,
            )
        return web.FileResponse(index_file, headers={"Cache-Control": "no-store"})

    app.router.add_get("/api/health", health_handler)
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/", index_handler)
    if dist_dir.exists():
        app.router.add_static("/", dist_dir, show_index=False)

    async def _on_shutdown(_app: web.Application) -> None:
        await core.shutdown()

    app.on_shutdown.append(_on_shutdown)
    return app


def print_terminal_qr(url: str) -> None:
    try:
        import qrcode

        qr = qrcode.QRCode(border=1)
        qr.add_data(url)
        qr.make(fit=True)
        qr.print_ascii(invert=True)
    except Exception:
        print(f"(QR render skipped) URL: {url}")


async def run_server(
    host_bind: str | None,
    port: int,
    display_host: str | None,
    dist_dir: Path,
    ble_addr: str | None = None,
) -> None:
    lan_ip = pick_lan_ip(display_host)
    token = generate_access_token(6)
    core = R1BridgeCore(BleakR1Adapter(cached_addr=ble_addr))
    app = create_app(core, token=token, dist_dir=dist_dir)

    # Disable aiohttp plain-text URL access logs so ?token=... is never leaked into logs
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()

    # Bind ONLY physical LAN IP + localhost by default so VPN/TUN interfaces are not exposed
    bind_hosts = [host_bind] if host_bind else list(dict.fromkeys([lan_ip, "127.0.0.1"]))
    for h in bind_hosts:
        site = web.TCPSite(runner, host=h, port=port)
        await site.start()

    url = f"http://{lan_ip}:{port}/?token={token}"
    print("=" * 56)
    print(" 小帮 R1 Mac 桥接遥控服务已启动")
    print(f" 手机/平板同 Wi-Fi 扫码或打开：\n   {url}")
    print(f" 本机预览：\n   http://127.0.0.1:{port}/?token={token}")
    print(" 按 Ctrl+C 停止（停止前会自动发停车指令并释放蓝牙）")
    print("=" * 56)
    print_terminal_qr(url)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    await stop_event.wait()
    print("\n正在安全停车并关闭桥接服务...")
    await runner.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description="小帮 R1 Mac 本地 BLE 桥接服务")
    parser.add_argument(
        "--bind",
        default=None,
        help="监听地址（默认仅绑定物理局域网 IP + 127.0.0.1；如需全网卡可传 0.0.0.0）",
    )
    parser.add_argument("--host", default=None, help="手动指定二维码展示的局域网 IP")
    parser.add_argument("--port", type=int, default=8765, help="端口（默认 8765）")
    parser.add_argument(
        "--ble-addr",
        default=os.environ.get("R1_BLE_ADDR") or None,
        help="可选：指定缓存的小帮 R1 蓝牙地址/UUID（也可通过 R1_BLE_ADDR 环境变量传入）",
    )
    parser.add_argument(
        "--dist",
        default=str(Path(__file__).resolve().parent.parent / "web" / "dist"),
        help="前端构建目录",
    )
    args = parser.parse_args()
    asyncio.run(run_server(args.bind, args.port, args.host, Path(args.dist), args.ble_addr))


if __name__ == "__main__":
    main()
