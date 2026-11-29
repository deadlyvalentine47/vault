#!/usr/bin/env python3
"""Give the generated Android project a release signing config.

Tauri reads no environment variables for Android signing. It reads
`src-tauri/gen/android/keystore.properties` and a `signingConfigs` block in the
generated `app/build.gradle.kts`. Since `tauri android init` regenerates that
project on every CI run, both have to be applied each time.

Exits non-zero when the patch cannot be applied, so an unsigned APK is never
mistaken for a signed one.
"""

import re
import sys
import pathlib

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "src-tauri/gen/android")
gradle = root / "app" / "build.gradle.kts"
props = root / "keystore.properties"

if not gradle.exists():
    sys.exit(f"{gradle} does not exist; run tauri android init first")
if not props.exists():
    sys.exit(f"{props} does not exist")

properties = props.read_text()
for key in ("keyAlias", "password", "storeFile"):
    if f"{key}=" not in properties:
        sys.exit(f"{props} has no {key} entry")

source = gradle.read_text()
original = source

for needed in ("import java.io.FileInputStream", "import java.util.Properties"):
    if needed not in source:
        source = needed + "\n" + source

# The body of the release signing config, without any outer block.
CREATE = [
    'create("release") {',
    '    val keystorePropertiesFile = rootProject.file("keystore.properties")',
    "    val keystoreProperties = Properties()",
    "    if (keystorePropertiesFile.exists()) {",
    "        keystoreProperties.load(FileInputStream(keystorePropertiesFile))",
    "    }",
    '    keyAlias = keystoreProperties["keyAlias"] as String',
    '    keyPassword = keystoreProperties["password"] as String',
    '    storeFile = file(keystoreProperties["storeFile"] as String)',
    '    storePassword = keystoreProperties["password"] as String',
    "}",
]


def indented(lines: list[str], indent: str) -> str:
    return "".join(f"{indent}{line}\n" for line in lines)


if 'create("release")' not in source:
    existing = re.search(r"(?m)^([ \t]*)signingConfigs\s*\{", source)
    if existing:
        # The template already has the block, possibly empty: fill it. A block
        # written on one line needs its remainder pushed onto its own line.
        after = source[existing.end() :]
        if not after.startswith("\n"):
            after = "\n" + existing.group(1) + after.lstrip(" \t")
        source = (
            source[: existing.end()]
            + "\n"
            + indented(CREATE, existing.group(1) + "    ")
            + after
        )
    else:
        types = re.search(r"(?m)^([ \t]*)buildTypes\s*\{", source)
        if not types:
            sys.exit("app/build.gradle.kts has no buildTypes block")
        block = indented(
            ["signingConfigs {"] + [f"    {line}" for line in CREATE] + ["}", ""],
            types.group(1),
        )
        source = source[: types.start()] + block + source[types.start() :]

if 'signingConfig = signingConfigs.getByName("release")' not in source:
    release = re.search(r'(?m)^([ \t]*)getByName\("release"\)\s*\{', source)
    if release:
        after = source[release.end() :]
        if not after.startswith("\n"):
            after = "\n" + release.group(1) + "    " + after.lstrip(" \t")
        source = (
            source[: release.end()]
            + f'\n{release.group(1)}    signingConfig = signingConfigs.getByName("release")'
            + after
        )
    else:
        types = re.search(r"(?m)^([ \t]*)buildTypes\s*\{", source)
        if not types:
            sys.exit("app/build.gradle.kts has no buildTypes block")
        inner = types.group(1) + "    "
        source = (
            source[: types.end()]
            + f"\n{inner}getByName(\"release\") {{\n"
            + f'{inner}    signingConfig = signingConfigs.getByName("release")\n'
            + f"{inner}}}\n"
            + source[types.end() :]
        )

if source == original:
    print("signing config already present, nothing to do")
else:
    gradle.write_text(source)
    print(f"patched {gradle}")

final = gradle.read_text()

# A block written on one line can defeat the regexes above. Duplicating a
# block instead of editing it would produce Kotlin that does not compile, so
# fail loudly rather than leaving that for Gradle to discover.
for label, pattern in (
    ("release build type", r'getByName\("release"\)\s*\{'),
    ("signingConfigs block", r"signingConfigs\s*\{"),
):
    found = len(re.findall(pattern, final))
    if found != 1:
        sys.exit(
            f"expected exactly one {label}, found {found}; refusing to write a broken Gradle file"
        )

missing = [
    marker
    for marker in (
        'create("release")',
        "signingConfigs {",
        'signingConfig = signingConfigs.getByName("release")',
        "import java.io.FileInputStream",
    )
    if marker not in final
]
if missing:
    sys.exit(f"signing config incomplete, missing: {missing}")
print("release signing configured")
