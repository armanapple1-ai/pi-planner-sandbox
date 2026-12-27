/* Yellow highlight for the header search. After every render, each visible occurrence of the
 * search text in #content is wrapped in <mark class="search-hit">. Matching is the same as the
 * search filter: case-insensitive, literal text. */
function searchHitParts(text,query){
    const q=String(query||'');
    if(!q.trim()||!text)return [{text,hit:false}];
    const hay=text.toLowerCase(),needle=q.toLowerCase();
    // A few characters change length when lower-cased; highlight nothing rather than the wrong span.
    if(hay.length!==text.length||needle.length!==q.length)return [{text,hit:false}];
    const parts=[];let at=0,i;
    while((i=hay.indexOf(needle,at))!==-1){
        if(i>at)parts.push({text:text.slice(at,i),hit:false});
        parts.push({text:text.slice(i,i+q.length),hit:true});
        at=i+q.length;
    }
    if(at<text.length)parts.push({text:text.slice(at),hit:false});
    return parts.length?parts:[{text,hit:false}];
}
const SEARCH_SKIP='script,style,textarea,select,option,input,svg,.count-up-slot,[data-no-highlight]';
function highlightSearch(root,query){
    if(!root)return 0;
    const old=root.querySelectorAll('mark.search-hit');
    if(old.length){old.forEach(m=>m.replaceWith(document.createTextNode(m.textContent)));root.normalize();}
    root.querySelectorAll('a.issue-link.is-key-match').forEach(a=>a.classList.remove('is-key-match'));
    const trimmed=String(query||'').trim();
    if(!trimmed)return 0;
    const needle=trimmed.toLowerCase();
    root.querySelectorAll('a.issue-link.is-row-index[data-issue-key]').forEach(a=>{
        if(a.dataset.issueKey.toLowerCase().includes(needle))a.classList.add('is-key-match');
    });
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:n=>
        !n.nodeValue.trim()||n.parentElement?.closest(SEARCH_SKIP)?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
    const nodes=[];for(let n;(n=walker.nextNode());)nodes.push(n);
    let marks=0;
    for(const node of nodes){
        const parts=searchHitParts(node.nodeValue,query);
        if(!parts.some(p=>p.hit))continue;
        const fragment=document.createDocumentFragment();
        for(const p of parts){
            if(!p.hit){fragment.append(p.text);continue;}
            const mark=document.createElement('mark');mark.className='search-hit';mark.textContent=p.text;
            fragment.append(mark);marks++;
        }
        node.replaceWith(fragment);
    }
    return marks;
}
let searchHighlightFrame=0;
window.PIPlannerSearchHighlight={apply(){
    const run=()=>highlightSearch(document.getElementById('content'),typeof query==='string'?query:'');
    const marks=run();
    // story-columns.js adds extra Jira columns from a MutationObserver just after render; highlight them on the next frame.
    if(typeof requestAnimationFrame==='function'){cancelAnimationFrame(searchHighlightFrame);searchHighlightFrame=requestAnimationFrame(run);}
    return marks;
}};
