// Offline simulation of the two panels. Every navigation forgets the family.
const vm = require('node:vm');
const assert = require('node:assert/strict');
function fixture(id, onSubmit) {
  const state = {opens:0, menus:0, picks:[], sent:[], disabled:false};
  class FakeWindow {
    constructor(options) {
      state.opens++;
      let phase = 'closed', checked = 'Default';
      const location = {};
      const hits = [];
      function row(show, values) {
        const index = hits.length;
        const r = {
          type:'button', hasAttribute:()=>false, closest:()=>null,
          getClientRects:()=>[{}], contains:x=>x===r,
          getBoundingClientRect:()=>({left:index*2,top:0,width:2,height:2}),
        };
        Object.defineProperties(r, Object.getOwnPropertyDescriptors(values));
        hits.push(() => show() ? r : null);
        return r;
      }
      const trigger = row(()=>phase==='closed', {
        getAttribute:k=>k==='aria-controls'?'menu':String(phase!=='closed'),
        click() { phase='summary'; state.menus++; },
      });
      const form = {querySelectorAll:q=>q.includes('Select ChatGPT model')?[trigger]:[], querySelector:()=>null};
      const header = row(()=>phase==='summary',{click(){phase='families';}});
      const power = row(()=>phase==='summary',{innerText:'Resolved summary'});
      const rows = ['Default','Family One','Family Two','Unavailable'].map(label=>row(()=>phase==='families',{
        innerText:label, getAttribute:()=>String(checked===label),
        closest:q=>q==='[role="menu"]'?menu:null,
        get disabled(){return label==='Unavailable' || (state.disabled && label==='Family Two');},
        click() { state.picks.push(label); checked=state.reset?'Default':label; phase='closed'; },
      }));
      const menu = {getClientRects:()=>[{}], getAttribute:()=> 'menu',
        querySelectorAll:q=>q.includes('Select model')?[header]:q.includes('Power')?[power]:rows};
      const editor = row(()=>true,{tagName:'TEXTAREA', value:'', focus(){document.activeElement=editor;},
        style:{getPropertyValue(){}, getPropertyPriority(){}, setProperty(){}, removeProperty(){}},
        setSelectionRange(){}, querySelectorAll:()=>[], closest:q=>q==='form'?form:null});
      const button = row(()=>true,{closest:q=>q==='form'?form:null, click(){
        state.sent.push(checked);
        onSubmit(editor.value);
      }});
      const document = {
        elementFromPoint:x=>hits[(x-1)/2](),
        execCommand(command,_,text){assert.equal(command,'insertText'); editor.value=text; return true;},
        querySelector(q){return this.querySelectorAll(q)[0] || null;},
        querySelectorAll(q){return q==='#prompt-textarea'?[editor]:q==='[id="menu"]'?[menu]:
          q==='button[data-testid="send-button"]'?[button]:[];},
      };
      this.webContents = {session:options.webPreferences.session,
        on(){}, setWindowOpenHandler(){}, getURL:()=>location.href,
        loadURL:async url=>{assert.equal(url,'https://chatgpt.com/c/'+id);location.href=url;},
        executeJavaScript:async script=>{
          if (state.lastChange && script.includes('button.click()')) checked='Default';
          return vm.runInNewContext(script,{document,location});
        },
      };
    }
    destroy(){this.closed=true;}
    isDestroyed(){return !!this.closed;}
  }
  return {state, FakeWindow};
}
module.exports = {fixture};
