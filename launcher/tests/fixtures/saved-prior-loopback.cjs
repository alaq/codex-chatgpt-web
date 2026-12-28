// Synthetic bridge for Workspace's opt-in cross-repository test. Run only
// in Node with a new temporary directory. No Electron process or live account.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const root = process.argv[2];
assert(!process.versions.electron && path.isAbsolute(root) && !fs.readdirSync(root).length);
process.env.CODEX_WEB_GPT_SAVED_SEND_ENABLED = '1';
process.env.CODEX_WEB_GPT_SAVED_SEND_DIR = path.join(root, 'journal');
const accountKey = 'a'.repeat(64);
const receipt = process.argv[4] ? JSON.parse(process.argv[4]) : null;
const id = receipt?.id || '30000000-0000-4000-8000-000000000000';
const [parent, earlier, answer, next] = receipt?.ids || Array.from({length:4}, () => randomUUID());
const data = {conversation_id:id,current_node:parent,mapping:{
  [parent]: {id:parent,message:{author:{role:'assistant'},status:'finished_successfully',end_turn:true}},
}};
const user = (id,parent,text) => ({id,parent,message:{id,author:{role:'user'},status:'finished_successfully',
  create_time:Date.now()/1000,content:{content_type:'text',parts:[text]}}});
let opens = 0, clicks = 0, sourceAccount = accountKey, duringPreparation, swapDuringRead = false;
function changeSource(action) {
  if (action === 'swap-during-read') swapDuringRead = true;
  else if (action === 'wrong-account') sourceAccount = 'b'.repeat(64);
  else if (action === 'alternate-branch') data.mapping[answer].parent = parent;
  else if (action === 'missing') delete data.mapping[earlier];
  else if (action === 'replace') {
    const other = randomUUID();
    delete data.mapping[earlier];
    data.mapping[other] = user(other,parent,'First fixture');
    data.mapping[other].message.create_time -= 3600;
    data.mapping[answer].parent=other;
  } else assert.fail('unknown fixture action');
}
class FakeWindow {
  constructor(options) {
    const editor = {tagName:'TEXTAREA', value:++opens === 1 ? 'First fixture' : 'Second fixture'};
    const button = {click() {
      if (++clicks === 2) {
        data.mapping[next] = user(next, answer, editor.value);
        data.current_node = next;
      }
    }};
    const location = {};
    const document = {querySelector: selector => {
      if (selector === '#prompt-textarea') return editor;
      if (selector === 'button[data-testid="send-button"]') return button;
      return null;
    }};
    this.webContents = {session:options.webPreferences.session,
      on() {}, setWindowOpenHandler() {}, getURL: () => location.href,
      loadURL: async url => {assert.equal(url,'https://chatgpt.com/c/'+id);location.href=url;},
      executeJavaScript: async script => {
        if (duringPreparation) {
          changeSource(duringPreparation);
          duringPreparation = undefined;
        }
        return vm.runInNewContext(script,{document,location});
      },
    };
  }
  destroy() { this.closed = true; }
  isDestroyed() { return !!this.closed; }
}
let historyVersion=1;
function recordFamily(text) {
  receipt.ids = [parent, earlier, answer, next];
  receipt.created ??= Date.now()/1000;
  historyVersion = require('./family-history.cjs')(receipt.mode, data, receipt.ids, receipt.created, text);
}
if (receipt?.ids) recordFamily('First fixture');
const families = process.argv[3] === '--families' ? require('./family-window.cjs').fixture(id, text => {
  if (receipt) {
    clicks++;
    assert.equal(text,'First fixture');
    recordFamily(text);
    return;
  }
  if (++clicks === 2) {
    data.mapping[next] = user(next, answer, text);
    data.current_node = next;
  }
}) : null;
require.cache[require.resolve('electron')] = {exports:{BrowserWindow:families?.FakeWindow ?? FakeWindow},loaded:true};
const history = require('../../electron/saved-history.cjs');
history.readSavedAccount = async () => sourceAccount;
history.readSavedHistory = async (_, op) => {
  assert.deepEqual(op,{operation:'conversation',id});
  const snapshot = {version:1,accountKey:sourceAccount,raw:JSON.stringify(data)};
  if (receipt) snapshot.version=historyVersion;
  if (swapDuringRead) {
    swapDuringRead = false;
    sourceAccount = 'b'.repeat(64);
  }
  return snapshot;
};
const {SavedSender} = require('../../electron/saved-send.cjs');
const send = SavedSender.prototype.send;
SavedSender.prototype.send = function(request) { this.attempts=1; return send.call(this,request); };
const {BrowserControlServer} = require('../../electron/control-server.cjs');
const host = {profile:'development',browserInteractionMode:()=>'automatic',view:{webContents:{session:{}}},
  withManualOperation: async (_,call)=>call()};
if (families) host.savedFamilyBinding = (target, document) => ({
  ...target, accountKey:sourceAccount, conversationId:id, document, dedicatedSaved:true,
  authorized:true, workspaceKey:families.state.workspace || 'c'.repeat(64), grantKey:'d'.repeat(64),
});
(async () => {
  const server = await new BrowserControlServer({logger:{info(){},warn(){},error(){}},
    getBrowserHost:()=>host,getPreferences:()=>({})}).start();
  fs.writeFileSync(path.join(root,'descriptor.json'), JSON.stringify({version:3,kind:'codex-web-gpt-launcher',
    profile:'development',partition:'persist:codex-web-gpt-dev-chatgpt',pid:process.pid,control:server.descriptor()}),{mode:0o600});
  console.log('ready');
  for await (const action of require('node:readline').createInterface({input:process.stdin})) {
    if (action === 'confirm') {
      data.mapping[earlier] = user(earlier,parent,'First fixture');
      data.mapping[answer] = {id:answer,parent:earlier,message:{id:answer,author:{role:'assistant'},status:'finished_successfully',end_turn:true}};
      data.current_node=answer;
    } else if (families && action === 'withdraw') families.state.disabled = true;
    else if (families && action === 'restore') families.state.disabled = false;
    else if (families && action === 'move') families.state.workspace = 'e'.repeat(64);
    else if (families && action === 'back') delete families.state.workspace;
    else if (action.startsWith('prepare-')) duringPreparation = action.slice('prepare-'.length);
    else if (action !== 'counts') changeSource(action);
    console.log(JSON.stringify({opens,clicks,earlier,next,...families?.state,...(receipt ? {receipt} : {})}));
  }
  await server.close();
})().catch(()=>{process.exitCode=1;process.exit(1);});
