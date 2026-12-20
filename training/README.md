# Corner locator training and evaluation

Python scripts behind `public/models/corners.onnx` (coarse detector) and `public/models/refine.onnx`
(patch refiner). Data, caches and checkpoints live outside the repo in `C:\Users\mindc\bind-training\`
(a venv plus `synth/` with `data/`, `patches*.npz`, `*.onnx`, `*.pt`); only the scripts are kept here.

Run everything from `bind-training\synth` with `..\venv\Scripts\python` (`THREADS=n` caps torch).

- `extract_bench.py <benchId>` then `publish_corpus.py` (from `bind-training\`): a phone bench export in
  Downloads into `public/corpus/<bench>/` plus the corpus index.
- `render.py <n> <seed> <start>`: synthetic frames into `data/` (`JIG_P`, `DARK_P`, `STOP_P` env vars pick
  the jig-tray, black-tray and corner-stop variants).
- `train.py <epochs> <out.onnx> [resume]`: the coarse detector on every `data/labels-*.json`.
- `refine.py extract|train|eval [coarse.onnx] [refine.onnx]`: the refiner on synthetic patches, and the
  stage-by-stage evaluation on the verified corpus frames.
- `refine_all.py <coarse.onnx> <start.pt> <out.onnx> [epochs] [synthN] [realX]`: the shipped recipe —
  fine-tune the refiner on every verified corpus corner (x realX with augmentation) plus synthetic patches.
  `refine_real.py` is the leave-one-bench-out check of the same (`HOLD=bench,bench`).
- `coarse_real.py <start.pt> <out.onnx> [epochs] [synthN] [realX]`: the same idea for the coarse detector —
  fine-tune on the verified corpus frames (random crop-and-rescale, flips, colour jitter) plus a synthetic
  subsample; `HOLD=bench,bench` holds benches out for the honest check. The shipped coarse model is run 7
  (run 5 → run 6 on all renders incl. the black tray → 6 epochs of this on all 11 benches).
- `perbench.py`, `stage_table.py`, `br_table.py`, `side_black.py`, `viz_corner.py`, `gallery.py`: per-bench,
  per-stage and per-corner diagnostics and pictures.

The app runs the refiner at the corpus scale (frames 720 tall) with the edge snap off; evaluate the same
way (`refine` row of `refine.py eval`, or the browser harness on `#/corpus`).
