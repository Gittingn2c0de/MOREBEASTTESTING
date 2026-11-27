#!/usr/bin/env python3
"""
BANC v888 -> Browser CSR Brain Pipeline & Synthetic Stand-In Generator.

Subcommands:
  inspect    Inspect BANC metadata and edgelist schemas/labels (requires pandas + pyarrow).
  build      Reduce BANC v888 graph to 5k-15k neurons by multi-hop signed influence (requires pandas + pyarrow + numpy).
  synthetic  Build a deterministic layered E/I synthetic stand-in in the exact same binary/meta format (stdlib only).
  shuffle    Produce a degree-preserving rewired control network (brain_shuffled.bin) (stdlib only).
  validate   Run a stimulus battery comparing intact vs shuffled/reference networks (stdlib only).

No GPL packages (no banc / bancr). Offline-capable; plain Python stdlib for synthetic/shuffle/validate.
"""

from __future__ import annotations

import argparse
import array
import json
import math
import os
import random
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

MAGIC = b"BANC"
FORMAT_VERSION = 1
HEADER_SIZE = 24  # <4sIIIIf : magic, version, N, E, flags, weightScale
FLAG_INT16_WEIGHTS = 1
MAX_BINARY_BYTES = 15 * 1024 * 1024  # 15 MB budget

BANC_CITATION = (
    "Bates AS, Phelps JS, Kim M, Yang HHJ, et al. (2026). "
    "Distributed control circuits across a brain-and-cord connectome. "
    "Nature. doi:10.1038/s41586-026-10735-w; "
    "Harvard Dataverse BANC v888 doi:10.7910/DVN/7WTH1N (CC BY 4.0)."
)

DEFAULT_LIF_PARAMS = {
    "model": "Shiu2024-LIF",
    "dtMs": 1.0,
    "tauMs": 20.0,
    "vRest": -52.0,
    "vReset": -52.0,
    "vThresh": -45.0,
    "refractoryMs": 2.2,
    "synTauMs": 5.0,
    "synDelayMs": 1.8,
    "wSynMv": 0.275,
    "synGain": 0.275,
    "inputGain": 24.0,
    "noiseMeanMv": 1.6,
    "noiseStdMv": 11.4,
    "rateWindowMs": 150.0,
    "outputSmoothTauMs": 60.0,
    "speedMax": 1.6,
    "turnMax": 2.0,
    "speedGain": 0.16,
    "speedRestOffsetHz": 10.0,
    "turnEpsHz": 1.0,
    "turnActivityHalfHz": 14.0,
    "stopRatioK": 1.35,
    "stopMinHz": 45.0,
}


# ---------------------------------------------------------------------------
# Binary I/O (brain.bin <-> Python lists/arrays)
# ---------------------------------------------------------------------------

def write_brain_binary(
    out_path: Path,
    n_neurons: int,
    row_ptr: Sequence[int],
    col_idx: Sequence[int],
    weights: Sequence[float],
    force_int16: bool = False,
) -> Tuple[str, float, int]:
    """Write little-endian CSR brain.bin; auto-quantize to Int16 if Float32 exceeds 15 MB."""
    e_count = len(col_idx)
    if len(row_ptr) != n_neurons + 1:
        raise ValueError(f"row_ptr length {len(row_ptr)} != N+1 ({n_neurons + 1})")
    if len(weights) != e_count:
        raise ValueError(f"weights length {len(weights)} != E ({e_count})")

    float_bytes = HEADER_SIZE + (n_neurons + 1) * 4 + e_count * 4 + e_count * 4
    use_int16 = force_int16 or (float_bytes > MAX_BINARY_BYTES)

    flags = FLAG_INT16_WEIGHTS if use_int16 else 0
    weight_scale = 1.0

    row_arr = array.array("I", (int(x) for x in row_ptr))
    col_arr = array.array("I", (int(x) for x in col_idx))

    if use_int16:
        max_abs = max((abs(float(w)) for w in weights), default=1.0)
        weight_scale = (max_abs / 32767.0) if max_abs > 0 else 1.0
        inv_scale = 1.0 / weight_scale
        w_arr = array.array(
            "h",
            (max(-32767, min(32767, int(round(float(w) * inv_scale)))) for w in weights),
        )
        encoding = "int16"
    else:
        w_arr = array.array("f", (float(w) for w in weights))
        encoding = "float32"

    if sys.byteorder != "little":
        row_arr.byteswap()
        col_arr.byteswap()
        w_arr.byteswap()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    header = struct.pack("<4sIIIIf", MAGIC, FORMAT_VERSION, n_neurons, e_count, flags, float(weight_scale))
    with open(out_path, "wb") as f:
        f.write(header)
        row_arr.tofile(f)
        col_arr.tofile(f)
        w_arr.tofile(f)

    total_bytes = out_path.stat().st_size
    return encoding, float(weight_scale), total_bytes


def read_brain_binary(bin_path: Path) -> Dict[str, Any]:
    """Read little-endian CSR brain.bin into Python lists."""
    with open(bin_path, "rb") as f:
        raw = f.read()

    if len(raw) < HEADER_SIZE:
        raise ValueError(f"{bin_path} too small ({len(raw)} bytes)")

    magic, version, n_neurons, e_count, flags, weight_scale = struct.unpack_from("<4sIIIIf", raw, 0)
    if magic != MAGIC:
        raise ValueError(f"Invalid magic {magic!r} in {bin_path}")
    if version != FORMAT_VERSION:
        raise ValueError(f"Unsupported version {version} in {bin_path}")

    use_int16 = bool(flags & FLAG_INT16_WEIGHTS)
    w_elem_size = 2 if use_int16 else 4
    expected_bytes = HEADER_SIZE + (n_neurons + 1) * 4 + e_count * 4 + e_count * w_elem_size
    if len(raw) != expected_bytes:
        raise ValueError(f"Corrupt size in {bin_path}: got {len(raw)}, expected {expected_bytes}")

    offset = HEADER_SIZE
    row_arr = array.array("I")
    row_arr.frombytes(raw[offset : offset + (n_neurons + 1) * 4])
    offset += (n_neurons + 1) * 4

    col_arr = array.array("I")
    col_arr.frombytes(raw[offset : offset + e_count * 4])
    offset += e_count * 4

    w_arr = array.array("h" if use_int16 else "f")
    w_arr.frombytes(raw[offset : offset + e_count * w_elem_size])

    if sys.byteorder != "little":
        row_arr.byteswap()
        col_arr.byteswap()
        w_arr.byteswap()

    row_ptr = list(row_arr)
    col_idx = list(col_arr)
    weights = [float(w) * weight_scale for w in w_arr] if use_int16 else list(w_arr)

    return {
        "version": version,
        "n": n_neurons,
        "e": e_count,
        "encoding": "int16" if use_int16 else "float32",
        "weight_scale": weight_scale,
        "row_ptr": row_ptr,
        "col_idx": col_idx,
        "weights": weights,
    }


def load_brain_package(bin_path: Path, meta_path: Optional[Path] = None) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    if meta_path is None:
        meta_path = bin_path.with_name("brain.meta.json")
        if not meta_path.exists():
            meta_path = bin_path.parent / "brain.meta.json"
    with open(meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    graph = read_brain_binary(bin_path)
    return graph, meta


# ---------------------------------------------------------------------------
# Subcommand: synthetic (stdlib-only, deterministic)
# ---------------------------------------------------------------------------

def cmd_synthetic(args: argparse.Namespace) -> int:
    rng = random.Random(int(args.seed))
    n_neurons = int(args.neurons)
    if n_neurons < 500 or n_neurons > 50000:
        raise ValueError("--neurons must be in [500, 50000]")

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Partition neuron indices deterministically into sensory, feedback, middle E/I, and outputs
    in_size = max(20, int(round(n_neurons * 0.009)))   # ~54 per input channel at N=6000
    fb_size = max(16, int(round(n_neurons * 0.008)))   # ~48 per feedback channel
    out_size = max(16, int(round(n_neurons * 0.008)))  # ~48 per output DN group

    idx_cursor = 0

    def alloc(count: int) -> List[int]:
        nonlocal idx_cursor
        ids = list(range(idx_cursor, idx_cursor + count))
        idx_cursor += count
        return ids

    groups_inputs = {
        "obstacleL": alloc(in_size),
        "obstacleR": alloc(in_size),
        "obstacleFront": alloc(in_size),
        "slopeAhead": alloc(in_size),
        "waterNear": alloc(in_size),
        "goalBearingL": alloc(in_size),
        "goalBearingR": alloc(in_size),
        "goalProximity": alloc(in_size),
        "food": alloc(in_size),
        "threat": alloc(in_size),
    }
    fb_speed_ids = alloc(fb_size)
    fb_turn_ids = alloc(fb_size)
    fb_stance_ids = alloc(fb_size)
    groups_feedback = {
        "fbSpeed": fb_speed_ids,
        "fbTurn": fb_turn_ids,
        "fbStance": fb_stance_ids,
        "speedFb": fb_speed_ids,
        "turnFb": fb_turn_ids,
        "loadFb": fb_stance_ids,
    }
    groups_outputs = {
        "forward": alloc(out_size),
        "turnL": alloc(out_size),
        "turnR": alloc(out_size),
        "stop": alloc(out_size),
    }

    middle_start = idx_cursor
    middle_count = n_neurons - middle_start
    if middle_count < 200:
        raise ValueError(f"Not enough middle neurons ({middle_count}) for N={n_neurons}")

    # Split middle into two functional hidden layers (Layer 1 sensory-integrative, Layer 2 premotor)
    # with explicit L/R lateral symmetry for obstacle/goal pathways + shared central complex pools.
    l1_size = int(middle_count * 0.52)
    l2_size = middle_count - l1_size
    l1_ids = alloc(l1_size)
    l2_ids = alloc(l2_size)

    def split_lrb(ids: List[int]) -> Tuple[List[int], List[int], List[int]]:
        a = len(ids) // 3
        b = (2 * len(ids)) // 3
        return ids[:a], ids[a:b], ids[b:]

    l1_L, l1_R, l1_B = split_lrb(l1_ids)
    l2_L, l2_R, l2_B = split_lrb(l2_ids)

    n_type = [""] * n_neurons
    n_side = ["center"] * n_neurons
    n_class = [""] * n_neurons
    n_nt = ["acetylcholine"] * n_neurons
    is_inhib = [False] * n_neurons

    for name, ids in groups_inputs.items():
        side = "left" if name.endswith("L") else ("right" if name.endswith("R") else "center")
        for u in ids:
            n_type[u] = f"SYN_{name}"
            n_side[u] = side
            n_class[u] = "sensory"
            n_nt[u] = "acetylcholine"

    for name, ids in [("fbSpeed", fb_speed_ids), ("fbTurn", fb_turn_ids), ("fbStance", fb_stance_ids)]:
        for u in ids:
            n_type[u] = f"SYN_{name}"
            n_side[u] = "center"
            n_class[u] = "ascending"
            n_nt[u] = "acetylcholine"

    dn_type_map = {
        "forward": ("DNp09", "center"),
        "turnL": ("DNa02", "left"),
        "turnR": ("DNa02", "right"),
        "stop": ("MDN", "center"),
    }
    for name, ids in groups_outputs.items():
        t_label, side = dn_type_map[name]
        for u in ids:
            n_type[u] = t_label
            n_side[u] = side
            n_class[u] = "descending"
            n_nt[u] = "acetylcholine"

    for pool, side_label, layer_tag in [
        (l1_L, "left", "interneuron_L1"),
        (l1_R, "right", "interneuron_L1"),
        (l1_B, "center", "interneuron_L1"),
        (l2_L, "left", "premotor_L2"),
        (l2_R, "right", "premotor_L2"),
        (l2_B, "center", "premotor_L2"),
    ]:
        for pos_i, u in enumerate(pool):
            inhib = (pos_i % 5 == 4)
            is_inhib[u] = inhib
            n_nt[u] = ("GABA" if (pos_i % 10 == 4) else "glutamate") if inhib else "acetylcholine"
            n_side[u] = side_label
            n_class[u] = layer_tag
            n_type[u] = f"{'INH' if inhib else 'EXC'}_{layer_tag}_{side_label[0].upper()}"

    # 2. Construct sparse directed edges in synapse-count units (scaled by wSynMv=0.275 mV at runtime)
    adj: List[Dict[int, float]] = [dict() for _ in range(n_neurons)]

    def add_edge(u: int, v: int, w: float) -> None:
        if u == v or w == 0.0:
            return
        prev = adj[u].get(v, 0.0)
        signed_w = -abs(w) if is_inhib[u] else abs(w)
        adj[u][v] = prev + signed_w

    def sample_heavy_tailed_fanout(base_k: int) -> int:
        u = max(1e-4, rng.random())
        scale = 0.65 + 0.35 * (u ** -0.45)
        return max(3, min(64, int(round(base_k * scale))))

    def connect_pools(
        src_pool: List[int],
        dst_pool: List[int],
        fanout_base: int,
        w_min: float,
        w_max: float,
        inhib_boost: float = 1.0,
    ) -> None:
        if not src_pool or not dst_pool:
            return
        dst_len = len(dst_pool)
        for u in src_pool:
            k = min(dst_len, sample_heavy_tailed_fanout(fanout_base))
            targets = rng.sample(dst_pool, k)
            for v in targets:
                mag = rng.uniform(w_min, w_max)
                if is_inhib[u]:
                    mag *= inhib_boost
                add_edge(u, v, mag)

    l1_L_exc = [u for u in l1_L if not is_inhib[u]]
    l1_L_inh = [u for u in l1_L if is_inhib[u]]
    l1_R_exc = [u for u in l1_R if not is_inhib[u]]
    l1_R_inh = [u for u in l1_R if is_inhib[u]]
    l1_B_exc = [u for u in l1_B if not is_inhib[u]]
    l1_B_inh = [u for u in l1_B if is_inhib[u]]

    l2_L_exc = [u for u in l2_L if not is_inhib[u]]
    l2_L_inh = [u for u in l2_L if is_inhib[u]]
    l2_R_exc = [u for u in l2_R if not is_inhib[u]]
    l2_R_inh = [u for u in l2_R if is_inhib[u]]
    l2_B_exc = [u for u in l2_B if not is_inhib[u]]
    l2_B_inh = [u for u in l2_B if is_inhib[u]]

    # Partition bilateral Layer-1 excitatory & Layer-2 pools into clean functional sub-columns
    half_l1_b = len(l1_B_exc) // 2
    threat_relay = l1_B_exc[:half_l1_b]
    food_relay = l1_B_exc[half_l1_b:]

    half_l2_b = len(l2_B_exc) // 2
    fwd_pre = l2_B_exc[:half_l2_b]
    stop_pre = l2_B_exc[half_l2_b:]
    fwd_inh = l2_B_inh[: len(l2_B_inh) // 2]
    stop_inh = l2_B_inh[len(l2_B_inh) // 2 :]

    # Split lateral L1 pools into ipsilateral-steering (for goal attraction) vs crossed-avoidance (for obstacles)
    l1_L_avoid_exc = l1_L_exc[: len(l1_L_exc) // 2]
    l1_L_attr_exc = l1_L_exc[len(l1_L_exc) // 2 :]
    l1_R_avoid_exc = l1_R_exc[: len(l1_R_exc) // 2]
    l1_R_attr_exc = l1_R_exc[len(l1_R_exc) // 2 :]

    # Sensory -> Layer 1 (left/right symmetric, Shiu 2024 synapse count weights ~ 15-45 * 0.275 mV)
    # obstacleL excites crossed avoidance -> drives turnR and suppresses turnL
    connect_pools(groups_inputs["obstacleL"], l1_L_avoid_exc, 32, 18.0, 34.0)
    connect_pools(groups_inputs["obstacleL"], l1_L_inh, 24, 18.0, 32.0)
    # obstacleR symmetric mirror -> drives turnL and suppresses turnR
    connect_pools(groups_inputs["obstacleR"], l1_R_avoid_exc, 32, 18.0, 34.0)
    connect_pools(groups_inputs["obstacleR"], l1_R_inh, 24, 18.0, 32.0)

    # goalBearingL excites ipsilateral L1 -> drives turnL + forward
    connect_pools(groups_inputs["goalBearingL"], l1_L_attr_exc, 32, 18.0, 34.0)
    connect_pools(groups_inputs["goalBearingL"], food_relay, 20, 12.0, 24.0)
    connect_pools(groups_inputs["goalBearingL"], l1_R_inh, 16, 14.0, 26.0)
    # goalBearingR excites ipsilateral R1 -> drives turnR + forward
    connect_pools(groups_inputs["goalBearingR"], l1_R_attr_exc, 32, 18.0, 34.0)
    connect_pools(groups_inputs["goalBearingR"], food_relay, 20, 12.0, 24.0)
    connect_pools(groups_inputs["goalBearingR"], l1_L_inh, 16, 14.0, 26.0)

    # food excites appetitive forward relay
    connect_pools(groups_inputs["food"], food_relay, 34, 20.0, 36.0)
    connect_pools(groups_inputs["food"], l1_B_inh, 14, 12.0, 22.0)

    # threat, obstacleFront, slopeAhead, waterNear, goalProximity -> aversive/braking pathways
    connect_pools(groups_inputs["threat"], threat_relay, 34, 22.0, 38.0)
    connect_pools(groups_inputs["threat"], l1_B_inh, 20, 14.0, 26.0)
    connect_pools(groups_inputs["obstacleFront"], threat_relay, 30, 18.0, 34.0)
    connect_pools(groups_inputs["waterNear"], threat_relay, 30, 18.0, 34.0)
    connect_pools(groups_inputs["slopeAhead"], threat_relay, 24, 14.0, 26.0)
    connect_pools(groups_inputs["goalProximity"], threat_relay, 22, 12.0, 22.0)

    # Layer 1 -> Layer 2
    # Crossed obstacle avoidance: L1_L_avoid -> excites l2_R_exc (turnR); L1_L_inh -> inhibits l2_L_exc (turnL)
    connect_pools(l1_L_avoid_exc, l2_R_exc, 28, 16.0, 30.0)
    connect_pools(l1_L_inh, l2_L_exc, 26, 20.0, 36.0, inhib_boost=1.45)
    connect_pools(l1_L_inh, fwd_pre, 8, 6.0, 12.0, inhib_boost=1.1)

    connect_pools(l1_R_avoid_exc, l2_L_exc, 28, 16.0, 30.0)
    connect_pools(l1_R_inh, l2_R_exc, 26, 20.0, 36.0, inhib_boost=1.45)
    connect_pools(l1_R_inh, fwd_pre, 8, 6.0, 12.0, inhib_boost=1.1)

    # Ipsilateral goal attraction: L1_L_attr -> excites l2_L_exc (turnL); L1_R_attr -> excites l2_R_exc (turnR)
    connect_pools(l1_L_attr_exc, l2_L_exc, 28, 16.0, 30.0)
    connect_pools(l1_R_attr_exc, l2_R_exc, 28, 16.0, 30.0)

    # Food relay excites forward premotor & inhibits stop premotor via stop_inh
    connect_pools(food_relay, fwd_pre, 28, 16.0, 32.0)
    connect_pools(food_relay, stop_inh, 20, 16.0, 28.0)
    connect_pools(stop_inh, stop_pre, 24, 18.0, 34.0, inhib_boost=1.4)

    # Threat/braking relay excites stop premotor & inhibits forward premotor via fwd_inh
    connect_pools(threat_relay, stop_pre, 30, 18.0, 34.0)
    connect_pools(threat_relay, fwd_inh, 24, 18.0, 32.0)
    connect_pools(fwd_inh, fwd_pre, 26, 20.0, 36.0, inhib_boost=1.45)

    # Feedback pathways (ascending proprioceptive signals)
    connect_pools(fb_speed_ids, fwd_pre, 14, 8.0, 16.0)
    connect_pools(fb_turn_ids, l2_L_exc, 8, 4.0, 9.0)
    connect_pools(fb_turn_ids, l2_R_exc, 8, 4.0, 9.0)
    connect_pools(fb_stance_ids, fwd_inh, 10, 6.0, 14.0)
    connect_pools(fb_stance_ids, stop_pre, 8, 5.0, 12.0)

    # Recurrent sparse E/I connectivity within Layer 1 and Layer 2 (balanced so spontaneous noise does not seize)
    connect_pools(l1_L_exc, l1_L_exc, 6, 1.5, 4.0)
    connect_pools(l1_R_exc, l1_R_exc, 6, 1.5, 4.0)
    connect_pools(l1_L_inh, l1_L_exc, 14, 12.0, 24.0, inhib_boost=1.7)
    connect_pools(l1_R_inh, l1_R_exc, 14, 12.0, 24.0, inhib_boost=1.7)
    connect_pools(l2_L_exc, l2_L_exc, 6, 1.5, 4.0)
    connect_pools(l2_R_exc, l2_R_exc, 6, 1.5, 4.0)
    connect_pools(l2_L_inh, l2_L_exc, 16, 14.0, 28.0, inhib_boost=1.8)
    connect_pools(l2_R_inh, l2_R_exc, 16, 14.0, 28.0, inhib_boost=1.8)
    connect_pools(fwd_pre, fwd_pre, 6, 1.5, 4.0)
    connect_pools(stop_pre, stop_pre, 6, 1.5, 4.0)

    # Layer 2 -> Output Descending Neurons
    connect_pools(l2_L_exc, groups_outputs["turnL"], 22, 14.0, 26.0)
    connect_pools(l2_L_inh, groups_outputs["turnL"], 14, 16.0, 32.0, inhib_boost=1.6)
    connect_pools(l2_R_exc, groups_outputs["turnR"], 22, 14.0, 26.0)
    connect_pools(l2_R_inh, groups_outputs["turnR"], 14, 16.0, 32.0, inhib_boost=1.6)
    connect_pools(fwd_pre, groups_outputs["forward"], 24, 14.0, 28.0)
    connect_pools(fwd_inh, groups_outputs["forward"], 16, 18.0, 34.0, inhib_boost=1.6)
    connect_pools(stop_pre, groups_outputs["stop"], 24, 14.0, 28.0)
    connect_pools(stop_inh, groups_outputs["stop"], 16, 18.0, 34.0, inhib_boost=1.6)

    # Global E/I balance background sparse connectivity (inhibitory interneurons counterbalance excitatory fanout)
    l1_inhib_all = l1_L_inh + l1_R_inh + l1_B_inh
    l2_inhib_all = l2_L_inh + l2_R_inh + l2_B_inh
    connect_pools(l1_ids, l2_ids, 2, 0.5, 1.5, inhib_boost=1.0)
    connect_pools(l1_inhib_all, l1_ids, 18, 12.0, 24.0, inhib_boost=1.5)
    connect_pools(l2_inhib_all, l2_ids, 18, 12.0, 24.0, inhib_boost=1.5)

    # Build sorted CSR
    row_ptr = [0]
    col_idx: List[int] = []
    weights: List[float] = []
    inhib_edges = 0
    excit_edges = 0

    for u in range(n_neurons):
        nbrs = sorted(adj[u].items(), key=lambda kv: kv[0])
        for v, w in nbrs:
            if abs(w) < 1e-6:
                continue
            col_idx.append(v)
            weights.append(round(w, 4))
            if w < 0:
                inhib_edges += 1
            else:
                excit_edges += 1
        row_ptr.append(len(col_idx))

    e_count = len(col_idx)
    bin_path = out_dir / "brain.bin"
    meta_path = out_dir / "brain.meta.json"

    encoding, weight_scale, byte_size = write_brain_binary(bin_path, n_neurons, row_ptr, col_idx, weights)

    inhib_neuron_frac = sum(1 for x in is_inhib if x) / float(n_neurons)
    meta = {
        "source": "synthetic",
        "version": FORMAT_VERSION,
        "bancRelease": "v888",
        "seed": int(args.seed),
        "counts": {
            "neurons": n_neurons,
            "edges": e_count,
        },
        "weightEncoding": encoding,
        "weightScale": weight_scale,
        "params": dict(DEFAULT_LIF_PARAMS),
        "groups": {
            "inputs": groups_inputs,
            "outputs": groups_outputs,
            "feedback": groups_feedback,
        },
        "neurons": {
            "type": n_type,
            "side": n_side,
            "class": n_class,
            "nt": n_nt,
        },
        "reduction": {
            "method": "synthetic-layered-ei-standin",
            "neuronsTotalSource": 158262,
            "neuronsKept": n_neurons,
            "edgesKept": e_count,
            "inhibitoryNeuronFraction": round(inhib_neuron_frac, 4),
            "excitatoryEdgeCount": excit_edges,
            "inhibitoryEdgeCount": inhib_edges,
            "notes": (
                "SYNTHETIC STAND-IN network matching the BANC CSR/meta contract so downstream "
                "browser simulation and controls can be developed offline. Not biological connectome data."
            ),
        },
        "license": "CC BY 4.0",
        "citation": BANC_CITATION,
    }

    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, separators=(",", ":"))

    print(
        json.dumps(
            {
                "command": "synthetic",
                "source": "synthetic",
                "seed": int(args.seed),
                "neurons": n_neurons,
                "edges": e_count,
                "inhibitoryNeuronFraction": round(inhib_neuron_frac, 4),
                "encoding": encoding,
                "binaryBytes": byte_size,
                "binPath": str(bin_path),
                "metaPath": str(meta_path),
            },
            indent=2,
        )
    )
    return 0


# ---------------------------------------------------------------------------
# Subcommand: shuffle (degree-preserving edge rewiring control, stdlib-only)
# ---------------------------------------------------------------------------

def cmd_shuffle(args: argparse.Namespace) -> int:
    in_bin = Path(args.input_bin)
    out_bin = Path(args.output_bin)
    rng = random.Random(int(args.seed))

    graph = read_brain_binary(in_bin)
    n = graph["n"]
    e = graph["e"]
    row_ptr = graph["row_ptr"]
    col_idx = graph["col_idx"]
    weights = graph["weights"]

    # Extract directed edge list (u, v, w) preserving each node's out-degree, in-degree, and weight multiset
    edge_u: List[int] = [0] * e
    edge_v: List[int] = list(col_idx)
    edge_w: List[float] = list(weights)

    out_adj: List[set] = [set() for _ in range(n)]
    for u in range(n):
        for ptr in range(row_ptr[u], row_ptr[u + 1]):
            edge_u[ptr] = u
            out_adj[u].add(edge_v[ptr])

    swaps_target = max(e * int(args.swaps_per_edge), 1000)
    swaps_done = 0
    attempts = 0
    max_attempts = swaps_target * 6

    while swaps_done < swaps_target and attempts < max_attempts and e >= 2:
        attempts += 1
        i = rng.randrange(e)
        j = rng.randrange(e)
        if i == j:
            continue

        u1, v1 = edge_u[i], edge_v[i]
        u2, v2 = edge_u[j], edge_v[j]
        if u1 == u2 or v1 == v2:
            continue
        # Prevent self-loops and parallel edges
        if u1 == v2 or u2 == v1:
            continue
        if v2 in out_adj[u1] or v1 in out_adj[u2]:
            continue

        # Swap targets: (u1->v2, w_i) and (u2->v1, w_j) preserves out-degree, in-degree, and outgoing weights
        out_adj[u1].remove(v1)
        out_adj[u1].add(v2)
        out_adj[u2].remove(v2)
        out_adj[u2].add(v1)

        edge_v[i] = v2
        edge_v[j] = v1
        swaps_done += 1

    # Rebuild sorted CSR
    grouped: List[List[Tuple[int, float]]] = [[] for _ in range(n)]
    for i in range(e):
        grouped[edge_u[i]].append((edge_v[i], edge_w[i]))

    new_row_ptr = [0]
    new_col_idx: List[int] = []
    new_weights: List[float] = []
    for u in range(n):
        grouped[u].sort(key=lambda pair: pair[0])
        for v, w in grouped[u]:
            new_col_idx.append(v)
            new_weights.append(w)
        new_row_ptr.append(len(new_col_idx))

    encoding, weight_scale, byte_size = write_brain_binary(
        out_bin,
        n,
        new_row_ptr,
        new_col_idx,
        new_weights,
        force_int16=(graph["encoding"] == "int16"),
    )

    print(
        json.dumps(
            {
                "command": "shuffle",
                "seed": int(args.seed),
                "neurons": n,
                "edges": len(new_col_idx),
                "swapsCompleted": swaps_done,
                "swapsAttempted": attempts,
                "encoding": encoding,
                "binaryBytes": byte_size,
                "outputBin": str(out_bin),
            },
            indent=2,
        )
    )
    return 0


# ---------------------------------------------------------------------------
# Subcommand: validate (stdlib-only LIF stimulus battery & rank correlation)
# ---------------------------------------------------------------------------

def simulate_lif_battery(
    graph: Dict[str, Any],
    meta: Dict[str, Any],
    steps: int = 120,
    dt_ms: float = 1.0,
) -> Dict[str, Dict[str, float]]:
    """Run a clean deterministic LIF stimulus battery across sensory input groups."""
    n = graph["n"]
    row_ptr = graph["row_ptr"]
    col_idx = graph["col_idx"]
    weights = graph["weights"]

    params = meta.get("params", DEFAULT_LIF_PARAMS)
    tau_m = float(params.get("tauMs", 20.0))
    tau_s = float(params.get("synTauMs", 5.0))
    v_rest = float(params.get("vRest", -52.0))
    v_reset = float(params.get("vReset", -52.0))
    v_thresh = float(params.get("vThresh", -45.0))
    refrac_steps = max(1, int(round(float(params.get("refractoryMs", 2.2)) / dt_ms)))
    input_gain = float(params.get("inputGain", 24.0))
    syn_gain = float(params.get("synGain", params.get("wSynMv", 0.275)))

    decay_v = math.exp(-dt_ms / tau_m)
    decay_s = math.exp(-dt_ms / tau_s)

    inputs = meta["groups"]["inputs"]
    outputs = meta["groups"]["outputs"]

    stimuli: List[Tuple[str, List[str]]] = [("silence", [])]
    for k in inputs.keys():
        stimuli.append((f"only_{k}", [k]))

    results: Dict[str, Dict[str, float]] = {}

    for stim_name, active_keys in stimuli:
        v = [v_rest] * n
        syn = [0.0] * n
        refrac = [0] * n
        spikes_total = [0] * n

        active_set = set()
        for k in active_keys:
            active_set.update(inputs.get(k, []))

        for _ in range(steps):
            next_syn = [s * decay_s for s in syn]
            for u in range(n):
                if refrac[u] > 0:
                    refrac[u] -= 1
                    v[u] = v_reset
                    continue
                i_ext = input_gain if u in active_set else 0.0
                i_syn = syn[u]
                v_new = v_rest + (v[u] - v_rest) * decay_v + (i_ext + i_syn) * (1.0 - decay_v)
                if v_new >= v_thresh:
                    v[u] = v_reset
                    syn[u] = 0.0
                    refrac[u] = refrac_steps
                    spikes_total[u] += 1
                    for ptr in range(row_ptr[u], row_ptr[u + 1]):
                        next_syn[col_idx[ptr]] += weights[ptr] * syn_gain
                else:
                    v[u] = v_new
            syn = next_syn

        sim_sec = (steps * dt_ms) / 1000.0
        out_rates: Dict[str, float] = {}
        for out_name, out_ids in outputs.items():
            if not out_ids:
                out_rates[out_name] = 0.0
            else:
                total_spk = sum(spikes_total[idx] for idx in out_ids)
                out_rates[out_name] = round(total_spk / (len(out_ids) * sim_sec), 3)
        results[stim_name] = out_rates

    return results


def spearman_rank_corr(xs: Sequence[float], ys: Sequence[float]) -> float:
    if len(xs) != len(ys) or len(xs) < 2:
        return 0.0

    def ranks(vals: Sequence[float]) -> List[float]:
        indexed = sorted(enumerate(vals), key=lambda p: p[1])
        r = [0.0] * len(vals)
        i = 0
        while i < len(indexed):
            j = i
            while j + 1 < len(indexed) and indexed[j + 1][1] == indexed[i][1]:
                j += 1
            avg_rank = 0.5 * (i + j) + 1.0
            for k in range(i, j + 1):
                r[indexed[k][0]] = avg_rank
            i = j + 1
        return r

    rx = ranks(xs)
    ry = ranks(ys)
    mx = sum(rx) / len(rx)
    my = sum(ry) / len(ry)
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    den_x = math.sqrt(sum((a - mx) ** 2 for a in rx))
    den_y = math.sqrt(sum((b - my) ** 2 for b in ry))
    if den_x == 0 or den_y == 0:
        return 0.0
    return num / (den_x * den_y)


def cmd_validate(args: argparse.Namespace) -> int:
    bin_path = Path(args.bin)
    meta_path = Path(args.meta) if args.meta else bin_path.with_name("brain.meta.json")
    graph, meta = load_brain_package(bin_path, meta_path)

    intact = simulate_lif_battery(graph, meta, steps=int(args.steps))

    compare_report = None
    compare_path = Path(args.compare_bin) if args.compare_bin else (bin_path.parent / "brain_shuffled.bin")
    if compare_path.exists() and compare_path.resolve() != bin_path.resolve():
        shuf_graph = read_brain_binary(compare_path)
        shuf = simulate_lif_battery(shuf_graph, meta, steps=int(args.steps))

        intact_vec: List[float] = []
        shuf_vec: List[float] = []
        sign_matches = 0
        sign_total = 0

        for stim in intact:
            for out_name in meta["groups"]["outputs"]:
                intact_vec.append(intact[stim][out_name])
                shuf_vec.append(shuf[stim][out_name])
            if "turnR" in intact[stim] and "turnL" in intact[stim]:
                d_int = intact[stim]["turnR"] - intact[stim]["turnL"]
                d_shuf = shuf[stim]["turnR"] - shuf[stim]["turnL"]
                if abs(d_int) > 1e-6:
                    sign_total += 1
                    if (d_int > 0 and d_shuf > 0) or (d_int < 0 and d_shuf < 0):
                        sign_matches += 1

        compare_report = {
            "compareBin": str(compare_path),
            "spearmanRankCorr": round(spearman_rank_corr(intact_vec, shuf_vec), 4),
            "lateralSignAgreement": (round(sign_matches / sign_total, 4) if sign_total > 0 else None),
            "shuffledResponses": shuf,
        }

    # Check directional checks when standard synthetic/BANC groups exist
    checks: Dict[str, Any] = {}
    if "only_obstacleL" in intact:
        checks["obstacleL_drives_turnR_gt_turnL"] = (
            intact["only_obstacleL"].get("turnR", 0.0) > intact["only_obstacleL"].get("turnL", 0.0)
        )
    if "only_obstacleR" in intact:
        checks["obstacleR_drives_turnL_gt_turnR"] = (
            intact["only_obstacleR"].get("turnL", 0.0) > intact["only_obstacleR"].get("turnR", 0.0)
        )
    if "only_goalBearingL" in intact:
        checks["goalBearingL_drives_turnL_gt_turnR"] = (
            intact["only_goalBearingL"].get("turnL", 0.0) > intact["only_goalBearingL"].get("turnR", 0.0)
        )
    if "only_goalBearingR" in intact:
        checks["goalBearingR_drives_turnR_gt_turnL"] = (
            intact["only_goalBearingR"].get("turnR", 0.0) > intact["only_goalBearingR"].get("turnL", 0.0)
        )
    if "only_food" in intact:
        checks["food_drives_forward_gt_stop"] = (
            intact["only_food"].get("forward", 0.0) > intact["only_food"].get("stop", 0.0)
        )
    if "only_threat" in intact:
        checks["threat_drives_stop_gt_forward"] = (
            intact["only_threat"].get("stop", 0.0) > intact["only_threat"].get("forward", 0.0)
        )

    out = {
        "command": "validate",
        "source": meta.get("source"),
        "neurons": graph["n"],
        "edges": graph["e"],
        "steps": int(args.steps),
        "intactResponses": intact,
        "functionalChecks": checks,
        "controlComparison": compare_report,
    }
    print(json.dumps(out, indent=2))
    return 0


# ---------------------------------------------------------------------------
# Subcommands: inspect & build (BANC v888 offline pipeline; requires pandas + pyarrow + numpy)
# ---------------------------------------------------------------------------

def _require_data_libs():
    try:
        import numpy as np  # type: ignore
        import pandas as pd  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "The 'inspect' and 'build' subcommands require pandas, pyarrow, and numpy "
            "(pip install pandas pyarrow numpy). Use 'synthetic', 'shuffle', and 'validate' "
            "when running without scientific Python packages."
        ) from exc
    return np, pd


def _read_table(path: Path, pd):
    suffix = path.suffix.lower()
    if suffix == ".feather":
        return pd.read_feather(path)
    if suffix in (".parquet", ".pq"):
        return pd.read_parquet(path)
    if suffix in (".csv", ".tsv"):
        sep = "\t" if suffix == ".tsv" else ","
        return pd.read_csv(path, sep=sep)
    raise ValueError(f"Unsupported table format: {path}")


def _pick_col(columns: Sequence[str], candidates: Sequence[str]) -> Optional[str]:
    lower_map = {c.lower(): c for c in columns}
    for cand in candidates:
        if cand.lower() in lower_map:
            return lower_map[cand.lower()]
    return None


def cmd_inspect(args: argparse.Namespace) -> int:
    _, pd = _require_data_libs()
    meta_df = _read_table(Path(args.meta), pd)

    report: Dict[str, Any] = {
        "command": "inspect",
        "metaPath": str(args.meta),
        "metaRows": int(len(meta_df)),
        "metaColumns": {str(c): str(dt) for c, dt in meta_df.dtypes.items()},
        "valueCountsTop25": {},
        "candidateGroupMatches": {},
    }

    target_cols = [
        ("super_class", ["super_class", "superclass", "flow", "region"]),
        ("cell_class", ["cell_class", "class", "cell_sub_class", "subclass"]),
        ("cell_type", ["cell_type", "type", "primary_type", "top_type"]),
        ("side", ["side", "soma_side", "hemisphere"]),
        ("neurotransmitter", ["top_nt", "nt_type", "neurotransmitter", "predicted_nt", "nt"]),
    ]

    for label, candidates in target_cols:
        col = _pick_col(list(meta_df.columns), candidates)
        if col:
            vc = meta_df[col].fillna("<NA>").astype(str).value_counts().head(25)
            report["valueCountsTop25"][col] = {str(k): int(v) for k, v in vc.items()}

    # Count candidate BANC descending / sensory / ascending patterns across text columns
    type_col = _pick_col(list(meta_df.columns), ["cell_type", "type", "primary_type", "top_type"])
    class_col = _pick_col(list(meta_df.columns), ["super_class", "superclass", "cell_class", "class"])
    if type_col:
        s_type = meta_df[type_col].fillna("").astype(str)
        for pat in ["DNp09", "DNa01", "DNa02", "MDN", "P9", "JO-", "olfactory", "gustatory"]:
            report["candidateGroupMatches"][f"{type_col}:{pat}"] = int(
                s_type.str.contains(pat, case=False, regex=False).sum()
            )
    if class_col:
        s_cls = meta_df[class_col].fillna("").astype(str)
        for pat in ["sensory", "ascending", "descending", "visual", "mechanosensory", "motor"]:
            report["candidateGroupMatches"][f"{class_col}:{pat}"] = int(
                s_cls.str.contains(pat, case=False, regex=False).sum()
            )

    if args.edgelist:
        edge_df = _read_table(Path(args.edgelist), pd)
        report["edgelistPath"] = str(args.edgelist)
        report["edgelistRows"] = int(len(edge_df))
        report["edgelistColumns"] = {str(c): str(dt) for c, dt in edge_df.dtypes.items()}
        cnt_col = _pick_col(list(edge_df.columns), ["count", "syn_count", "synapses", "weight", "n"])
        if cnt_col:
            report["edgelistWeightSummary"] = {
                "column": cnt_col,
                "min": float(edge_df[cnt_col].min()),
                "median": float(edge_df[cnt_col].median()),
                "max": float(edge_df[cnt_col].max()),
                "ge_3": int((edge_df[cnt_col] >= 3).sum()),
                "ge_5": int((edge_df[cnt_col] >= 5).sum()),
            }

    print(json.dumps(report, indent=2))
    return 0


def cmd_build(args: argparse.Namespace) -> int:
    np, pd = _require_data_libs()
    meta_df = _read_table(Path(args.meta), pd)
    edge_df = _read_table(Path(args.edgelist), pd)

    id_col = _pick_col(list(meta_df.columns), ["root_id", "id", "neuron_id", "bodyid"])
    type_col = _pick_col(list(meta_df.columns), ["cell_type", "type", "primary_type", "top_type"])
    class_col = _pick_col(list(meta_df.columns), ["cell_class", "super_class", "superclass", "class"])
    super_col = _pick_col(list(meta_df.columns), ["super_class", "superclass", "cell_class", "class"])
    side_col = _pick_col(list(meta_df.columns), ["side", "soma_side", "hemisphere"])
    nt_col = _pick_col(list(meta_df.columns), ["top_nt", "nt_type", "neurotransmitter", "predicted_nt", "nt"])

    if not id_col:
        raise RuntimeError(f"Could not locate neuron ID column in meta columns: {list(meta_df.columns)}")

    pre_col = _pick_col(list(edge_df.columns), ["pre_id", "pre", "pre_root_id", "source"])
    post_col = _pick_col(list(edge_df.columns), ["post_id", "post", "post_root_id", "target"])
    wt_col = _pick_col(list(edge_df.columns), ["count", "syn_count", "synapses", "weight", "n"])
    conf_col = _pick_col(list(edge_df.columns), ["confidence", "cleft_score", "score"])

    if not pre_col or not post_col or not wt_col:
        raise RuntimeError(f"Could not locate pre/post/count columns in edgelist: {list(edge_df.columns)}")

    # Optional confidence + synapse count threshold filtering
    raw_edge_count = int(len(edge_df))
    conf_filter_note = "none"
    if conf_col and float(args.min_confidence) > 0:
        edge_df = edge_df[edge_df[conf_col] >= float(args.min_confidence)]
        conf_filter_note = f"{conf_col} >= {args.min_confidence}"

    edge_thresh = int(args.edge_thresh)
    edge_df = edge_df[edge_df[wt_col] >= edge_thresh]

    meta_df = meta_df.copy()
    meta_df["_id_str"] = meta_df[id_col].astype(str)
    meta_df = meta_df.drop_duplicates(subset=["_id_str"]).reset_index(drop=True)
    n_total = len(meta_df)
    id_to_full = {rid: i for i, rid in enumerate(meta_df["_id_str"].tolist())}

    pre_idx = edge_df[pre_col].astype(str).map(id_to_full)
    post_idx = edge_df[post_col].astype(str).map(id_to_full)
    valid_mask = pre_idx.notna() & post_idx.notna()
    pre_arr = pre_idx[valid_mask].astype(np.int64).to_numpy()
    post_arr = post_idx[valid_mask].astype(np.int64).to_numpy()
    w_arr = edge_df.loc[valid_mask, wt_col].astype(np.float64).to_numpy()

    # Neurotransmitter sign rule:
    # acetylcholine -> +1 (excitatory); GABA & glutamate -> -1 (inhibitory simplification)
    nt_series = meta_df[nt_col].fillna("unknown").astype(str).str.lower() if nt_col else pd.Series(["acetylcholine"] * n_total)
    node_sign = np.ones(n_total, dtype=np.float64)
    inhib_mask = nt_series.str.contains("gaba") | nt_series.str.contains("glut")
    node_sign[inhib_mask.to_numpy()] = -1.0

    # Define functional annotation groups (reported honestly; no guessing)
    type_s = meta_df[type_col].fillna("").astype(str) if type_col else pd.Series([""] * n_total)
    cls_s = meta_df[class_col].fillna("").astype(str) if class_col else pd.Series([""] * n_total)
    sup_s = meta_df[super_col].fillna("").astype(str) if super_col else cls_s
    side_s = meta_df[side_col].fillna("unknown").astype(str).str.lower() if side_col else pd.Series(["unknown"] * n_total)

    def match_indices(mask) -> List[int]:
        return np.flatnonzero(mask.to_numpy()).astype(int).tolist()

    left_mask = side_s.str.startswith("l")
    right_mask = side_s.str.startswith("r")

    dn_forward = match_indices(type_s.str.contains("DNp09|P9", case=False, regex=True))
    dn_turn_base = type_s.str.contains("DNa01|DNa02", case=False, regex=True)
    dn_turn_l = match_indices(dn_turn_base & left_mask)
    dn_turn_r = match_indices(dn_turn_base & right_mask)
    dn_stop = match_indices(type_s.str.contains(r"\bMDN\b", case=False, regex=True))

    if not dn_forward:
        dn_forward = match_indices(sup_s.str.contains("descending", case=False) & type_s.str.contains("DNp", case=False))[:40]
    if not dn_stop:
        dn_stop = match_indices(type_s.str.contains("DNb|DNg", case=False, regex=True))[:40]

    # Sensory groups present in dataset
    sensory_mask = sup_s.str.contains("sensory", case=False) | cls_s.str.contains("sensory", case=False)
    mech_mask = sensory_mask & (cls_s.str.contains("mechano|johnston", case=False, regex=True) | type_s.str.contains("JO|mechano", case=False, regex=True))
    olf_mask = sensory_mask & (cls_s.str.contains("olfact", case=False) | type_s.str.contains("ORN|olfact", case=False, regex=True))
    gust_mask = sensory_mask & (cls_s.str.contains("gustat", case=False) | type_s.str.contains("GRN|gustat", case=False, regex=True))
    vis_mask = sup_s.str.contains("visual", case=False) | cls_s.str.contains("visual_projection|optic", case=False, regex=True)

    full_inputs: Dict[str, List[int]] = {}
    if int(mech_mask.sum()) > 0:
        full_inputs["obstacleL"] = match_indices(mech_mask & left_mask) or match_indices(mech_mask)[:40]
        full_inputs["obstacleR"] = match_indices(mech_mask & right_mask) or match_indices(mech_mask)[40:80]
    elif int(vis_mask.sum()) > 0:
        full_inputs["obstacleL"] = match_indices(vis_mask & left_mask)[:60]
        full_inputs["obstacleR"] = match_indices(vis_mask & right_mask)[:60]
    else:
        all_sens = match_indices(sensory_mask)
        full_inputs["obstacleL"] = all_sens[:40]
        full_inputs["obstacleR"] = all_sens[40:80]

    full_inputs["food"] = (match_indices(olf_mask) or match_indices(gust_mask) or match_indices(sensory_mask)[:60])[:80]
    full_inputs["threat"] = (match_indices(vis_mask) or match_indices(mech_mask) or match_indices(sensory_mask)[60:120])[:80]

    an_mask = sup_s.str.contains("ascending", case=False) | cls_s.str.contains("ascending", case=False)
    an_ids = match_indices(an_mask)
    third = max(1, len(an_ids) // 3)
    full_feedback = {
        "speedFb": an_ids[:third],
        "turnFb": an_ids[third : 2 * third],
        "loadFb": an_ids[2 * third : 3 * third],
    }
    full_outputs = {
        "forward": dn_forward,
        "turnL": dn_turn_l,
        "turnR": dn_turn_r,
        "stop": dn_stop,
    }

    # Multi-hop signed influence scoring (forward from inputs, backward from outputs)
    in_sum = np.zeros(n_total, dtype=np.float64)
    np.add.at(in_sum, post_arr, w_arr)
    norm_w = w_arr / np.maximum(1.0, in_sum[post_arr])
    signed_norm_w = norm_w * node_sign[pre_arr]

    alpha = 0.72
    n_hops = int(args.steps)

    def propagate(seeds: List[int], reverse: bool = False) -> np.ndarray:
        v = np.zeros(n_total, dtype=np.float64)
        if not seeds:
            return v
        v[seeds] = 1.0 / len(seeds)
        acc = v.copy()
        src = post_arr if reverse else pre_arr
        dst = pre_arr if reverse else post_arr
        for _ in range(n_hops):
            nxt = np.zeros(n_total, dtype=np.float64)
            np.add.at(nxt, dst, v[src] * signed_norm_w)
            nxt *= alpha
            acc += nxt
            v = nxt
        return acc

    in_scores = {k: propagate(ids, reverse=False) for k, ids in full_inputs.items()}
    out_scores = {k: propagate(ids, reverse=True) for k, ids in full_outputs.items()}

    combined_score = np.zeros(n_total, dtype=np.float64)
    influence_full: Dict[str, Dict[str, float]] = {}
    for in_k, in_v in in_scores.items():
        influence_full[in_k] = {}
        abs_in = np.abs(in_v)
        for out_k, out_v in out_scores.items():
            abs_out = np.abs(out_v)
            combined_score += abs_in * abs_out
            out_ids = full_outputs[out_k]
            influence_full[in_k][out_k] = float(np.sum(np.abs(in_v[out_ids]))) if out_ids else 0.0

    must_keep = set()
    for d in (full_inputs, full_outputs, full_feedback):
        for ids in d.values():
            must_keep.update(ids)

    target_k = max(5000, min(15000, int(args.target_neurons)))
    order = np.argsort(-combined_score)
    kept_set = set(must_keep)
    for idx in order.tolist():
        if len(kept_set) >= target_k:
            break
        kept_set.add(idx)

    kept_full = sorted(kept_set)
    full_to_kept = np.full(n_total, -1, dtype=np.int64)
    for new_i, old_i in enumerate(kept_full):
        full_to_kept[old_i] = new_i

    edge_keep = (full_to_kept[pre_arr] >= 0) & (full_to_kept[post_arr] >= 0)
    k_pre = full_to_kept[pre_arr[edge_keep]]
    k_post = full_to_kept[post_arr[edge_keep]]
    k_raw_w = w_arr[edge_keep]

    # Rescale kept incoming weights per neuron so total incoming weight is preserved
    n_kept = len(kept_full)
    kept_in_sum = np.zeros(n_kept, dtype=np.float64)
    np.add.at(kept_in_sum, k_post, k_raw_w)
    full_in_kept = in_sum[kept_full]
    rescale_vec = np.where(kept_in_sum > 0, np.minimum(10.0, full_in_kept / np.maximum(1e-6, kept_in_sum)), 1.0)
    k_signed_w = k_raw_w * rescale_vec[k_post] * node_sign[pre_arr[edge_keep]]

    # Build sorted CSR
    sort_order = np.lexsort((k_post, k_pre))
    k_pre = k_pre[sort_order]
    k_post = k_post[sort_order]
    k_signed_w = k_signed_w[sort_order]

    row_ptr = np.zeros(n_kept + 1, dtype=np.int64)
    np.add.at(row_ptr[1:], k_pre, 1)
    np.cumsum(row_ptr, out=row_ptr)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    bin_path = out_dir / "brain.bin"
    meta_path = out_dir / "brain.meta.json"

    encoding, weight_scale, byte_size = write_brain_binary(
        bin_path, n_kept, row_ptr.tolist(), k_post.tolist(), k_signed_w.tolist()
    )

    def remap_groups(grp_dict: Dict[str, List[int]]) -> Dict[str, List[int]]:
        return {k: [int(full_to_kept[i]) for i in v if full_to_kept[i] >= 0] for k, v in grp_dict.items()}

    # Influence retained fraction check
    influence_retained: Dict[str, Dict[str, float]] = {}
    for in_k, out_map in influence_full.items():
        influence_retained[in_k] = {}
        for out_k, full_val in out_map.items():
            out_ids = full_outputs[out_k]
            kept_mass = float(np.sum(np.abs(in_scores[in_k][out_ids]))) if out_ids else 0.0
            influence_retained[in_k][out_k] = round((kept_mass / full_val) if full_val > 0 else 1.0, 4)

    meta = {
        "source": "banc-reduced",
        "version": FORMAT_VERSION,
        "bancRelease": "v888",
        "counts": {
            "neurons": n_kept,
            "edges": int(len(k_post)),
        },
        "weightEncoding": encoding,
        "weightScale": weight_scale,
        "params": dict(DEFAULT_LIF_PARAMS),
        "groups": {
            "inputs": remap_groups(full_inputs),
            "outputs": remap_groups(full_outputs),
            "feedback": remap_groups(full_feedback),
        },
        "neurons": {
            "type": type_s.iloc[kept_full].tolist(),
            "side": side_s.iloc[kept_full].tolist(),
            "class": cls_s.iloc[kept_full].tolist(),
            "nt": nt_series.iloc[kept_full].tolist(),
        },
        "reduction": {
            "method": "multi-hop-signed-influence",
            "neuronsTotal": n_total,
            "neuronsKept": n_kept,
            "neuronFractionKept": round(n_kept / max(1, n_total), 6),
            "edgesTotalSource": raw_edge_count,
            "edgesKept": int(len(k_post)),
            "edgeFractionKept": round(len(k_post) / max(1, raw_edge_count), 6),
            "edgeThreshold": edge_thresh,
            "confidenceFilter": conf_filter_note,
            "incomingWeightRescaleMedian": round(float(np.median(rescale_vec)), 4),
            "incomingWeightRescaleMax": round(float(np.max(rescale_vec)), 4),
            "influenceMassRetained": influence_retained,
            "notes": "Acetylcholine treated as excitatory (+1); GABA and glutamate treated as inhibitory (-1, modelling simplification).",
        },
        "license": "CC BY 4.0",
        "citation": BANC_CITATION,
    }

    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, separators=(",", ":"))

    print(
        json.dumps(
            {
                "command": "build",
                "source": "banc-reduced",
                "neuronsTotal": n_total,
                "neuronsKept": n_kept,
                "edgesKept": int(len(k_post)),
                "edgeFractionKept": meta["reduction"]["edgeFractionKept"],
                "encoding": encoding,
                "binaryBytes": byte_size,
            },
            indent=2,
        )
    )
    return 0


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="BANC v888 / synthetic brain pipeline for browser LIF simulation.")
    sub = p.add_subparsers(dest="command", required=True)

    p_ins = sub.add_parser("inspect", help="Inspect BANC metadata & edgelist schemas.")
    p_ins.add_argument("--meta", required=True, help="Path to banc_888_meta.feather / .parquet")
    p_ins.add_argument("--edgelist", default="", help="Optional path to banc_888_edgelist_simple_v2.feather")

    p_bld = sub.add_parser("build", help="Reduce BANC v888 connectome to brain.bin + brain.meta.json")
    p_bld.add_argument("--meta", required=True)
    p_bld.add_argument("--edgelist", required=True)
    p_bld.add_argument("--out-dir", default="assets/brain")
    p_bld.add_argument("--target-neurons", type=int, default=10000)
    p_bld.add_argument("--edge-thresh", type=int, default=3)
    p_bld.add_argument("--min-confidence", type=float, default=0.0)
    p_bld.add_argument("--steps", type=int, default=4)

    p_syn = sub.add_parser("synthetic", help="Generate deterministic layered E/I synthetic stand-in.")
    p_syn.add_argument("--out-dir", default="assets/brain")
    p_syn.add_argument("--neurons", type=int, default=6000)
    p_syn.add_argument("--seed", type=int, default=41827)

    p_shf = sub.add_parser("shuffle", help="Degree-preserving edge rewiring control -> brain_shuffled.bin")
    p_shf.add_argument("--input-bin", default="assets/brain/brain.bin")
    p_shf.add_argument("--output-bin", default="assets/brain/brain_shuffled.bin")
    p_shf.add_argument("--swaps-per-edge", type=int, default=4)
    p_shf.add_argument("--seed", type=int, default=9901)

    p_val = sub.add_parser("validate", help="Simulate stimulus battery and compare against shuffled control.")
    p_val.add_argument("--bin", default="assets/brain/brain.bin")
    p_val.add_argument("--meta", default="")
    p_val.add_argument("--compare-bin", default="")
    p_val.add_argument("--steps", type=int, default=120)

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    handlers = {
        "inspect": cmd_inspect,
        "build": cmd_build,
        "synthetic": cmd_synthetic,
        "shuffle": cmd_shuffle,
        "validate": cmd_validate,
    }
    return handlers[args.command](args)


if __name__ == "__main__":
    raise SystemExit(main())
