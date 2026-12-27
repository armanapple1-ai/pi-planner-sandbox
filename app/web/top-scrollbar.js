/* Top scrollbar: a thin horizontal scrollbar right above a wide table's headers, and on the pinned
 * header while scrolling (planner-polish.js), so the table scrolls sideways without going to its end.
 * Each bar mirrors its table's sideways scroll both ways. Styles in ui-enhancements.css. */
function needsTopScrollbar(scrollWidth,clientWidth){return scrollWidth>clientWidth+1;}
function topScrollbar(scroller){
    const bar=document.createElement('div');bar.className='sp-top-hscroll';bar.setAttribute('aria-hidden','true');bar.hidden=true;
    bar.append(document.createElement('div'));
    bar._scroller=scroller;
    // Each side copies the other only when they differ, so the two never loop.
    bar.addEventListener('scroll',()=>{if(scroller.scrollLeft!==bar.scrollLeft)scroller.scrollLeft=bar.scrollLeft;},{passive:true});
    scroller.addEventListener('scroll',()=>{if(bar.scrollLeft!==scroller.scrollLeft)bar.scrollLeft=scroller.scrollLeft;},{passive:true});
    return bar;
}
// Measure, then write only what changed: an unchanged bar costs no layout work (7 November 2026).
function measureTopScrollbar(bar){const s=bar._scroller;return {scrollWidth:s.scrollWidth,clientWidth:s.clientWidth,scrollLeft:s.scrollLeft};}
function applyTopScrollbar(bar,m){
    const need=needsTopScrollbar(m.scrollWidth,m.clientWidth);
    if(bar.hidden!==!need)bar.hidden=!need;
    if(!need)return;
    const outer=m.clientWidth+'px',inner=m.scrollWidth+'px';
    if(bar.style.width!==outer)bar.style.width=outer;
    if(bar.firstChild.style.width!==inner)bar.firstChild.style.width=inner;
    if(bar.scrollLeft!==m.scrollLeft)bar.scrollLeft=m.scrollLeft;
}
function refreshTopScrollbar(bar){applyTopScrollbar(bar,measureTopScrollbar(bar));}
// Several bars: read them all before writing any.
function refreshTopScrollbars(list){const live=[...list].filter(b=>b.isConnected),sizes=live.map(measureTopScrollbar);live.forEach((b,i)=>applyTopScrollbar(b,sizes[i]));}
(() => {
    if(typeof document.createElement!=='function')return;   // unit tests load only the functions above
    const bars=new Set();
    const resized=new ResizeObserver(()=>refreshTopScrollbars(bars));
    // One bar just before every table's scroll box in the page; the page redraws often, so check after each change.
    function ensure(){
        document.querySelectorAll('#content .table-scroll').forEach(scroller=>{
            const table=scroller.querySelector('table');
            if(!table)return;
            const before=scroller.previousElementSibling;
            if(before?.classList.contains('sp-top-hscroll')&&before._scroller===scroller)return;
            const bar=topScrollbar(scroller);scroller.before(bar);bars.add(bar);
            resized.observe(scroller);resized.observe(table);
        });
        bars.forEach(b=>{if(!b.isConnected)bars.delete(b);});
        refreshTopScrollbars(bars);
    }
    let frame=0;
    // A timer, not an animation frame: it also runs while the page is in a background tab.
    const schedule=()=>{if(!frame)frame=setTimeout(()=>{frame=0;ensure();},0);};
    // planner-polish.js calls this right after each render, so the bar is in place before the page is painted
    // instead of arriving a moment later and pushing the table down.
    window.ensureTopScrollbars=ensure;
    const start=()=>{ensure();new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});window.addEventListener('resize',schedule);};
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();
})();
