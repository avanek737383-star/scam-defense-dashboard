globalThis.ScamPhoneFormat=Object.freeze({
  display(phone){
    const raw=String(phone||'');
    const digits=raw.replace(/\D/g,'');
    const national=digits.length===11&&digits.startsWith('1')?digits.slice(1):digits;
    if(national.length===10&&/^[2-9]/.test(national)){
      return `+1-${national.slice(0,3)}-${national.slice(3,6)}-${national.slice(6)}`;
    }
    return raw;
  },
  matchTranscriptNumbers(text,expectedPhone){
    const expected=String(expectedPhone||'').replace(/\D/g,'');
    const national=expected.length===11&&expected.startsWith('1')?expected.slice(1):expected;
    if(national.length!==10||!expected)return String(text||'');
    return String(text||'').replace(/(?<!\d)\+?\d(?:[\s().-]*\d){7,14}(?!\d)/g,match=>{
      const digits=match.replace(/\D/g,'');
      return digits===national||digits===expected?this.display(expectedPhone):match;
    });
  }
});
