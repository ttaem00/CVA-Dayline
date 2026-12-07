const CALENDAR='./';
const LIVE='https://chzzk.naver.com/';
function notificationTarget(value){
  try{
    const target=new URL(typeof value==='string'?value:CALENDAR,self.location.origin);
    return target.href===LIVE || (target.origin===self.location.origin && target.pathname.startsWith(CALENDAR)) ? target : null;
  }catch{return null;}
}
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { return; }
  const url=(notificationTarget(data.url)||notificationTarget(CALENDAR)).href;
  event.waitUntil(self.registration.showNotification(data.title || "방송 일정", {
    body: data.body || "일정을 확인해 보세요.",
    icon: "./assets/cva-logo.svg",
    badge: "./assets/cva-logo.svg",
    tag: data.tag || "ttaem-schedule",
    data: { url }
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target=notificationTarget(event.notification.data?.url);
  if(!target)return;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
    const existing = clients.find((client) => target.href===LIVE ? client.url===LIVE : client.url.startsWith(target.origin + CALENDAR));
    return existing ? existing.focus() : self.clients.openWindow(target.href);
  }));
});
