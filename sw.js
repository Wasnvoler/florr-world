/* Install only the actual matching document. Keep older game caches on any failure. */
const digest='79a0d121e820129c283cb2d7682a8700af39b49368ef4f4170bc9fbaaf9aef56';
const home=new URL('./',self.location);
const prefix='fw107-p2p-'+encodeURIComponent(home.pathname)+'-';
const cacheName=prefix+digest.slice(0,20);
const page=new URL('index.html',home);
self.addEventListener('install',event=>event.waitUntil((async()=>{
 const r=await fetch(page.href,{cache:'no-store',credentials:'omit'});
 if(!r.ok||!r.headers.get('content-type')?.includes('text/html'))throw Error('Missing HTML');
 const bytes=await r.arrayBuffer();
 const expected=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
 if(expected!==digest)throw Error('Game and offline worker versions differ');
 const c=await caches.open(cacheName);
 await c.put(home.href,new Response(bytes,{headers:{'Content-Type':'text/html;charset=utf-8','Referrer-Policy':'no-referrer'}}));
 await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 const c=await caches.open(cacheName);
 if(!await c.match(home.href))return;
 for(const n of await caches.keys())if(n!==cacheName&&(n.startsWith(prefix)||(home.pathname==='/'&&/^fw107-[a-f0-9]{16}$/.test(n))))await caches.delete(n);
 await self.clients.claim()
})()));
self.addEventListener('fetch',event=>{
 const req=event.request,u=new URL(req.url);
 if(req.method!=='GET'||u.origin!==home.origin||![home.pathname,page.pathname].includes(u.pathname))return;
 event.respondWith(caches.open(cacheName).then(c=>c.match(home.href)).then(v=>v||fetch(req)));
});
