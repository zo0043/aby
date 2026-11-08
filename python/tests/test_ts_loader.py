"""Optional integration: the TypeScript ``loadSnapshot`` must open our fixture.

Only runs when the repository's local ``tsx`` binary is present. The fixture is
generated under pytest's tmp directory; nothing in the repository is written.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from aby_data.fixture import generate_fixture

REPO_ROOT = Path(__file__).resolve().parents[2]
TSX = REPO_ROOT / "node_modules" / ".bin" / "tsx"
SNAPSHOT_TS = REPO_ROOT / "packages" / "data" / "src" / "snapshot.ts"

pytestmark = pytest.mark.skipif(
    not (TSX.exists() and SNAPSHOT_TS.exists()), reason="local tsx/node not available"
)


def test_typescript_load_snapshot_reads_python_fixture(tmp_path: Path) -> None:
    snapshot_dir = tmp_path / "snap"
    _, manifest = generate_fixture(str(snapshot_dir), include_sealed=True)
    script = tmp_path / "check.ts"
    script.write_text(
        "import { loadSnapshot, createMarketSnapshot } from "
        f"{json.dumps(str(SNAPSHOT_TS))}\n"
        "const dir = process.argv[2]!\n"
        "const bundle = loadSnapshot(dir)\n"
        "const view = createMarketSnapshot(bundle).slice('2026-01-06T15:00:00+08:00', 47)\n"
        "console.log(JSON.stringify({\n"
        "  id: bundle.manifest.snapshotId,\n"
        "  bars: bundle.baselineBars.length,\n"
        "  news: bundle.news.length,\n"
        "  social: bundle.social.length,\n"
        "  flow: bundle.fundFlow.length,\n"
        "  holdings: bundle.holdings.length,\n"
        "  pcf: bundle.pcf?.constituents.length ?? null,\n"
        "  sealed: bundle.sealedBars?.length ?? 0,\n"
        "  visible: view.bars5m.status === 'present' ? view.bars5m.value.length : 0,\n"
        "  priorClose: view.priorClose,\n"
        "}))\n",
        encoding="utf-8",
    )
    result = subprocess.run(
        [str(TSX), str(script), str(snapshot_dir)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["id"] == manifest["snapshotId"]
    assert payload["bars"] == 48
    assert payload["news"] == 4
    assert payload["social"] == 3
    assert payload["flow"] == 2
    assert payload["holdings"] == 1
    assert payload["pcf"] == 3
    assert payload["sealed"] == 48
    assert payload["visible"] == 48
    assert payload["priorClose"] > 0
