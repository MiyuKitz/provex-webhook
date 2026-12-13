const fs=require("fs"); const {detect,atrArr}=require("/home/claude/provex-webhook/scout.js"); const {votes,structure}=require("/home/claude/provex-webhook/observer.js");
const H=3600000, coins=fs.readdirSync("/home/claude/hist").filter(f=>f.endsWith("_1h.json")).map(f=>f.split("-USDT")[0]);
const ld=(c,iv)=>JSON.parse(fs.readFileSync(`/home/claude/hist/${c}-USDT_${iv}.json`)).map(x=>({t:x.time,o:x.open,h:x.high,l:x.low,c:x.close}));
const D={};
for(const c of coins){const h=ld(c,"1h"),h4=ld(c,"4h"),d1=ld(c,"1d");D[c]={h,h4,d1,v4:votes(h4),vd:votes(d1),vh:votes(h),A:atrArr(h),s1:structure(h),c4:h4.map(x=>x.t+4*H),cd:d1.map(x=>x.t+86400000)};}
const at=(cl,v,t)=>{let lo=0,hi=cl.length-1,r=-1;while(lo<=hi){const m=(lo+hi)>>1;if(cl[m]<=t){r=m;lo=m+1}else hi=m-1}return r>=0?v[r]:0};
const B=D.BTC; const cnt={}; let first=[];
for(const c of coins){const X=D[c];let last=-1e18;
 for(let i=100;i<X.h.length;i++){const t=X.h[i].t+H; if(t-last<4*H)continue;
  const mk=d=>at(B.c4,B.v4,t)===d && at(B.h.map(x=>x.t+H),B.vh,t)===d && coins.filter(k=>at(D[k].c4,D[k].v4,t)===d).length>coins.length/2;
  const r=detect(X.h,i,at(X.c4,X.v4,t),at(X.cd,X.vd,t),{L:mk(1),S:mk(-1)},{A:X.A,s1:X.s1,vh:X.vh});
  if(r.fired){last=t; if(r.setup){const k=r.setup.pat+" "+r.setup.side;cnt[k]=(cnt[k]||0)+1;}}}}
console.log(cnt);
