// 与 VideoPlayerStage 的播放 / 暂停 / 跳转 / 绘制顺序相同，只去掉 React
const v = new URLSearchParams(location.search).get('v');
const { VideoPlaylistPlayer } = await import(`/${v}/video/videoPlaylistPlayer.js`);
const { renderLyricVideoFrame } = await import(`/${v}/renderer/lyricVideoRenderer.js`);
const { probeVideoBlob } = await import(`/${v}/video/probeVideo.js`);
const audio = document.getElementById('a'), canvas = document.getElementById('c');
canvas.width=730; canvas.height=410; const ctx = canvas.getContext('2d',{willReadFrequently:true});
let player, project, posters=[], items=[], playing=false, cur=0, raf=0;
const ev=[]; window.S={};
const rd = document.createElement('canvas'); rd.width=1600; rd.height=140; const rc=rd.getContext('2d',{willReadFrequently:true});
function readFrame(){ rc.drawImage(canvas,160*730/1920,(890/1080)*410.625-0.3,1600*730/1920,140*410/1080,0,0,1600,140);
  const d=rc.getImageData(0,70,1600,1).data; let n=0; for(let b=0;b<16;b++){ if(d[(b*100+50)*4]>110) n|=1<<b;} return n; }
function draw(){ const t = !audio.paused ? audio.currentTime : cur; cur=t; if(playing) player.sync(t,{playing:true});
  renderLyricVideoFrame({ctx,width:730,height:410,project,currentTime:t,audioEnergy:0.3,peaks:[],backgroundImages:[],backgroundVideoFrames:player.frames(),backgroundVideoPosters:posters,backgroundVideoCover:null});
  const el=player.activeElement(); S.draws=(S.draws||0)+1; if(S.log) S.log.push([+t.toFixed(3), readFrame()/30, el?+el.currentTime.toFixed(3):-1, el?el.readyState:-1, el&&el.seeking?1:0]);
  if(playing) raf=requestAnimationFrame(draw); }
S.probe = async ()=>{ const r=[]; for(const f of document.getElementById('f').files){ const p=await probeVideoBlob(f); r.push({...p,url:URL.createObjectURL(f)});} S.p=r; return r.map(({posterDataUrl,url,...x})=>x); };
S.load = async (extra={})=>{ const r=S.p; items=r.map((p,i)=>({id:'i'+i,videoId:'v'+i,duration:p.duration,width:p.width,height:p.height}));
  posters=await Promise.all(r.map(p=>new Promise(k=>{const m=new Image();m.onload=()=>k(m);m.src=p.posterDataUrl;})));
  project={title:'',rawLyrics:'',duration:231.61,lines:[],showTitleCard:false,showMoodLabel:false,analysis:{directionId:'nocturne_editorial',moodLabelZh:'',visualRationaleZh:'',bpmEstimate:84,genreFeelZh:'',songTitleGuess:''},timingOffset:0,lyricPosition:'top',customBackground:{type:'video',videos:items,scrimOpacity:0,blurPx:0},createdAt:''};
  player=new VideoPlaylistPlayer({host:document.getElementById('host'),onFrameReady:()=>{ if(!playing){player.sync(cur,{playing:false,force:true}); draw();} }});
  S.player=player; player.setItems(r.map((p,i)=>({key:'v'+i,url:p.url,duration:p.duration,gain:0}))); player.sync(playing?audio.currentTime:cur,{playing,force:!playing});
  for(const el of document.querySelectorAll('#host video')){ const o=el.currentTime; el.addEventListener('seeking',()=>{S.seeks=(S.seeks||0)+1; el._s=performance.now();}); el.addEventListener('seeked',()=>{(S.lat=S.lat||[]).push(Math.round(performance.now()-el._s));}); } };
audio.addEventListener('play',()=>{playing=true; player?.sync(audio.currentTime,{playing:true}); cancelAnimationFrame(raf); if(player)raf=requestAnimationFrame(draw);});
audio.addEventListener('pause',()=>{playing=false; cur=audio.currentTime; player?.sync(cur,{playing:false,force:true}); draw();});
S.play = async()=>{ player?.sync(audio.currentTime,{playing:true,userGesture:true}); await audio.play(); if(!raf&&player) raf=requestAnimationFrame(draw); };
S.startLoop=()=>{ cancelAnimationFrame(raf); raf=requestAnimationFrame(draw); };
S.pause=()=>audio.pause(); S.seek=t=>{cur=t; audio.currentTime=t; player.sync(t,{playing,force:true}); if(!playing)draw();};
S.now=()=>({t:audio.currentTime, frame:(draw.length,readFrame()/30), el:player.activeElement()?.currentTime, rs:player.activeElement()?.readyState, dur:player.activeElement()?.duration});
window.READY=1;
S.audioAt = (t)=>{ audio.currentTime=t; };
S.probeUrlList = (l)=>{ S.p=l; };
