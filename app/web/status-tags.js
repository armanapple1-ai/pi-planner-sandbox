/* Jira status tags: one look everywhere a status is shown (Stories, Bugs, full view, dependency
 * rows and tree, Mover, story page). A soft pill coloured by workflow stage; styles in ui-enhancements.css. */
const STATUS_TAG_TONES={
    'open':'todo','to do':'todo','backlog':'todo','ready to design':'todo','ready to implement':'todo',
    'in progress':'progress','dev resolve':'progress',
    'ready to test':'review','ready to demo':'review',
    'reopen':'reopen','reopened':'reopen',
    'closed':'done','done':'done','resolved':'done',
    'cancelled':'cancelled','canceled':'cancelled','rejected':'cancelled','reject':'cancelled'
};
// A status not listed above takes its colour from Jira's status category.
const STATUS_CATEGORY_TONES={new:'todo',indeterminate:'progress',done:'done'};
function statusTagTone(status,category=''){
    const name=String(status??'').trim().toLowerCase().replace(/\s+/g,' ');
    return STATUS_TAG_TONES[name]||STATUS_CATEGORY_TONES[category]||'todo';
}
function statusTag(status,category='',extraClass='',empty=''){
    const text=String(status??'').trim();
    if(!text)return empty;
    const safe=text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
    return `<span class="status-tag is-${statusTagTone(text,category)}${extraClass?' '+extraClass:''}" title="Status: ${safe}">${safe}</span>`;
}
/* Severity and Priority: a small coloured icon beside plain text (colours in ui-enhancements.css).
 * A value outside these lists shows its text in grey, with no icon. */
const SEVERITY_ICONS={blocker:'ban',critical:'flame',major:'alert',minor:'info',trivial:'dot'};
const PRIORITY_ICONS={urgent:'chevrons-up',highest:'chevrons-up',high:'chevron-up',medium:'equal',low:'chevron',lowest:'chevrons-down'};
function levelTag(label,value,icons,empty){
    const text=String(value??'').trim();
    if(!text)return empty;
    const safe=text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
    const key=text.toLowerCase(),icon=icons[key];
    const glyph=icon&&typeof spIcon==='function'?spIcon(icon,{size:'sm'}):'';
    return `<span class="level-tag is-${icon?key:'other'}" title="${label}: ${safe}">${glyph}<span>${safe}</span></span>`;
}
function severityTag(value,empty=''){return levelTag('Severity',value,SEVERITY_ICONS,empty);}
function priorityTag(value,empty=''){return levelTag('Priority',value,PRIORITY_ICONS,empty);}
