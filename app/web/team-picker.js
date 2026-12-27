/* The header's existing team dropdown owns multi-team selection. */
(() => {
  const select=document.getElementById('team');
  if(!select)return;
  function sync(){
    const options=[...select.options];
    const linesMap=data.teamLines&&Object.keys(data.teamLines).length?data.teamLines:null;
    const byLine=!!linesMap&&!!window.PITeamLines;
    select.dataset.groupMode=byLine?'line':'role';
    for(const og of [...select.querySelectorAll('optgroup')])og.remove();
    if(byLine){
      const grouped=window.PITeamLines.groupTeams(options.map(o=>o.value),linesMap,data.lineOrder);
      const byVal=new Map(options.map(o=>[o.value,o]));
      for(const {line,teams} of grouped){
        const bucket=document.createElement('optgroup');bucket.label=line;select.append(bucket);
        for(const t of teams){
          const opt=byVal.get(t);
          if(!opt)continue;
          opt.dataset.line=line;
          opt.dataset.group=data.teamGroups?.[t]||'Development';
          bucket.append(opt);
        }
      }
      return;
    }
    for(const group of ['Analysis','Development','Test']){
      const members=options.filter(option=>(data.teamGroups?.[option.value]||'Development')===group);
      if(!members.length)continue;
      const bucket=document.createElement('optgroup');bucket.label=group;select.append(bucket);
      for(const option of members){option.dataset.group=group;delete option.dataset.line;bucket.append(option);}
    }
  }
  function apply(values, nextBasket = basket){
    const available = new Set(availableTeams());
    const chosen = [...new Set(values)].filter(value => available.has(value));
    if (!chosen.length) return;
    const current = selectedPlanningTeams();
    const basketChanged = nextBasket !== basket;
    if (!basketChanged && current.length === chosen.length && chosen.every((value, i) => value === current[i])) return;
    // Keep an entry team for existing single-team links. Planning results use the entire selection.
    [team, ...planningTeams] = chosen;
    collapsed.clear();
    if (basketChanged) {
      document.getElementById('basket').value = nextBasket;
      chooseBasket(nextBasket);
      return;
    }
    jiraPreview = null;
    change = null;
    selected = planningScopeStories()[0]?.['Issue Key'] || '';
    render();
  }
  function choose(value,extend){
    if(!availableTeams().includes(value))return;
    const chosen=selectedPlanningTeams();
    if (!extend) apply([value]);
    else apply(chosen.includes(value) ? chosen.filter(t => t !== value) : [...chosen, value]);
  }
  window.PIPlannerTeamPicker={sync,selected:()=>selectedPlanningTeams(),choose,apply};
})();
