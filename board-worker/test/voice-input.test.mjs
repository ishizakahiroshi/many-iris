import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bindDictation} from '../web/voice-input.js';

test('terminal speech stays in its original draft and each final segment is inserted once',()=>{
  let latest;
  class Recognition {
    constructor(){latest=this;}
    start(){this.onstart();}
    stop(){}
    abort(){}
    final(text,index=0){const result=[{transcript:text}];result.isFinal=true;this.onresult({resultIndex:index,results:{[index]:result}});}
  }
  globalThis.window=Object.assign(new EventTarget(),{SpeechRecognition:Recognition,navigator:{userAgent:'Chrome/123'}});
  const previousNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
  globalThis.SpeechRecognition=Recognition;
  globalThis.document=new EventTarget();
  try {
    const area=Object.assign(new EventTarget(),{form:new EventTarget(),value:'',maxLength:20,selectionStart:0,selectionEnd:0,
      setRangeText(text,start,end){this.value=this.value.slice(0,start)+text+this.value.slice(end);this.selectionStart=this.selectionEnd=start+text.length;}});
    const button={setAttribute(){},hidden:true},status={};
    bindDictation(area,button,status);
    assert.equal(button.hidden,false);
    button.onclick();
    const first=latest;
    button.onclick();
    first.final('late');
    first.final('late');
    assert.equal(area.value,'late');
    area.form.dispatchEvent(new Event('submit',{cancelable:true}));
    area.value='';area.selectionStart=area.selectionEnd=0;
    first.final('old',1);
    assert.equal(area.value,'');
    button.onclick();
    const next=latest;
    next.final('new');
    window.dispatchEvent(new Event('hashchange'));
    next.final('old',1);
    assert.equal(area.value,'new');
  } finally {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.SpeechRecognition;
    if (previousNavigator) Object.defineProperty(globalThis,'navigator',previousNavigator);
    else delete globalThis.navigator;
  }
});
