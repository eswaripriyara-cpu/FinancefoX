import { getStore } from '@netlify/blobs';

const enc = new TextEncoder();
const TAGS = ['In the headlines', 'Behind the scenes', 'What\u2019sUp'];
const TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const J = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const s = (v, n) => String(v ?? '').trim().slice(0, n);
const okId = (v) => /^[0-9a-f]{32}$/.test(v || '');
const newId = () => crypto.randomUUID().replace(/-/g, '');

const data = () => getStore({ name: 'data', consistency: 'strong' });
const images = () => getStore({ name: 'images', consistency: 'strong' });
const load = async (key) => (await data().get(key, { type: 'json' })) || [];
const save = (key, list) => data().setJSON(key, list);

async function sign(msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(process.env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function isHost(req) {
  const m = /(?:^|; )ff_session=([^;]+)/.exec(req.headers.get('cookie') || '');
  if (!m) return false;
  const [ts, sig] = m[1].split('.');
  if (!ts || !sig || !(Date.now() - Number(ts) < 7 * 864e5)) return false;
  return same(sig, await sign('host.' + ts));
}

export default async (req) => {
  if (!process.env.ADMIN_PASSWORD || !process.env.SESSION_SECRET) return J({ error: 'Server is not configured.' }, 500);
  const url = new URL(req.url);
  const [a, b] = url.pathname.replace(/^\/api\/?/, '').split('/');
  const method = req.method;

  if (a === 'img' && method === 'GET') {
    if (!okId(b)) return new Response('Not found', { status: 404 });
    const o = await images().getWithMetadata(b, { type: 'arrayBuffer' });
    if (!o) return new Response('Not found', { status: 404 });
    return new Response(o.data, { headers: {
      'content-type': o.metadata?.type || 'application/octet-stream',
      'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
  }
  if (a === 'feed' && method === 'GET') {
    const list = await load('feed');
    return J(list.sort((x, y) => y.createdAt - x.createdAt));
  }
  if (a === 'publishers' && method === 'GET') {
    const list = await load('publishers');
    return J(list.sort((x, y) => x.createdAt - y.createdAt));
  }
  if (a === 'me') return J({ host: await isHost(req) });

  if (a === 'login' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const good = same(await sign('pw.' + String(body.password ?? '')), await sign('pw.' + process.env.ADMIN_PASSWORD));
    if (!good) { await new Promise((r) => setTimeout(r, 700)); return J({ error: 'Wrong password.' }, 401); }
    const ts = String(Date.now());
    const cookie = `ff_session=${ts}.${await sign('host.' + ts)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800`;
    return J({ ok: true }, 200, { 'set-cookie': cookie });
  }
  if (a === 'logout' && method === 'POST')
    return J({ ok: true }, 200, { 'set-cookie': 'ff_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });

  // everything below needs the host
  if (!(await isHost(req))) return J({ error: 'Please log in as the host.' }, 401);

  if (a === 'upload' && method === 'POST') {
    const type = (req.headers.get('content-type') || '').split(';')[0];
    if (!TYPES.includes(type)) return J({ error: 'Use a PNG, JPG, WebP or GIF image.' }, 400);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 4 * 1024 * 1024) return J({ error: 'Image must be under 4 MB.' }, 400);
    const id = newId();
    await images().set(id, buf, { metadata: { type } });
    return J({ id });
  }
  if (a === 'feed' && method === 'POST') {
    const d = await req.json().catch(() => ({}));
    const imageId = okId(d.imageId) ? d.imageId : null;
    const list = await load('feed');
    if (d.kind === 'post') {
      if (!s(d.headline, 160) || !s(d.take, 200) || !s(d.content, 20000) || !TAGS.includes(d.tag)) return J({ error: 'Fill in all story fields.' }, 400);
      list.push({ id: newId(), kind: 'post', tag: d.tag, headline: s(d.headline, 160), take: s(d.take, 200), content: s(d.content, 20000), imageId, createdAt: Date.now() });
    } else if (d.kind === 'image' && imageId) {
      list.push({ id: newId(), kind: 'image', imageId, caption: s(d.caption, 200), createdAt: Date.now() });
    } else return J({ error: 'Invalid item.' }, 400);
    await save('feed', list);
    return J({ ok: true });
  }
  if (a === 'publishers' && method === 'POST') {
    const d = await req.json().catch(() => ({}));
    if (!s(d.name, 80)) return J({ error: 'Name is required.' }, 400);
    const list = await load('publishers');
    list.push({ id: newId(), name: s(d.name, 80), role: s(d.role, 80), bio: s(d.bio, 1000), photoId: okId(d.photoId) ? d.photoId : null, createdAt: Date.now() });
    await save('publishers', list);
    return J({ ok: true });
  }
  if ((a === 'feed' || a === 'publishers') && method === 'DELETE' && okId(b)) {
    const list = await load(a);
    const item = list.find((x) => x.id === b);
    await save(a, list.filter((x) => x.id !== b));
    const img = item && (item.imageId || item.photoId);
    if (img) await images().delete(img);
    return J({ ok: true });
  }
  return J({ error: 'Not found.' }, 404);
};

export const config = { path: '/api/*' };
