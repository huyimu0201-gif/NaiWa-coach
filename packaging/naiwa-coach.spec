# -*- mode: python ; coding: utf-8 -*-
import json
from pathlib import Path
from PyInstaller.utils.win32.versioninfo import (
    FixedFileInfo, StringFileInfo, StringStruct, StringTable,
    VarFileInfo, VarStruct, VSVersionInfo,
)

from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs

root = Path(SPECPATH).parent
package = root / "cram_coach"
host = root / "build" / "webview2" / "host"
version = json.loads((host / "build-manifest.json").read_text("utf8"))["version"]
parts = (*map(int, version.split(".")), 0)
metadata = VSVersionInfo(
    ffi=FixedFileInfo(filevers=parts, prodvers=parts),
    kids=[
        StringFileInfo([StringTable("040904B0", [
            StringStruct("FileDescription", "NaiWa Coach"),
            StringStruct("ProductName", "NaiWa Coach"),
            StringStruct("OriginalFilename", "NaiWa-Coach.exe"),
            StringStruct("FileVersion", version + ".0"),
            StringStruct("ProductVersion", version),
        ])]),
        VarFileInfo([VarStruct("Translation", [1033, 1200])]),
    ],
)
data = [
    (str(package / "static"), "cram_coach/static"),
    (str(package / "glossary.tsv"), "cram_coach"),
]
# These .NET assemblies and their native loader are used by a separate
# Windows GUI process. Do not let PyInstaller rewrite or relocate them.
for file in ("NaiWa.Window.exe", "NaiWa.Window.exe.config", "build-manifest.json",
             "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
             "WebView2Loader.dll", "LICENSE.txt", "NOTICE.txt"):
    data.append((str(host / file), "cram_coach/window"))
for sample in ("Atlas/sail.md", "Harbor/field.md", "Harbor/margin.md",
               "Orbit/questions.md", "Sentinel/workbook.md"):
    path = package / "demo" / sample
    data.append((str(path), str(path.parent.relative_to(root))))

for module in ("docx", "pptx", "pypdfium2", "pypdfium2_raw", "tzdata"):
    data.extend(collect_data_files(module))

a = Analysis(
    [str(root / "packaging" / "launcher.py")],
    pathex=[str(root)],
    binaries=collect_dynamic_libs("pypdfium2_raw"),
    datas=data,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="NaiWa-Coach",
    console=False,
    version=metadata,
    upx=False,
    icon=str(root / "docs" / "assets" / "app-icon.ico"),
)
