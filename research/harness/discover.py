"""Discover the response JSON shape a CoreSdk method's serde parser expects.

Starts from {"data": {}} and repeatedly runs the method against the fake server,
reading serde errors printed under ESUN_DEBUG=true ("err = missing field `x` at line L
column C" / "invalid type: ..., expected T") and patching the document until the
call succeeds. The JSON is written one token per line so the error's line number
pins down which nested object the error refers to.

Usage (env from env.sh must be sourced; fake server + sink running):
  python3 -I discover.py --core <.node> --cert <p12> --responses <responses.json> \
      --method getInventories --path /api/v1/inventory/inventories [--args '[...]'] [--seed '{"data":{}}']
"""
import argparse, json, os, re, subprocess, sys

ap = argparse.ArgumentParser()
for a in ['core', 'cert', 'responses', 'method', 'path']: ap.add_argument('--' + a, required=True)
ap.add_argument('--args', default='[]'); ap.add_argument('--seed', default='{"data":{}}')
ap.add_argument('--api', default='http://127.0.0.1:18080/api/v1'); ap.add_argument('--max', type=int, default=200)
ap.add_argument('--login', default='{"data":{"token":"TOK123","ip":"1.2.3.4","nationalID":"A123456789"}}')
o = ap.parse_args()
HERE = os.path.dirname(os.path.abspath(__file__))
NODE = os.environ.get('NODE', 'node')

def render(v, path, lines, where):
    """Pretty JSON, recording for each line the path of the container that line closes/holds."""
    if isinstance(v, dict):
        lines.append('{'); where.append(path)
        items = list(v.items())
        for i, (k, x) in enumerate(items):
            start = len(lines)
            render(x, path + [k], lines, where)
            lines[start] = json.dumps(k) + ':' + lines[start]
            if i < len(items) - 1: lines[-1] += ','
        lines.append('}'); where.append(path)
    elif isinstance(v, list):
        lines.append('['); where.append(path)
        for i, x in enumerate(v):
            render(x, path + [i], lines, where)
            if i < len(v) - 1: lines[-1] += ','
        lines.append(']'); where.append(path)
    else:
        lines.append(json.dumps(v)); where.append(path)

def get(doc, path):
    for p in path: doc = doc[p]
    return doc

def setp(doc, path, val):
    get(doc, path[:-1])[path[-1]] = val

def value_for(expected):
    e = expected
    if 'sequence' in e: return [{}]
    if 'struct' in e or 'map' in e: return {}
    if 'string' in e or 'char' in e: return 'S'
    if 'bool' in e: return True
    if re.search(r'\b[iu](8|16|32|64|128|size)\b', e): return 1
    if 'f32' in e or 'f64' in e: return 1.5
    return None

doc = json.loads(o.seed)
login = json.loads(o.login)
for it in range(o.max):
    lines, where = [], []
    render(doc, [], lines, where)
    body = '\n'.join(lines)
    json.dump({'POST /api/v1/User/Login': {'json': login}, o.path: {'body': body}, '*': {'json': {'data': {}}}}, open(o.responses, 'w'))
    p = subprocess.run([NODE, os.path.join(HERE, 'run.mjs'), '--core', o.core, '--api', o.api, '--cert', o.cert, '--',
                        'login:["A123456789","fakepw"]', o.method + ':' + o.args], capture_output=True, text=True, env={**os.environ, 'ESUN_DEBUG': 'true'})
    out = p.stdout + p.stderr
    m = re.search(r'err = (.*) at line (\d+) column (\d+)', out)
    res = [json.loads(l) for l in p.stdout.splitlines() if l.startswith('{"call":"' + o.method)]
    if not m:
        print(json.dumps({'method': o.method, 'response': doc, 'result': res, 'tail': out[-600:] if not res or not res[0]['ok'] else ''}, ensure_ascii=False))
        break
    msg, line = m.group(1), int(m.group(2)) - 1
    path = where[min(line, len(where) - 1)]
    mf = re.match(r'missing field `([^`]+)`', msg)
    mt = re.match(r'invalid type: .*?, expected (.*)', msg)
    mv = re.match(r'invalid value: .*?, expected (.*)', msg)
    if mf:
        obj = get(doc, path)
        if not isinstance(obj, dict):  # error points at a scalar inside the object; climb
            path = path[:-1]; obj = get(doc, path)
        obj[mf.group(1)] = 'S'
    elif mt or mv:
        exp = (mt or mv).group(1)
        v = value_for(exp)
        if v is None: print('UNHANDLED', msg, path, file=sys.stderr); break
        if isinstance(get(doc, path), (dict, list)) and v not in ({}, [{}]) and path:
            pass
        setp(doc, path, v) if path else None
    else:
        print('UNHANDLED', msg, path, file=sys.stderr); break
