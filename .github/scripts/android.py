"""Prepare the generated project before Gradle scans the app sources."""
from shutil import copyfile
from pathlib import Path
from xml.etree import ElementTree as ET


main = Path("src-tauri/gen/android/app/src/main")
plugin = main / "java/app/weft/client/ExportPlugin.kt"
plugin.parent.mkdir(parents=True, exist_ok=True)
copyfile("src-tauri/src/document/ExportPlugin.kt", plugin)
copyfile("src-tauri/src/UpdatePlugin.kt", plugin.with_name("UpdatePlugin.kt"))
manifest = main / "AndroidManifest.xml"
android = "http://schemas.android.com/apk/res/android"
ET.register_namespace("android", android)
tree = ET.parse(manifest)
name = f"{{{android}}}name"
for permission in ("android.permission.CAMERA", "android.permission.REQUEST_INSTALL_PACKAGES"):
    if not any(item.get(name) == permission for item in tree.findall("uses-permission")):
        tree.getroot().insert(0, ET.Element("uses-permission", {name: permission}))

app = tree.find("application")
activity, = (a for a in app.findall("activity") if a.get(name, "").split(".")[-1] == "MainActivity")
activity.set(f"{{{android}}}windowSoftInputMode", "adjustResize")
app.set(f"{{{android}}}allowBackup", "false")
app.set(f"{{{android}}}fullBackupContent", "false")
app.set(f"{{{android}}}dataExtractionRules", "@xml/weft_data_rules")
tree.write(manifest, encoding="utf-8", xml_declaration=True)

# Some Android 12+ devices apply separate rules to device-to-device copies.
rules = ET.Element("data-extraction-rules")
for how in ("cloud-backup", "device-transfer"):
    group = ET.SubElement(rules, how)
    for domain in ("root", "file", "database", "sharedpref", "external",
                   "device_root", "device_file", "device_database", "device_sharedpref"):
        ET.SubElement(group, "exclude", domain=domain, path=".")
xml = main / "res/xml"
xml.mkdir(parents=True, exist_ok=True)
ET.ElementTree(rules).write(xml / "weft_data_rules.xml", encoding="utf-8", xml_declaration=True)

# Restrict Tauri's non-exported FileProvider to verified update packages.
paths = ET.Element("paths")
ET.SubElement(paths, "cache-path", name="updates", path="weft-update/")
ET.ElementTree(paths).write(xml / "file_paths.xml", encoding="utf-8", xml_declaration=True)
