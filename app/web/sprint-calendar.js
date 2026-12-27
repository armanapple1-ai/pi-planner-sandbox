// Current sprint from the default basket calendar (basket_schedule.json, Gregorian dates), and the
// Delayed rule for Stories: the team's Power BI "Delay" measure, row for row.
// Days are 'YYYY-MM-DD' strings in local time, so they compare as text.
const DELAY_BASKET=String((typeof window==='object'&&window.PIPlannerConfig?.defaultBasket)||'2603');
function localDay(date=new Date()){
    return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
}
function addDays(day,count){
    const d=new Date(`${day}T00:00:00Z`);d.setUTCDate(d.getUTCDate()+count);return d.toISOString().slice(0,10);
}
function daysBetween(from,to){return Math.round((Date.parse(`${to}T00:00:00Z`)-Date.parse(`${from}T00:00:00Z`))/86400000);}
// Working days from start to end inclusive: Thursday and Friday are off, the same rule as the Sprint screen's
// "working day N of M" (sprintDays in sprint-view.js), so the header chip and Sprint count days alike.
function workingDaysBetween(from,to){
    let count=0;
    if(!from||!to||to<from)return count;
    for(let d=new Date(`${from}T00:00:00Z`),i=0;d.toISOString().slice(0,10)<=to&&i<63;d.setUTCDate(d.getUTCDate()+1),i++)if(![4,5].includes(d.getUTCDay()))count++;
    return count;
}
// The latest sprint already started; it stays current until the next one starts. After the last
// sprint's end and sprint day there is no current sprint.
function currentSprint(schedule,today=localDay()){
    const rows=(schedule||[]).filter(s=>s.gregorianStart);
    if(!rows.length)return null;
    const last=rows[rows.length-1],finish=[last.gregorianEnd,last.gregorianSprintDay].filter(Boolean).sort().pop();
    if(today<rows[0].gregorianStart||finish&&today>finish)return null;
    const s=rows.filter(r=>r.gregorianStart<=today).pop();
    const workDays=workingDaysBetween(s.gregorianStart,s.gregorianEnd);
    return {stage:s.stage,start:s.gregorianStart,end:s.gregorianEnd,sprintDay:s.gregorianSprintDay,day:daysBetween(s.gregorianStart,today)+1,
        workDay:Math.min(workingDaysBetween(s.gregorianStart,today),workDays),workDays};
}
function plannerCurrentSprint(date=new Date()){
    const schedule=typeof data!=='undefined'&&data?.resources?.[DELAY_BASKET]?.config?.schedule;
    return currentSprint(schedule,localDay(date));
}
const delayText=v=>String(v??'').trim();
const delayStatus=v=>delayText(v).toLowerCase().replace(/\s+/g,' ');
// {delayed, reason, phase}. Only Stories (an Excel import without Issue Type counts as one) in one of six
// statuses can be delayed, and only while their Dev Stage is blank or in the current sprint's basket.
// phase is the step the Story is late in, for the Delayed scenarios: Open is analyse, Ready to design is
// design, Ready to implement and Dev resolve are dev, Ready to test and Ready to demo are test.
function storyDelay(story,sprint,today=localDay()){
    const no={delayed:false,reason:'',phase:''};
    if(!sprint||!story)return no;
    const type=delayStatus(story['Issue Type']);
    if(type&&type!=='story')return no;
    const status=delayStatus(story.Status),label=delayText(story.Status),current=sprint.stage;
    const dev=delayText(story['Dev Stage']),test=delayText(story['Test Stage']);
    if(dev&&dev.slice(0,4)!==current.slice(0,4))return no;
    const yes=(reason,phase)=>({delayed:true,reason:`Delayed: ${reason}`,phase});
    const devBefore=()=>dev?`Dev Stage ${dev} is before current sprint ${current}`:`no Dev Stage set (current sprint ${current})`;
    if(['open','ready to design'].includes(status)){
        const phase=status==='open'?'analyse':'design';
        if(!dev)return yes(`${label}, ${devBefore()}`,phase);
        if(dev===current)return yes(`${label}, Dev Stage ${dev} is the current sprint`,phase);
        return dev<current?yes(`${label}, ${devBefore()}`,phase):no;
    }
    if(['ready to implement','dev resolve'].includes(status))return !dev||dev<current?yes(`${label}, ${devBefore()}`,'dev'):no;
    if(status==='ready to test')return test<current?yes(test?`${label}, Test Stage ${test} is before current sprint ${current}`:`${label}, no Test Stage set (current sprint ${current})`,'test'):no;
    if(status==='ready to demo'&&today>=addDays(sprint.start,4)&&(!dev||dev<current))
        return yes(`${label} 4 days into sprint ${current}, ${dev?`Dev Stage ${dev} is before it`:'no Dev Stage set'}`,'test');
    return no;
}
// Compact current sprint with the full calendar context available to assistive technology and hover.
function renderCurrentSprintChip(){
    const chip=document.getElementById('current-sprint-chip');if(!chip)return;
    const sprint=plannerCurrentSprint();chip.hidden=!sprint;
    if(!sprint)return;
    if(!chip.querySelector('.sprint-current-code'))chip.innerHTML=`${typeof spIcon==='function'?spIcon('calendar',{size:'xs'}):''}<span class="sprint-current-code"></span><span class="sprint-current-day"></span>`;
    const code=chip.querySelector('.sprint-current-code'),day=chip.querySelector('.sprint-current-day');
    if(code.textContent!==sprint.stage)code.textContent=sprint.stage;
    // Working day N of M, as on the Sprint screen (calendar days counted Thursday and Friday too).
    const shown=`D${sprint.workDay}/${sprint.workDays}`;
    if(day.textContent!==shown)day.textContent=shown;
    chip.setAttribute('role','status');
    chip.setAttribute('aria-label',`Current sprint ${sprint.stage}, working day ${sprint.workDay} of ${sprint.workDays}`);
    chip.title=`Current sprint ${sprint.stage}, working day ${sprint.workDay} of ${sprint.workDays}: ${sprint.start} to ${sprint.end}. Stories behind it show the Delayed badge.`;
}
