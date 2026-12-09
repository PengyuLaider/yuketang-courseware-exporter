"""Package the unpacked extension from a fixed list of runtime files."""
import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = [
    "manifest.json", "worker.js", "popup.html", "popup.css", "popup.js",
    "site.mjs", "exporter.mjs", "archive.mjs", "printer.mjs", "preview.mjs",
    "print-input.js", "icons/16.png", "icons/32.png", "icons/48.png", "icons/128.png",
    "使用说明.md",
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    version = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8-sig"))["version"]
    args.out_dir.mkdir(parents=True, exist_ok=True)
    output = args.out_dir / f"yuketang-courseware-exporter-{version}.zip"
    with ZipFile(output, "w") as archive:
        for name in FILES:
            info = ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            source = ROOT / name
            data = source.read_bytes() if name.endswith(".png") else source.read_text(encoding="utf-8-sig").encode("utf-8")
            archive.writestr(info, data, compress_type=ZIP_DEFLATED)
    with ZipFile(output) as archive:
        if archive.testzip() or archive.namelist() != FILES:
            raise RuntimeError("Package verification failed")
    print(output)


if __name__ == "__main__":
    main()
