const terminal=new Set(['completed','failed','busy','no-answer','canceled']);
const rank={requesting:0,queued:1,initiated:2,ringing:3,'in-progress':4};

// REST responses and callbacks can arrive after the media stream has started.
export function applyCarrierStatus(call,status,sequence){
  status=status==='answered'?'in-progress':status;
  if(!status)return false;
  const n=sequence===undefined||sequence===''?null:Number(sequence);
  if(!terminal.has(status)){
    if(call.ended)return false;
    if(n!==null&&Number.isFinite(n)&&n<=call.statusSequence)return false;
    if(call.streamSid&&rank[status]<rank['in-progress'])return false;
    if((rank[status]??-1)<(rank[call.status]??-1))return false;
  }
  if(n!==null&&Number.isFinite(n))call.statusSequence=n;
  call.status=status;return true;
}
