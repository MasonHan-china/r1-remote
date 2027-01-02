import asyncio
import tempfile
import unittest
from pathlib import Path

from aiohttp.test_utils import AioHTTPTestCase

from bridge.blufi import (
    BLUFI_CTRL_FRAG,
    BLUFI_CTRL_NONE,
    MAX_FRAGMENTED_PAYLOAD_BYTES,
    SAFE_TTS_SEGMENT_BYTES,
    encode_blufi_frames,
    split_tts_segments,
)
from bridge.net import is_valid_lan_ipv4, parse_ifconfig_ipv4, select_best_lan_ip
from bridge.server import (
    R1BridgeCore,
    create_app,
    is_same_origin,
    validate_payload,
    wrap_blufi_frame,
)
from r1 import R1Robot


class FakeBleAdapter:
    def __init__(
        self,
        fail_once: bool = False,
        always_fail_write: bool = False,
        write_delay: float = 0.0,
        hang_write: bool = False,
        mtu_size: int | None = None,
        fail_on_write_index: int | None = None,
    ):
        self._connected = False
        self._name: str | None = None
        self.frames: list[bytes] = []
        self.fail_once = fail_once
        self.always_fail_write = always_fail_write
        self.write_delay = write_delay
        self.hang_write = hang_write
        self.mtu_size = mtu_size
        self.fail_on_write_index = fail_on_write_index
        self._write_counter = 0
        self.disconnect_calls = 0
        self.on_notify = None
        self.on_disconnect = None

    @property
    def is_connected(self) -> bool:
        return self._connected

    @property
    def device_name(self) -> str | None:
        return self._name

    async def connect(self, on_notify, on_disconnect) -> str:
        self._connected = True
        self._name = "小帮R1-FAKE"
        self.on_notify = on_notify
        self.on_disconnect = on_disconnect
        return self._name

    async def disconnect(self) -> None:
        # Yield to event loop so real async cancellation bugs (e.g. task self-cancel) surface in tests
        await asyncio.sleep(0)
        self.disconnect_calls += 1
        self._connected = False
        self._name = None

    async def write_frame(self, frame: bytes) -> None:
        self._write_counter += 1
        if self.hang_write:
            await asyncio.sleep(10.0)
        if self.write_delay > 0:
            await asyncio.sleep(self.write_delay)
        if self.always_fail_write:
            raise RuntimeError("persistent ble write error")
        if self.fail_on_write_index is not None and self._write_counter == self.fail_on_write_index:
            raise RuntimeError("mid-fragment write failure")
        if self.fail_once:
            self.fail_once = False
            raise RuntimeError("transient ble write failure")
        self.frames.append(frame)


class NetAndValidationTests(unittest.TestCase):
    def test_filters_flclash_tun_and_prefers_en0(self):
        self.assertFalse(is_valid_lan_ipv4("198.18.0.1"))
        self.assertFalse(is_valid_lan_ipv4("198.19.255.254"))
        self.assertFalse(is_valid_lan_ipv4("127.0.0.1"))
        self.assertFalse(is_valid_lan_ipv4("169.254.10.2"))
        self.assertTrue(is_valid_lan_ipv4("192.168.1.10"))
        self.assertTrue(is_valid_lan_ipv4("10.0.0.5"))

        sample_ifconfig = """
lo0: flags=8049<UP,LOOPBACK> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
utun4: flags=8051<UP,POINTOPOINT> mtu 1500
\tinet 198.18.0.1 --> 198.18.0.2 netmask 0xffff0000
en0: flags=8863<UP,BROADCAST> mtu 1500
\tinet 192.168.1.10 netmask 0xffffff00
"""
        parsed = parse_ifconfig_ipv4(sample_ifconfig)
        self.assertEqual(select_best_lan_ip(parsed), "192.168.1.10")

    def test_payload_whitelist_and_all_opcode_bounds(self):
        # Valid payloads
        validate_payload(bytes([0x40]))
        validate_payload(bytes([0x41, 50, 206]))
        validate_payload(bytes([0x42, 0]))
        validate_payload(bytes([0x42, 5]))
        validate_payload(bytes([0x43, 1, 0x61, 0x62]))
        # 0x43 fragmented payload allowed up to MAX_FRAGMENTED_PAYLOAD_BYTES (1024)
        validate_payload(bytes([0x43, 12]) + b"longqiang_v2" + b"a" * (MAX_FRAGMENTED_PAYLOAD_BYTES - 14))
        validate_payload(bytes([0x44]))
        validate_payload(bytes([0x45, 14, 7, 1]))
        validate_payload(bytes([0x46, 3, 0x48, 0x69]))
        validate_payload(bytes([0x47, 3]) + bytes(15))
        validate_payload(bytes([0x48]))
        validate_payload(bytes([0x49]))

        # Disallowed opcodes & empty/oversize payloads
        for bad in (
            b"",
            bytes([0x43, 12]) + b"longqiang_v2" + b"a" * (MAX_FRAGMENTED_PAYLOAD_BYTES - 13),
            bytes([0x46, 3]) + b"a" * 254,
            bytes([0x42]),                # 0x42 missing roleId
            bytes([0x42, 0x01, 0x02]),    # 0x42 must be 2B
            bytes([0x48, 0x00]),          # 0x48 must be 1B
            bytes([0x49, 0x00]),          # 0x49 must be 1B
            bytes([0x4A]),                # unknown opcode
            bytes([0x99]),
            bytes([0x40, 0x00]),          # 0x40 must be 1B
            bytes([0x44, 0x00]),          # 0x44 must be 1B
            bytes([0x41, 50, 50, 0]),     # 0x41 must be 3B
            bytes([0x41, 120, 0]),        # speed > 100
            bytes([0x41, 136, 0]),        # speed < -100
            bytes([0x43, 0, 0x61, 0x62]), # voice_len == 0
            bytes([0x43, 5, 0x61, 0x62]), # missing text after voice
            bytes([0x45, 15, 0, 1]),      # x >= 15
            bytes([0x45, 0, 8, 1]),       # y >= 8
            bytes([0x45, 0, 0, 2]),       # on not in (0,1)
            bytes([0x46, 0, 0x41]),       # brightness == 0
            bytes([0x46, 16, 0x41]),      # brightness > 15
            bytes([0x47, 3]) + bytes(14), # bitmap != 17B
            bytes([0x47, 0]) + bytes(15), # bitmap brightness == 0
        ):
            with self.assertRaises(ValueError):
                validate_payload(bad)

        self.assertTrue(is_same_origin(None, "192.168.1.10:8765"))
        self.assertTrue(is_same_origin("http://192.168.1.10:8765", "192.168.1.10:8765"))
        self.assertFalse(is_same_origin("https://evil.example", "192.168.1.10:8765"))

    def test_blufi_fragmentation_and_long_tts_segmentation(self):
        # Verified 269B payload at max_chunk=178, start_seq=9
        text_255 = "石" * 85
        payload = bytes([0x43, 12]) + b"longqiang_v2" + text_255.encode("utf-8")
        self.assertEqual(len(payload), 269)
        frames = encode_blufi_frames(payload, start_seq=9, max_chunk=178)
        self.assertEqual(len(frames), 2)
        self.assertEqual(frames[0][:6], bytes([0x4D, BLUFI_CTRL_FRAG, 9, 178, 269 & 0xFF, 269 >> 8]))
        self.assertEqual(len(frames[0]), 182)
        self.assertEqual(frames[1][:4], bytes([0x4D, BLUFI_CTRL_NONE, 10, 93]))
        self.assertEqual(len(frames[1]), 97)
        # Reassemble and compare exact bytes
        reassembled = frames[0][6:] + frames[1][4:]
        self.assertEqual(reassembled, payload)

        # 3+ fragments with seq rollover 255 -> 0 -> 1
        payload_500 = bytes(range(256)) + bytes(range(244))
        frames_3 = encode_blufi_frames(payload_500, start_seq=255, max_chunk=178)
        self.assertEqual(len(frames_3), 3)
        self.assertEqual([f[2] for f in frames_3], [255, 0, 1])
        self.assertEqual([f[1] for f in frames_3], [0x10, 0x10, 0x00])
        self.assertEqual(frames_3[0][4:6], bytes([500 & 0xFF, 500 >> 8]))
        self.assertEqual(frames_3[1][4:6], bytes([(500 - 176) & 0xFF, (500 - 176) >> 8]))
        self.assertEqual(frames_3[0][6:] + frames_3[1][6:] + frames_3[2][4:], payload_500)

        # Long TTS segmentation respects UTF-8 byte ceiling & emoji safety
        segs = split_tts_segments("🚀" * 100, max_bytes=SAFE_TTS_SEGMENT_BYTES)
        self.assertEqual(segs, ["🚀" * 60, "🚀" * 40])
        for s in segs:
            self.assertLessEqual(len(s.encode("utf-8")), SAFE_TTS_SEGMENT_BYTES)


class BridgeCoreTests(unittest.IsolatedAsyncioTestCase):
    async def test_authoritative_seq_rollover_and_nonzero_reconnect_reset(self):
        ble = FakeBleAdapter(fail_once=True)
        core = R1BridgeCore(ble, watchdog_sec=0.5, estop_cooldown_sec=0.2)
        await core.connect_ble()

        # First write fails -> seq MUST NOT increment
        with self.assertRaises(RuntimeError):
            await core.send_payload("c1", bytes([0x40]))
        self.assertEqual(core.seq, 0)

        # Two clients send payloads -> seq increments strictly 0, 1
        await core.send_payload("c1", bytes([0x46, 0x03, 0x48, 0x69]))
        await core.send_payload("c2", bytes([0x44]))
        self.assertEqual(ble.frames[0], wrap_blufi_frame(bytes([0x46, 0x03, 0x48, 0x69]), 0))
        self.assertEqual(ble.frames[1], wrap_blufi_frame(bytes([0x44]), 1))

        # Verify 255 -> 0 rollover
        core.seq = 255
        await core.send_payload("c1", bytes([0x40]))
        self.assertEqual(ble.frames[-1][2], 255)
        self.assertEqual(core.seq, 0)

        # Advance seq to non-zero (2) BEFORE testing disconnect + reconnect reset to 0
        await core.send_payload("c1", bytes([0x40]))
        await core.send_payload("c1", bytes([0x40]))
        self.assertEqual(core.seq, 2)

        await core.disconnect_ble()
        await core.connect_ble()
        self.assertEqual(core.seq, 0)
        await core.send_payload("c1", bytes([0x44]))
        self.assertEqual(ble.frames[-1][2], 0)

    async def test_motor_watchdog_auto_stops_when_heartbeat_missing(self):
        ble = FakeBleAdapter()
        core = R1BridgeCore(ble, watchdog_sec=0.08)
        await core.connect_ble()

        await core.send_payload("driver1", bytes([0x41, 50, 50]))
        self.assertEqual(len(ble.frames), 1)

        await asyncio.sleep(0.14)
        self.assertEqual(len(ble.frames), 2)
        self.assertEqual(ble.frames[1][4:], bytes([0x41, 0, 0]))

    async def test_only_active_driver_disconnect_stops_robot_and_idle_releases_ble(self):
        ble = FakeBleAdapter()
        core = R1BridgeCore(ble, watchdog_sec=1.0, idle_disconnect_sec=0.08)
        msgs = []

        async def sink(m):
            msgs.append(m)

        core.register_client("driver", sink)
        core.register_client("observer", sink)
        await core.connect_ble()
        await core.send_payload("driver", bytes([0x41, 40, 40]))

        await core.unregister_client("observer")
        self.assertEqual(len(ble.frames), 1)

        await core.unregister_client("driver")
        self.assertEqual(ble.frames[-1][4:], bytes([0x41, 0, 0]))

        await asyncio.sleep(0.14)
        self.assertFalse(ble.is_connected)

    async def test_emergency_stop_atomic_against_toctou_and_always_broadcasts_even_on_ble_error(self):
        ble = FakeBleAdapter(write_delay=0.04)
        now = [100.0]
        core = R1BridgeCore(ble, watchdog_sec=1.0, estop_cooldown_sec=0.5, clock=lambda: now[0])
        c1_msgs: list[dict] = []
        c2_msgs: list[dict] = []

        async def s1(m):
            c1_msgs.append(m)

        async def s2(m):
            c2_msgs.append(m)

        core.register_client("phone", s1)
        core.register_client("tablet", s2)
        await core.connect_ble()

        t1 = asyncio.create_task(core.send_payload("tablet", bytes([0x41, 55, 55])))
        await asyncio.sleep(0.005)
        t_stale = asyncio.create_task(core.send_payload("tablet", bytes([0x41, 60, 60])))
        await asyncio.sleep(0.005)
        t_estop = asyncio.create_task(core.emergency_stop("phone"))
        await asyncio.gather(t1, t_stale, t_estop)

        self.assertEqual(ble.frames[-1][4:], bytes([0x41, 0, 0]))
        self.assertIsNone(core.active_driver_id)
        self.assertTrue(any(m.get("type") == "emergency_stop" for m in c1_msgs))
        self.assertTrue(any(m.get("type") == "emergency_stop" for m in c2_msgs))

        # Cooldown enforced then expires
        now[0] += 0.2
        before = len(ble.frames)
        await core.send_payload("tablet", bytes([0x41, 55, 55]))
        self.assertEqual(len(ble.frames), before)
        now[0] += 0.4
        await core.send_payload("tablet", bytes([0x41, 55, 55]))
        self.assertEqual(len(ble.frames), before + 1)
        await core.shutdown()

        # Emergency stop STILL broadcasts AND safe-disconnects BLE if retry also fails
        failing_ble = FakeBleAdapter(always_fail_write=True)
        core_fail = R1BridgeCore(failing_ble)
        broadcasts: list[dict] = []

        async def cap(m):
            broadcasts.append(m)

        core_fail.register_client("tablet", cap)
        await core_fail.connect_ble()
        with self.assertRaises(RuntimeError):
            await core_fail.emergency_stop("phone")
        self.assertTrue(any(m.get("type") == "emergency_stop" for m in broadcasts))
        self.assertFalse(failing_ble.is_connected)
        self.assertEqual(core_fail.seq, 0)

        # Transient single failure on emergency_stop retries and succeeds
        flaky_ble = FakeBleAdapter(fail_once=True)
        core_retry = R1BridgeCore(flaky_ble)
        await core_retry.connect_ble()
        await core_retry.emergency_stop("phone")
        self.assertTrue(flaky_ble.is_connected)
        self.assertEqual(flaky_ble.frames[-1][4:], bytes([0x41, 0, 0]))

    async def test_emergency_stop_cooldown_survives_slow_ble_write_longer_than_cooldown(self):
        # Reproduce Codex scenario: BLE write takes 0.08s > cooldown 0.05s
        ble = FakeBleAdapter(write_delay=0.08)
        core = R1BridgeCore(ble, watchdog_sec=1.0, estop_cooldown_sec=0.05)
        await core.connect_ble()

        t_estop = asyncio.create_task(core.emergency_stop("phone"))
        await asyncio.sleep(0.01)
        # Motor frame submitted DURING slow STOP write must be dropped
        t_during = asyncio.create_task(core.send_payload("tablet", bytes([0x41, 50, 50])))
        await asyncio.gather(t_estop, t_during)
        self.assertEqual(ble.frames[-1][4:], bytes([0x41, 0, 0]))
        self.assertEqual(len(ble.frames), 1)

        # Motor frame submitted 0.02s AFTER STOP finishes is STILL inside fresh 0.05s cooldown
        await asyncio.sleep(0.02)
        await core.send_payload("tablet", bytes([0x41, 55, 55]))
        self.assertEqual(len(ble.frames), 1)

        # After cooldown expires (> 0.05s post-STOP), driving resumes
        await asyncio.sleep(0.04)
        await core.send_payload("tablet", bytes([0x41, 55, 55]))
        self.assertEqual(len(ble.frames), 2)
        await core.shutdown()

    async def test_motor_submitted_during_cooldown_cannot_wait_out_lock_and_run(self):
        # Cooldown = 0.05s; hold lock via 0.08s non-motor frame during cooldown;
        # motor submitted inside cooldown must be rejected immediately (not run after lock frees!)
        ble = FakeBleAdapter(write_delay=0.08)
        core = R1BridgeCore(ble, watchdog_sec=1.0, estop_cooldown_sec=0.05)
        await core.connect_ble()
        await core.emergency_stop("phone")
        self.assertEqual(len(ble.frames), 1)

        t_hold = asyncio.create_task(core.send_payload("c1", bytes([0x44])))
        await asyncio.sleep(0.01)  # still inside 0.05s cooldown while _ble_lock is held
        t_motor = asyncio.create_task(core.send_payload("tablet", bytes([0x41, 60, 60])))
        await asyncio.gather(t_hold, t_motor)

        # Only STOP (410000) and clear (44) ran; motor submitted during cooldown was dropped!
        self.assertEqual([f[4:] for f in ble.frames], [bytes([0x41, 0, 0]), bytes([0x44])])
        await core.shutdown()

    async def test_driver_disconnect_and_watchdog_safe_disconnect_when_stop_write_fails(self):
        # 1. Active driver disconnects while BLE STOP write fails persistently -> must safe-disconnect BLE
        ble1 = FakeBleAdapter()
        core1 = R1BridgeCore(ble1, watchdog_sec=1.0)
        core1.register_client("drv", lambda _m: asyncio.sleep(0))
        await core1.connect_ble()
        await core1.send_payload("drv", bytes([0x41, 50, 50]))
        ble1.always_fail_write = True
        await core1.unregister_client("drv")
        self.assertFalse(ble1.is_connected)
        self.assertEqual(core1.seq, 0)

        # 2. Watchdog fires while BLE STOP write fails persistently (with async-yielding disconnect!)
        ble2 = FakeBleAdapter()
        core2 = R1BridgeCore(ble2, watchdog_sec=0.05)
        await core2.connect_ble()
        await core2.send_payload("drv", bytes([0x41, 50, 50]))
        ble2.always_fail_write = True
        await asyncio.sleep(0.12)
        self.assertFalse(ble2.is_connected)
        self.assertEqual(ble2.disconnect_calls, 1)
        self.assertEqual(core2.seq, 0)

        # 3. Watchdog fires while BLE STOP write hangs and times out (with async-yielding disconnect!)
        ble3 = FakeBleAdapter()
        core3 = R1BridgeCore(ble3, watchdog_sec=0.05, write_timeout_sec=0.04)
        await core3.connect_ble()
        await core3.send_payload("drv", bytes([0x41, 50, 50]))
        ble3.hang_write = True
        await asyncio.sleep(0.16)
        self.assertFalse(ble3.is_connected)
        self.assertGreaterEqual(ble3.disconnect_calls, 1)
        self.assertEqual(core3.seq, 0)

        # 4. Multi-client bridge: phoneB sends 0x42/0x48/0x40 while phoneA is actively driving:
        #    Bridge MUST atomically stop motors, invalidate stale motor frames, broadcast estop, then send AI/reset!
        now = [100.0]
        ble_ai = FakeBleAdapter()
        core_ai = R1BridgeCore(ble_ai, estop_cooldown_sec=0.5, clock=lambda: now[0])
        await core_ai.connect_ble()
        events_ai: list[dict] = []

        async def record_ai(msg: dict):
            events_ai.append(msg)

        core_ai.register_client("phoneA", record_ai)
        core_ai.register_client("phoneB", record_ai)

        await core_ai.send_payload("phoneA", bytes([0x41, 50, 50]))
        await core_ai.send_payload("phoneB", bytes([0x42, 0]))
        # Stale heartbeat from phoneA during 500ms cooldown MUST be dropped!
        await core_ai.send_payload("phoneA", bytes([0x41, 50, 50]))
        self.assertEqual([f[4:] for f in ble_ai.frames], [bytes([0x41, 50, 50]), bytes([0x41, 0, 0]), bytes([0x42, 0])])
        self.assertTrue(any(e.get("type") == "emergency_stop" for e in events_ai))
        self.assertIsNone(core_ai.active_driver_id)

        # 0x49 (xbr1_start) ALSO interrupts active driver atomically
        now[0] += 1.0
        await core_ai.send_payload("phoneA", bytes([0x41, 40, 40]))
        await core_ai.send_payload("phoneB", bytes([0x49]))
        self.assertEqual(
            [f[4:] for f in ble_ai.frames[-3:]],
            [bytes([0x41, 40, 40]), bytes([0x41, 0, 0]), bytes([0x49])],
        )
        self.assertIsNone(core_ai.active_driver_id)
        await core_ai.shutdown()

        # 5. If STOP fails twice before 0x42/0x40, bridge MUST safe-disconnect BLE and NEVER send 0x42!
        ble_fail = FakeBleAdapter()
        core_fail = R1BridgeCore(ble_fail, estop_cooldown_sec=0.5, clock=lambda: now[0])
        await core_fail.connect_ble()
        events_fail: list[dict] = []

        async def record_fail(msg: dict):
            events_fail.append(msg)

        core_fail.register_client("phoneA", record_fail)
        await core_fail.send_payload("phoneA", bytes([0x41, 50, 50]))
        ble_fail.always_fail_write = True
        with self.assertRaises(RuntimeError):
            await core_fail.send_payload("phoneB", bytes([0x42, 0]))
        self.assertFalse(ble_fail.is_connected)
        self.assertFalse(any(f[4:5] == bytes([0x42]) for f in ble_fail.frames))
        self.assertTrue(any(e.get("type") == "emergency_stop" for e in events_fail))
        await core_fail.shutdown()

        # 6. Slow control write (0x42 > 500ms cooldown) MUST still drop stale heartbeat queued during 0x42!
        t_slow = [0.0]
        started_0x42 = asyncio.Event()
        release_0x42 = asyncio.Event()

        class SlowControlBle(FakeBleAdapter):
            async def write_frame(self, frame: bytes) -> None:
                if frame[4] == 0x42:
                    started_0x42.set()
                    await release_0x42.wait()
                await super().write_frame(frame)

        ble_slow = SlowControlBle()
        core_slow = R1BridgeCore(ble_slow, estop_cooldown_sec=0.5, clock=lambda: t_slow[0])
        await core_slow.connect_ble()
        events_slow: list[dict] = []

        async def record_slow(msg: dict):
            events_slow.append(msg)

        core_slow.register_client("A", record_slow)
        await core_slow.send_payload("A", bytes([0x41, 50, 50]))
        ctrl_task = asyncio.create_task(core_slow.send_payload("B", bytes([0x42, 0])))
        await started_0x42.wait()
        # Advance clock past 500ms while 0x42 is still writing, then queue stale heartbeat from A
        t_slow[0] = 0.6
        stale_motor = asyncio.create_task(core_slow.send_payload("A", bytes([0x41, 50, 50])))
        await asyncio.sleep(0)
        release_0x42.set()
        await asyncio.gather(ctrl_task, stale_motor)
        self.assertEqual([f[4:] for f in ble_slow.frames], [bytes([0x41, 50, 50]), bytes([0x41, 0, 0]), bytes([0x42, 0])])
        self.assertIsNone(core_slow.active_driver_id)
        self.assertTrue(any(e.get("type") == "emergency_stop" for e in events_slow))
        await core_slow.shutdown()

    async def test_write_timeout_disconnects_ble_and_shutdown_sends_stop(self):
        ble = FakeBleAdapter(hang_write=True)
        core = R1BridgeCore(ble, write_timeout_sec=0.05)
        await core.connect_ble()

        with self.assertRaises(TimeoutError):
            await core.send_payload("c1", bytes([0x40]))
        self.assertFalse(ble.is_connected)
        self.assertEqual(core.seq, 0)

        ble2 = FakeBleAdapter()
        core2 = R1BridgeCore(ble2)
        await core2.connect_ble()
        await core2.send_payload("c1", bytes([0x41, 45, 45]))
        await core2.shutdown()
        self.assertEqual(ble2.frames[-1][4:], bytes([0x41, 0, 0]))
        self.assertFalse(ble2.is_connected)

    async def test_unexpected_ble_disconnect_callback_resets_seq(self):
        ble = FakeBleAdapter()
        core = R1BridgeCore(ble)
        await core.connect_ble()
        await core.send_payload("c1", bytes([0x40]))
        self.assertEqual(core.seq, 1)

        ble._connected = False
        ble.on_disconnect()
        await asyncio.sleep(0.02)
        self.assertEqual(core.seq, 0)
        self.assertIsNone(core.active_driver_id)

    async def test_fragmented_payload_atomic_under_lock_and_clean_teardown_on_mid_fragment_estop_or_error(self):
        # 1. Atomicity: 3-fragment 0x43 payload cannot be interleaved by concurrent motor heartbeat!
        ble = FakeBleAdapter(write_delay=0.02, mtu_size=185)
        core = R1BridgeCore(ble, watchdog_sec=1.0)
        await core.connect_ble()

        payload_400 = bytes([0x43, 12]) + b"longqiang_v2" + b"a" * 386
        t_tts = asyncio.create_task(core.send_payload("c1", payload_400))
        await asyncio.sleep(0.005)
        t_motor = asyncio.create_task(core.send_payload("c2", bytes([0x41, 50, 50])))
        await asyncio.gather(t_tts, t_motor)

        self.assertEqual(len(ble.frames), 4)
        self.assertEqual([f[1] for f in ble.frames[:3]], [0x10, 0x10, 0x00])
        self.assertEqual([f[2] for f in ble.frames], [0, 1, 2, 3])
        self.assertEqual(ble.frames[3][4:], bytes([0x41, 50, 50]))
        await core.shutdown()

        # 2. Mid-fragment emergency stop aborts frag#1..2 AND disconnects BLE to wipe half-packet!
        ble_es = FakeBleAdapter(write_delay=0.03, mtu_size=185)
        core_es = R1BridgeCore(ble_es, watchdog_sec=1.0)
        await core_es.connect_ble()
        events: list[dict] = []

        async def cap(m):
            events.append(m)

        core_es.register_client("c1", cap)
        t_tts2 = asyncio.create_task(core_es.send_payload("c1", payload_400))
        await asyncio.sleep(0.01)
        t_es = asyncio.create_task(core_es.emergency_stop("c2"))
        with self.assertRaises(RuntimeError):
            await t_tts2
        await t_es
        self.assertEqual(len(ble_es.frames), 1)
        self.assertEqual(ble_es.frames[0][1], 0x10)
        self.assertFalse(ble_es.is_connected)
        self.assertEqual(core_es.seq, 0)
        self.assertTrue(any(e.get("type") == "emergency_stop" for e in events))

        # 3. Mid-fragment write error on frag#2 tears down BLE and resets seq=0
        ble_err = FakeBleAdapter(mtu_size=185, fail_on_write_index=2)
        core_err = R1BridgeCore(ble_err)
        await core_err.connect_ble()
        with self.assertRaises(RuntimeError):
            await core_err.send_payload("c1", payload_400)
        self.assertEqual(len(ble_err.frames), 1)
        self.assertFalse(ble_err.is_connected)
        self.assertEqual(core_err.seq, 0)

        # 4. r1.py R1Robot uses BluFi multi-fragment frames and seq increment per fragment
        class FakeBleak:
            mtu_size = 185
            is_connected = True

            def __init__(self):
                self.written: list[bytes] = []

            async def write_gatt_char(self, _uuid, data, response=True):
                self.written.append(bytes(data))

        robot = R1Robot()
        fake_bleak = FakeBleak()
        robot.client = fake_bleak
        await robot.send_payload(bytes([0x43, 12]) + b"longqiang_v2" + ("石" * 85).encode("utf-8"))
        self.assertEqual(len(fake_bleak.written), 2)
        self.assertEqual(fake_bleak.written[0][1], 0x10)
        self.assertEqual(fake_bleak.written[1][1], 0x00)
        self.assertEqual(robot.seq, 2)

        # 5. Motor watchdog firing during slow multi-fragment write preempts remaining fragments!
        ble_wd = FakeBleAdapter(write_delay=0.05, mtu_size=185)
        core_wd = R1BridgeCore(ble_wd, watchdog_sec=0.03)
        await core_wd.connect_ble()
        await core_wd.send_payload("drv", bytes([0x41, 50, 50]))
        t_long_wd = asyncio.create_task(core_wd.send_payload("c2", payload_400))
        with self.assertRaises(RuntimeError):
            await t_long_wd
        await asyncio.sleep(0.05)
        # Only initial motor frame + frag#0 written before watchdog preempted frag#1..2 and safely disconnected BLE
        self.assertEqual(len(ble_wd.frames), 2)
        self.assertFalse(ble_wd.is_connected)
        self.assertEqual(core_wd.seq, 0)


class BridgeHttpWsTests(AioHTTPTestCase):
    async def get_application(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        dist = Path(self.tmpdir.name)
        (dist / "index.html").write_text("<html>ok</html>", encoding="utf-8")
        self.ble = FakeBleAdapter()
        self.core = R1BridgeCore(self.ble, watchdog_sec=0.5, idle_disconnect_sec=60.0)
        return create_app(self.core, token="abc123", dist_dir=dist, max_clients=2)

    async def tearDownAsync(self):
        await super().tearDownAsync()
        self.tmpdir.cleanup()

    async def test_health_headers_ws_limits_disconnect_rpc_and_dual_broadcast(self):
        resp = await self.client.get("/api/health")
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(resp.headers.get("X-Frame-Options"), "DENY")
        self.assertEqual(resp.headers.get("Referrer-Policy"), "no-referrer")
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")
        self.assertIn("default-src 'self'", resp.headers.get("Content-Security-Policy", ""))
        self.assertIn(
            "connect-src 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:* ws: wss:",
            resp.headers.get("Content-Security-Policy", ""),
        )
        self.assertNotIn("Access-Control-Allow-Origin", resp.headers)
        self.assertEqual(await resp.json(), {"ok": True, "mode": "bridge"})

        # Index has Cache-Control: no-store
        idx = await self.client.get("/")
        self.assertEqual(idx.headers.get("Cache-Control"), "no-store")

        # Cross-origin WS rejected with 403 + security headers
        evil = await self.client.get("/ws?token=abc123", headers={"Origin": "https://evil.example"})
        self.assertEqual(evil.status, 403)
        self.assertEqual(evil.headers.get("X-Content-Type-Options"), "nosniff")

        # Two authenticated WS clients connect; 3rd exceeds max_clients=2 -> 429
        async with (
            self.client.ws_connect("/ws?token=abc123") as ws1,
            self.client.ws_connect("/ws?token=abc123") as ws2,
        ):
            over = await self.client.get("/ws?token=abc123")
            self.assertEqual(over.status, 429)

            st1 = await ws1.receive_json()
            st2 = await ws2.receive_json()
            self.assertEqual(st1["type"], "status")
            self.assertNotEqual(st1["clientId"], st2["clientId"])

            await ws1.send_str("[]")
            await ws1.send_json({"id": "r1", "type": "connect_ble"})
            ack = None
            for _ in range(4):
                msg = await ws1.receive_json()
                if msg.get("type") == "ack" and msg.get("id") == "r1":
                    ack = msg
                    break
            self.assertTrue(ack and ack["ok"])

            await ws1.send_json({"id": "badhex", "type": "payload", "hex": "zzzz"})
            ack_bad = None
            for _ in range(4):
                msg = await ws1.receive_json()
                if msg.get("type") == "ack" and msg.get("id") == "badhex":
                    ack_bad = msg
                    break
            self.assertFalse(ack_bad["ok"])

            await ws1.send_json({"id": "badop", "type": "payload", "hex": "99"})
            self.assertFalse((await ws1.receive_json())["ok"])

            await ws1.send_json({"id": "r2", "type": "payload", "hex": "46034869"})
            self.assertTrue((await ws1.receive_json())["ok"])
            self.assertEqual(self.ble.frames[-1].hex(), "4d00000446034869")

            # Emergency stop broadcasts to ws2 & returns bleConnected in ack
            await ws1.send_json({"id": "r3", "type": "emergency_stop"})
            got_estop = False
            for _ in range(6):
                msg2 = await ws2.receive_json()
                if msg2.get("type") == "emergency_stop":
                    got_estop = True
                    self.assertEqual(msg2["source"], st1["clientId"])
                    break
            self.assertTrue(got_estop)

            # disconnect_ble RPC releases BLE
            await ws1.send_json({"id": "r4", "type": "disconnect_ble"})
            disc_ack = None
            for _ in range(6):
                m = await ws1.receive_json()
                if m.get("type") == "ack" and m.get("id") == "r4":
                    disc_ack = m
                    break
            self.assertTrue(disc_ack and disc_ack["ok"] and disc_ack["bleConnected"] is False)
            self.assertFalse(self.ble.is_connected)

    async def test_auth_failure_rate_limit_returns_429(self):
        for _ in range(10):
            r = await self.client.get("/ws?token=wrong")
            self.assertEqual(r.status, 403)
        limited = await self.client.get("/ws?token=wrong")
        self.assertEqual(limited.status, 429)

    async def test_single_client_ws_emergency_stop_not_blocked_by_inflight_fragmented_payload(self):
        self.ble.mtu_size = 185
        self.ble.write_delay = 0.04
        payload_400 = bytes([0x43, 12]) + b"longqiang_v2" + b"a" * 386

        async with self.client.ws_connect("/ws?token=abc123") as ws:
            _init_status = await ws.receive_json()
            await ws.send_json({"id": "c1", "type": "connect_ble"})
            for _ in range(4):
                m = await ws.receive_json()
                if m.get("type") == "ack" and m.get("id") == "c1":
                    self.assertTrue(m["ok"])
                    break

            # Send 3-fragment payload, then IMMEDIATELY send emergency_stop on the SAME WebSocket!
            await ws.send_json({"id": "p1", "type": "payload", "hex": payload_400.hex()})
            await asyncio.sleep(0.015)
            await ws.send_json({"id": "e1", "type": "emergency_stop"})

            got_estop_ack = False
            got_estop_broadcast = False
            got_payload_fail = False
            for _ in range(10):
                m = await ws.receive_json(timeout=1.0)
                if m.get("type") == "ack" and m.get("id") == "e1":
                    got_estop_ack = bool(m.get("ok"))
                elif m.get("type") == "ack" and m.get("id") == "p1":
                    got_payload_fail = not bool(m.get("ok"))
                elif m.get("type") == "emergency_stop":
                    got_estop_broadcast = True
                if got_estop_ack and got_estop_broadcast and got_payload_fail:
                    break

            self.assertTrue(got_estop_ack)
            self.assertTrue(got_estop_broadcast)
            self.assertTrue(got_payload_fail)
            # Only frag#0 reached wire; frag#1..2 aborted and BLE safely reset!
            self.assertLessEqual(len(self.ble.frames), 1)
            self.assertFalse(self.ble.is_connected)
            self.assertEqual(self.core.seq, 0)

    async def test_ws_disconnect_mid_fragment_tears_down_ble_and_normal_stop_drops_stale_queued_motor(self):
        self.ble.mtu_size = 185
        self.ble.write_delay = 0.04
        payload_400 = bytes([0x43, 12]) + b"longqiang_v2" + b"a" * 386

        # 1. WS disconnects mid-fragment (worker_task CancelledError) -> BLE MUST tear down & seq reset to 0!
        async with self.client.ws_connect("/ws?token=abc123") as ws:
            _st = await ws.receive_json()
            await ws.send_json({"id": "c1", "type": "connect_ble"})
            for _ in range(4):
                m = await ws.receive_json()
                if m.get("type") == "ack" and m.get("id") == "c1":
                    break
            await ws.send_json({"id": "p1", "type": "payload", "hex": payload_400.hex()})
            await asyncio.sleep(0.015)  # frag#0 is mid-write inside worker_task
        await asyncio.sleep(0.08)
        self.assertFalse(self.ble.is_connected)
        self.assertEqual(self.core.seq, 0)

        # 2. Pipelined [slow_0x44, 0x41 60 60, 0x41 00 00]: queued 0x41 60 60 MUST be dropped so motor never restarts!
        self.ble.frames.clear()
        async with self.client.ws_connect("/ws?token=abc123") as ws:
            _st = await ws.receive_json()
            await ws.send_json({"id": "c2", "type": "connect_ble"})
            for _ in range(4):
                m = await ws.receive_json()
                if m.get("type") == "ack" and m.get("id") == "c2":
                    break
            await ws.send_json({"id": "m0", "type": "payload", "hex": "44"})
            await ws.send_json({"id": "m1", "type": "payload", "hex": "413c3c"})
            await ws.send_json({"id": "m2", "type": "payload", "hex": "410000"})
            acks = {}
            for _ in range(10):
                m = await ws.receive_json(timeout=1.0)
                if m.get("type") == "ack" and m.get("id") in ("m0", "m1", "m2"):
                    acks[m["id"]] = m["ok"]
                if len(acks) == 3:
                    break
            self.assertEqual(acks, {"m0": True, "m1": True, "m2": True})
            payloads_sent = [f[4:] for f in self.ble.frames]
            self.assertNotIn(bytes([0x41, 0x3C, 0x3C]), payloads_sent)
            self.assertEqual(payloads_sent[-1], bytes([0x41, 0, 0]))

        # 3. Idle observer sending (0,0) MUST NOT abort another client's multi-fragment 0x43 or disconnect BLE!
        await asyncio.sleep(0.03)
        self.ble.frames.clear()
        self.ble.write_delay = 0.02
        async with (
            self.client.ws_connect("/ws?token=abc123") as ws_tts,
            self.client.ws_connect("/ws?token=abc123") as ws_obs,
        ):
            _s1 = await ws_tts.receive_json()
            _s2 = await ws_obs.receive_json()
            await ws_tts.send_json({"id": "long_ok", "type": "payload", "hex": payload_400.hex()})
            await asyncio.sleep(0.01)
            await ws_obs.send_json({"id": "obs_stop", "type": "payload", "hex": "410000"})
            tts_ok = None
            for _ in range(8):
                m = await ws_tts.receive_json(timeout=1.0)
                if m.get("type") == "ack" and m.get("id") == "long_ok":
                    tts_ok = m["ok"]
                    break
            self.assertTrue(tts_ok)
            self.assertTrue(self.ble.is_connected)
            self.assertEqual([f[1] for f in self.ble.frames[:3]], [0x10, 0x10, 0x00])

        # 4. r1.py text() enforces 253B scroll-text limit
        r = R1Robot()
        with self.assertRaises(ValueError):
            await r.text("a" * 254)


if __name__ == "__main__":
    unittest.main()
