#!/usr/bin/env python3
"""
Deterministic generator for Chud Code's native Unicode Braille portrait asset.

Usage:
  # Regenerate packages/tui/src/chud/portrait.ts from the canonical 29x17 matrix:
  python3 script/generate-chud-portrait.py

  # Re-extract the canonical 29x17 Braille matrix from a reference screenshot:
  python3 script/generate-chud-portrait.py --from-image /path/to/reference.jpg

Output:
  packages/tui/src/chud/portrait.ts

Design notes:
- Each Unicode Braille cell (U+2800..U+28FF) encodes a 2x4 dot grid, naturally
  matching the ~1:2 width-to-height aspect ratio of monospace terminal cells.
- Variants are deterministically derived from the canonical 58x68 dot bitmap:
    * full:    29 cols x 17 rows (58x68 dots) — exact reference fidelity
    * compact: 19 cols x 11 rows (38x44 dots) — fits 80x24 terminals cleanly
    * mini:    14 cols x  8 rows (28x32 dots) — fallback for cramped panes
- Downsampling applies box-area averaging with a dark-stroke bias (>= 0.60) so
  thin dark facial contours (glasses, furrowed brow, nose bridge, mouth, jaw)
  stay sharp at compact sizes.
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Sequence

import numpy as np
from PIL import Image, ImageDraw

BRAILLE_BASE = 0x2800
BIT_MAP = (
    (0x01, 0x08),
    (0x02, 0x10),
    (0x04, 0x20),
    (0x40, 0x80),
)

# Canonical 29x17 Unicode Braille matrix (58x68 dot bitmap) derived from the
# Chud Code reference composition.
CANONICAL_FULL: tuple[str, ...] = (
    "⣿⣿⣿⣿⣿⣿⡟⠛⠋⠉⠉⠉⠉⠉⠉⠉⠉⠙⠛⠛⠻⠿⠿⠿⢿⣿⣿⣿⣿",
    "⣿⣿⣿⡟⠉⠀⠀⢀⣀⣀⣀⣤⣤⣤⣤⣤⣤⣀⣀⣀⣀⡀⠀⠀⠀⠀⢹⣿⣿",
    "⣿⣿⣿⡇⠀⣠⣶⣿⣿⣿⣿⣿⡿⣿⣿⣿⣿⣿⣿⠿⣿⣿⣿⣿⡇⠀⠸⣿⣿",
    "⣿⣿⡟⠀⠀⣿⣿⣿⣿⣿⣿⣿⣆⠙⣿⣿⣿⣿⠏⢠⣿⣿⣿⣿⡇⠀⠀⠿⣿",
    "⣿⣿⡇⠀⢀⣿⡏⠉⠛⠛⠻⠿⢿⣦⠼⣿⣿⢿⣤⣿⠿⠟⠛⠛⠓⠆⢠⡖⢀",
    "⡇⠠⡄⠀⡈⠛⠋⢠⠀⠀⠀⠀⠀⠉⠴⠿⠿⠄⠀⠀⠀⠀⠀⠀⠀⡀⠘⢠⣾",
    "⣿⣦⡈⠀⢿⣿⡆⠻⢦⣤⣤⣤⠀⡆⢰⣶⣦⠀⣿⣤⣄⣀⣀⡀⢸⡇⢰⣿⣿",
    "⣿⣿⣿⣦⢘⣿⣿⣶⣶⣤⣤⣤⣴⡇⢸⣿⣿⠀⣤⣤⣤⣤⣤⣤⣼⡇⢸⣿⣿",
    "⣿⣿⣿⣿⢸⣿⣿⣿⣿⣿⣿⣿⣿⠇⢸⣿⣿⡄⣿⣿⣿⣿⣿⣿⣿⠇⣼⣿⣿",
    "⣿⣿⣿⣿⠈⢿⣿⣿⣿⣿⣿⣿⠟⠀⠛⠿⠟⠁⢸⣿⣿⣿⣿⣿⣿⢠⣿⣿⣿",
    "⣿⣿⣿⣿⣧⠸⣿⣿⣿⣿⠟⣿⣤⣿⣿⣶⣾⣷⣤⣏⠙⣿⣿⣿⡏⢸⣿⣿⣿",
    "⣿⣿⣿⣿⣿⡀⢿⣿⣿⠁⡴⠛⢋⣡⣤⣌⣡⣤⣌⠙⠳⡈⢻⡿⢁⣾⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣇⠘⣿⡿⠋⠀⢤⣤⣤⣤⣤⣤⣤⣤⠤⠀⡈⠻⠃⣸⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣦⠈⢠⣾⣷⣄⡙⠛⠛⠛⢛⣉⣠⣴⣾⠟⢀⣼⣿⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣷⣄⠉⠻⣿⣿⣁⣠⣤⣌⣹⣿⠟⠁⣴⣿⣿⣿⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣄⡈⠻⠿⠿⠿⠟⢉⣠⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣶⣶⣶⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿",
)


def braille_to_bits(lines: Sequence[str]) -> np.ndarray:
    rows = len(lines)
    cols = len(lines[0])
    assert all(len(line) == cols for line in lines), "All Braille rows must share the same column width"
    bits = np.zeros((rows * 4, cols * 2), dtype=np.uint8)
    for r_idx, line in enumerate(lines):
        for c_idx, ch in enumerate(line):
            code = ord(ch) - BRAILLE_BASE
            if not (0 <= code <= 0xFF):
                raise ValueError(f"Non-Braille character U+{ord(ch):04X} at row {r_idx}, col {c_idx}")
            for dy in range(4):
                for dx in range(2):
                    if code & BIT_MAP[dy][dx]:
                        bits[r_idx * 4 + dy, c_idx * 2 + dx] = 1
    return bits


def bits_to_braille(bits: np.ndarray) -> tuple[str, ...]:
    height, width = bits.shape
    assert height % 4 == 0 and width % 2 == 0, f"Invalid dot grid shape: {bits.shape}"
    lines: list[str] = []
    for row in range(height // 4):
        chars: list[str] = []
        for col in range(width // 2):
            code = BRAILLE_BASE
            for dy in range(4):
                for dx in range(2):
                    if bits[row * 4 + dy, col * 2 + dx]:
                        code |= BIT_MAP[dy][dx]
            chars.append(chr(code))
        lines.append("".join(chars))
    return tuple(lines)


def downsample_bits(bits: np.ndarray, cols: int, rows: int, dark_bias: float) -> np.ndarray:
    im = Image.fromarray((bits * 255).astype(np.uint8), mode="L")
    resized = np.array(im.resize((cols * 2, rows * 4), Image.Resampling.BOX), dtype=float) / 255.0
    return (resized >= dark_bias).astype(np.uint8)


def extract_bits_from_image(image_path: Path) -> np.ndarray:
    img = Image.open(image_path).convert("RGB")
    arr = np.array(img, dtype=float)
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    # Measure warm amber dot intensity above the dark purple-black background.
    sig = np.maximum(0.0, (r - 11.0) + g - np.maximum(0.0, b - 34.0))
    height, width = sig.shape
    sub = sig[int(height * 0.09) : int(height * 0.79), 0 : int(width * 0.60)]
    y_indices = np.where(sub.max(axis=1) > 60.0)[0]
    x_indices = np.where(sub.max(axis=0) > 60.0)[0]
    crop = sub[y_indices[0] : y_indices[-1] + 1, x_indices[0] : x_indices[-1] + 1]

    def comb_peaks(profile: np.ndarray, min_dist: int = 8) -> np.ndarray:
        threshold = float(np.percentile(profile, 30))
        peaks: list[int] = []
        for idx in range(2, len(profile) - 2):
            val = profile[idx]
            if (
                val > threshold
                and val > profile[idx - 1]
                and val >= profile[idx + 1]
                and val > profile[idx - 2]
                and val >= profile[idx + 2]
            ):
                if not peaks or idx - peaks[-1] >= min_dist:
                    peaks.append(idx)
        return np.array(peaks, dtype=int)

    xp = comb_peaks(crop.mean(axis=0))
    yp = comb_peaks(crop.mean(axis=1))
    if len(xp) != 58 or len(yp) != 68:
        raise RuntimeError(f"Expected 58x68 dot grid in reference image, detected {len(xp)}x{len(yp)}")

    vals = np.zeros((68, 58), dtype=float)
    for ri, y in enumerate(yp):
        for ci, x in enumerate(xp):
            vals[ri, ci] = crop[max(0, y - 2) : y + 3, max(0, x - 2) : x + 3].mean()
    return (vals > 100.0).astype(np.uint8)


def render_original_procedural_bits() -> np.ndarray:
    """
    Procedurally author a 100% original, MIT-licensed 58x68 woodcut-style Braille
    portrait ("Terminal Stoic") from analytic polygon/line primitives only, with
    zero external raster inputs. Preserved separately as a clean-room redistribution
    option while keeping CANONICAL_FULL active by default.
    """
    im = Image.new("L", (58, 68), color=255)
    draw = ImageDraw.Draw(im)

    draw.polygon(
        [
            (6, 19), (7, 7), (15, 2), (29, 1), (43, 2), (51, 7), (52, 19),
            (48, 19), (47, 9), (38, 6), (20, 6), (11, 9), (10, 19),
        ],
        fill=0,
    )
    draw.line(
        [(7, 18), (7, 31), (10, 44), (16, 55), (24, 63), (29, 65), (34, 63), (42, 55), (48, 44), (51, 31), (51, 18)],
        fill=0,
        width=2,
    )
    draw.line([(7, 21), (2, 23), (5, 32), (8, 35)], fill=0, width=2)
    draw.line([(51, 21), (55, 23), (52, 32), (49, 35)], fill=0, width=2)
    draw.line([(20, 12), (26, 19)], fill=0, width=2)
    draw.line([(38, 12), (32, 19)], fill=0, width=2)
    draw.line([(12, 18), (25, 20)], fill=0, width=2)
    draw.line([(46, 18), (33, 20)], fill=0, width=2)

    draw.rectangle([9, 21, 26, 33], fill=0)
    draw.rectangle([12, 28, 24, 30], fill=255)
    draw.rectangle([16, 28, 19, 29], fill=0)
    draw.rectangle([32, 21, 49, 33], fill=0)
    draw.rectangle([34, 28, 46, 30], fill=255)
    draw.rectangle([39, 28, 42, 29], fill=0)
    draw.rectangle([26, 23, 32, 26], fill=0)

    draw.line([(26, 27), (24, 40)], fill=0, width=2)
    draw.line([(32, 27), (34, 40)], fill=0, width=2)
    draw.line([(22, 41), (27, 42)], fill=0, width=2)
    draw.line([(31, 42), (36, 41)], fill=0, width=2)

    draw.line([(20, 42), (14, 51)], fill=0, width=2)
    draw.line([(38, 42), (44, 51)], fill=0, width=2)
    draw.line([(17, 50), (29, 47), (41, 50)], fill=0, width=2)
    draw.line([(18, 52), (40, 52)], fill=0, width=1)
    draw.line([(21, 55), (29, 56), (37, 55)], fill=0, width=2)
    draw.line([(25, 60), (33, 60)], fill=0, width=2)

    return (np.array(im, dtype=np.uint8) > 127).astype(np.uint8)


def format_ts_array(lines: Sequence[str], indent: str = "    ") -> str:
    return "\n".join(f'{indent}"{line}",' for line in lines)


def generate_ts(full: Sequence[str], compact: Sequence[str], mini: Sequence[str], style: str = "canonical") -> str:
    if style == "original":
        return f'''// Generated deterministically by `python3 script/generate-chud-portrait.py --style original`.
// Do not edit dot rows by hand.
//
// Asset provenance & license notice:
// This standalone clean-room Unicode Braille portrait ("Terminal Stoic") is 100%
// procedurally authored from analytic geometric primitives in `script/generate-chud-portrait.py`
// with zero external image inputs. Licensed under the repository's MIT License.
// Preserved separately as a redistribution-ready alternative; `portrait.ts` remains active by default.

import type {{ ChudPortraitVariant, ChudPortraitVariantName }} from "./portrait"

export const CHUD_PORTRAIT_ORIGINAL: Readonly<Record<ChudPortraitVariantName, ChudPortraitVariant>> = {{
  full: {{
    name: "full",
    width: {len(full[0])},
    height: {len(full)},
    lines: [
{format_ts_array(full)}
    ],
  }},
  compact: {{
    name: "compact",
    width: {len(compact[0])},
    height: {len(compact)},
    lines: [
{format_ts_array(compact)}
    ],
  }},
  mini: {{
    name: "mini",
    width: {len(mini[0])},
    height: {len(mini)},
    lines: [
{format_ts_array(mini)}
    ],
  }},
}} as const

export function selectOriginalChudPortrait(
  terminalWidth: number,
  terminalHeight: number,
): ChudPortraitVariant | undefined {{
  if (terminalHeight < 14 || terminalWidth < 36) return undefined
  if (terminalWidth >= 68 && terminalHeight >= 28) return CHUD_PORTRAIT_ORIGINAL.full
  if (terminalWidth >= 54 && terminalHeight >= 20) return CHUD_PORTRAIT_ORIGINAL.compact
  return CHUD_PORTRAIT_ORIGINAL.mini
}}
'''
    return f'''// Generated deterministically by script/generate-chud-portrait.py.
// Do not edit dot rows by hand; run `python3 script/generate-chud-portrait.py` to regenerate.
//
// Asset provenance & redistribution notice:
// This character-cell Unicode Braille artwork is reconstructed from the Chud Code
// reference composition (a Wojak/Chud internet meme parody). The raw reference JPEG
// is intentionally NOT redistributed in this repository. Before commercial or broad
// trademarked redistribution, maintainers should verify artwork provenance or replace
// this module with an original commissioned Braille portrait via the generator script.

export type ChudPortraitVariantName = "full" | "compact" | "mini"

export interface ChudPortraitVariant {{
  readonly name: ChudPortraitVariantName
  readonly width: number
  readonly height: number
  readonly lines: readonly string[]
}}

export const CHUD_PORTRAIT: Readonly<Record<ChudPortraitVariantName, ChudPortraitVariant>> = {{
  full: {{
    name: "full",
    width: {len(full[0])},
    height: {len(full)},
    lines: [
{format_ts_array(full)}
    ],
  }},
  compact: {{
    name: "compact",
    width: {len(compact[0])},
    height: {len(compact)},
    lines: [
{format_ts_array(compact)}
    ],
  }},
  mini: {{
    name: "mini",
    width: {len(mini[0])},
    height: {len(mini)},
    lines: [
{format_ts_array(mini)}
    ],
  }},
}} as const

/**
 * Selects the largest Chud portrait variant that fits comfortably alongside
 * application metadata, horizontal rules, prompt input, and permission bar
 * without clipping or wrapping. Returns undefined only on ultra-cramped panes.
 */
export function selectChudPortrait(
  terminalWidth: number,
  terminalHeight: number,
): ChudPortraitVariant | undefined {{
  if (terminalHeight < 14 || terminalWidth < 36) return undefined
  if (terminalWidth >= 68 && terminalHeight >= 28) return CHUD_PORTRAIT.full
  if (terminalWidth >= 54 && terminalHeight >= 20) return CHUD_PORTRAIT.compact
  return CHUD_PORTRAIT.mini
}}
'''


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Chud Code Braille portrait TypeScript asset.")
    parser.add_argument(
        "--style",
        choices=("canonical", "original"),
        default="canonical",
        help="Portrait style: 'canonical' (active portrait.ts) or 'original' (standalone clean-room MIT portrait-original.ts).",
    )
    parser.add_argument("--from-image", type=Path, help="Optional reference screenshot path to re-extract 58x68 dots.")
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Destination TypeScript file.",
    )
    args = parser.parse_args()

    default_out = (
        Path(__file__).resolve().parent.parent / "packages/tui/src/chud/portrait-original.ts"
        if args.style == "original"
        else Path(__file__).resolve().parent.parent / "packages/tui/src/chud/portrait.ts"
    )
    out_path = args.output or default_out

    if args.style == "original":
        full_bits = render_original_procedural_bits()
    elif args.from_image:
        full_bits = extract_bits_from_image(args.from_image)
    else:
        full_bits = braille_to_bits(CANONICAL_FULL)

    full = bits_to_braille(full_bits)
    compact = bits_to_braille(downsample_bits(full_bits, cols=19, rows=11, dark_bias=0.60))
    mini = bits_to_braille(downsample_bits(full_bits, cols=14, rows=8, dark_bias=0.62))

    if args.style == "canonical" and args.from_image is None:
        assert full == CANONICAL_FULL
    for name, lines, expected_w, expected_h in [
        ("full", full, 29, 17),
        ("compact", compact, 19, 11),
        ("mini", mini, 14, 8),
    ]:
        assert len(lines) == expected_h, f"{name} height mismatch"
        assert all(len(line) == expected_w for line in lines), f"{name} width mismatch"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(generate_ts(full, compact, mini, style=args.style), encoding="utf-8")
    print(f"Wrote {out_path} [style={args.style}] (full={len(full[0])}x{len(full)}, compact={len(compact[0])}x{len(compact)}, mini={len(mini[0])}x{len(mini)})")


if __name__ == "__main__":
    main()
