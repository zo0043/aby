"""aby_data - local A-share data sidecar for the aby sandbox.

The package is split into:

* pure cleaning/layout code (importable without any third-party package), and
* network adapters under ``aby_data.adapters`` that import ``baostock`` /
  ``akshare`` / ``requests`` lazily.

Nothing here computes trading features or decisions: schemas, snapshots and
cleaning only. All timestamps are Asia/Shanghai (``+08:00``).
"""

__version__ = "0.1.0"
