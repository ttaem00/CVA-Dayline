// Loaded once by the calendar, period and timeline entry points.
(function installDaylineFeedback(doc) {
 if (!doc?.querySelector || !doc.defaultView?.matchMedia || !doc.addEventListener) return;
 const win=doc.defaultView;
 const device=win.matchMedia('(prefers-reduced-motion: reduce)');
 const one=(sel,root=doc)=>root.querySelector(sel);
 const many=(sel,root=doc)=>[...root.querySelectorAll(sel)];
 const timeline=one('#mt-viewport');
 const overview=one('#overview-track');
 const area=()=>overview?'period':one('.calendar-stage.is-searching')?'search':'calendar';
 const mode=()=>doc.documentElement.dataset.motion || (device.matches?'reduce':'full');
 const ease='cubic-bezier(.22,.78,.3,1)';
 const live=new Set();
 function move(node,frames,duration=350,options={}){
   if(!node?.animate || mode()==='off')return;
   const a=node.animate(frames,{duration,easing:ease,...options});
   live.add(a);
   a.onfinish=a.oncancel=()=>live.delete(a);
   return a;
 }
 let echo, peers=[], hovered=null, timer, tap;
 function clearEcho(){
   if(!echo)return;
   for(const a of echo.getAnimations?.({subtree:true}) || [])a.cancel();
   echo.remove();
   echo=null;
 }
 function unmark(){
   for(const node of peers)node.classList.remove('dl-echo-peer');
   peers=[];hovered=null;
 }
 function reset(){
   tap=null;unmark();clearEcho();
   for(const a of live)a.cancel();
   win.clearTimeout(timer);
   live.clear();
 }
 function mark(node){
   if(node){node.classList.add('dl-echo-peer');peers.push(node)}
 }
 function light(node){
   if(!node)return;
   const tint='rgba(251,180,53,.32)';
   move(node,[{backgroundColor:tint,offset:0},{backgroundColor:tint,offset:.18},{}],510);
 }
 const star='<path class="core" d="M0 -12 Q1.7 -2.2 11 0 Q1.7 1.8 0 12 Q-1.7 1.8 -11 0 Q-1.7 -2.2 0 -12Z"/>';
 const designs={
  calendar:'<g class="main">'+star+'</g><g class="extra"><g transform="scale(.52)">'+star+'</g></g><g class="extra"><g transform="scale(.39)">'+star+'</g></g>',
  search:'<g class="main"><path d="M3 3l8 8" class="ink handle"/><circle cx="-3" cy="-3" r="8" class="dot"/><path class="ink" d="M-7 -3q0 -4 4 -4"/></g><circle class="extra mint" r="2.6"/><g class="extra"><g transform="scale(.39)">'+star+'</g></g>',
  period:'<g class="main"><rect x="-15" y="-8" rx="4" width="30" height="16" fill="var(--spot)"/><path class="ink" d="M-10 -8h-3q-3 0 -3 4v8q0 4 3 4h3M10 -8h3q3 0 3 4v8q0 4 -3 4h-3"/><path class="bar ink" d="M-6 4V0"/><path class="bar ink" d="M0 4V-5"/><path class="bar ink" d="M6 4V-2"/></g>',
 };
 function glint(x,y){
   if(mode()==='off')return;
   clearEcho();
   const type=area(),full=mode()==='full';
   const svg=doc.createElementNS('http://www.w3.org/2000/svg','svg');
   svg.classList.add('dl-echo');
   svg.setAttribute('viewBox','-43 -36 86 72');
   svg.setAttribute('aria-hidden','true');
   svg.setAttribute('focusable','false');
   svg.style.left=x+'px';svg.style.top=y+'px';
   svg.innerHTML='<circle class="pulse" r="20"/>'+designs[type];
   doc.body.append(svg);echo=svg;
   const life=full?675:350;
   const out=move(svg,[{opacity:1,offset:0},{opacity:1,offset:.44},{opacity:0,offset:1}],life,{easing:'linear'});
   if(!out){clearEcho();return}
   out.addEventListener('finish',()=>{if(echo===svg)clearEcho()},{once:true});
   if(!full){
     one('.pulse',svg).setAttribute('opacity','.36');
     many('.extra',svg).forEach(el=>el.remove());
     return;
   }
   move(one('.pulse',svg),[{transform:'scale(.23)',opacity:.85},{transform:'scale(1.29)',opacity:0}],440,{fill:'forwards'});
   move(one('.main',svg),[
    {transform:'scale(.25) rotate(-18deg)',opacity:.45},
    {transform:'scale(1.08) rotate(4deg)',opacity:1,offset:.44},
    {transform:'scale(1)',opacity:1}],330);
   many('.extra',svg).forEach((el,i)=>{
     const x=i?19:-19,y=i?-14:12;
     move(el,[{transform:'scale(.1)',opacity:0},{transform:'translate('+x+'px,'+y+'px) scale(1)',opacity:1,offset:.6},
      {transform:'translate('+x*1.42+'px,'+y*1.42+'px) scale(.28)',opacity:0}],540,{delay:38+i*48,fill:'both'});
   });
   many('.bar',svg).forEach((el,i)=>move(el,[{transform:'scaleY(.1)'},{transform:'scaleY(1.18)'},{transform:'none'}],280,{delay:80+50*i,fill:'backwards'}));
 }
 function nearestTick(x){
   let best,dist=68;
   for(const tick of many('.mt-ruler-tick:not([hidden])')){
      const rect=tick.getBoundingClientRect();
      if(!rect.width)continue;
      const gap=Math.abs(rect.left+rect.width/2-x);
      if(gap<dist){dist=gap;best=tick}
   }
   return best;
 }
 const controls='button,a,input,textarea,select,option,label,summary,video,audio,dialog,[contenteditable],[role=button],[role=slider],[role=tab],[role=option],[role=link],[data-hud-panel],.mt-card,.mt-ov-node,.mt-minimap-hud,.calendar-day,.archive-result-media,.map-thumbnail,.overview-track,.hit-timeline-track,header nav';
 doc.addEventListener('pointerdown',e=>{
   tap=e.isPrimary && e.button===0 && mode()!=='off' && !e.target.closest(controls)
     ?{x:e.clientX,y:e.clientY,t:e.timeStamp,id:e.pointerId}:null;
 },{capture:true,passive:true});
 const drop=()=>{tap=null};
 doc.addEventListener('pointercancel',drop,true);
 doc.addEventListener('scroll',drop,{capture:true,passive:true});
 doc.addEventListener('wheel',drop,{capture:true,passive:true});
 doc.addEventListener('pointermove',e=>{
   if(tap && tap.id===e.pointerId && Math.hypot(e.clientX-tap.x,e.clientY-tap.y)>=6)drop();
 },{passive:true,capture:true});
 doc.addEventListener('click',e=>{
   const hit=tap;drop();
   if(!hit || !e.detail || e.defaultPrevented || e.button!==0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey ||
      e.timeStamp-hit.t>550 || Math.hypot(e.clientX-hit.x,e.clientY-hit.y)>=7 || e.target.closest(controls) ||
      !doc.getSelection()?.isCollapsed || doc.querySelector('dialog[open]'))return;
   if(timeline){
     if(e.target.closest('#mt-viewport'))light(nearestTick(e.clientX));
   }else glint(e.clientX,e.clientY);
 });
 // Related controls track the same data. Highlighting never changes the selection.
 function linkPeers(target){
   if(mode()==='off')return;
   const node=target?.closest?.('.calendar-day[data-date],.wday[data-day],.archive-result[data-result-date],.day-lens-day,.mt-card[data-mt-station]');
   if(node===hovered)return;
   unmark();hovered=node;
   if(!node)return;
   if(node.matches('.calendar-day,.wday')){
     const date=node.dataset.date||node.dataset.day;
     const wd=new Date(date+'T00:00:00Z').getUTCDay();
     mark(many('#calendar .skin-grid .weekday')[wd]);
     mark(one('.mobile-date[data-date="'+date+'"]'));
     mark(one('#week-grid [data-day="'+date+'"]'));
   }else if(node.matches('.mt-card')){
     const id=win.CSS.escape(node.dataset.mtStation);
     for(const edge of many('#mt-connections [data-from="'+id+'"],#mt-connections [data-to="'+id+'"]'))mark(edge);
     const r=node.getBoundingClientRect();
     mark(nearestTick(r.left));
   }else{
     const date=node.dataset.resultDate || node.getAttribute('aria-label')?.slice(0,10);
     if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return;
     mark(one('.hit-timeline-marker[data-date="'+date+'"]'));
     mark(one('.day-lens-day[aria-label^="'+date+'"]'));
     if(node.matches('.day-lens-day')){
       for(const result of many('.archive-result[data-result-date="'+date+'"]'))mark(result);
     }else mark(node);
   }
 }
 doc.addEventListener('pointerover',e=>{if(e.pointerType!=='touch'&&!e.buttons)linkPeers(e.target)},true);
 doc.addEventListener('pointerout',e=>{if(e.pointerType!=='touch' && !e.relatedTarget)unmark()},true);
 doc.addEventListener('focusin',e=>{
   linkPeers(e.target);
   if(e.target.id==='archive-query')look();
 });
 doc.addEventListener('focusout',unmark,true);
 function look(){
   const lens=one('.archive-main-search .archive-search-glyph');
   if(mode()==='full')move(lens,[{rotate:'0deg'},{rotate:'-18deg',scale:'1.12'},{rotate:'6deg'},{rotate:'0deg'}],390);
   else light(one('.archive-search-input'));
 }
 function watchText(selector,action){
   const el=one(selector);
   if(!el || !win.MutationObserver)return;
   let before=el.textContent;
   new win.MutationObserver(()=>{
     const after=el.textContent;
     if(before && before!==after && mode()!=='off')action(el);
     before=after;
   }).observe(el,{childList:true,subtree:true,characterData:true});
 }
 function turnMonth(title){
   if(mode()==='full')move(title,[{translate:'0 -5px',opacity:.36},{translate:'0 0',opacity:1}],250);
   else light(title);
 }
 watchText('#month-title',turnMonth);
 function confirmPeriod(){
   light(one('#date-button'));
   if(mode()!=='full')return;
   for(const tip of many('#overview-track .overview-tip:not([hidden])')){
     move(tip,[{translate:'0 0'},{translate:'0 -4px',offset:.4},{translate:'0 0'}],340);
   }
   move(one('#overview-results svg'),[{translate:'0 0'},{translate:'4px 0'},{translate:'0 0'}],390);
 }
 watchText('#range-readout',()=>{
   win.clearTimeout(timer);
   timer=win.setTimeout(confirmPeriod,110);
 });
 if(overview){
   let barIndex=-1,group=[];
   function clearBars(){for(const bar of group)bar.classList.remove('dl-echo-peer');group=[];barIndex=-1}
   overview.addEventListener('pointermove',e=>{
     if(e.pointerType==='touch'||mode()==='off'||e.buttons){clearBars();return}
     const rect=overview.getBoundingClientRect();
     const len=one('#overview-bars').childElementCount;
     if(!len || !rect.width)return;
     const i=Math.min(len-1,Math.max(0,Math.floor(len*(e.clientX-rect.left)/rect.width)));
     if(i===barIndex)return;
     clearBars();barIndex=i;
     group=many('.overview-bars i:nth-child('+(i+1)+')',overview);
     group.forEach(bar=>bar.classList.add('dl-echo-peer'));
   },{passive:true});
   overview.addEventListener('pointerleave',clearBars);
   overview.addEventListener('pointerdown',clearBars,{passive:true});
 }
 function zoomSettle(){
   const value=one('#mt-zoom-value');
   if(mode()==='full')move(value?.parentElement,[{scale:'1'},{scale:'1.12',offset:.25},{scale:'1'}],300);
   else light(value?.parentElement);
 }
 watchText('#mt-zoom-value',()=>{
   win.clearTimeout(timer);
   timer=win.setTimeout(zoomSettle,100);
 });
 device.addEventListener?.('change',reset);
 win.addEventListener('pagehide',reset);
})(globalThis.document);
