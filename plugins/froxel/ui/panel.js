const $ = id => document.getElementById(id);
const waiting = new Map();
let request = 0;
window.addEventListener("message", ({ source, data }) => {
  if (source !== parent || !waiting.has(data?.id)) return;
  const task = waiting.get(data.id);
  if (data.omg === "result") task.resolve(data.result);
  else if (data.omg === "error") task.reject(new Error(data.message));
  else return;
  waiting.delete(data.id);
});
function send(message) {
  return new Promise((resolve, reject) => {
    const id = ++request;
    waiting.set(id, {resolve, reject});
    parent.postMessage({...message, id}, "*");
  });
}
const call = (name, input = {}) => send({omg:"call", entry:"froxel_"+name, input});
const statusText = text => { $("status").textContent = text; };
let scene, model, params, timer, revision=0, saving=false, busy=false, ready=false;
try { scene = window.froxelViewer(document.querySelector("canvas")); }
catch {
  $("hint").textContent = "Static preview · WebGL unavailable";
  $("resetView").hidden = true;
}
$("resetView").onclick = () => scene.reset();
let target;
function syncButtons() {
  $("add").disabled=saving||!ready;
  $("place").disabled=saving||!ready||!target?.kind||target.full;
  $("undo").disabled=saving||!target?.count;
}
async function refreshScene() {
  target=(await call("scene")).data;
  $("placement").hidden=!target.kind;
  $("info").textContent=(target.kind==="three"?"3D · GLB":"2D · PNG")+" · "+target.count+"/8 props · Updates game.js";
  syncButtons();
}
$("place").onclick=()=>save("place");
$("undo").onclick=()=>save("undo");
function update() {
  revision++;
  ready=false;
  syncButtons();
  $("copy").hidden=true;
  $("stage").classList.add("loading");
  statusText("Building preview…");
  clearTimeout(timer);
  timer=setTimeout(render,150);
}
async function render() {
  if (busy) return;
  busy=true;
  const id=revision;
  try {
    const {data}=await call("draft",{model:model.name,params,format:scene?"glb":"thumb"});
    if(id!==revision) return;
    if(scene) await scene.load(data.bytes);
    else $("stage").style.backgroundImage="url(data:image/png;base64,"+data.bytes+")";
    if(id!==revision) return;
    ready=true;
    $("stage").classList.remove("loading");
    syncButtons();
    statusText("");
    parent.postMessage({omg:"state",summary:model.name,state:{model:model.name,params}},"*");
  } catch(e) { if(id===revision) statusText(e.message); }
  finally { busy=false; if(id!==revision) void render(); }
}
function select(item, button) {
  model=item;
  params={};
  scene?.reset();
  for(const el of $("library").children) el.setAttribute("aria-pressed",String(el===button));
  $("title").textContent=item.name;
  $("controls").replaceChildren();
  $("reset").hidden=!item.params?.length;
  $("reset").onclick=()=>select(item,button);
  for(const p of item.params || []) {
    const label=document.createElement("label");
    const input=document.createElement("input");
    const output=document.createElement("output");
    label.textContent=p.name;
    if(p.kind==="bool") {input.type="checkbox";input.checked=p.value;}
    else {
      Object.assign(input,{type:"range",min:p.min,max:p.max,step:p.kind==="int"?1:.01,value:p.value});
      output.textContent=p.value;
    }
    input.oninput=()=>{
      params[p.name]=input.type==="checkbox"?input.checked:input.valueAsNumber;
      if(input.type==="range") output.textContent=input.value;
      update();
    };
    label.append(input,output);
    $("controls").append(label);
  }
  update();
}
for (const button of $("format").children) {
  button.onclick=()=>{
    for(const el of $("format").children) el.setAttribute("aria-pressed",String(el===button));
  };
}
$("add").onclick=()=>save("save");
async function save(action){
  const id=revision;
  saving=true;
  syncButtons();
  $("copy").hidden=true;
  statusText("Saving…");
  try {
    const input={model:model.name,params};
    if(action==="save") input.format=$("format").querySelector("[aria-pressed=true]").textContent.toLowerCase();
    const {text}=await call(action,action==="undo"?{}:input);
    if(action!=="save") await refreshScene();
    if(id!==revision) return;
    statusText(action==="undo"?"Removed from scene. Kept "+text:action==="place"?"Placed "+text:text);
    $("copy").hidden=false;
    $("copy").textContent="Copy path";
    $("copy").onclick=async()=>{
      try {await send({omg:"copy",text});$("copy").textContent="Copied";}
      catch(e){statusText(e.message);}
    };
  } catch(e) { if(id===revision) statusText(e.message); }
  finally { saving=false; syncButtons(); }
};
async function start() {
  statusText("Connecting to Froxel…");
  await refreshScene();
  const {models}=JSON.parse((await call("library")).text);
  if(!models.length) throw new Error("No library models found.");
  const cards=models.map(item=>{
    const button=document.createElement("button");
    const image=document.createElement("img");
    image.alt="";
    button.append(image,item.name);
    button.onclick=()=>select(item,button);
    $("library").append(button);
    return {item,image,button};
  });
  function navigate(direction) {
    const visible=cards.filter(card=>!card.button.hidden);
    const index=visible.findIndex(card=>card.item===model);
    const next=visible[index<0?0:(index+direction+visible.length)%visible.length].button;
    next.click();
    next.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  $("prev").onclick=()=>navigate(-1);
  $("next").onclick=()=>navigate(1);
  $("search").oninput=()=>{
    const query=$("search").value.trim().toLowerCase();
    let count=0;
    for(const {item,button} of cards){
      button.hidden=!item.name.toLowerCase().includes(query);
      if(!button.hidden) count++;
    }
    $("prev").disabled=$("next").disabled=!count;
    $("count").textContent=count+" / "+models.length;
  };
  $("search").oninput();
  cards[0].button.click();
  for (const {item,image} of cards) {
    try {
      const {data}=await call("draft",{model:item.name,params:{},format:"thumb"});
      image.src="data:image/png;base64,"+data.bytes;
    } catch { image.hidden=true; }
  }
}
start().catch(e=>statusText(e.message));
