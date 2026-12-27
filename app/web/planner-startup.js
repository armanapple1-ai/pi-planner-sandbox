/* Workspace startup screen: moves the release train to the station of the step being loaded,
   shows elapsed time after a few seconds and rotates short tips. Presentation only. */
(() => {
 const tips=[
  'Press / to jump straight to story search.',
  'Check the teams you want in the Team / Basket menu, then choose Apply selection.',
  'Move your pointer to the left edge of the window to open the navigation.',
  'Click a Summary or Dev Time cell to edit it in place.',
  'Switch the capacity chart to Cumulative to see whether the whole basket fits.',
  'Your edits stay private drafts until you apply them to Jira.'
 ];
 const q=id=>document.getElementById(id);
 let clock=0,rotate=0,began=0,tipIndex=Math.floor(Math.random()*tips.length);
 const stopTimers=()=>{clearInterval(clock);clearInterval(rotate);clock=rotate=0;const elapsed=q('planner-startup-elapsed');if(elapsed)elapsed.textContent='';};
 const showTip=()=>{
  const tip=q('planner-startup-tip');if(!tip)return;
  const label=document.createElement('b');label.textContent='Tip';
  tip.replaceChildren(label,tips[tipIndex++%tips.length]);
  tip.classList.remove('is-new');void tip.offsetWidth;tip.classList.add('is-new');
 };
 const step=(n,text)=>{
  const overlay=q('planner-startup');if(!overlay)return;
  overlay.dataset.step=String(n);
  overlay.querySelectorAll('[data-station]').forEach(li=>{const at=Number(li.dataset.station);li.dataset.mark=at<n?'done':at===n?'current':'';});
  if(text){const status=q('planner-startup-status');if(status)status.textContent=text;}
 };
 window.PIPlannerStartup={
  begin(team,basket){
   const title=q('planner-startup-title'),scope=q('planner-startup-scope');
   if(title)title.textContent=team?`Getting ${team} ready`:'Preparing your workspace';
   if(scope)scope.textContent=basket?`Basket ${basket}`:'';
   stopTimers();began=Date.now();
   clock=setInterval(()=>{const s=Math.round((Date.now()-began)/1000),elapsed=q('planner-startup-elapsed');if(elapsed)elapsed.textContent=s>=3?`${s} s`:'';},1000);
   showTip();rotate=setInterval(showTip,6000);
  },
  step,
  done(text){step(5,text);stopTimers();},
  fail(){stopTimers();const title=q('planner-startup-title');if(title)title.textContent='Your workspace didn’t load';}
 };
})();
