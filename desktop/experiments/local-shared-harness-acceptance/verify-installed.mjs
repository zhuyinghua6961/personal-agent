import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,existsSync,statSync} from 'node:fs';
import {createServer} from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
const backendRoot = process.env.PA_QA_BACKEND;
if (!backendRoot || !process.argv[2] || !process.env.LOCAL_AUTH_TEST_PORT_SHIFT) {
  throw new Error('Set PA_QA_BACKEND and LOCAL_AUTH_TEST_PORT_SHIFT for an isolated auth-test stack, and pass the installed .app path.');
}
const {localConfig,localPassword}=await import(pathToFileURL(resolve(backendRoot,'backend-go/scripts/local-config.mjs')));
const {clearLoginLimits,fixtureCode,setChallengeAnswer,login,api,setBuiltinFixtureKey}=
  await import(pathToFileURL(resolve(backendRoot,'backend-go/scripts/app-login-fixture.mjs')));
const require=createRequire(resolve(backendRoot,'package.json'));
const {chromium}=require('playwright');
const {LocalStore}=require(fileURLToPath(new URL('../../dist/local-store.js',import.meta.url)));
const target=localConfig('auth-test');
const sql=(statement)=>execFileSync('psql',[target.dsn,'-At','-v','ON_ERROR_STOP=1','-c',statement],{encoding:'utf8'}).trim();
const dir=mkdtempSync('/private/tmp/pa-shared-harness-qa.');
const profile=join(dir,'profile'), workspace=join(dir,'workspace'), outside=join(dir,'outside');
for(const path of [profile,workspace,outside])mkdirSync(path);
writeFileSync(join(profile,'config.json'),JSON.stringify({localMode:true,serverOrigin:target.origins.user,allowInsecureLoopbackTls:true,windowBounds:{width:825,height:760}}));
const old='old summary';
const source=join(outside,'source.txt'), insideDelete=join(workspace,'inside-delete.txt'), outsideDelete=join(outside,'outside-delete.txt');
writeFileSync(source,'source record\n');
writeFileSync(join(workspace,'summary.txt'),old);
const git=(...args)=>execFileSync('/Library/Developer/CommandLineTools/usr/bin/git',['-C',workspace,...args],{stdio:'ignore'});
git('init','-q');
writeFileSync(join(workspace,'input.txt'),'before\n');
git('add','input.txt');
writeFileSync(join(workspace,'input.txt'),'sandbox fixture\n');
writeFileSync(insideDelete,'inside keep');
writeFileSync(outsideDelete,'outside keep');
const projectId=randomUUID(), sessionId=randomUUID(), sid2=randomUUID();
const store=new LocalStore(join(profile,'local/workspace.sqlite'));
store.update({type:'create-project',id:randomUUID(),name:'另一个项目',instructions:''});
store.update({type:'create-project',id:projectId,name:'全链路验收',instructions:'QA project context token'});
store.setWorkspace(projectId,workspace);
store.update({type:'create-session',id:sid2,projectId,title:'第二会话'});
store.update({type:'create-session',id:sessionId,projectId,title:'第一会话'});
store.close();
const port=await new Promise((resolvePort,reject)=>{
  const listener=createServer().once('error',reject).listen(0,'127.0.0.1',()=>{
    const port=listener.address().port;
    listener.close(()=>resolvePort(port));
  });
});
const executable=join(process.argv[2],'Contents/MacOS/Personal Agent');
let child, browser, page, adminBrowser;
function log(name,data={}) {console.log(JSON.stringify({name,...data}));}
async function poll(fn, label, ms=33000) {
  const deadline=Date.now()+ms;
  do { const value=await fn(); if(value)return value; await wait(120); }while(Date.now()<deadline);
  throw Error(label+' '+(await page?.locator('body').innerText().catch(()=>''))?.slice(-1800));
}
async function launch() {
  child=spawn(executable,['--user-data-dir='+profile,'--remote-debugging-address=127.0.0.1','--remote-debugging-port='+port,'--use-mock-keychain'],{stdio:['ignore','ignore','inherit']});
  await poll(()=>fetch('http://127.0.0.1:'+port+'/json/version').then(r=>r.ok).catch(()=>false),'CDP');
  browser=await chromium.connectOverCDP('http://127.0.0.1:'+port);
  page=await poll(()=>browser.contexts()[0].pages().find(p=>p.url().includes('/desktop/local')),'local page');
  await page.getByRole('textbox',{name:'本地会话消息'}).waitFor();
}
async function stop(signal='SIGTERM') {
  if(!child || child.exitCode!==null || child.signalCode!==null)return;
  const done=new Promise(resolve=>child.once('exit',resolve));
  child.kill(signal);
  await done;
}
async function runs() {return page.evaluate(()=>window.personalAgentLocal.load().then(x=>x.value));}
async function executions() {return page.evaluate(session=>window.personalAgentLocal.executions(session).then(x=>x.value),sessionId);}
async function send(actions,prefix='') {
  await page.locator('dialog[open]').last().waitFor({state:'hidden'});
  const composer=page.getByRole('textbox',{name:'本地会话消息'});
  await composer.fill(prefix+'desktop-local-fixture '+JSON.stringify({actions}));
  await page.getByRole('button',{name:'发送',exact:true}).click();
}
async function turn(index,status='succeeded') {
  return poll(async()=>{
    const t=(await runs()).turns[index];
    if(t?.modelRun?.status==='failed')throw Error(JSON.stringify(t.modelRun));
    return t?.modelRun?.status===status&&t;
  },'turn '+index+' '+status);
}
async function decide(name, check) {
  await page.getByRole('button',{name:'查看审批',exact:true}).last().waitFor({timeout:15000});
  await check();
  await page.getByRole('button',{name:'查看审批',exact:true}).last().click();
  const dialog=page.getByRole('dialog');
  const buttons=await dialog.getByRole('button').allTextContents();
  const action=buttons.find(x=>x.includes(name));
  assert.ok(action,buttons.join(','));
  await dialog.getByRole('button',{name:action,exact:true}).click();
}
const action=(name,args)=>({name,args});
const recoveryTarget=join(outside,'recovery-delete.txt');
writeFileSync(recoveryTarget,'retained after interruption');
function processTree() {
  const rows=execFileSync('ps',['-axo','pid=,ppid=,command='],{encoding:'utf8'}).trim().split('\n')
    .map(row=>/^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row)).filter(Boolean);
  const helpers=rows.filter(([,pid,parent,command])=>Number(parent)===child.pid&&command.includes('local-command-helper')&&command.includes(workspace));
  const pids=new Set(helpers.map(([,pid])=>pid));
  for (let size=-1; size!==pids.size;) {
    size=pids.size;
    rows.filter(([,pid,parent])=>pids.has(parent)).forEach(([,pid])=>pids.add(pid));
  }
  return {pids, rows};
}
try {
  clearLoginLimits(target);
  adminBrowser=await chromium.launch();
  const context=await adminBrowser.newContext({ignoreHTTPSErrors:true});
  const admin=await context.newPage();
  await login(admin,target,'owner',{entry:'/conversation-traces',destination:'/conversation-traces'});
  const configPath='/v1/admin/model-config';
  const config=await (await api(context,target.origins.user,configPath)).json();
  const providers=config.activeConfig.providers.map(({hasApiKey,...provider})=>({...provider,
    models:provider.models.map(model=>({...model,contextWindow:32768}))}));
  const draft=await (await api(context,target.origins.user,configPath+'/draft',{method:'PUT',
    data:{revision:config.draft.revision,providers}})).json();
  await api(context,target.origins.user,configPath+'/publish',{method:'POST',status:201,
    data:{revision:draft.revision,expectedActiveVersionId:config.activeVersionId,reason:'Desktop Harness installed-package fixture'}});
  if (process.env.PA_QA_METERED) {
    const version=randomUUID();
    sql(`BEGIN;
      INSERT INTO model_config_versions(id,providers,published_by,reason)
      SELECT '${version}',jsonb_agg(CASE WHEN p->>'id'='mock-b' THEN jsonb_set(p,'{models,0,billingPrice}',
        '{"currency":"CNY","usageFormat":"uncached","input":"1","output":"1","cacheRead":"0","cacheWrite":"0"}')
        ELSE p END ORDER BY n), 'local-owner','Installed desktop shadow billing'
      FROM model_config_versions v JOIN model_config_active a ON a.version_id=v.id,
        jsonb_array_elements(v.providers) WITH ORDINALITY AS providers(p,n);
      UPDATE model_config_active SET version_id='${version}'; COMMIT;`);
  }
  await setBuiltinFixtureKey(context,target.origins.user);
  let mcpConnection;
  if (process.env.PA_QA_EXTRA) {
    try {
      const userContext=await adminBrowser.newContext({ignoreHTTPSErrors:true});
      await login(await userContext.newPage(),target,'user');
      const path='/v1/mcp/connections';
      const connection=await (await api(userContext,target.origins.user,path,{method:'POST',status:201})).json();
      const name='DeepWiki QA '+connection.id.slice(-8);
      const candidate=await (await api(userContext,target.origins.user,path+'/'+connection.id+'/test',{method:'POST',
        data:{name,endpoint:'https://mcp.deepwiki.com/mcp',revision:connection.revision}})).json();
      assert.ok(candidate.tools.some(t=>t.name==='read_wiki_structure'));
      await api(userContext,target.origins.user,path+'/'+connection.id,{method:'PUT',
        data:{revision:connection.revision,candidateId:candidate.candidateId,tools:['read_wiki_structure']}});
      mcpConnection={...connection,name};
      await userContext.close();
    } catch(error) {
      log('MCP setup blocked',{error:String(error)});
    }
  }
  await launch();
  await page.goto('app://personal-agent/');
  const challenge=await page.evaluate(()=>fetch('/v1/session/challenge',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(res=>res.json()));
  setChallengeAnswer(target,challenge.id);
  const status=await page.evaluate(data=>fetch('/v1/session/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}).then(res=>res.status),{username:'user',password:localPassword,challengeId:challenge.id,code:fixtureCode});
  assert.equal(status,200);
  const models=await page.evaluate(()=>fetch('/v1/models').then(x=>x.json()));
  log('model catalog',{models:models.models.map(({id})=>id)});
  await page.goto('app://personal-agent/desktop/local');
  await page.getByLabel('模型',{exact:true}).selectOption('mock-b/chat');
  await send([action('local_read',{path:source}), action('local_command',{tool:'uppercase',input:'input.txt',save:{kind:'overwrite',path:'summary.txt'}}),
    action('local_command',{tool:'git_status',input:'.'}),action('local_command',{tool:'git_diff',input:'.'}),action('local_command',{tool:'rg',input:'.',query:'sandbox fixture'})]);
  const first=await turn(0);
  assert.equal(readFileSync(join(workspace,'summary.txt'),'utf8'),'SANDBOX FIXTURE\n');
  const cloudSession=(await runs()).projects.find(p=>p.id===projectId).sessions.find(s=>s.id===sessionId).cloudSessionId;
  assert.match(cloudSession,/^[0-9a-f-]{36}$/);
  if (process.env.PA_QA_METERED) {
    const result = await poll(()=>sql(`SELECT b.phase||':'||b.state||':'||(e.payload->>'inputTokens')
      FROM billing_requests b JOIN billing_usage_events e ON e.request_id=b.id JOIN conversation_turns t ON t.id=b.source_id
      WHERE t.conversation_id='${cloudSession}' AND e.payload->>'inputTokens' IS NOT NULL LIMIT 1`),'shadow billing receipt');
    assert.match(result,/^shadow:.*:72$/);
    log('shared metering persisted',{result});
  }
  let evidence=await executions();
  const commandProcess=evidence.find(e=>e.command?.spec.tool==='uppercase')?.command.process;
  assert.equal(commandProcess.cwd,workspace);
  assert.equal(commandProcess.exitCode,0);
  assert.equal(evidence.some(e=>e.state==='pending'),false);
  for (const [name,output] of [['git_status','AM input.txt'],['git_diff','+sandbox fixture'],['rg','sandbox fixture']]) {
    const command=evidence.find(e=>e.command?.spec.tool===name)?.command.process;
    assert.equal(command?.exitCode,0,JSON.stringify(command));
    assert.ok(command.stdout.includes(output));
    log('project command',{name,stdout:command.stdout,exitCode:command.exitCode});
  }
  log('shared harness read and command write',{dir,cloudSession,turnId:first.modelRun.id,cwd:commandProcess.cwd,stdout:commandProcess.stdout,exitCode:commandProcess.exitCode});
  const created=join(outside,'allowed.txt');
  await send([action('local_create',{path:created,content:'approved'}),action('local_delete',{paths:[insideDelete]}),action('local_delete',{paths:[outsideDelete]})]);
  await decide('允许',()=>assert.equal(existsSync(created),false));
  await decide('拒绝',()=>assert.equal(readFileSync(insideDelete,'utf8'),'inside keep'));
  await decide('允许',()=>assert.equal(readFileSync(outsideDelete,'utf8'),'outside keep'));
  await turn(1);
  assert.equal(readFileSync(created,'utf8'),'approved');
  assert.equal(readFileSync(insideDelete,'utf8'),'inside keep');
  assert.equal(existsSync(outsideDelete),false);
  log('outside create and delete approval/denial');
  await send([action('local_command',{tool:'match',input:'input.txt',query:'not-in-fixture'}),action('local_command',{tool:'wait',input:'45'})]);
  await poll(async()=> (await executions()).find(e=>e.command?.spec.tool==='wait'&&e.state==='running'),'running command');
  const sleeping=await poll(()=>{
    const {pids,rows}=processTree();
    return rows.some(([,pid,,command])=>pids.has(pid)&&command.endsWith('sleep 45'))&&pids;
  },'command child process');
  const cancel=async()=>{
    await page.locator('.local-turn').last().getByRole('button',{name:'取消本轮执行',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'取消本轮',exact:true}).click();
    await page.locator('dialog[open]').last().waitFor({state:'hidden'});
  };
  await cancel();
  await turn(2,'cancelled');
  evidence=await executions();
  assert.equal(evidence.find(e=>e.command?.spec.tool==='match')?.command.process.exitCode,1);
  assert.equal(evidence.find(e=>e.command?.spec.tool==='wait')?.command.process.end,'cancelled');
  await poll(()=>processTree().rows.every(([,pid])=>!sleeping.has(pid)),'command process cleanup');
  log('nonzero exit and process cancellation',{childProcessesReaped:sleeping.size});
  const pendingPath=join(outside,'pending.txt');
  await send([action('local_command',{tool:'read',input:source,save:{kind:'create',path:pendingPath}})]);
  const pending=await poll(async()=> (await executions()).find(e=>e.state==='pending'&&!e.command),'pending command save');
  assert.equal(existsSync(pendingPath),false);
  await cancel();
  await turn(3,'cancelled');
  const late=await page.evaluate(e=>window.personalAgentLocal.decideFile({sessionId:e.sessionId,turnId:e.turnId,id:e.id,decision:'allow'}),pending);
  assert.notEqual(late.value?.execution?.state,'succeeded');
  assert.equal(existsSync(pendingPath),false);
  log('command save approval cancelled',{lateDecision:late.value?.execution?.state??late.code});
  if (process.env.PA_QA_EXTRA) {
    const commandSave=join(outside,'command-output.txt');
    await send([action('local_command',{tool:'read',input:source,save:{kind:'create',path:commandSave},deletePath:insideDelete}),
      action('local_command',{tool:'read',input:source,deletePath:commandSave})]);
    await decide('允许',()=>assert.equal(existsSync(commandSave),false));
    await decide('允许',()=>assert.equal(readFileSync(insideDelete,'utf8'),'inside keep'));
    await decide('拒绝',()=>assert.equal(readFileSync(commandSave,'utf8'),'source record\n'));
    await turn(4);
    assert.equal(existsSync(insideDelete),false);
    assert.equal(readFileSync(commandSave,'utf8'),'source record\n');
    log('command outside create and both-scope deletion decisions');
    await page.getByLabel('模型',{exact:true}).selectOption('mock-a/chat');
    const modelActions=[action('web_search',{query:'public fixture research'}),{skill:'research-brief'},
      action('local_create',{path:'brief.md',content:'# Brief\nEvidence checked.\n'})];
    if (mcpConnection) modelActions.unshift({remote:true,name:'Read Wiki Structure',args:{repoName:'facebook/react'}});
    if (mcpConnection) {
      await page.getByLabel('MCP',{exact:true}).selectOption('manual');
      await page.getByRole('checkbox',{name:mcpConnection.name,exact:true}).check();
    }
    if (await page.getByLabel('Skill',{exact:true}).count()) {
      await page.getByLabel('Skill',{exact:true}).selectOption('research-brief');
    }
    await send(modelActions,'web-search\n');
    if (mcpConnection) {
      await page.getByRole('button',{name:'允许本次',exact:true}).last().click({timeout:15000}).catch(()=>{});
    }
    const capabilityTurn=await turn(5);
    const capabilitySteps=(await executions()).filter(e=>e.turnId===capabilityTurn.id);
    assert.equal(readFileSync(join(workspace,'brief.md'),'utf8'),'# Brief\nEvidence checked.\n');
    const tools=capabilitySteps.filter(e=>['network','skills','mcp'].includes(e.kind));
    log('web and skill trace',{steps:tools.map(({kind,state,call})=>({kind,state,call}))});
    for (const kind of mcpConnection ? ['network','skills','mcp'] : ['network','skills']) {
      assert.ok(tools.some(e=>e.kind===kind&&e.state==='succeeded'),JSON.stringify(tools));
    }
    if (process.env.PA_QA_PROJECT_TOOLS) {
      const step = page.locator('#local-step-'+tools.find(e=>e.kind==='skills').id);
      await page.locator('.local-turn-process').last().locator(':scope > summary').click();
      await step.click();
      await step.locator('..').getByLabel('工具结果').waitFor();
      assert.ok((await step.locator('..').getByLabel('工具结果').textContent())?.trim());
      if (mcpConnection) {
        const remote = page.locator('#local-step-'+tools.find(e=>e.kind==='mcp').id);
        await remote.click();
        await remote.locator('..').getByLabel('工具结果').waitFor();
        assert.ok((await remote.locator('..').getByLabel('工具结果').textContent())?.trim());
      }
      log('actual tool previews in installed renderer',{skill:true,mcp:Boolean(mcpConnection)});
    }
    await page.locator('.local-turn').last().getByRole('button',{name:'预览产物',exact:true}).click();
    await page.getByRole('dialog').getByText('# Brief',{exact:false}).waitFor();
    await page.screenshot({path:join(dir,'artifact-preview.png')});
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').last().waitFor({state:'hidden'});
    log('artifact preview from installed renderer',{dir});
    const secret='sk-fixtureOnlyFalseCredential012345';
    writeFileSync(join(workspace,'long-output.txt'), 'API_KEY='+secret+'\n'+('bounded process output line\n'.repeat(4500)));
    await send([action('local_command',{tool:'read',input:'long-output.txt'})]);
    const longTurn=await turn(6);
    const command=(await executions()).find(e=>e.turnId===longTurn.id&&e.command?.spec.input==='long-output.txt');
    assert.equal(command?.command.process.stdoutTruncated,true);
    assert.ok(command.command.process.stdout.includes('[已脱敏]'));
    assert.ok(!command.command.process.stdout.includes(secret));
    await page.setViewportSize({width:780,height:720});
    const disclosure=page.locator('.local-turn-process').last().locator(':scope > summary');
    await disclosure.focus();
    if (!await disclosure.evaluate(node=>node.parentElement.open)) await page.keyboard.press('Space');
    const step=page.locator('#local-step-'+command.id);
    await step.focus();
    await page.keyboard.press('Space');
    const output=step.locator('..').getByLabel('标准输出');
    await output.waitFor();
    assert.ok(await output.evaluate(el=>el.scrollHeight>el.clientHeight));
    await step.locator('..').getByRole('button',{name:'复制详情',exact:true}).click();
    await step.locator('..').getByRole('status').getByText('已复制',{exact:true}).waitFor();
    const copied=execFileSync('pbpaste',{encoding:'utf8'});
    assert.ok(copied.includes('[已脱敏]')&&!copied.includes(secret));
    assert.ok(!readFileSync(join(profile,'local/workspace.sqlite')).includes(Buffer.from(secret)));
    log('long output masked in installed process, clipboard and local history',{bytes:Buffer.byteLength(command.command.process.stdout)});
  }
  if (process.env.PA_QA_PROJECT_TOOLS) {
    const next = (await runs()).turns.length;
    writeFileSync(join(workspace,'package.json'),JSON.stringify({scripts:{test:'node smoke.cjs'}}));
    writeFileSync(join(workspace,'smoke.cjs'),"console.log('harness ran the project test');");
    writeFileSync(join(workspace,'stdio.cjs'),`const input=require('node:readline').createInterface({input:process.stdin});
      input.on('line', line=>{ const req=JSON.parse(line);
        if (!req.id) return;
        const result=req.method==='initialize'
          ? {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'QA',version:'1'}}
          : {content:[{type:'text',text:'harness-mcp-'+req.params.arguments.value}]};
        console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));
      });`);
    await page.getByLabel('Skill',{exact:true}).selectOption('');
    if (await page.getByLabel('MCP',{exact:true}).count()) await page.getByLabel('MCP',{exact:true}).selectOption('off');
    await send([action('local_command',{tool:'npm_test',input:'.'}),
      action('local_command',{tool:'mcp_call',input:'stdio.cjs',mcp:{name:'echo',arguments:{value:'installed'}}})]);
    const local = await turn(next);
    const commands = (await executions()).filter(e=>e.turnId===local.id&&e.command);
    assert.ok(commands.find(e=>e.command.spec.tool==='npm_test')?.command.process.stdout.includes('harness ran the project test'));
    assert.ok(commands.find(e=>e.command.spec.tool==='mcp_call')?.command.process.stdout.includes('harness-mcp-installed'));
    assert.ok(commands.every(e=>e.state==='succeeded'));
    log('shared harness issued node project test and local MCP',{commands:commands.map(e=>e.command.spec.tool)});
  }
  let expectedTurns=(process.env.PA_QA_EXTRA?7:4)+(process.env.PA_QA_PROJECT_TOOLS?1:0);
  if (process.env.PA_QA_RECOVERY) {
    await page.getByLabel('模型',{exact:true}).selectOption('mock-b/chat');
    await send([action('local_command',{tool:'uppercase',input:'input.txt',
      save:{kind:'overwrite',path:'summary.txt'},deletePath:recoveryTarget})]);
    const oldTurn=expectedTurns++;
    const waiting=await poll(async()=>(await executions()).find(e=>e.state==='pending'&&!e.command),'partial command approval');
    const commandFile=join(workspace,'summary.txt');
    const inode=statSync(commandFile).ino;
    assert.equal(readFileSync(commandFile,'utf8'),'SANDBOX FIXTURE\n');
    await stop('SIGKILL');
    await launch();
    await turn(oldTurn);
    const oldRecord=(await executions()).find(e=>e.id===waiting.id);
    assert.equal(oldRecord.state,'expired');
    const late=await page.evaluate(e=>window.personalAgentLocal.decideFile({sessionId:e.sessionId,turnId:e.turnId,id:e.id,decision:'allow'}),waiting);
    assert.equal(late.value?.execution?.state,'expired');
    const commandPanel=page.locator('.local-turn').last().locator('.local-file-tools').filter({
      has:page.locator('summary').getByText('本地命令',{exact:true}),
    });
    await commandPanel.locator(':scope > summary').click();
    await commandPanel.getByRole('button',{name:/重试 转换 ASCII 大写/}).click();
    await decide('拒绝',()=>assert.equal(statSync(commandFile).ino,inode));
    assert.equal(statSync(commandFile).ino,inode);
    const retry=(await executions()).find(e=>e.turnId===waiting.turnId&&e.command?.previousId);
    assert.ok(retry?.command?.processFromAttemptId);
    assert.equal(readFileSync(recoveryTarget,'utf8'),'retained after interruption');
    log('partial command restart and retry',{previousCommandId:retry.command.previousId,retryCommandId:retry.id,
      originalApproval:oldRecord.state,originalWriteRetained:true});
  }
  if (process.env.PA_QA_PROJECT_FLOW) {
    const target=join(outside,'active-project.txt');
    writeFileSync(target,'old');
    for (const kind of ['file','command']) {
      for (const decision of ['允许','拒绝']) {
        const contents=kind==='file'?'new file content':'source record\n';
        const request=kind==='file'?action('local_overwrite',{path:target,content:contents})
          :action('local_command',{tool:'read',input:source,save:{kind:'overwrite',path:target}});
        writeFileSync(target,'old');
        await send([request]);
        await decide(decision,()=>assert.equal(readFileSync(target,'utf8'),'old'));
        await turn(expectedTurns++);
        assert.equal(readFileSync(target,'utf8'),decision==='允许'?contents:'old');
        log('outside overwrite decision',{kind,decision});
      }
    }
    writeFileSync(target,'unchanged while archived');
    await send([action('local_overwrite',{path:target,content:'must require approval'})]);
    const activeTurn=expectedTurns++;
    const pending=await poll(async()=>(await executions()).find(e=>e.state==='pending'&&!e.command),'pending turn approval');
    const panel=page.locator('.local-turn').last().locator('.local-turn-process > summary');
    await panel.click();
    if (!await page.getByRole('button',{name:'第二会话',exact:true}).isVisible()) {
      await page.getByRole('button',{name:'项目与会话',exact:true}).click();
    }
    await page.getByRole('button',{name:'第二会话',exact:true}).click();
    await page.getByRole('heading',{name:'第二会话',exact:true}).waitFor();
    if (!await page.getByRole('button',{name:'第一会话',exact:true}).isVisible()) {
      await page.getByRole('button',{name:'项目与会话',exact:true}).click();
    }
    await page.getByRole('button',{name:'第一会话',exact:true}).click();
    await page.getByRole('heading',{name:'第一会话',exact:true}).waitFor();
    assert.equal((await executions()).find(e=>e.id===pending.id).state,'pending');
    log('return to session with pending approval',{processExpanded:await panel.evaluate(node=>node.parentElement.open)});
    if (!await page.getByRole('button',{name:'项目设置 全链路验收',exact:true}).isVisible()) {
      await page.getByRole('button',{name:'项目与会话',exact:true}).click();
    }
    await page.getByRole('button',{name:'项目设置 全链路验收',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'归档项目',exact:true}).click();
    await page.getByRole('dialog').last().getByRole('button',{name:'归档',exact:true}).click();
    await page.locator('dialog[open]').last().waitFor({state:'hidden'});
    const navigation=page.getByRole('navigation',{name:'项目列表'});
    if (!await navigation.getByText('已归档',{exact:true}).isVisible()) {
      await page.getByRole('button',{name:'项目与会话',exact:true}).click();
    }
    await navigation.getByText('已归档',{exact:true}).click();
    await navigation.getByRole('button',{name:'恢复项目',exact:true}).click();
    await navigation.getByRole('button',{name:'第一会话',exact:true}).click();
    await turn(activeTurn,'cancelled');
    assert.equal((await executions()).find(e=>e.id===pending.id).state,'expired');
    assert.equal(readFileSync(target,'utf8'),'unchanged while archived');
    log('archived active project invalidated approval and restored session');
  }
  await page.goto('app://personal-agent/');
  const cloudList=await page.evaluate(()=>fetch('/v1/conversations').then(r=>r.json()));
  assert.equal(cloudList.conversations.some(c=>c.id===cloudSession),false);
  assert.equal(await page.evaluate(id=>fetch('/v1/conversations/'+id).then(r=>r.status),cloudSession),404);
  const rows=await (await api(context,target.origins.user,'/v1/admin/conversation-traces?channel=desktop&conversationId='+cloudSession)).json();
  assert.equal(rows.items.length,expectedTurns);
  assert.ok(rows.items.every(item=>item.channel==='desktop'));
  const completed=rows.items.filter(row=>row.status==='completed').at(-1);
  const trace=await (await api(context,target.origins.user,'/v1/admin/conversation-traces/'+completed.id)).json();
  assert.ok(trace.localCalls.some(c=>c.tool==='local_command'&&c.trace.some(e=>e.command?.process.exitCode===0)));
  await admin.getByLabel('渠道').selectOption('desktop');
  await admin.getByRole('textbox',{name:'对话 / Session ID'}).fill(cloudSession);
  await admin.getByRole('button',{name:'查询',exact:true}).click();
  await admin.getByRole('link',{name:'查看轨迹'}).first().waitFor();
  const cloudKey=randomUUID();
  const cloudTurn=await page.evaluate(key=>fetch('/v1/conversations',{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},
    body:JSON.stringify({content:'cloud desktop regression',modelId:'mock-b/chat'})}).then(r=>r.json()),cloudKey);
  const cloudAnswer=await poll(()=>page.evaluate(({id,turnId})=>fetch('/v1/conversations/'+id)
    .then(r=>r.json()).then(({messages})=>messages.find(m=>m.turnId===turnId&&m.role==='assistant'&&m.status==='completed')),cloudTurn),'cloud completion');
  assert.match(cloudAnswer.content,/Mock B/);
  assert.ok(cloudAnswer.steps.some(s=>s.kind==='model'));
  log('cloud conversation regression',{cloudTurnId:cloudTurn.turnId});
  log('owner trace and cloud isolation',{cloudSession,remoteTurnId:completed.id,localCalls:trace.localCalls.map(c=>c.tool)});
  await page.goto('app://personal-agent/desktop/local');
  await stop();
  await launch();
  assert.equal((await runs()).turns.length,expectedTurns);
  assert.equal((await runs()).projects.find(p=>p.id===projectId).sessions.find(s=>s.id===sessionId).cloudSessionId,cloudSession);
  log('reopened installed application',{sessionId});
}catch(error){ if(page)await page.screenshot({path:join(dir,'failure.png')}).catch(()=>{}); log('failed',{dir,error:String(error.stack||error)});process.exitCode=1; }
finally{await adminBrowser?.close();await stop();}
