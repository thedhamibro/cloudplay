#!/usr/bin/env python3
# Samples a running JCloudPlay game for ~20 s: electron CPU (from /proc) and Intel GPU engine load (intel_gpu_top).
import os,subprocess,time,json,re,sys
pw=re.search(r'password is `(\d+)`',open(os.path.expanduser('~/.claude/projects/-home-sehajj/memory/laptop-sudo.md')).read()).group(1)
def ticks():
    t=0
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                if open(f'/proc/{p}/comm').read().strip()!='electron': continue
                f=open(f'/proc/{p}/stat').read().rsplit(')',1)[1].split()
                t+=int(f[11])+int(f[12])
            except Exception: pass
    return t
g=subprocess.Popen(['sudo','-S','intel_gpu_top','-J','-s','1000','-n','22'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
g.stdin.write(pw+'\n'); g.stdin.flush()
time.sleep(2); a=ticks(); t0=time.time(); time.sleep(20); b=ticks(); dt=time.time()-t0
cpu=(b-a)/os.sysconf('SC_CLK_TCK')/dt*100
out=g.communicate()[0]
objs=[json.loads(m) for m in re.findall(r'\n\{\n.*?\n\},?(?=\n|$)',out,re.S) if True] if False else None
txt=out.strip().rstrip(',')
if not txt.endswith(']'): txt=txt.rstrip(',\n ')+'\n]'
try: rows=json.loads(txt)
except Exception as e:
    rows=json.loads(txt[:txt.rfind('},')+1]+']')
rows=rows[2:]
def avg(n):
    v=[o['engines'][k]['busy'] for o in rows for k in o['engines'] if k==n or k.startswith(n+'/')]
    return round(sum(v)/len(v),1) if v else None
print(f'electron CPU: {cpu:.0f}% of one core | GPU samples {len(rows)}: Render/3D {avg("Render")}%  Video {avg("Video")}%  VideoEnhance {avg("VideoEnhance")}%')
