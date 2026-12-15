// Mood priority and timers adapted from AgentHerd pet-state.ts.
function moodOf(i) {
  if (i.view.pending.length > 0) return "waiting";
  if (i.flash !== undefined && i.flash.until > i.now) return i.flash.mood;
  if (i.working > 0) return "working";
  if (!i.online || i.now - i.lastActive >= 10 * 60_000) return "sleeping";
  return "resting";
}

function bindPet(element, api) {
  const sheet = new Image();
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const clips = {
    resting: [[0,1700],[2,120],[3,1200],[1,580],[0,960],[2,130]],
    working: [[4,160],[5,180],[6,160],[7,180]],
    waiting: [[1,450],[0,560],[2,130],[1,650]],
    celebrate: [[8,200],[9,140],[10,330],[11,230]],
    error: [[12,260],[13,650],[1,550]],
    sleeping: [[12,600],[13,480],[14,1800],[15,2200],[14,1700],[15,1600]]
  };
  const jobs = new Set();
  let busy=false, pending=false, lastActive=Date.now(), flash, current, frame=0, timer;
  function draw() {
    clearTimeout(timer);
    const next=moodOf({view:{pending:pending?[1]:[]},working:jobs.size+Number(busy),
      online:true,lastActive,now:Date.now(),flash});
    if(next!==current) { frame=0; current=next; }
    element.dataset.mood=current;
    const [cell,ms]=clips[current][frame];
    if(sheet.naturalWidth && !motion.matches) {
      element.classList.add("animated");
      element.style.backgroundPosition=(cell%4*100/3)+"% "+(Math.floor(cell/4)*100/3)+"%";
      element.dataset.frame=cell;
    } else element.classList.remove("animated");
    frame=(frame+1)%clips[current].length;
    timer=setTimeout(draw,ms);
  }
  function touch() {
    lastActive=Date.now();
    if(current==="sleeping") draw();
  }
  function react(mood, duration=1800) {
    touch();
    flash={mood,until:Date.now()+duration};
    draw();
  }
  const update=job=>{
    const was=jobs.has(job.id);
    if(["running","queued"].includes(job.state)) jobs.add(job.id);
    else jobs.delete(job.id);
    if(was && !jobs.has(job.id))react(job.state==="done"?"celebrate":"error");
    else if(was!==jobs.has(job.id))draw();
  };
  sheet.onload=draw;
  sheet.src="poses.png";
  motion.addEventListener("change",draw);
  document.addEventListener("pointerdown",touch);
  document.addEventListener("keydown",touch);
  api.onTask?.(update);
  api.tasks?.().then(rows=>rows.forEach(update)).catch(()=>{});
  api.onWaiting?.(flag=>{pending=flag;draw()});
  api.onReminder(()=>react("waiting",6000));
  api.onDigest?.(()=>react("celebrate"));
  draw();
  return {start(){touch();busy=true;flash=undefined;draw()},
    finish(ok){busy=false;react(ok?"celebrate":"error")},
    greet(){react("celebrate",850)}};
}
