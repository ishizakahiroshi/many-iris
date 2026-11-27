import {createSpeechRecognizer, detectSupport} from './vtype/recognition.js';

export function bindDictation(area, button, status, onText = () => {}) {
  if (!detectSupport().supported) return;
  const engine = createSpeechRecognizer({lang: () => 'ja-JP'});
  let active = false;
  let acceptedId = null;
  const seen = new Set();
  const setActive = value => {
    active = value;
    button.setAttribute('aria-pressed', String(value));
    button.textContent = value ? '聞き取りを終了' : '声で入力';
  };
  button.hidden = false;
  engine.on('start', event => { acceptedId=event.recognitionId; seen.clear(); setActive(true); });
  engine.on('stop', () => { setActive(false); status.textContent = ''; });
  engine.on('error', event => { acceptedId=null; setActive(false); if(event.notify!==false) status.textContent='マイクの許可を確認するか、文字で入力してください。'; });
  engine.on('result', event => {
    if (event.recognitionId!==acceptedId || area.disabled || (!event.isFinal && !active)) return;
    if (!event.isFinal) { status.textContent=event.transcript; return; }
    const key=event.recognitionId + '/' + event.resultIndex;
    if (seen.has(key)) return;
    seen.add(key);
    const start=area.selectionStart, end=area.selectionEnd;
    const room=area.maxLength < 0 ? Infinity : area.maxLength-area.value.length+end-start;
    const part=event.transcript.slice(0,Math.max(0,room));
    area.setRangeText(part,start,end,'end');
    area.dispatchEvent(new Event('input',{bubbles:true}));
    if (part) onText();
    status.textContent=part.length < event.transcript.length ? '入力欄の文字数上限に達しました。' : '';
  });
  button.onclick = () => {
    if (active) { engine.stop(); return; }
    if (area.disabled) { status.textContent='返事が届いてから入力できます。'; return; }
    window.speechSynthesis?.cancel();
    acceptedId=null;
    setActive(true);
    if (!engine.start().started) setActive(false);
  };
  area.form?.addEventListener('submit',event=>{
    if (!active) { acceptedId=null; return; }
    event.preventDefault();
    event.stopImmediatePropagation();
    status.textContent='聞き取りを終了してから送信してください。';
  },true);
  const stop=()=>{acceptedId=null;if(active){setActive(false);engine.abort();}};
  window.addEventListener('hashchange',stop);
  window.addEventListener('pagehide',stop);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
}

export function speak(text){
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const utterance=new SpeechSynthesisUtterance(text);
  utterance.lang='ja-JP';
  speechSynthesis.speak(utterance);
}
