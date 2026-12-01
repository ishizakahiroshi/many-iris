import { bindDictation, speak } from './voice-input.js';
import { candidateLine } from './improvement-count.js';
const el = id => document.getElementById(id);
const make = (tag, text='') => Object.assign(document.createElement(tag), {textContent:text});
const message = text => { el('message').textContent=text; };
let items=[], draftId=crypto.randomUUID(), context=null, editing=null, generation=0, usedVoice=false;
async function api(payload) {
  const response=await fetch('/api/improvements',payload ? {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)} : {cache:'no-store'});
  if (!response.ok) throw new Error(response.status===401 || response.status===403 ? 'ログインを確認してください' : '状態が変わったか、保存できませんでした。再読込してください');
  const data=await response.json();
  if (!data.ok) throw new Error('処理できませんでした');
  return data;
}
function button(label, action) {
  const b=make('button',label); b.type='button';
  b.onclick=async()=>{ b.disabled=true; try {await action();} catch(e){message(e.message);} finally{b.disabled=false;} };
  return b;
}
function render(item) {
  const article=make('article');
  article.append(make('h3',item.title), make('small', item.choice+' · '+(item.entry ? item.entry+' · ' : '')+ new Date(item.changed).toLocaleString('ja-JP')));
  if(item.source){ const link=make('a',' GitHub の原文'); link.href=item.source; article.append(link); }
  const original=make('details'); original.append(make('summary','受付の原文'),make('pre',item.body)); article.append(original);
  const ready=item.result_rev===item.rev || !!item.closure;
  if(item.result && item.closure){
    const prior=make('details');prior.append(make('summary','以前の受付判定'),make('pre',item.result));article.append(prior);
  } else if(item.result) article.append(make('strong',ready ? '判定結果' : '前の版の判定'),make('pre',item.result));
  if (!ready) article.append(make('p',['凍結','完了'].includes(item.choice) ? '再開条件を待っています' : 'VPS での確認待ち'));
  if(item.reason) article.append(make('p','判断理由：'+item.reason));
  if(item.closure){
    const links=make('p');
    const evidence=make('a',item.closure.evidence===item.source ? '終了時の状態' : '終了時のコメント');
    evidence.href=item.closure.evidence;
    links.append(evidence);
    for(const target of item.closure.targets){
      const link=make('a','引き継ぎ・取り込み先 #'+target.split('/').pop());
      link.href=target; links.append(' ／ ',link);
    }
    article.append(links);
  }
  for(const pair of pairs.filter(p=>p.input===item.id)){
    const link=make('a',pair.actor+' の判定を開く'); link.href='/chat#'+encodeURIComponent(pair.card);
    article.append(link,make('p',pair.report ? (pair.substantive ? '' : '判定本文を要確認 · ')+pair.report : '担当の状態：'+pair.state));
  }
  const actions=make('div'); actions.className='actions';
  if(item.id.startsWith('memo-')) actions.append(button('受付を編集',()=>{
    context=null;editing=item;usedVoice=false;el('source').value=item.source;el('source').disabled=true;
    el('memo').value=item.body;el('cancel-edit').hidden=false;el('memo').focus();message('第'+item.rev+'版を編集中');
  }));
  if(ready){
    if('speechSynthesis' in window) actions.append(button('読み上げ',()=>speak(item.closure?.reason ?? item.result)));
    actions.append(button('この件で質問',()=>{editing=null;context=item;el('source').disabled=false;el('cancel-edit').hidden=false;el('source').value='';el('memo').focus();message('「'+item.title+'」についての質問を入力してください');}));
    if(item.choice==='やる') actions.append(button('看板に積む',async()=>{const r=await api({op:'card',id:item.id,rev:item.rev});message('関連する看板の項目：'+r.id+({done:'（完了）',stopped:'（停止中）',unknown:'（実行結果の確認待ち）'}[r.state] ?? ''));}));
  }
  article.append(actions);
  const details=make('details'); details.append(make('summary','判断・再開条件を記録'));
  const select=make('select');select.setAttribute('aria-label','判断');
  for(const choice of ['未判断','やる','観測待ち','凍結','完了']) select.append(new Option(choice,choice,false,item.choice===choice));
  const reason=make('input');reason.setAttribute('aria-label','理由と見直す条件');reason.placeholder='理由と見直す条件';reason.maxLength=500;reason.value=item.reason;
  details.append(select,reason,button('判断を保存',async()=>{if(!reason.value.trim()){reason.focus();return;}await api({op:'decide',id:item.id,rev:item.rev,previousChoice:item.choice,previousReason:item.reason,choice:select.value,reason:reason.value});details.open=false;message('判断を保存しました');await refresh();}));article.append(details);
  {
    const history=make('pre');
    article.append(button('変更と判断の履歴',async()=>{
      const data=await api({op:'history',id:item.id});
      const versions=(data.versions??[]).map(v=>'第'+v.rev+'版 · '+v.title+'\n'+v.body);
      const receipt=data.receipt;
      if(receipt){
        const related=items.find(i=>i.id===(receipt.root!==item.id ? receipt.root : receipt.cited));
        if(related) versions.unshift((receipt.root!==item.id ? '関連する受付：' : '本文中の参照：')+related.title);
        versions.unshift('初回受付 · '+new Date(receipt.received).toLocaleString('ja-JP')+' · '+receipt.entry+'\n'+receipt.original_source+'\n'+receipt.original_body);
      }
      history.textContent=[...versions,...data.items.map(h=>new Date(h.at).toLocaleDateString('ja-JP')+' · 第'+h.rev+'版 · '+h.choice+' ／ '+h.reason)].join('\n\n');
    }),history);
  }
  return article;
}
let pilotUntil=0, pairs=[];
let signature='';
async function refresh(){
  const ticket=++generation;
  const data=await api();
  if(ticket!==generation)return;
  items=data.items;
  el('health').textContent=data.status ? 'VPS · '+(Date.now()-data.status.at>10*60000?'巡回の更新が途絶えています（直近：'+data.status.phase+'）':data.status.phase)+' ／ '+new Date(data.status.at).toLocaleString('ja-JP')+' ／ '+data.status.detail : 'VPS の初回巡回を待っています';
  el('releases').replaceChildren(...(data.releases??[]).map(r=>make('li',new Date(r.at).toLocaleString('ja-JP')+' ／ Git '+r.git+' ／ Worker '+r.version)));
  el('nights').replaceChildren(...(data.nights??[]).map(n=>make('li',n.detail)));
  const missing=items.filter(i=>i.choice==='やる' && i.closure?.kind==='missing');
  const frozen=items.filter(i=>i.choice==='凍結').length;
  el('summary').textContent='全 '+items.length+' 件 ／ やる '+items.filter(i=>i.choice==='やる').length+' 件 ／ '+candidateLine(data.check,missing.length)+' ／ 凍結 '+frozen+' 件 ／ 完了 '+items.filter(i=>i.choice==='完了').length+' 件';
  pairs=data.pairs??[];
  pilotUntil=data.pilotUntil??0;
  const enabled=pilotUntil>Date.now();
  el('pilot').textContent=enabled ? '夜間の二者レビューを停止' : '二者レビューを2日間有効にする';
  el('pilot').disabled=typeof data.pilotUntil!=='number';
  el('pilot-state').textContent=el('pilot').disabled ? '二者レビューの設定を反映中です。画面は自動で更新されます。' : enabled ? '二者レビュー有効期限：'+new Date(pilotUntil).toLocaleString('ja-JP') : '夜間の二者レビューは停止中';
  const next=el('filter').value+JSON.stringify([items,pairs]);
  const shown=el('filter').value==='all' ? items : el('filter').value==='missing' ? missing : items.filter(i=>!['完了','凍結'].includes(i.choice));
  if(next!==signature && !el('items').querySelector('details[open]')){
    el('items').replaceChildren(...(shown.length ? shown.map(render):[make('p','該当する受付はありません')]));
    signature=next;
  }
}
el('intake').onsubmit=async e=>{
  e.preventDefault();const b=e.submitter;if(!b||b.disabled)return;b.disabled=true;
  try{
    if(el('mic').getAttribute('aria-pressed')==='true'){message('聞き取りを終了してから送信してください');return;}
    const question=el('memo').value.trim(), source=el('source').value.trim();
    if(!question)return;
    const body=context ? ('対象：'+context.title+'\n前回判断：'+context.choice+' '+context.reason+'\n前回の記録：'+(context.closure?.reason ?? context.result).slice(0,1100)+'\n質問：'+question) : question;
    if(body.length>5000)throw new Error('質問を短くしてください');
    let id='memo-'+draftId, rev=0;
    if(editing){id=editing.id;rev=editing.rev;}
    else if(source && !context){
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(source));
      id='memo-'+Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('').slice(0,36);
      rev=items.find(i=>i.id===id)?.rev??0;
    }
    await api({op:'submit',id,rev,title:question.split('\n')[0].slice(0,130),body,source,voice:usedVoice,...(context ? {related_input:context.id} : {})});
    resetDraft();message('受付に保存しました');await refresh();
  }catch(err){message(err.message);}finally{b.disabled=false;}
};
function resetDraft(){
  draftId=crypto.randomUUID();context=null;editing=null;usedVoice=false;el('source').disabled=false;
  el('cancel-edit').hidden=true;el('intake').reset();
}
el('cancel-edit').onclick=()=>{resetDraft();message('新しい受付を入力できます');};
bindDictation(el('memo'), el('mic'), el('voice'), ()=>{usedVoice=true;});
el('pilot').onclick=async()=>{
  const control=el('pilot');control.disabled=true;
  try{await api({op:'pilot',enabled:pilotUntil<=Date.now()});await refresh();}
  catch(e){message(e.message);}finally{control.disabled=false;}
};
el('filter').onchange=()=>{for(const details of el('items').querySelectorAll('details[open]')) details.open=false;refresh().catch(e=>message(e.message));};
refresh().catch(e=>message(e.message));
setInterval(()=>{if(!document.hidden)refresh().catch(e=>message(e.message));},10000);
