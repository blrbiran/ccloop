import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
const mode=process.argv[2], marker=process.argv[3];
// Orca agent selection (2026-09-26), spec §4.8: `--version` with no `exec` answers a fixed version and
// writes nothing; every other call appends what the real codex would receive (from `exec` on) as one
// JSON array line to `<marker>.argv`. Every mode below is otherwise unchanged.
// Orca retire-legacy-orca-run (2026-10-01), spec §3.4: mode `frames`, argv `frames <marker> <framesFile>`, plays
// the frame of the attempt number (the working directory's `attempt-<n>`, minus one) from the framesFile list of
// the task named in the prompt (else the `"*"` list); no frame ⇒ stderr `no frame for <task> attempt <n>`, exit 3.
// Every-agent requirement chain (Orca spec 2026-10-15 §9): `--version` appends `version` to `<marker>.version-calls`;
// `debug models` and `features list` answer the catalog and the feature list and append `debug-models` / `features-list`
// to `<marker>.catalog-calls`, before anything below runs, so `<marker>.argv` and `<marker>.calls` never see them.
// `<marker>.catalog.json` ({rows?, sleepMs?, exitCode?, stderr?}) overrides the rows, sleeps first, or fails.
// Task 8 of that plan: its `features?` (a list of flag names) overrides the flags `features list` prints (final-review I4:
// the default is every flag ccloop turns off, as codex-cli 0.160.0 lists them, plus browser_use_full_cdp_access, which
// ccloop does not send). Task 8 fix
// round 2: `mcp list --json` appends `mcp-list` and prints `mcp?` (default []) as codex-cli 0.160.0's JSON array of
// `{name, enabled, ...}` objects; `mcpExitCode?` fails that call alone. Fix round 3 (paid check P1b): `mcp` are the
// servers the linked config.toml defines; `mcpPlugins?` are servers the person's own CODEX_HOME adds (~/.codex/plugins),
// listed only when the call is NOT isolated (its CODEX_HOME/config.toml is not a symlink or `-c features.plugins=false`
// is absent). `mcp list` records {HOME, CODEX_HOME, c} in <marker>.mcp-env.json. A single call that turns off a server
// `mcp` does not define fails as the real codex-cli 0.160.0 does: stderr "invalid transport in `mcp_servers.<name>`", exit 1.
// Codex phase isolation (ccloop spec 2026-10-18, Orca session 3d229487, 2026-10-20): a phase call also writes
// {HOME, CODEX_HOME} it ran with to <marker>.phase-env.json, right after <marker>.
// Orca tester #349: every delete appends its argv after the marker to <marker>.delete-calls (one JSON line), before it
// fails or deletes. FAKE_CODEX_DELETE_FAIL=1 fails it as codex-cli 0.167.0 does for a session it cannot delete (stderr
// "Error: failed to delete session", here exit 3). As codex-cli 0.167.0 (measured, Orca session 4389b15f, 2026-11-18): a
// top-level relative `model_catalog_json` in CODEX_HOME/config.toml whose file is not in CODEX_HOME fails the delete with
// "Error: failed to load configuration", exit 1, unless a `-c model_catalog_json=...` pair is given.
if(process.argv.includes("delete")) {
  appendFileSync(marker+".delete-calls",JSON.stringify(process.argv.slice(4))+"\n");
  // Orca #349 review: FAKE_CODEX_DELETE_FAIL=signal kills the delete with SIGKILL (no exit code, no stderr); =long fails it
  // with ~2 KiB of multi-byte stderr; FAKE_CODEX_DELETE_FAIL_FROM=<n> fails the n-th delete of this marker and every later
  // one, FAKE_CODEX_DELETE_FAIL_ONLY=<n> only the n-th.
  const nth=readFileSync(marker+".delete-calls","utf8").trim().split("\n").length;
  const failNth=(process.env.FAKE_CODEX_DELETE_FAIL_FROM!==undefined&&nth>=Number(process.env.FAKE_CODEX_DELETE_FAIL_FROM))||
    (process.env.FAKE_CODEX_DELETE_FAIL_ONLY!==undefined&&nth===Number(process.env.FAKE_CODEX_DELETE_FAIL_ONLY));
  if(process.env.FAKE_CODEX_DELETE_FAIL==="signal") process.kill(process.pid,"SIGKILL");
  if(process.env.FAKE_CODEX_DELETE_FAIL==="long") {process.stderr.write("删".repeat(700)+"\n",()=>process.exit(3));await new Promise(()=>{});}
  if(process.env.FAKE_CODEX_DELETE_FAIL==="1"||failNth) {process.stderr.write("Error: failed to delete session\n",()=>process.exit(3));await new Promise(()=>{});}
  let toml="";try{toml=readFileSync(join(process.env.CODEX_HOME,"config.toml"),"utf8");}catch{}
  const catalog=/^\s*model_catalog_json\s*=\s*"([^"]*)"/m.exec(toml.split(/^\s*\[/m,1)[0])?.[1];
  const paired=process.argv.some((arg,i)=>process.argv[i-1]==="-c"&&arg.startsWith("model_catalog_json="));
  if(catalog!==undefined&&!catalog.startsWith("/")&&!existsSync(join(process.env.CODEX_HOME,catalog))&&!paired) {process.stderr.write("Error: failed to load configuration\n",()=>process.exit(1));await new Promise(()=>{});}
  const id=process.argv.at(-1);
  appendFileSync(marker+".deleted",id+"\n");
  const path=join(process.env.CODEX_HOME,"sessions","2026","11","14",`rollout-2026-11-14T00-00-00-${id}.jsonl`);
  if(existsSync(path)) unlinkSync(path);
  process.exit(0);
}
if(process.argv.at(-1)==="--version"&&!process.argv.includes("exec")) {appendFileSync(marker+".version-calls","version\n");await new Promise(resolve=>process.stdout.write("9.9.9-fake\n",resolve));process.exit(0);}
const catalogCall=process.argv.includes("debug")&&process.argv.includes("models")?"debug-models":process.argv.includes("features")&&process.argv.includes("list")?"features-list":process.argv.includes("mcp")&&process.argv.includes("list")?"mcp-list":null;
if(catalogCall!==null&&!process.argv.includes("exec")) {
  appendFileSync(marker+".catalog-calls",catalogCall+"\n");
  const script=existsSync(marker+".catalog.json")?JSON.parse(readFileSync(marker+".catalog.json","utf8")):{};
  if(script.sleepMs!==undefined) await new Promise(resolve=>setTimeout(resolve,script.sleepMs));
  if(script.stderr!==undefined) await new Promise(resolve=>process.stderr.write(script.stderr,resolve));
  if(script.exitCode!==undefined) process.exit(script.exitCode);
  if(catalogCall==="mcp-list") {
    if(script.mcpExitCode!==undefined) process.exit(script.mcpExitCode);
    // Orca tester #465: `mcpFailTimes` fails only the first N `mcp list` calls (a transient probe failure), counted in <marker>.mcp-failed.
    if(script.mcpFailTimes!==undefined){const failed=existsSync(marker+".mcp-failed")?Number(readFileSync(marker+".mcp-failed","utf8")):0;if(failed<script.mcpFailTimes){writeFileSync(marker+".mcp-failed",String(failed+1));process.exit(1);}}
    const c=process.argv.flatMap((arg,i)=>arg==="-c"?[process.argv[i+1]]:[]);
    let linked=false; try{linked=lstatSync(`${process.env.CODEX_HOME}/config.toml`).isSymbolicLink();}catch{}
    const isolated=linked&&c.includes("features.plugins=false");
    writeFileSync(marker+".mcp-env.json",JSON.stringify({HOME:process.env.HOME,CODEX_HOME:process.env.CODEX_HOME,c}));
    await new Promise(resolve=>process.stdout.write(JSON.stringify([...(script.mcp??[]),...(isolated?[]:script.mcpPlugins??[])])+"\n",resolve));
  } else if(catalogCall==="debug-models") {
    const rows=script.rows??[{slug:"gpt-6-sol",context_window:272000,visibility:"list"},{slug:"gpt-6-luna",context_window:272000,visibility:"list"},{slug:"gpt-reserve",context_window:272000,visibility:"hide"}];
    await new Promise(resolve=>process.stdout.write(JSON.stringify({models:rows})+"\n",resolve));
  } else {
    const flags=script.features??["apps","browser_use","browser_use_external","browser_use_full_cdp_access","code_mode_host","computer_use","goals","hooks","image_generation","in_app_browser","multi_agent","plugins","realtime_conversation","remote_plugin","shell_tool","skill_search","skip_host_skill_discovery","sleep_tool","tool_suggest","unified_exec","view_image"];
    await new Promise(resolve=>process.stdout.write(flags.map(flag=>`${flag.padEnd(40)} stable             true`).join("\n")+"\n",resolve));
  }
  process.exit(0);
}
appendFileSync(marker+".argv",JSON.stringify(process.argv.slice(process.argv.indexOf("exec")))+"\n");
const P1_ERROR_ITEMS=[
  {"type":"item.completed","item":{"id":"item_0","type":"error","message":"Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (/private/tmp/p1-pJnD/cache/codex-home/6c50abddd3e7b8e015da354e559a9f48f1b2d2bac85d91aaee0a9509b61ec74c/codex-home/config.toml): `features.rmcp_client` is ignored."}},
  {"type":"item.completed","item":{"id":"item_1","type":"error","message":"Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (/private/tmp/p1-pJnD/cache/codex-home/6c50abddd3e7b8e015da354e559a9f48f1b2d2bac85d91aaee0a9509b61ec74c/codex-home/config.toml): `features.rmcp_client` is ignored."}},
  {"type":"item.completed","item":{"id":"item_2","type":"error","message":"Under-development features enabled: skip_host_skill_discovery. Under-development features are incomplete and may behave unpredictably. To suppress this warning, set `suppress_unstable_features_warning = true` in /private/tmp/p1-pJnD/cache/codex-home/6c50abddd3e7b8e015da354e559a9f48f1b2d2bac85d91aaee0a9509b61ec74c/codex-home/config.toml."}},
];
const CONTINUATION="Treat continuation input fields unfinished, pendingDecisions, and awaitingHuman as required planning inputs.";
const REPORTED={decisions:[
  {question:"Retry inside the client or the caller?",chose:"caller",alternatives:[{option:"client",why_not:"hides failures"}],because:"the caller owns the budget",undo:{how:"restore the retry loop in src/client.ts",cost:"small",blast_radius:"src/client.ts"},scope:"repo",kind:"interface",importance:"major"},
  {question:"Name the helper?",chose:"retryOnce",alternatives:[{option:"retry",why_not:"too generic"}],because:"says what it does",undo:{how:"rename retryOnce back in src/client.ts",cost:"trivial",blast_radius:"src/client.ts"},scope:"file",kind:"implementation",importance:"minor"}],
  debug:{choseInstead:"fix the parser",reproTests:["tests/parser.test.ts"],reproCommand:"npx vitest run tests/parser.test.ts",reproduction:null,reproductionReason:null}};
const args=process.argv.slice(process.argv.indexOf("exec")+1);
// Orca #122: modes `format-refused` and `format-refused-after-item` answer every call (phase or single) that sends
// --output-schema as a provider without Responses `text.format` does -- codex's error and turn.failed rows carrying the
// provider's 400, exit 1; the after-item mode prints an item.started first (work observed). A call without the flag behaves
// as `integration`. FAKE_CODEX_FORMAT_MESSAGE replaces the 400 text; FAKE_CODEX_FORMAT_ALWAYS=1 refuses a call without the
// flag too; FAKE_CODEX_UNLINK_ON_REFUSAL=<path> removes that file as it refuses (a launcher, so the next call cannot spawn).
// Every other mode is unchanged.
const formatRefused=mode.startsWith("format-refused")&&(args.includes("--output-schema")||process.env.FAKE_CODEX_FORMAT_ALWAYS==="1");
function refuseFormat(){
  if(process.env.FAKE_CODEX_UNLINK_ON_REFUSAL) unlinkSync(process.env.FAKE_CODEX_UNLINK_ON_REFUSAL);
  const message=process.env.FAKE_CODEX_FORMAT_MESSAGE??"unexpected status 400 Bad Request: {\"error\":{\"message\":\"Invalid parameter: 'text.format' is not supported by this model.\",\"type\":\"invalid_request_error\",\"param\":\"text.format\"}}";
  const rows=[{type:"thread.started",thread_id:"01a13431-3db4-73a1-afd1-154f0477282d"},{type:"turn.started"},
    ...(mode==="format-refused-after-item"?[{type:"item.started",item:{id:"item_0",type:"command_execution",command:"ls",status:"in_progress"}}]:[]),
    {type:"error",message},{type:"turn.failed",error:{message}}];
  process.stdout.write(rows.map(row=>JSON.stringify(row)).join("\n")+"\n",()=>{process.exitCode=1;});
}
const value=flag=>args[args.indexOf(flag)+1];
let prompt="";
process.stdin.setEncoding("utf8");
process.stdin.on("data",c=>{prompt+=c;});
process.stdin.on("end",()=>{
  // Every-agent requirement chain (Orca spec 2026-10-15 §6.1, §9): a single call is the only codex call with
  // --skip-git-repo-check. It records HOME, CODEX_HOME and whether auth.json there is a symlink in <marker>.single-env.json,
  // appends `single-call` to <marker>.calls, then plays <marker>.single.json ({rows?, final?, exitCode?, hang?}) or one
  // complete {"answer":"42"} with usage input 20 (5 cached) and output 4. Task 8 fix round 2: the default rows carry the
// three `error` items the real codex-cli 0.160.0 printed in paid check P1 (Orca session a852f96a, 2026-10-16;
// /private/tmp/p1-pJnD events.jsonl, item lines copied verbatim), as a real single call does.
  if(args.includes("--skip-git-repo-check")) {
    appendFileSync(marker+".calls","single-call\n");
    const catalogScript=existsSync(marker+".catalog.json")?JSON.parse(readFileSync(marker+".catalog.json","utf8")):{};
    const defined=new Set((catalogScript.mcp??[]).map(server=>server.name));
    const undefinedServer=args.flatMap((arg,i)=>arg==="-c"?[args[i+1]]:[]).map(value=>/^mcp_servers\.(.+)\.enabled=false$/.exec(value)?.[1]).find(name=>name!==undefined&&!defined.has(name));
    if(undefinedServer!==undefined){process.stderr.write(`Error: failed to load bootstrap configuration\n\nCaused by:\n    invalid transport\n    in \`mcp_servers.${undefinedServer}\`\n`,()=>{process.exitCode=1;});return;}
    let authIsLink=null; try{authIsLink=lstatSync(`${process.env.CODEX_HOME}/auth.json`).isSymbolicLink();}catch{}
    writeFileSync(marker+".single-env.json",JSON.stringify({HOME:process.env.HOME,CODEX_HOME:process.env.CODEX_HOME,authIsLink}));
    // Orca tester issue 122 (session 3cfc2e73): the prompt the call received, verbatim.
    writeFileSync(marker+".single-prompt.txt",prompt);
    if(formatRefused){refuseFormat();return;}
    const script=existsSync(marker+".single.json")?JSON.parse(readFileSync(marker+".single.json","utf8")):{};
    if(script.hang===true){setInterval(()=>{},1000);return;}
    const rows=script.rows??[{type:"thread.started",thread_id:"t"},...P1_ERROR_ITEMS,{type:"turn.started"},{type:"item.completed",item:{id:"item_0",type:"agent_message",text:"{\"answer\":\"42\"}"}},{type:"turn.completed",usage:{input_tokens:20,cached_input_tokens:5,output_tokens:4}}];
    writeFileSync(value("-o"),script.final??"{\"answer\":\"42\"}");
    process.stdout.write(rows.map(row=>JSON.stringify(row)).join("\n")+"\n",()=>{process.exitCode=script.exitCode??0;});
    return;
  }
  writeFileSync(marker,JSON.stringify({args,cwd:process.cwd(),prompt,pid:process.pid}));
  writeFileSync(marker+".phase-env.json",JSON.stringify({HOME:process.env.HOME??null,CODEX_HOME:process.env.CODEX_HOME??null}));
  // Orca session 7f37d261 (2026-10-13), codex rate-limit spec §4: modes `rate-limit-1` (the first call of this marker is
  // rejected, later calls behave as `integration`), `rate-limit-all`, `rate-limit-all-exit0` and `rate-limit-after-item`
  // replay the tester's real 429 stdout (Orca orca_archived_files/recommendations-1-events.jsonl), exit 1 unless exit0.
  // `rate-limit-hang` prints the same rows and then hangs (a phase that times out); `rate-limit-1-hang` rejects the first
  // call and hangs on every later one.
  // Failure causes (ccloop spec 2026-10-21 §8): `error-503-1` fails the first call of this marker with codex's own
  // "exceeded retry limit, last status: 503" rows (later calls behave as `integration`); `error-503-all` on every call;
  // `error-503-after-item` prints an item.started first (work observed) on every call.
  // Activity watchdog (ccloop spec 2026-10-21 §4): `idle-script` plays <marker>.idle-script.json {steps:[{delayMs, stdout?,
  // stderr?}], end:"answer"|"hang"} -- each step waits delayMs then writes its line(s) -- and then answers as the default
  // mode does, or hangs silently.
  if(mode==="idle-script") {
    const script=JSON.parse(readFileSync(marker+".idle-script.json","utf8"));
    // Synchronous on purpose (this runs inside the stdin callback): a blocking sleep, and writeSync so each line leaves now.
    const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
    for(const step of script.steps??[]) {
      sleep(step.delayMs??0);
      if(step.stdout!==undefined) writeSync(1,JSON.stringify(step.stdout)+"\n");
      if(step.stderr!==undefined) writeSync(2,step.stderr+"\n");
    }
    if(script.end==="hang") {setInterval(()=>{},1000);return;}
  }
  if(mode.startsWith("error-503")) {
    const call=readFileSync(marker+".argv","utf8").trim().split("\n").length;
    if(mode!=="error-503-1"||call===1) {
      const message="exceeded retry limit, last status: 503 Service Unavailable";
      const rows=[{type:"thread.started",thread_id:"01a13431-3db4-73a1-afd1-154f0477282d"},{type:"turn.started"},
        ...(mode==="error-503-after-item"?[{type:"item.started",item:{id:"item_0",type:"command_execution",command:"ls",status:"in_progress"}}]:[]),
        {type:"error",message},{type:"turn.failed",error:{message}}];
      process.stdout.write(rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
      process.exitCode=1;return;
    }
  }
  if(mode.startsWith("rate-limit")) {
    const call=readFileSync(marker+".argv","utf8").trim().split("\n").length;
    if(mode==="rate-limit-1-hang"&&call>1) {setInterval(()=>{},1000);return;}
    if(!mode.startsWith("rate-limit-1")||call===1) {
      const message="exceeded retry limit, last status: 429 Too Many Requests";
      const rows=[{type:"thread.started",thread_id:"01a13431-3db4-73a1-afd1-154f0477282d"},{type:"turn.started"},
        ...(mode==="rate-limit-after-item"?[{type:"item.started",item:{id:"item_0",type:"command_execution",command:"ls",status:"in_progress"}}]:[]),
        {type:"error",message},{type:"turn.failed",error:{message}}];
      process.stdout.write(rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
      if(mode==="rate-limit-hang") {setInterval(()=>{},1000);return;}
      process.exitCode=mode.endsWith("exit0")?0:1;return;
    }
  }
  if(formatRefused){refuseFormat();return;}
  process.stderr.write("fixture stderr 中文\n");
  if(mode==="skill-integration") appendFileSync(marker+".skills",readFileSync(".agents/skills/selected/SKILL.md","utf8")+"\n");
  if(process.env.FAKE_CODEX_SKILL_PATH) {
    appendFileSync(marker+".skills",readFileSync(process.env.FAKE_CODEX_SKILL_PATH,"utf8"));
    if(process.env.FAKE_CODEX_REPLACE_SKILL==="1") {
      const leaf=process.env.FAKE_CODEX_SKILL_PATH.replace(/\/SKILL\.md$/,"");unlinkSync(leaf);writeFileSync(leaf,"foreign");
    }
  }
  if(mode==="rollout-usage-retry") {
    const call=readFileSync(marker+".argv","utf8").trim().split("\n").length;
    if(call===1) {
      const path=join(process.env.CODEX_HOME,"sessions","2026","11","14"),id="01a13431-3db4-73a1-afd1-154f0477282d";
      mkdirSync(path,{recursive:true});
      writeFileSync(join(path,`rollout-2026-11-14T00-00-00-${id}.jsonl`),JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage:{input_tokens:120,output_tokens:5,total_tokens:125}}}})+"\n");
      writeSync(1,JSON.stringify({type:"thread.started",thread_id:id})+"\n");
      writeSync(1,JSON.stringify({type:"turn.completed",usage:{input_tokens:12,output_tokens:3}})+"\n");
      process.on("SIGTERM",()=>appendFileSync(marker+".term","TERM\n"));
      setInterval(()=>{},1000);return;
    }
  }
  if(mode==="rollout-usage" || mode==="rollout-usage-complete") {
    const path=join(process.env.CODEX_HOME,"sessions","2026","11","14");mkdirSync(path,{recursive:true});
    const id="01a13431-3db4-73a1-afd1-154f0477282d";
    writeFileSync(join(path,`rollout-2026-11-14T00-00-00-${id}.jsonl`),JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage:{input_tokens:120,output_tokens:5,total_tokens:125}}}})+"\n");
    writeFileSync(join(path,"rollout-2026-11-14T00-00-00-01a13431-3db4-73a1-afd1-154f0477282e.jsonl"),"other thread");
    // Orca tester #349: FAKE_CODEX_ROLLOUT_UNREADABLE=1 leaves this thread's rollout mode 000, so reading it fails.
    if(process.env.FAKE_CODEX_ROLLOUT_UNREADABLE==="1") chmodSync(join(path,`rollout-2026-11-14T00-00-00-${id}.jsonl`),0o000);
    writeSync(1,JSON.stringify({type:"thread.started",thread_id:id})+"\n");
    if(mode==="rollout-usage-complete") {
      writeFileSync(value("-o"),JSON.stringify({summary:"done",primaryTargetPaths:[]}));
      writeSync(1,JSON.stringify({type:"turn.completed",usage:{input_tokens:120,output_tokens:5}})+"\n");
      return;
    }
    setInterval(()=>{},1000);return;
  }
  if(mode==="hang" || mode==="ignore-term") {
    if(mode==="ignore-term") process.on("SIGTERM",()=>appendFileSync(marker+".term","TERM\n"));
    setInterval(()=>{},1000); return;
  }
  if(mode==="output-limit") {process.stdout.write("x".repeat(17*1024*1024)); return;}
  // Live transcript (Orca spec 2026-10-23 §11.1): mode `flood` writes 1 MiB blocks of "x" with no newline, honouring
  // backpressure, until it is killed -- a stdout past the 1 GiB hard limit, written cheaply.
  if(mode==="flood") {const block=Buffer.alloc(1024*1024,0x78);const pump=()=>{while(process.stdout.write(block));process.stdout.once("drain",pump);};pump();return;}
  if(mode==="symlink") {unlinkSync(value("-o"));symlinkSync(marker,value("-o"));return;}
  // Orca tester issue 122 (session 3cfc2e73): a prompt-mode phase sends no --output-schema; the schema is then the prompt's
  // last line, after ccloop's "Reply with exactly one JSON object ..." line, and <marker>.prompt-schema records that it
  // came from there. A phase with neither fails: stderr "no schema", exit 4. With the flag nothing changes.
  let wireSchema;
  if(args.includes("--output-schema")) wireSchema=JSON.parse(readFileSync(value("--output-schema"),"utf8"));
  else {
    const at=prompt.lastIndexOf("\nReply with exactly one JSON object that satisfies the JSON Schema below, and nothing else: no prose before or after it.\n");
    if(at<0){process.stderr.write("no schema\n",()=>{process.exitCode=4;});return;}
    wireSchema=JSON.parse(prompt.slice(prompt.indexOf("\n",at+1)+1));
    appendFileSync(marker+".prompt-schema","prompt\n");
  }
  const schema=wireSchema.properties?.result??wireSchema;
  // Execute is told by its commandOutputs; the shape before 2026-12-26 (anyOf, with changedFiles) is still recognised.
  const execute=schema.anyOf!==undefined||schema.properties?.commandOutputs!==undefined;
  let body={summary:"fixture",primaryTargetPaths:["answer.txt"]};
  if(execute) body={commandOutputs:["changed answer"],stdoutStderrLog:"fixture execution"};
  if(schema.properties?.approved) body={approved:true,rejectCategory:"",primaryTargetPaths:["answer.txt"],failingCommand:null,safeToRetry:false,evidence:[],pauseSignals:[],stopSignals:[]};
  const phase=execute?"execute":schema.properties?.approved?"verify":"plan";
  appendFileSync(marker+".calls",phase+"\n");
  // Orca #273 (worker lost): mode `hang-in-<phase>` answers as the default mode except that that phase's call prints
  // turn.started, writes <marker>.hanging and hangs, so a test can kill the worker mid-phase. Every other mode is unchanged.
  if(mode===`hang-in-${phase}`){writeSync(1,JSON.stringify({type:"turn.started"})+"\n");writeFileSync(marker+".hanging",phase);setInterval(()=>{},1000);return;}
  // Orca handoff delivery (2026-09-25), C5 and I-7: a script entry is looked up for the task named in
  // this phase's prompt, `<task>#continuation` first when the prompt carries ccloop's continuation
  // constraint, and may carry `delayMs: {plan?, execute?, verify?}`: that phase then sleeps before it
  // writes anything (script files, the final answer, stdout events). Only a missing execute entry is an
  // error, as before. Each script-mode call also appends `<phase> <entry key or ->` to `<marker>.tasks`
  // (`<marker>.calls` keeps its format).
  let entry;
  if(mode==="script") {
    const task={plan:/^Plan one isolated L2 attempt for task (.+)\.$/m,execute:/^Execute one isolated attempt for task (.+)\.$/m,verify:/^Verify task (.+)\.$/m}[phase].exec(prompt)?.[1];
    const script=task===undefined?{}:JSON.parse(readFileSync(process.argv[4],"utf8"));
    const key=prompt.includes(CONTINUATION)&&script[`${task}#continuation`]!==undefined?`${task}#continuation`:script[task]!==undefined?task:undefined;
    entry=key===undefined?undefined:script[key];
    appendFileSync(marker+".tasks",`${phase} ${key??"-"}\n`);
    // Task handoffs and live notes (Orca follow-up G §10.2, Part 5): every script-mode call's prompt, one JSON line each.
    appendFileSync(marker+".prompts",JSON.stringify({phase,prompt})+"\n");
    if(phase==="execute" && entry===undefined) {process.stderr.write(`fake-codex script has no entry for task ${task}\n`);process.exitCode=3;return;}
  }
  if(mode==="frames") {
    const task={plan:/^Plan one isolated L2 attempt for task (.+)\.$/m,execute:/^Execute one isolated attempt for task (.+)\.$/m,verify:/^Verify task (.+)\.$/m}[phase].exec(prompt)?.[1];
    const frames=JSON.parse(readFileSync(process.argv[4],"utf8"));
    const attempt=Number(/attempt-(\d+)$/.exec(process.cwd())?.[1]);
    const frame=(frames[task]??frames["*"])?.[attempt-1];
    if(frame===undefined) {process.stderr.write(`fake-codex frames: no frame for ${task} attempt ${attempt}\n`);process.exitCode=3;return;}
    if(phase==="plan") body={summary:"frames",primaryTargetPaths:[]};
    if(phase==="execute") {
      // A frame's changedFiles are the files its execute writes (ccloop reads the change from git, never from the answer).
      for(const path of frame.changedFiles??[]) {mkdirSync(dirname(path),{recursive:true});writeFileSync(path,`${task} attempt ${attempt}\n`);}
      body={commandOutputs:[],stdoutStderrLog:""};
    }
    if(phase==="verify") body={approved:frame.approved??true,rejectCategory:"",primaryTargetPaths:[],failingCommand:null,safeToRetry:frame.safeToRetry??false,evidence:[],pauseSignals:[],stopSignals:frame.stopSignals??[]};
  }
  const respond=()=>{
  if(mode==="script" && phase==="execute") {
    for(const [path,content] of Object.entries(entry.files)) writeFileSync(path,content);
    // Task handoffs (Orca follow-up G §10.2): an entry's `handoff` ({"handoff.md"?, "summary.md"?}) is written into the
    // directory the prompt's "Handoff output directory: <dir>" line names; no line, nothing written.
    const handoffDir=/^Handoff output directory: (.+)$/m.exec(prompt)?.[1];
    if(entry.handoff!==undefined&&handoffDir!==undefined) for(const [name,content] of Object.entries(entry.handoff)) writeFileSync(join(handoffDir,name),content);
  }
  if(phase==="execute" && ["skill-integration","integration","write-hang","no-usage","false-answer","high-usage","reported","large-stream"].includes(mode)) writeFileSync("answer.txt","42\n");
  // Reported decisions and debug (ccloop spec 2026-10-20 §5): mode `reported` behaves as `integration` and its execute
  // answer also carries `decisions` and `debug`: the fields of <marker>.reported.json when present, else one major and one
  // minor decision and a debug whose two unreported members are null, as codex's strict wire schema makes them.
  if(phase==="execute" && mode==="reported") Object.assign(body,existsSync(marker+".reported.json")?JSON.parse(readFileSync(marker+".reported.json","utf8")):REPORTED);
  if(phase==="verify" && mode==="false-answer") writeFileSync("answer.txt","0\n");
  if(mode==="quota") {process.stdout.write(JSON.stringify({type:"turn.failed",error:{message:"quota exhausted"}})+"\n");return;}
  if(phase==="execute" && mode==="write-hang") {setInterval(()=>{},1000);return;}
  // Optional report channel paired build fixture: the same execute invocation writes both product and metadata.
  if(phase==="execute" && mode==="task-result") {writeFileSync("answer.txt","42\n");body.taskResult={schema:"task-result-v1",goal:"Produce answer",completedWork:["Wrote answer"],conclusions:["Agent claim"],limitations:[],outputs:[{path:"answer.txt",label:"Answer"}]};}
  if(phase==="execute" && mode==="partial") Object.assign(body,{completionStatus:"partial",failureType:"error",failureMessage:"fixture partial"});
  if(mode!=="missing-final") writeFileSync(value("-o"),JSON.stringify(wireSchema.properties?.result?{result:body,...(mode==="envelope-extra"?{tokenUsage:0}:{})}:body));
  // Codex phase output hardening (2026-10-08): mode `final-text`, argv `final-text <marker> <finalsFile>`, writes the
  // finalsFile's string for this phase (`{"plan"?, "execute"?, "verify"?}`) as the final message verbatim, replacing the
  // JSON answer above; a phase without an entry answers as mode `ok` does.
  if(mode==="final-text"||mode==="final-text-error"){const text=JSON.parse(readFileSync(process.argv[4],"utf8"))[phase];if(typeof text==="string")writeFileSync(value("-o"),text);}
  if(phase==="execute" && mode==="no-usage") return;
  const events=JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"中文"}})+"\n"+JSON.stringify({type:"turn.completed",usage:{input_tokens:mode==="high-usage"?39997:12,output_tokens:3}})+"\n";
  if(mode==="child-holds-pipe") {
    const child=spawn(process.execPath,["-e",'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:["ignore","inherit","inherit"]});
    writeFileSync(marker+".child",String(child.pid));
    process.stdout.write(events,()=>process.exit(0));return;
  }
  if(mode==="split-utf8") {
    const b=Buffer.from(events),i=b.indexOf(Buffer.from("中文"))+1;
    process.stdout.write(b.subarray(0,i));setTimeout(()=>process.stdout.write(b.subarray(i)),10);return;
  }
  // Live transcript (spec §10.2.2, §11.1): mode `large-stream` first prints FAKE_CODEX_STREAM_MIB (default 17) MiB of
  // reasoning items, each line 64 KiB, then answers as `integration` does (its execute writes answer.txt).
  if(mode==="large-stream") {
    const total=Number(process.env.FAKE_CODEX_STREAM_MIB??"17")*1024*1024;
    const line=n=>JSON.stringify({type:"item.completed",item:{id:`r${n}`,type:"reasoning",text:"r".repeat(64*1024-80)}})+"\n";
    let written=0,n=0;
    const pump=()=>{
      while(written<total){const chunk=line(n++);written+=Buffer.byteLength(chunk);if(!process.stdout.write(chunk)){process.stdout.once("drain",pump);return;}}
      process.stdout.write(events);
    };
    pump();return;
  }
  if(mode==="reconnect-then-usage") {
    const error=JSON.stringify({type:"error",message:"Reconnecting... 1/5 (stream disconnected before completion: TokenSwitch: timeout: request timeout: error sending request for url (https://example.invalid/responses) (504: you can retry your request))"})+"\n";
    process.stdout.write(error+events);return;
  }
  // Orca tester #519: a reconnect worded as an idle timeout; `-no-usage` prints the agent message but no turn.completed.
  if(mode==="reconnect-idle-then-usage"||mode==="reconnect-idle-no-usage") {
    const error=JSON.stringify({type:"error",message:"Reconnecting... 2/5 (stream disconnected before completion: idle timeout waiting for SSE)"})+"\n";
    process.stdout.write(error+(mode==="reconnect-idle-then-usage"?events:events.split("\n")[0]+"\n"));return;
  }
  // Tester follow-up E §1 (Orca issue #249): mode `error-then-usage` prints a synthetic mid-stream `error` row and then the
  // default mode's events (an agent message and turn.completed with usage 12 + 3), after the default final answer;
  // `error-no-usage` prints the same `error` row and agent message but no turn.completed.
  if(mode==="error-then-usage"||mode==="error-no-usage") {
    const error=JSON.stringify({type:"error",message:"fixture mid-stream error"})+"\n";
    process.stdout.write(error+(mode==="error-then-usage"?events:events.split("\n")[0]+"\n"));return;
  }
  if(mode==="final-text-error") {
    const error=JSON.stringify({type:"error",message:"fixture terminal error"})+"\n";
    process.stdout.write(error+events);return;
  }
  // Orca tester #347: in mode final-text, the finalsFile's `<phase>Items` (item objects, e.g. a command_execution) print as
  // item.completed rows before the default events; absent, nothing changes.
  const items=mode==="final-text"||mode==="final-text-error"?(JSON.parse(readFileSync(process.argv[4],"utf8"))[`${phase}Items`]??[]):[];
  // Orca #349 review: FAKE_CODEX_THREADS=1 gives every phase call its own thread (thread.started first, a rollout in
  // CODEX_HOME), as the real codex does, so each call's session is deleted after it.
  if(process.env.FAKE_CODEX_THREADS==="1") {
    const id=randomUUID(),dir=join(process.env.CODEX_HOME,"sessions","2026","11","14");mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,`rollout-2026-11-14T00-00-00-${id}.jsonl`),"prompt");
    process.stdout.write(JSON.stringify({type:"thread.started",thread_id:id})+"\n");
  }
  process.stdout.write(mode==="bad-json" ? "not JSON\n" : items.map(item=>JSON.stringify({type:"item.completed",item})+"\n").join("")+events);
  if(mode==="nonzero") process.exitCode=7;
  };
  const delay=entry?.delayMs?.[phase];
  if(delay===undefined) respond(); else {
    // Orca handoff delivery C-3: `usageBeforeDelay: true` reports this call's usage before sleeping, so a
    // phase stopped during the delay has an observation to report.
    if(entry.usageBeforeDelay===true) process.stdout.write(JSON.stringify({type:"turn.completed",usage:{input_tokens:12,output_tokens:3}})+"\n");
    setTimeout(respond,delay);
  }
});
