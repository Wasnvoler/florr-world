'use strict';
// One process = one public world. Use one replica. The only game input on disk
// is the matching, trusted index.html produced by the Florrio World build.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { randomBytes, randomUUID, webcrypto } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { WebSocket, WebSocketServer } = require('ws');

const indexFile = path.join(__dirname, 'index.html');
const swFile = path.join(__dirname, 'sw.js');
const port = Number(process.env.PORT || 8080);
const capacity = Number(process.env.MAX_PLAYERS || 12);
const origins = new Set(['https://florr.q2.pw', ...(process.env.ORIGINS || '').split(',')
  .map(x => x.trim().replace(/\/$/, '')).filter(Boolean)]);
const local = h => ['localhost', '127.0.0.1', '[::1]'].includes(h);
const clients = new Map();
const bootId = randomUUID();
let engine, store, server, stopping = false;
const validKey = key => /^[a-f0-9]{32}$/.test(key);
const newKey = () => randomBytes(16).toString('hex');

function atomic(file, bytes) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag:'wx', mode:0o600, flush:true });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force:true }); }
}

async function storage() {
  if (process.env.DATABASE_URL) {
    // Direct PostgreSQL or a pooler. No credentials are logged or put in the site.
    const url = new URL(process.env.DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Invalid database URL');
    if (!local(url.hostname)) {
      url.searchParams.set('sslmode', 'verify-full');
      for (const k of ['ssl', 'sslcert', 'sslkey', 'sslrootcert']) url.searchParams.delete(k);
    }
    const { Pool } = require('pg');
    const db = new Pool({ connectionString:url.href, max:1, connectionTimeoutMillis:12000,
      query_timeout:15000, idleTimeoutMillis:30000 });
    db.on('error', () => console.warn('Idle database connection lost.'));
    await db.query(`CREATE TABLE IF NOT EXISTS florr_world_107 (
      id integer PRIMARY KEY, world_key text NOT NULL, snapshot bytea, version bigint NOT NULL)`);
    await db.query('INSERT INTO florr_world_107 VALUES (1, $1, NULL, 0) ON CONFLICT DO NOTHING', [newKey()]);
    const { rows:[row] } = await db.query('SELECT * FROM florr_world_107 WHERE id=1');
    return { key:row.world_key, bytes:row.snapshot, persistent:true, close:() => db.end(),
      async save(bytes) {
        // Reject a stale writer, including an accidentally started second replica.
        const r = await db.query(`UPDATE florr_world_107 SET snapshot=$1,version=version+1
          WHERE id=1 AND version=$2 AND world_key=$3 RETURNING version`, [bytes,row.version,row.world_key]);
        if (!r.rowCount) throw Error('Database conflict');
        row.version = r.rows[0].version;
      } };
  }
  if (process.env.DATA_DIR) {
    const dir = path.resolve(process.env.DATA_DIR);
    fs.mkdirSync(dir, {recursive:true, mode:0o700});
    // SQLite holds an OS file lock until exit, including unexpected termination.
    const { DatabaseSync } = require('node:sqlite');
    const lock = new DatabaseSync(path.join(dir, 'world.lock'));
    lock.exec('BEGIN EXCLUSIVE');
    const keyFile = path.join(dir, 'world.key');
    const snapFile = path.join(dir, 'guests.sqlite');
    const bytes = fs.existsSync(snapFile) ? fs.readFileSync(snapFile) : null;
    if (!bytes && !fs.existsSync(keyFile)) atomic(keyFile, newKey());
    const key = fs.readFileSync(keyFile, 'utf8').trim();
    return { key, bytes, persistent:true, save:bytes => atomic(snapFile, bytes), close:() => lock.close() };
  }
  console.warn('Temporary world. Set DATABASE_URL or a durable DATA_DIR to retain progress after restart.');
  return { key:newKey(), bytes:null, persistent:false, save:()=>{}, close:()=>{} };
}

async function world() {
  const pack = JSON.parse(fs.readFileSync(indexFile,'utf8').split('<script>window.FWPACK=')[1].split(';</script>')[0]);
  const expand = k => new Uint8Array(gunzipSync(Buffer.from(pack[k], 'base64')));
  // This is an adapter for the *trusted local* browser worker, not a sandbox
  // for third-party scripts. No requests or user strings are evaluated.
  const wasm = expand('wasm');
  const worker = {
    WebAssembly, URL, crypto:webcrypto, performance, TextEncoder, TextDecoder, DataView,
    BigInt64Array, BigUint64Array, Int32Array, Uint32Array, Float64Array, Int8Array,
    Uint8Array, Uint16Array, Int16Array, Float32Array, ArrayBuffer, WorkerGlobalScope:class {},
    location:{ href:'blob:null/game' }, onmessage:null, postMessage:fromEngine,
    setTimeout, clearTimeout, console:{log(){},warn(){},error(){}},
    async fetch(url) {
      if (url !== 'embedded:engine.wasm') throw Error('External resource blocked');
      return new Response(wasm, {headers:{'Content-Type':'application/wasm'}});
    }
  };
  worker.self = worker;
  const context = vm.createContext(worker, {codeGeneration:{strings:false, wasm:true}});
  vm.runInContext(pack.worker, context, {filename:'embedded-host.js'});
  const api = vm.runInContext(`({
    async boot(archive, files, bytes) {
      M = await WorldModule({locateFile:()=>'embedded:engine.wasm'});
      if (typeof M._fw_authenticated_open !== 'function' ||
          !dispatch.toString().includes('fw_authenticated_open')) throw Error('Incompatible worker');
      for(const [path,[s,n]] of Object.entries(files)) {
        M.FS.mkdirTree(path.slice(0,path.lastIndexOf('/')));
        M.FS.writeFile(path,archive.subarray(s,s+n));
      }
      if(bytes) M.FS.writeFile('guests.sqlite', bytes);
      dt = M._fw_init();
      if(!dt) throw Error('Game initialization failed');
      // No local owner, dummy account or privileged client on a dedicated host.
      slot='dedicated'; shared=running=true;
      return dt;
    },
    step(){ if(!M._fw_tick()) throw Error('Tick failed'); drain() },
    board(){ return JSON.parse(M.UTF8ToString(M._fw_players())) },
    snapshot(){ return M.FS.readFile('guests.sqlite') },
    shutdown(){ running=false; M._fw_stop?.() },
    send:dispatch, disconnect
  })`, context);
  // MEMFS can retain a writable view of a Node Buffer. Keep its live bytes
  // separate from the last committed snapshot used to skip redundant writes.
  api.interval = await api.boot(expand('world'), pack.files,
    store.bytes ? new Uint8Array(store.bytes) : null);
  return api;
}

// Keep only the newest waiting snapshot. SQL writes are ordered and the file
// adapter atomically replaces the last committed SQLite database.
let writing = null, queued = null, saved = null;
function checkpoint(bytes) {
  if (!store.persistent) return;
  const b = bytes || engine.snapshot();
  queued = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (!writing) writing = flush().catch(() => {
    console.error('Snapshot storage failed or conflicted. Stopping to protect saved data.');
    process.exit(1);
  }).finally(() => { writing = null; if (queued) checkpoint(queued); });
}
async function flush() {
  while (queued) {
    const b = queued; queued = null;
    if (saved?.equals(b)) continue;
    await store.save(b);
    saved = b;
  }
}
function send(c, msg) {
  if (c.ws.readyState !== WebSocket.OPEN) return;
  if (c.ws.bufferedAmount > 4*1024*1024) return c.ws.terminate();
  const out = {...msg};
  for (const key of ['buf','proof','challenge']) {
    const a = msg[key];
    if (a instanceof Uint8Array) out[key] = Buffer.from(a.buffer,a.byteOffset,a.byteLength).toString('base64');
  }
  c.ws.send(JSON.stringify(out));
}
function fromEngine(d) {
  if (d.op === 'save') { checkpoint(d.bytes); return; }
  const c = clients.get(d.peer);
  if (!c || !d.msg) return;
  const msg = d.msg;
  if (msg.op === 'identity') {
    for (const other of clients.values()) {
      if (other !== c && other.claim === msg.token) {
        other.claim = other.token = '';
        other.ws.close(4001, 'Account in another session');
      }
    }
    c.claim = msg.token;
    // host.js publishes its SQLite image immediately after identity. Do not
    // acknowledge a new guest until the ordered write has really succeeded.
    queueMicrotask(async () => {
      while (writing) await writing;
      if (stopping || !clients.has(c.id) || c.claim !== msg.token) return;
      c.token = msg.token;
      clearTimeout(c.deadline);
      send(c, msg);
      wake();
    });
    return;
  }
  send(c, msg);
}
function online() {
  let n = 0;
  for (const c of clients.values()) if (c.token) n++;
  return n;
}
let timer, due = 0, boardDue = 0, saveDue = 0;
function wake() {
  if (timer || stopping) return;
  due = performance.now();
  saveDue = due + 8000;
  boardDue = due;
  timer = setTimeout(tick, 0);
}
function tick() {
  timer = null;
  if (stopping || !online()) return;
  try {
    engine.step();
    const now = performance.now();
    if (now >= boardDue) {
      const board = {op:'board', rows:engine.board()};
      for (const c of clients.values()) if (c.token) send(c, board);
      boardDue = now + 1500;
    }
    if (now >= saveDue) { checkpoint(); saveDue = now + 8000; }
    due += engine.interval;
    if (now-due > engine.interval*3) due = now;
    timer = setTimeout(tick, Math.max(0, due-performance.now()));
  } catch { console.error('Game simulation stopped unexpectedly.'); process.exit(1); }
}
function decode(s, max) {
  if (typeof s !== 'string' || s.length > Math.ceil(max/3)*4 || s.length%4 !== 0) throw Error();
  const b = Buffer.from(s, 'base64');
  if (!b.length || b.length > max || b.toString('base64') !== s) throw Error();
  return new Uint8Array(b.buffer,b.byteOffset,b.byteLength);
}
function receive(c, raw, binary) {
  if (stopping || c.ws.readyState !== WebSocket.OPEN) return;
  const t = performance.now();
  c.credit = Math.min(500,c.credit + (t-c.time)*0.2) - 1 - raw.length/2048;
  c.time = t;
  if (binary || c.credit < 0) return c.ws.close(1008, 'Rate or frame limit');
  const m = JSON.parse(raw.toString('utf8'));
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw Error();
  if (m.op === 'identity') {
    if (c.claim || ++c.attempts > 16) throw Error();
    if (m.token != null && (typeof m.token !== 'string' || (m.token && !/^[0-9a-f]{64}$/.test(m.token)))) throw Error();
    if (m.name != null && (typeof m.name !== 'string' || m.name.length > 64)) throw Error();
    if (m.proof != null) m.proof = decode(m.proof,64);
  } else {
    if (!c.token) throw Error();
    if (m.op === 'rpc') {
      if (m.method !== 'prefs' || !Number.isSafeInteger(m.q) || typeof m.body !== 'string' || m.body.length > 20000) throw Error();
    } else {
      if (!['open','close','data'].includes(m.op) || !Number.isSafeInteger(m.sid) || m.sid < 1) throw Error();
      if (m.op === 'data') m.buf = decode(m.buf,65536);
    }
  }
  engine.send(c.id, m);
}
function connect(ws) {
  const c = {id:randomUUID(), ws, token:'', alive:true, time:performance.now(), credit:500, attempts:0};
  clients.set(c.id,c);
  c.deadline = setTimeout(() => ws.close(1008,'Login timeout'),120000);
  ws.on('pong', () => { c.alive=true; });
  ws.on('error', () => ws.terminate());
  ws.on('message', (raw,binary) => {
    try { receive(c,raw,binary); } catch { ws.close(1008,'Invalid game message'); }
  });
  ws.on('close', () => {
    clearTimeout(c.deadline);
    if (!clients.delete(c.id)) return;
    engine.disconnect(c.id);
    if (c.token && !stopping) checkpoint();
  });
  send(c, {op:'hello',worldKey:store.key,bootId});
}
function allowed(req) {
  const origin = req.headers.origin;
  try {
    const u = new URL(origin);
    if (u.origin !== origin || !['http:','https:'].includes(u.protocol)) return false;
    return origins.has(origin) || (u.protocol === 'https:' && u.host === req.headers.host)
      || (local(u.hostname) && local(new URL('http://'+req.headers.host).hostname));
  } catch { return false; }
}
function httpRequest(req,res) {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control','no-cache');
  if (!['GET','HEAD'].includes(req.method)) return res.writeHead(405).end();
  const route = req.url.split('?')[0];
  if (route === '/health') {
    res.setHeader('Vary','Origin');
    res.setHeader('Cache-Control','no-store');
    if (allowed(req)) res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
    return res.writeHead(stopping ? 503 : 200,{'Content-Type':'application/json'}).end(JSON.stringify({
      ok:!stopping, online:online(), capacity, worldKey:store.key, persistent:store.persistent
    }));
  }
  if (!['/', '/index.html','/sw.js'].includes(route)) return res.writeHead(404).end();
  const sw = route === '/sw.js';
  const file = sw ? swFile : indexFile;
  fs.stat(file, (err, stat) => {
    if (err) return res.writeHead(404).end();
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Type', sw ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  clearTimeout(timer);
  for (const c of clients.values()) {
    clearTimeout(c.deadline);
    engine.disconnect(c.id);
    c.ws.close(1001,'Restarting');
  }
  clients.clear();
  engine.shutdown();
  checkpoint();
  while (writing) await writing;
  await store.close();
  process.exit(0);
}
async function main() {
  if (!Number.isInteger(capacity) || capacity<1 || capacity>64 ||
      !Number.isInteger(port) || port<1 || port>65535) throw Error('Invalid configuration');
  store = await storage();
  if (!validKey(store.key) || (store.bytes && store.bytes.subarray(0,16).toString()!=='SQLite format 3\0')) throw Error('Invalid snapshot');
  engine = await world();
  saved = store.bytes;
  store.bytes = null;
  server = http.createServer({headersTimeout:10000, requestTimeout:15000},httpRequest);
  const ws = new WebSocketServer({noServer:true, maxPayload:128*1024, perMessageDeflate:false});
  let budget=120, last=performance.now();
  server.on('upgrade', (req,socket,head) => {
    socket.on('error', () => socket.destroy());
    const t = performance.now();
    budget = Math.min(120, budget + (t-last)*0.005);
    last = t;
    if (req.url !== '/world' || !allowed(req)) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    if (stopping || clients.size>=capacity || budget<1) return socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    budget--;
    ws.handleUpgrade(req,socket,head,connect);
  });
  setInterval(() => {
    for (const c of clients.values()) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  },25000).unref();
  process.on('SIGTERM',shutdown);
  process.on('SIGINT',shutdown);
  server.listen(port,'0.0.0.0', () => console.log('Florrio World listening on port '+port+' (capacity '+capacity+').'));
}
main().catch(err => {
  console.error('Unable to start. Check the matching index.html, free port and storage settings.',err.code || err.name);
  process.exit(1);
});
