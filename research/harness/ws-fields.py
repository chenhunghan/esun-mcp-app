"""Find the JSON fields convertWsObject needs inside "$value", using lldb breakpoints on
serde's missing_field / invalid_type (the core reports only "W00001: Bad format").
Usage: python3 -I ws-fields.py <node> <core.node> <ACK|MAT> <workdir>
"""
import json, os, re, subprocess, sys
node, core, kind, work = sys.argv[1:5]
here = os.path.dirname(os.path.abspath(__file__))
fields = {"Kind": kind}
script = os.path.join(work, 'wsf.lldb')
open(script, 'w').write('\n'.join([
    "breakpoint set -r 'serde::de::Error::missing_field' -s " + os.path.basename(core),
    "breakpoint set -r 'serde::de::Error::invalid_type' -s " + os.path.basename(core),
    "breakpoint set -r 'peek_invalid_type' -s " + os.path.basename(core),
    'run', 'bt 2', 'register read x0 x1', 'memory read -s1 -c64 -f c $x0', 'quit']) + '\n')
child = os.path.join(work, 'wsone.js')
open(child, 'w').write("const m=require(process.argv[2]);try{console.log('OUT',m.convertWsObject(require('fs').readFileSync(process.argv[3],'utf8')))}catch(e){console.log('ERR',e.message)}\n")
for _ in range(40):
    inp = os.path.join(work, 'wsf-in.json')
    open(inp, 'w').write(json.dumps({"data": {"$type": kind, "$value": json.dumps(fields)}}))
    p = subprocess.run(['node' if not node else node, child, core, inp], capture_output=True, text=True)
    if p.stdout.startswith('OUT'):
        print(json.dumps({'kind': kind, 'value': fields, 'out': json.loads(p.stdout[4:])}, ensure_ascii=False)); break
    out = subprocess.run(['lldb', '-b', '-s', script, '--', node, child, core, inp], capture_output=True, text=True, timeout=120).stdout
    m = re.search(r'x1 = 0x([0-9a-f]+)', out); mem = re.search(r'0x[0-9a-f]+: (.*)', out)
    if 'missing_field' in out and m and mem:
        name = mem.group(1)[:int(m.group(1), 16)]
        fields[name] = '1'
        print('missing', name, file=sys.stderr)
    else:
        print('STOP', p.stdout.strip(), out[-1500:], file=sys.stderr); print(json.dumps({'kind': kind, 'value': fields, 'stuck': p.stdout.strip()})); break
