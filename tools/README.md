# BANC v888 Connectome Pipeline (`tools/build_brain.py`)

Offline Python tooling for inspecting the **Brain And Nerve Cord (BANC) v888** *Drosophila* connectome, reducing it to a browser-ready CSR network (`< 15 MB`), generating a degree-preserving shuffled control (`brain_shuffled.bin`), generating the deterministic synthetic stand-in, and running a Leaky Integrate-and-Fire (LIF) stimulus validation battery.

No CAVE authentication and no GPL packages (`banc` / `bancr`) are used. `synthetic`, `shuffle`, and `validate` run with Python 3.11+ standard library only; `inspect` and `build` require `pandas`, `pyarrow`, and `numpy`.

---

## 1. Prerequisites

```bash
python3 --version   # Python 3.10+
pip install pandas pyarrow numpy
```

---

## 2. Downloading BANC v888 Data (CC BY 4.0)

Official BANC v888 releases are publicly hosted without CAVE credentials:

- **Project repository:** <https://github.com/htem/BANC-project>
- **Harvard Dataverse (canonical BANC v888 DOI):** <https://doi.org/10.7910/DVN/7WTH1N>
  *(Note: `10.7910/DVN/8TFGGB` appeared in earlier draft references; check `htem/BANC-project` README for the current snapshot.)*
- **Compiled v888 GCS bucket (direct HTTP / `gsutil`, no auth required):**
  - Metadata feather:
    `https://storage.googleapis.com/lee-lab_brain-and-nerve-cord-fly-connectome/compiled_data/banc_888/banc_888_meta.feather`
  - Simplified edgelist feather:
    `https://storage.googleapis.com/lee-lab_brain-and-nerve-cord-fly-connectome/compiled_data/banc_888/banc_888_edgelist_simple_v2.feather`
- **Alternative metadata snapshot in repo:**
  `https://github.com/htem/BANC-project/blob/main/data/meta/banc_888_meta_20260521.parquet`

Example download into a local `./banc_data` folder (kept outside git / browser bundle):

```bash
mkdir -p banc_data
curl -L -o banc_data/banc_888_meta.feather \
  "https://storage.googleapis.com/lee-lab_brain-and-nerve-cord-fly-connectome/compiled_data/banc_888/banc_888_meta.feather"
curl -L -o banc_888_edgelist_simple_v2.feather \
  "https://storage.googleapis.com/lee-lab_brain-and-nerve-cord-fly-connectome/compiled_data/banc_888/banc_888_edgelist_simple_v2.feather"
mv banc_888_edgelist_simple_v2.feather banc_data/
```

---

## 3. Workflow & Commands

### Step 1: Inspect the downloaded tables first

Run `inspect` and share the JSON output before tuning reduction filters if column names or cell-type labels differ:

```bash
python3 tools/build_brain.py inspect \
  --meta banc_data/banc_888_meta.feather \
  --edgelist banc_data/banc_888_edgelist_simple_v2.feather
```

### Step 2: Reduce BANC v888 to browser CSR assets (`< 15 MB`)

```bash
python3 tools/build_brain.py build \
  --meta banc_data/banc_888_meta.feather \
  --edgelist banc_data/banc_888_edgelist_simple_v2.feather \
  --out-dir assets/brain \
  --target-neurons 10000 \
  --edge-thresh 3 \
  --min-confidence 0.0 \
  --steps 4
```

This writes `assets/brain/brain.bin` (`source: "banc-reduced"` in `brain.meta.json`). If Float32 edge weights would exceed 15 MB, `write_brain_binary` automatically quantizes weights to Int16 with a global `weightScale`.

### Step 3: Build the degree-preserving shuffled control

```bash
python3 tools/build_brain.py shuffle \
  --input-bin assets/brain/brain.bin \
  --output-bin assets/brain/brain_shuffled.bin \
  --swaps-per-edge 4 \
  --seed 9901
```

Each edge-swap preserves every neuron's exact out-degree, in-degree, and outgoing weight multiset while destroying circuit topology (no self-loops or parallel edges).

### Step 4: Validate intact vs. shuffled response

```bash
python3 tools/build_brain.py validate \
  --bin assets/brain/brain.bin \
  --compare-bin assets/brain/brain_shuffled.bin \
  --steps 120
```

### Synthetic Stand-In (Offline / Stdlib Only)

To regenerate the deterministic synthetic stand-in (`source: "synthetic"`) without BANC downloads or `pandas`:

```bash
python3 tools/build_brain.py synthetic --out-dir assets/brain --neurons 6000 --seed 41827
python3 tools/build_brain.py shuffle --input-bin assets/brain/brain.bin --output-bin assets/brain/brain_shuffled.bin --seed 9901
python3 tools/build_brain.py validate --bin assets/brain/brain.bin --compare-bin assets/brain/brain_shuffled.bin --steps 120
```

---

## 4. Binary Format & Modelling Simplifications

### `brain.bin` Little-Endian CSR Layout

| Offset | Size | Type | Description |
| --- | --- | --- | --- |
| `0` | 4 | `char[4]` | Magic `"BANC"` |
| `4` | 4 | `uint32` | Format version (`1`) |
| `8` | 4 | `uint32` | `N` (neuron count) |
| `12` | 4 | `uint32` | `E` (directed edge count) |
| `16` | 4 | `uint32` | `flags` (bit `0`: `0` = Float32 weights, `1` = Int16 weights) |
| `20` | 4 | `float32` | `weightScale` (`1.0` for Float32; scale multiplier for Int16) |
| `24` | `4*(N+1)` | `uint32[]` | `rowPtr` CSR row offsets |
| `24 + 4*(N+1)` | `4*E` | `uint32[]` | `colIdx` target neuron indices (sorted per row) |
| tail | `4*E` or `2*E` | `float32[]` / `int16[]` | Signed synaptic weights |

### Documented Modelling Simplifications

- **Neurotransmitter signs:** `acetylcholine` is mapped to excitatory (`+1`); `GABA` and `glutamate` are both mapped to inhibitory (`-1`) as a deliberate LIF modelling simplification (actual ionotropic glutamate actions in insects can include inhibitory GluCl and excitatory receptors).
- **Reduction (`build`):** Subgraph selection scores neurons by multi-hop signed normalized influence forward from candidate sensory groups and backward from descending motor readouts (`DNp09`/`P9`, `DNa01`/`DNa02`, `MDN`), keeps all I/O & ascending feedback anchors plus top-scoring interneurons up to `--target-neurons`, and rescales each kept neuron's incoming synaptic weights (capped at `10x`) to preserve pre-reduction incoming weight drive.
- **Mapping disclaimer:** Fly brain descending neuron readouts mapped onto bipedal locomotion intents (`forward`, `turnL`, `turnR`, `stop`) are an engineering choice, not biological homology.

---

## 5. Attribution & License (CC BY 4.0)

BANC v888 connectome data is licensed under **CC BY 4.0**:

> Bates AS, Phelps JS, Kim M, Yang HHJ, et al. (2026). *Distributed control circuits across a brain-and-cord connectome*. Nature. `doi:10.1038/s41586-026-10735-w`
> Harvard Dataverse BANC v888 Deposit: `doi:10.7910/DVN/7WTH1N`
