"""Shared ESP32 BluFi custom-data framing (including FRAG 0x10 fragmentation)
and long-TTS punctuation-priority segmentation for Mac Bridge and r1.py CLI.
"""

from __future__ import annotations

import re

BLUFI_CUSTOM_DATA_TYPE = 0x4D
BLUFI_CTRL_NONE = 0x00
BLUFI_CTRL_FRAG = 0x10
MAX_BLUFI_FRAME_DATA_BYTES = 255
DEFAULT_BLUFI_MAX_CHUNK = 178
MAX_FRAGMENTED_PAYLOAD_BYTES = 1024
SAFE_TTS_SEGMENT_BYTES = 240

_CLAUSE_SPLIT_RE = re.compile(r"[^，、：,:…]+(?:[，、：,:…]+[”’」』）)\]]*)?|\S+")
_ASCII_PUNCT_SPACE_AFTER = frozenset(".!?;,:")


def _join_text_units(prev: str, next_unit: str) -> str:
    if not prev:
        return next_unit
    last_ch = prev[-1]
    first_ch = next_unit[0]
    need_space = (
        (last_ch.isascii() and last_ch.isalnum() and first_ch.isascii() and first_ch.isalnum())
        or (last_ch in _ASCII_PUNCT_SPACE_AFTER and first_ch.isascii() and (first_ch.isalnum() or first_ch in "(\"'["))
    )
    return f"{prev} {next_unit}" if need_space else f"{prev}{next_unit}"


def max_chunk_for_mtu(mtu: int | None) -> int:
    """Compute safe BluFi data_len per BLE ATT write (ATT 3B + BluFi header 4B = 7B)."""
    if isinstance(mtu, int) and mtu >= 23:
        return min(MAX_BLUFI_FRAME_DATA_BYTES, max(16, mtu - 7))
    return DEFAULT_BLUFI_MAX_CHUNK


def wrap_blufi_frame(
    payload: bytes, seq: int, frame_ctrl: int = BLUFI_CTRL_NONE
) -> bytes:
    if not (1 <= len(payload) <= MAX_BLUFI_FRAME_DATA_BYTES):
        raise ValueError(
            f"Payload length must be 1..{MAX_BLUFI_FRAME_DATA_BYTES}, got {len(payload)}"
        )
    return bytes([BLUFI_CUSTOM_DATA_TYPE, frame_ctrl & 0xFF, seq & 0xFF, len(payload)]) + payload


def encode_blufi_frames(
    payload: bytes,
    start_seq: int,
    max_chunk: int = DEFAULT_BLUFI_MAX_CHUNK,
) -> list[bytes]:
    """Encode a logical BluFi custom payload into 1 or more ESP32 BluFi frames.

    - Single frame when len(payload) <= max_chunk: ctrl=0x00, no length prefix.
    - Fragmented when len(payload) > max_chunk:
      - Non-last fragments: ctrl=0x10, 2-byte LE total remaining length prefix + chunk.
      - Last fragment: ctrl=0x00, no length prefix.
      - seq increments strictly mod 256 per fragment.
    """
    total = len(payload)
    if not (1 <= total <= 65535):
        raise ValueError(f"Payload length must be 1..65535, got {total}")
    if not isinstance(max_chunk, int) or not (3 <= max_chunk <= MAX_BLUFI_FRAME_DATA_BYTES):
        raise ValueError(f"max_chunk must be an int in 3..{MAX_BLUFI_FRAME_DATA_BYTES}, got {max_chunk}")

    seq = start_seq & 0xFF
    if total <= max_chunk:
        return [wrap_blufi_frame(payload, seq, BLUFI_CTRL_NONE)]

    frames: list[bytes] = []
    offset = 0
    while offset < total:
        remaining = total - offset
        if remaining > max_chunk:
            chunk_len = max_chunk - 2
            chunk = payload[offset : offset + chunk_len]
            frag_data = bytes([remaining & 0xFF, (remaining >> 8) & 0xFF]) + chunk
            frames.append(wrap_blufi_frame(frag_data, seq, BLUFI_CTRL_FRAG))
            offset += chunk_len
        else:
            frag_data = payload[offset:]
            frames.append(wrap_blufi_frame(frag_data, seq, BLUFI_CTRL_NONE))
            offset = total
        seq = (seq + 1) & 0xFF
    return frames


def _utf8_len(text: str) -> int:
    return len(text.encode("utf-8"))


def _hard_split_utf8(text: str, max_bytes: int) -> list[str]:
    out: list[str] = []
    cur_chars: list[str] = []
    cur_bytes = 0
    for ch in text:
        ch_bytes = _utf8_len(ch)
        if cur_bytes + ch_bytes > max_bytes and cur_chars:
            piece = "".join(cur_chars).strip()
            if piece:
                out.append(piece)
            cur_chars = [ch]
            cur_bytes = ch_bytes
        else:
            cur_chars.append(ch)
            cur_bytes += ch_bytes
    tail = "".join(cur_chars).strip()
    if tail:
        out.append(tail)
    return out


def _split_oversized_unit(unit: str, max_bytes: int) -> list[str]:
    if _utf8_len(unit) <= max_bytes:
        s = unit.strip()
        return [s] if s else []

    clauses = [m.group(0).strip() for m in _CLAUSE_SPLIT_RE.finditer(unit) if m.group(0).strip()]
    if len(clauses) > 1:
        packed: list[str] = []
        buf = ""
        for clause in clauses:
            if _utf8_len(clause) > max_bytes:
                if buf:
                    packed.append(buf)
                    buf = ""
                packed.extend(_split_by_space_or_char(clause, max_bytes))
            elif not buf:
                buf = clause
            else:
                candidate = _join_text_units(buf, clause)
                if _utf8_len(candidate) <= max_bytes:
                    buf = candidate
                else:
                    packed.append(buf)
                    buf = clause
        if buf:
            packed.append(buf)
        return packed

    return _split_by_space_or_char(unit, max_bytes)


def _split_by_space_or_char(text: str, max_bytes: int) -> list[str]:
    words = text.split()
    if len(words) > 1:
        out: list[str] = []
        buf = ""
        for word in words:
            if _utf8_len(word) > max_bytes:
                if buf:
                    out.append(buf)
                    buf = ""
                out.extend(_hard_split_utf8(word, max_bytes))
            elif not buf:
                buf = word
            elif _utf8_len(f"{buf} {word}") <= max_bytes:
                buf = f"{buf} {word}"
            else:
                out.append(buf)
                buf = word
        if buf:
            out.append(buf)
        return out
    return _hard_split_utf8(text, max_bytes)


def split_tts_segments(text: str, max_bytes: int = SAFE_TTS_SEGMENT_BYTES) -> list[str]:
    """Split long TTS text into UTF-8 byte-safe segments prioritizing punctuation."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return []
    if max_bytes < 4:
        raise ValueError("max_bytes must be >= 4")
    if _utf8_len(normalized) <= max_bytes:
        return [normalized]

    # Split at strong sentence boundaries (keep punctuation attached; avoid splitting decimal numbers like 3.14)
    raw_units: list[str] = []
    start = 0
    n = len(normalized)
    strong_chars = set("。！？；!?;")
    closing_chars = set("”’」』）)]")
    i = 0
    while i < n:
        ch = normalized[i]
        is_break = False
        if ch in strong_chars or ch == "\n":
            is_break = True
        elif ch == ".":
            next_ch = normalized[i + 1] if i + 1 < n else ""
            if next_ch == "" or next_ch.isspace() or next_ch in closing_chars:
                is_break = True
        if is_break:
            j = i + 1
            while j < n and (normalized[j] in strong_chars or normalized[j] == "\n" or normalized[j] in closing_chars):
                j += 1
            seg = normalized[start:j].strip()
            if seg:
                raw_units.append(seg)
            start = j
            i = j
        else:
            i += 1
    if start < n:
        tail = normalized[start:].strip()
        if tail:
            raw_units.append(tail)

    segments: list[str] = []
    buf = ""
    for unit in raw_units:
        if _utf8_len(unit) > max_bytes:
            if buf:
                segments.append(buf)
                buf = ""
            segments.extend(_split_oversized_unit(unit, max_bytes))
        elif not buf:
            buf = unit
        else:
            candidate = _join_text_units(buf, unit)
            if _utf8_len(candidate) <= max_bytes:
                buf = candidate
            else:
                segments.append(buf)
                buf = unit
    if buf:
        segments.append(buf)
    return segments
