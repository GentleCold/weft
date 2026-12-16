"""Verify named downloads against the signed manifest for this checkout."""
from base64 import b64decode
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib


def verify(files):
    root = Path(__file__).resolve().parents[2]
    version = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]["package"]["version"]
    config = json.loads((root / "app/src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    directory = files[0].parent
    if any(file.parent != directory for file in files):
        raise SystemExit("Keep the selected files and signed manifest in one directory.")
    manifest = (directory / "SHA256SUMS.txt").read_bytes()
    signature = b64decode((directory / "SHA256SUMS.txt.sig").read_bytes().strip(), validate=True)
    with tempfile.TemporaryDirectory() as tmp:
        sums, sig, key = (Path(tmp) / name for name in ("checksums", "signature", "weft.pub"))
        sums.write_bytes(manifest)
        sig.write_bytes(signature)
        key.write_bytes(b64decode(config["plugins"]["updater"]["pubkey"], validate=True))
        subprocess.run(["minisign", "-Vm", sums, "-x", sig, "-p", key, "-q"], check=True)
    fields = signature.split(b"\n")[2].rstrip(b"\r").split(b"\t")[1:]
    if fields != [b"file:SHA256SUMS.txt", f"version:{version}".encode()]:
        raise SystemExit("The signed manifest does not match this source release.")
    entries = manifest.decode().splitlines()
    for file in files:
        with file.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if entries.count(f"{digest}  {file.name}") != 1:
            raise SystemExit(f"Missing or changed download: {file.name}")
    print(f"Verified Weft {version}:", ", ".join(file.name for file in files))


if __name__ == "__main__":
    if not sys.argv[1:]:
        raise SystemExit("Usage: python3 .github/scripts/verify.py downloads/FILE [downloads/FILE ...]")
    try:
        verify([Path(name) for name in sys.argv[1:]])
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        raise SystemExit(f"Verification failed: {error}") from error
