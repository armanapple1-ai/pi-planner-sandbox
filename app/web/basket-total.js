/* Basket total: the whole basket's capacity vs the selected team's work time in the basket
 * (planned into a sprint or not). Framework shows Java, .NET and both together.
 * Shown at the end of the Capacity sidebar.
 */
function basketTotals(tech,factor=1,forTeam=team){
    const stories=teamStories(forTeam).filter(s=>!isCancelledStory(s)&&storyBasket(s)===basket&&(!tech||storyTechnology(s)===tech));
    let capacityHours=0,unknownSprints=0;
    for(const stage of stages()){
        const entry=capacityEntry(stage,forTeam,tech||technology);
        if(!entry||entry.status==='unknown'||entry.hours==null){unknownSprints++;continue;}
        capacityHours+=Number(entry.hours)||0;
    }
    return {workHours:workloadHours(stories,forTeam),capacity:capacityHours*factor,unknownSprints,missing:workloadMissing(stories,forTeam)};
}
function basketTotalRow(label,t,strong,tech,forTeam=team){
    const known=t.unknownSprints<stages().length;
    const pct=t.capacity?Math.round(t.workHours/t.capacity*100):null;
    const over=known&&t.workHours>t.capacity;
    const balance=known?`${fmtWholeHours(Math.abs(t.capacity-t.workHours))}h ${over?'over':'left'}`:'';
    const width=t.capacity?Math.min(100,t.workHours/t.capacity*100):t.workHours?100:0;
    const state=!known?'Capacity unknown':pct===null?(t.workHours?'No capacity':'0%'):pct+'%';
    return `<div class="basket-total-row ${capacityOverClass(t.workHours,known?t.capacity:null)} ${strong?'is-total':''}">
      <div class="basket-total-label"><strong${tech?` data-capacity-tech="${tech}"`:''}>${esc(label)}</strong><span>${esc(state)}</span></div>
      <div class="basket-total-track" role="img" aria-label="${esc(label)}: ${fmtWholeHours(t.workHours)} hours of ${esc(workloadFields(forTeam).time)} against ${known?fmtWholeHours(t.capacity)+' hours of capacity':'unknown capacity'}${over?', over capacity':''}"><span style="width:${width}%"></span>${over?`<i style="left:${Math.round(t.capacity/t.workHours*100)}%"></i>`:''}</div>
      <div class="basket-total-hours">${fmtWholeHours(t.workHours)} / ${known?fmtWholeHours(t.capacity):'—'}h${balance?` · <span class="basket-total-balance">${balance}</span>`:''}${t.unknownSprints&&known?` · ${t.unknownSprints} sprint${t.unknownSprints===1?'':'s'} unknown`:''}</div>
    </div>`;
}
function basketTotalBar(factor=1,forTeam=team){
    if(!forTeam||!basket)return '';
    let rows;
    if(forTeam==='Framework'){
        const java=basketTotals('java',factor,forTeam),dotnet=basketTotals('dotnet',factor,forTeam);
        const balances=Object.entries({java,dotnet}).map(([tech,t])=>({
            tech,used:t.workHours,limit:t.unknownSprints<stages().length?t.capacity:null,
            missing:t.missing,unknown:t.unknownSprints
        }));
        const scale=frameworkBalanceScale(balances);
        const used=java.workHours+dotnet.workHours;
        const limit=balances.every(row=>row.limit!=null)?java.capacity+dotnet.capacity:null;
        const pct=frameworkBalancePercent(used,limit);
        const detail=`Java + .NET: ${fmtWholeHours(used)} hours of Dev Time against ${limit==null?'unknown capacity':fmtWholeHours(limit)+' hours of capacity'}, ${pct}, ${limit===used?'At capacity':capacityHeadline(used,limit)}${java.unknownSprints||dotnet.unknownSprints?', some sprint capacities unknown':''}`;
        return `<section class="basket-total balance-basket" aria-label="Basket ${esc(basket)} total capacity">
          <div class="balance-heading" role="heading" aria-level="3" title="${esc(detail)}" aria-label="Basket ${esc(basket)} · ${esc(detail)}"><strong>Basket</strong><span>${pct}</span></div>
          ${balances.map(row=>frameworkBalanceRow(row,scale)).join('')}
        </section>`;
    }else rows=basketTotalRow('All stories',basketTotals(undefined,factor,forTeam),true,undefined,forTeam);
    return `<section class="basket-total" aria-label="Basket ${esc(basket)} total capacity">
      ${rows}</section>`;
}
