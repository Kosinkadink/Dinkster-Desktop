"""Check the CPU launch environment in the interpreter used by a project."""

import importlib.util
import json
import os
import sys

result = {
    "python": sys.executable,
    "visibility": os.environ.get("CUDA_VISIBLE_DEVICES"),
    "accelerator": os.environ.get("DINKSTER_ACCELERATOR"),
    "torch": None,
}
assert result["accelerator"] == "cpu", result
assert result["visibility"] == ("-1" if sys.platform == "win32" else ""), result
if importlib.util.find_spec("torch") is not None:
    import torch

    result.update(
        torch=torch.__version__,
        cudaDevices=torch.cuda.device_count(),
        cudaAvailable=torch.cuda.is_available(),
    )
    assert result["cudaDevices"] == 0 and not result["cudaAvailable"], result
print(json.dumps(result))
