// Pace the operator's copy of synthesized speech at 8 kHz instead of delivering
// an entire utterance in a WebSocket burst. The carrier has its own media buffer.
export class PacedMonitorAudio {
  constructor(send,{chunkBytes=800,setTimer=setTimeout,clearTimer=clearTimeout,now=()=>performance.now()}={}){
    Object.assign(this,{send,chunkBytes,setTimer,clearTimer,now});this.chunks=[];this.offset=0;this.timer=null;this.nextAt=null;
  }
  push(payload){
    const bytes=Buffer.from(payload,'base64');if(!bytes.length)return;
    this.chunks.push(bytes);if(this.timer===null)this.tick();
  }
  tick(){
    this.timer=null;if(!this.chunks.length){this.nextAt=null;return;}
    const pieces=[];let remaining=this.chunkBytes;
    while(remaining&&this.chunks.length){
      const head=this.chunks[0],length=Math.min(remaining,head.length-this.offset);
      pieces.push(head.subarray(this.offset,this.offset+length));this.offset+=length;remaining-=length;
      if(this.offset===head.length){this.chunks.shift();this.offset=0;}
    }
    this.send({type:'audio',track:'ai',payload:Buffer.concat(pieces).toString('base64')});
    this.nextAt=(this.nextAt??this.now())+(this.chunkBytes-remaining)/8;
    this.timer=this.setTimer(()=>this.tick(),Math.max(0,this.nextAt-this.now()));this.timer?.unref?.();
  }
  clear(){if(this.timer!==null)this.clearTimer(this.timer);this.timer=null;this.nextAt=null;this.chunks=[];this.offset=0;}
}
