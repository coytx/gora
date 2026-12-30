#!/bin/bash
# The TypeScript side of the figma / fs_write parity: run.sh <path to ts.sh> dump|bench
# (ts.sh takes one file, so gen.ts is put into the script first)
set -e
TS_SH=$1; WHAT=${2:-dump}
D=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
python3 - "$D" "$WHAT" "$T/figma-$WHAT.ts" <<'PY'
import sys, re
d, what, out = sys.argv[1:]
main = open(f"{d}/{what}.ts").read()
line = 'import * as gen from "./gen"\n'
if line in main:
    body = open(f"{d}/gen.ts").read()
    body = re.sub(r'^import .*\n', '', body, flags=re.M).replace("export ", "")
    body += "const gen = { rng, node, expand, variables, file, bigExport, picture }\n"
    main = main.replace(line, 'import { cpSync } from "node:fs"\n' + body)
open(out, "w").write(main)
PY
"$TS_SH" "$T/figma-$WHAT.ts"
rm -rf "$T"
