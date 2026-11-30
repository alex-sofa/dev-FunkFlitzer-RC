#!/usr/bin/env bash
# User-level setup, no sudo: a virtual environment next to the code (it sees the system packages: lgpio) with aiortc and PyAV.
# Run from the PiStreamer folder on the Pi:   bash deploy/setup-user.sh
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m venv --system-site-packages venv
venv/bin/pip install --upgrade pip
venv/bin/pip install aiortc av
venv/bin/python -c "import aiortc, av, lgpio; print('aiortc', aiortc.__version__, 'av', av.__version__, 'lgpio ok')"