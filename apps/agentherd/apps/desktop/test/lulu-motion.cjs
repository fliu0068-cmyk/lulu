// Exercise the normal idle clock, including image decoding and the actual CSS fade.
const assert = require("node:assert/strict");
module.exports = async (js) => {
  const result = await js(`new Promise((resolve,reject)=>{
    const steps=[];
    let box, frames=0, min=2;
    const started=performance.now();
    const sample=()=>{
      if(performance.now()-started>150000) return reject(Error("idle timeout "+steps.join()));
      const imgs=[...document.querySelectorAll(".lulu-motion img")];
      if(imgs.length!==2) return reject(Error("missing animation layer"));
      const opacity=imgs.map(i=>Number(getComputedStyle(i).opacity));
      const img=imgs[opacity[0]>opacity[1]?0:1];
      const name=img.src.split("/").pop();
      if(steps.length || name.startsWith("resting-")){
        // The whole pet may bounce. Compare both layers in screen space and
        // check their untransformed layout against the initial box.
        const bounds=imgs.map(i=>JSON.stringify(i.getBoundingClientRect()));
        if(bounds[0]!==bounds[1]) return reject(Error("misaligned layers"));
        const rect=[img.offsetLeft,img.offsetTop,img.offsetWidth,img.offsetHeight].join();
        box??=rect;
        if(box!==rect || !img.naturalWidth) return reject(Error("unstable image "+rect+" vs "+box));
        if(opacity.every(o=>o>0 && o<1)) frames++;
        min=Math.min(min,opacity[0]+opacity[1]);
        if(Math.max(...opacity)===1 && steps.at(-1)!==name) steps.push(name);
        if(steps.length===5) return resolve({steps,frames,min,box});
      }
      requestAnimationFrame(sample);
    };
    sample();
  })`);
  console.log(result);
  const [a, b, c, d, e] = result.steps;
  for (const name of [a, c, e]) assert.match(name, /^resting-(11940|12033|12024|11994)-/);
  for (const name of [b, d]) assert.match(name, /^(activity-|resting-(11938|11829|24430|12081)-)/);
  assert.notEqual(a, e);
  assert.notEqual(a, c);
  assert.notEqual(c, e);
  assert.notEqual(b, d);
  assert.ok(result.frames > 0 && result.min > 0.98);
};
