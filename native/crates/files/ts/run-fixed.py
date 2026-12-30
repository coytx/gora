#!/usr/bin/env python3
"""ts.sh runs the older tree. This writes the script that runs one of the .ts files here against the fixed one: it lays
the changed files of <fixed tree> over a copy of /src, bundles the entry there and runs it (arguments pass through).

Usage: run-fixed.py <fixed tree> <entry.ts> <output.ts> [<golden folder in place of /golden/files>]"""
import base64
import pathlib
import sys

fixed, entry, out = (pathlib.Path(argument) for argument in sys.argv[1:4])
source = entry.read_text().replace('"/src/src/', '"./')
if len(sys.argv) > 4:
    source = source.replace('const G = "/golden/files"\n', f'const G = "{sys.argv[4]}"\n')
files = {name: (fixed / "src" / name).read_bytes() for name in ("server/finder/shared-files.ts", "server/shared-files-runtime.ts")}
files["entry.ts"] = source.encode()

lines = ['const fs = require("node:fs")', 'fs.cpSync("/src/src", "/tmp/fx/src", { recursive: true })']
for name, data in files.items():
    lines.append(f'fs.writeFileSync("/tmp/fx/src/{name}", Buffer.from("{base64.b64encode(data).decode()}", "base64"))')
lines += [
    "const modules: string = process.env.NODE_PATH!",
    'require(modules + "/esbuild").buildSync({ entryPoints: ["/tmp/fx/src/entry.ts"], bundle: true, platform: "node", format: "cjs", outfile: "/tmp/fx/out.cjs", external: ["better-sqlite3", "electron", "node-pty"], nodePaths: [modules], logLevel: "error" })',
    # joined at run time: ts.sh's own bundler must not look for it
    'require(["/tmp/fx", "out.cjs"].join("/"))',
]
out.write_text("\n".join(lines) + "\n")
