"""Collect native notices from the locked packages for every release target."""
from collections import defaultdict
import json
from pathlib import Path
import subprocess


# These archives omit the license text included by their upstream repositories.
# Use the MIT option when offered by the Apple bindings.
MIT = {
    "block2 objc2 objc2-encode objc2-foundation": "Copyright 2026 Mads Marquart",
    "dlopen2 dlopen2_derive": (
        "Copyright (c) 2017 Szymon Wieloch\nCopyright (C) 2019 Ahmed Masud\nCopyright (C) 2022 OpenByte"
    ),
    "rsqlite-vfs": "Copyright (c) 2024 Spxg",
    "tree-sitter-cpp": "Copyright (c) 2014 Max Brunsfeld",
    "tree-sitter-typescript": "Copyright (c) 2017 Max Brunsfeld",
    "ts-rs ts-rs-macros": "Copyright (c) 2020 Aleph Alpha GmbH",
    "valuable": "Copyright (c) 2021 Valuable Contributors",
    "webview2-com webview2-com-macros webview2-com-sys": "Copyright (c) 2021 Bill Avery",
}
attribution = {name: notice for names, notice in MIT.items() for name in names.split()}
local = Path(__file__).parent / "licenses"
packages = json.loads(subprocess.check_output(["cargo", "metadata", "--locked", "--format-version", "1"]))["packages"]
sources = {p["name"]: Path(p["manifest_path"]).parent for p in packages if p["source"]}


def fallback(name, terms):
    if name in attribution or name == "dispatch2" or name.startswith("objc2-"):
        assert "MIT" in terms
        return attribution.get(name, "Copyright 2026 Mads Marquart") + "\n\n" + (local / "MIT.txt").read_text()
    if name == "selectors" and terms == "MPL-2.0":
        return (sources["cssparser"] / "LICENSE").read_text()
    if "Apache-2.0" in terms:
        return (sources["serde"] / "LICENSE-APACHE").read_text()
    if name in {"alloc-stdlib", "clipboard-win"}:
        return (local / f"{name}.txt").read_text()
    raise ValueError(f"Missing notice for {name} ({terms})")


def notices(root):
    for path in sorted(root.iterdir()):
        if path.is_symlink() or not path.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE")):
            continue
        for file in ([path] if path.is_file() else sorted(path.glob("*"))):
            if file.is_file() and not file.is_symlink():
                text = file.read_text(encoding="utf-8", errors="replace").strip()
                if text:
                    yield text


licenses = defaultdict(list)
print("Weft native dependencies\n")
for package in packages:
    if not package["source"]:
        continue
    name, version = package["name"], package["version"]
    prefix = f"{name} {version}"
    terms = package["license"] or Path(package["license_file"]).name
    print(f"{prefix}  {terms}  https://crates.io/crates/{name}/{version}")
    for text in list(notices(Path(package["manifest_path"]).parent)) or [fallback(name, terms)]:
        licenses[text.strip()].append(prefix)

for text, names in licenses.items():
    print("\n" + ", ".join(names) + "\n\n" + text)
