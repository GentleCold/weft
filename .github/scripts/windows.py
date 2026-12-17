"""Compare the installed NSIS executable with the x64 application we built."""
from pathlib import Path
import sys


built, installed = (Path(name).read_bytes() for name in sys.argv[1:])
pe = int.from_bytes(built[0x3C:0x40], "little")
if not built.startswith(b"MZ") or built[pe:pe + 6] != b"PE\0\0\x64\x86":
    raise SystemExit("Expected an x64 Windows application")

# Tauri stamps the bundle type for the updater, then restores the unpatched
# build output. Require exactly that substitution and compare every byte.
marker = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
if built.count(marker) != 1 or built.replace(marker, b"__TAURI_BUNDLE_TYPE_VAR_NSS") != installed:
    raise SystemExit("Installed application differs from the expected NSIS build")
