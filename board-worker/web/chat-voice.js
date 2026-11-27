import {bindDictation, speak} from './voice-input.js';
const field = id => document.getElementById(id);
bindDictation(field('chat-start-text'),field('chat-start-mic'),field('chat-start-voice-status'));
bindDictation(field('chat-text'),field('chat-mic'),field('chat-voice-status'));
if ('speechSynthesis' in window) {
  const button=field('chat-speak');
  const latest=()=>Array.from(field('chat-log').querySelectorAll('.ai .chat-text')).at(-1);
  const update=()=>{button.hidden=!latest();};
  button.onclick=()=>{const reply=latest(); if(reply) speak(reply.textContent);};
  new MutationObserver(update).observe(field('chat-log'),{childList:true});
  window.addEventListener('hashchange',()=>speechSynthesis.cancel());
  update();
}
