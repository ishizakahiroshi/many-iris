import {bindDictation, speak} from './voice-input.js';
const field = id => document.getElementById(id);
bindDictation(field('chat-start-text'),field('chat-start-mic'),field('chat-start-voice-status'));
bindDictation(field('chat-text'),field('chat-mic'),field('chat-voice-status'));
if ('speechSynthesis' in window) {
  const button=field('chat-speak');
  const latest=()=>Array.from(field('chat-log').querySelectorAll('.ai .chat-text')).at(-1);
  const auto=field('chat-auto-speak');
  field('chat-auto-speak-label').hidden=false;
  let currentThread=null, lastReply=null;
  const update=()=>{
    const reply=latest();
    button.hidden=!reply;
    const row=reply?.closest('.chat-row');
    const key=row ? row.textContent : '';
    const thread=location.hash;
    if (currentThread===thread && lastReply!==null && key && key!==lastReply && auto.checked && !document.hidden) {
      const text=reply.textContent;
      if (!/^工程：|^開始（picker/.test(text)) speak(text);
    }
    currentThread=thread;
    lastReply=key;
  };
  button.onclick=()=>{const reply=latest(); if(reply) speak(reply.textContent);};
  auto.onchange=()=>{if(!auto.checked)speechSynthesis.cancel();};
  new MutationObserver(update).observe(field('chat-log'),{childList:true});
  window.addEventListener('hashchange',()=>{currentThread=null;lastReply=null;speechSynthesis.cancel();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)speechSynthesis.cancel();});
  update();
}
