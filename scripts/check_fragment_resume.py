"""Checks that a stopped yt-dlp fragment download resumes to an identical file.

Usage: check_fragment_resume.py PARTS TRIALS FRAGMENTS [kill] [unpatched] [control]

Runs the command in src/handlers/pipeline/ytdlp-command.ts against a local fake
HLS video. The progress-file write is slowed down so stops land inside it.
`kill` stops with SIGKILL instead of SIGTERM, `unpatched` leaves the resume
patch out, and `control` never stops. Exits 1 if any file came out damaged.
"""
import json,pathlib,re,http.server,threading,subprocess,random,tempfile,os,sys,time,hashlib,shutil
from concurrent.futures import ThreadPoolExecutor
PY=sys.executable
n,k,NF=map(int,sys.argv[1:4])
CONTROL="control" in sys.argv; KILL="kill" in sys.argv
SRC=pathlib.Path(__file__).parent.parent/'src/handlers/pipeline/ytdlp-command.ts'
SLOW="""
import time
_w = FragmentFD._write_ytdl_file
def _slow(self, ctx):
    time.sleep(.003); _w(self, ctx); time.sleep(.003)
FragmentFD._write_ytdl_file = _slow
"""
def shipped():
    ts=SRC.read_text(); patch=ts.split('String.raw`')[1].split('`;')[0]
    cmd=ts.split('YT_DLP_PATCHED_CMD = `')[1].split('`;')[0]
    if 'unpatched' in sys.argv: patch='from yt_dlp.downloader.fragment import FragmentFD\n'
    return cmd.replace('${FRAGMENT_RESUME_PATCH}',patch+SLOW)
frags=[bytes([0x47])+i.to_bytes(4,'big')+hashlib.sha256(str(i).encode()).digest()*600 for i in range(NF)]
ref=b''.join(frags)
class H(http.server.BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,*a):pass
    def do_GET(self):
        if self.path.endswith('.m3u8'):
            b=('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'+''.join(f'#EXTINF:2,\n/f{i}.ts\n' for i in range(NF))+'#EXT-X-ENDLIST\n').encode()
        else: time.sleep(.004); b=frags[int(self.path[2:-3])]
        self.send_response(200);self.send_header('Content-Length',str(len(b)));self.end_headers()
        try:self.wfile.write(b)
        except OSError:pass
class Q(http.server.ThreadingHTTPServer):
    def handle_error(self,*a):pass
srv=Q(('127.0.0.1',0),H);srv.daemon_threads=True
threading.Thread(target=srv.serve_forever,daemon=True).start()
U=f'http://127.0.0.1:{srv.server_port}/v.m3u8'
SZ=len(frags[0]); IDX={f:i for i,f in enumerate(frags)}
def describe(out):
    got=[IDX.get(out[i:i+SZ],'?') for i in range(0,len(out),SZ)]
    miss=[i for i in range(NF) if i not in set(got)]; dup=sorted({g for g in got if got.count(g)>1},key=str)
    return 'missing=%s repeated=%s'%(miss[:6],dup[:6])
def trial(seed):
    d=tempfile.mkdtemp(); r=random.Random(seed); note=''
    cmd=[PY,'-c',shipped(),'--newline','--no-progress','--no-cache-dir','--hls-prefer-native','--fixup','never','-N',str(n),'-o','v.ts',U]
    try:
        if not CONTROL:
            p=subprocess.Popen(cmd,cwd=d,stdout=-3,stderr=-3)
            pt=os.path.join(d,'v.ts.part'); t=time.time()
            while not os.path.exists(pt) and p.poll() is None and time.time()-t<20: time.sleep(.005)
            time.sleep(r.uniform(.05,.45)); (p.kill if KILL else p.terminate)(); p.wait(10)
            if os.path.exists(os.path.join(d,'v.ts')): return 'finished-early'
            try: at=json.load(open(os.path.join(d,'v.ts.ytdl')))['downloader']['current_fragment']['index']
            except Exception: at='empty'
            part=os.path.getsize(pt)/SZ
            left=sorted(f.split('part-')[1]+':%d'%os.path.getsize(os.path.join(d,f)) for f in os.listdir(d) if 'Frag' in f)
            note='stopped index=%s part=%.2f left=%s'%(at,part,left)
        q=subprocess.run(cmd,cwd=d,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=40,text=True)
        w=[l[:110] for l in q.stdout.splitlines() if re.search('WARN|ERR|etry|kipping|corrupt',l)]
        out=open(os.path.join(d,'v.ts'),'rb').read()
        if out==ref: return 'ok'
        print('BAD',describe(out),'|',note,'|',w[:5],flush=True); return 'CORRUPT'
    except Exception as e: return 'error '+type(e).__name__
    finally: shutil.rmtree(d,ignore_errors=True)
from collections import Counter
with ThreadPoolExecutor(2) as ex: R=Counter(ex.map(trial,range(k)))
print('N=%d'%n,*sys.argv[4:],dict(R)); sys.exit(R['CORRUPT']>0)
