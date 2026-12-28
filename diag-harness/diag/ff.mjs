import fs from 'node:fs'; import http from 'node:http'; import {spawn} from 'node:child_process';
const CLIP=process.argv[2]||'/tmp/out/clip.webm'; const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// 粗略解析：Cluster / SimpleBlock 的时间与关键帧
{ const b=fs.readFileSync(CLIP); let p=0; const vint=(o,m)=>{let l=1,x=b[o];while(l<=8&&!(x&(0x80>>(l-1))))l++;let v=m?x&(0xff>>l):x;for(let i=1;i<l;i++)v=v*256+b[o+i];return [v,l];}; const cl=[],kf=[]; let ct=0;
 while(p<b.length-12){ const [id,il]=vint(p,false); const [sz,sl]=vint(p+il,true); const d=p+il+sl; const unk=sz===2**(7*sl)-1; if(id===0x18538067||id===0x1F43B675){ if(id===0x1F43B675) cl.push(null); p=d; continue; } if(id===0xE7){ct=0;for(let i=0;i<sz;i++)ct=ct*256+b[d+i];cl[cl.length-1]=ct;} if(id===0xA3){const [t,tl]=vint(d,true);const rel=b.readInt16BE(d+tl);const f=b[d+tl+2];if((f&0x80)&&sz>2000)kf.push([t,(ct+rel)/1000]);} if(unk||!il)break; p=d+sz; }
 console.log('RESULT clusters',cl.length,cl.slice(0,30).map(x=>x/1000).join(' ')); console.log('RESULT keyframes',kf.length,kf.slice(0,40).map(x=>x[1]).join(' ')); }
http.createServer((q,r)=>{r.writeHead(200,{'content-type':'text/html'});r.end('<!doctype html><input type=file id=f><video id=v muted style="position:fixed;width:1px;height:1px;opacity:0"></video>');}).listen(8098,'127.0.0.1');
const drv=spawn(process.env.GECKOWEBDRIVER+'/geckodriver',['--port=4501'],{stdio:'ignore'}); await sleep(1500);
const call=async(m,p,b)=>{const j=await (await fetch('http://127.0.0.1:4501'+p,{method:m,headers:{'content-type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)})).json();if(j.value?.error)throw new Error(j.value.error+': '+j.value.message);return j.value;};
const s=await call('POST','/session',{capabilities:{alwaysMatch:{browserName:'firefox','moz:firefoxOptions':{args:['-headless'],prefs:{'media.autoplay.default':0}},timeouts:{script:250000}}}}); const B='/session/'+s.sessionId;
await call('POST',B+'/url',{url:'http://127.0.0.1:8098/'}); const e=await call('POST',B+'/element',{using:'css selector',value:'#f'}); await call('POST',B+'/element/'+Object.values(e)[0]+'/value',{text:CLIP});
const code=`
const w=ms=>new Promise(r=>setTimeout(r,ms)); const f=document.querySelector('#f').files[0]; const url=URL.createObjectURL(f); let v=document.querySelector('#v');
const rd=document.createElement('canvas');rd.width=1600;rd.height=4;const rc=rd.getContext('2d',{willReadFrequently:true}); const big=document.createElement('canvas');big.width=1280;big.height=720;const bc=big.getContext('2d');
const read=()=>{rc.drawImage(v,160,897,1600,8,0,0,1600,4);const d=rc.getImageData(0,2,1600,1).data;let n=0;for(let b=0;b<16;b++)if(d[(b*100+50)*4+2]>100)n|=1<<b;return n;};
let mt=-1; const hook=()=>v.requestVideoFrameCallback&&v.requestVideoFrameCallback((n,m)=>{mt=m.mediaTime;hook();});
const seek=async t=>{const p=new Promise(r=>v.addEventListener('seeked',r,{once:true}));const s=performance.now();v.currentTime=t;await Promise.race([p,w(8000)]);const l=performance.now()-s;await w(250);return read()+'@'+mt.toFixed(1)+'('+Math.round(l)+'ms)';};
const out={rvfc:!!v.requestVideoFrameCallback}; const T=[5,12,20,28,35,41,48,55];
const fresh=async()=>{v.removeAttribute('src');v.load();v.src=url;await new Promise(r=>v.addEventListener('loadeddata',r,{once:true}));mt=-1;hook();await w(300);};
await fresh(); out.linear=[]; v.playbackRate=1; 
for(const t of T){(out.pausedTwice??=[]).push(t+': '+await seek(t)+' , '+await seek(t)+' , '+await seek(t+0.02));}
await fresh(); for(const t of T){(out.viaZero??=[]).push(t+': '+await seek(0)+' , '+await seek(t));}
await fresh(); for(const t of T){(out.minus10then??=[]).push(t+': '+await seek(Math.max(0,t-10))+' , '+await seek(t));}
await fresh(); await v.play(); for(const t of T){const a=await seek(t);const b=await seek(v.currentTime+0.1);(out.playing??=[]).push(t+': '+a+' , '+b);} v.pause();
await fresh(); v.playbackRate=4; const L=[]; await v.play(); while(v.currentTime<58&&!v.ended){L.push(v.currentTime.toFixed(1)+'='+read()+'@'+mt.toFixed(1));await w(1000);} v.pause(); out.truth=L; await w(200); v.playbackRate=1; out.afterFullPlay=[]; for(const t of T) out.afterFullPlay.push(t+': '+await seek(t));
return out;`;
const r=await call('POST',B+'/execute/async',{script:`const cb=arguments[arguments.length-1];(async()=>{${code}})().then(v=>cb(v),e=>cb({e:String(e)}));`,args:[]});
for(const [k,x] of Object.entries(r)) console.log('RESULT',k,Array.isArray(x)?x.join(' | '):x); await call('DELETE',B); drv.kill(); process.exit(0);
