"""Verify named downloads against the signed manifest for this checkout."""
import argparse
from base64 import b64decode
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import tomllib


def released_digest(root, version):
    if (root / ".git").exists():
        notes = subprocess.check_output(["git", "-C", root, "show", "-s",
                                         "--format=%s%n%(trailers:key=SHA256SUMS,valueonly)", "HEAD"], text=True)
        subject, _, digest = notes.partition("\n")
        if subject == f"chore(release): v{version}":
            return digest.strip()
    return None


def verify(files, expected=None):
    root = Path(__file__).resolve().parents[2]
    version = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]["package"]["version"]
    config = json.loads((root / "app/src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    directory = files[0].parent
    if any(file.parent != directory for file in files):
        raise SystemExit("Keep the selected files and signed manifest in one directory.")
    manifest = (directory / "SHA256SUMS.txt").read_bytes()
    actual = hashlib.sha256(manifest).hexdigest()
    bound = released_digest(root, version)
    if not bound and not expected:
        raise SystemExit("Use the release commit or pass --manifest-sha256 with the digest from its release notes.")
    if bound and bound != actual:
        raise SystemExit("The manifest does not match the release commit.")
    if expected is not None and actual != expected:
        raise SystemExit("The manifest does not match the requested digest.")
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
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest-sha256", help="SHA256SUMS.txt digest from the trusted release notes")
    parser.add_argument("files", type=Path, nargs="+")
    args = parser.parse_args()
    try:
        verify(args.files, args.manifest_sha256)
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        raise SystemExit(f"Verification failed: {error}") from error
