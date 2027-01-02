import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

const firebaseConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);

const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp({ projectId: firebaseConfig.projectId });

const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const HOUSEHOLD_KEY_RE = /^[a-z0-9]{12,32}$/;
const VALID_WEEK_STARTS = new Set(['fri', 'sat', 'mon']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon'
};

const ALLOWED_STATIC = new Set([
  '/index.html',
  '/manifest.webmanifest',
  '/sw.js',
  '/icons/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png'
]);

// Active SSE subscribers per household room backed by a single live Firestore onSnapshot listener
// Map<householdKey, { clients: Set<http.ServerResponse>, unsub: () => void, lastPayload: string | null }>
const liveRooms = new Map();

function formatDocPayload(exists, data) {
  if (!exists || !data) {
    return JSON.stringify({ exists: false });
  }
  return JSON.stringify({
    exists: true,
    data: {
      weekStart: data.weekStart || 'fri',
      profileJson: data.profileJson || '{}',
      weekJson: data.weekJson || '[]',
      favoritesJson: data.favoritesJson || '[]',
      checkedShoppingJson: data.checkedShoppingJson || '{}',
      customRecipesJson: data.customRecipesJson || '[]',
      updatedByClient: data.updatedByClient || '',
      updatedAtMs: data.updatedAt && typeof data.updatedAt.toMillis === 'function'
        ? data.updatedAt.toMillis()
        : Date.now()
    }
  });
}

function subscribeClientToRoom(key, res) {
  let room = liveRooms.get(key);
  if (!room) {
    const clients = new Set();
    const docRef = db.collection('households').doc(key);
    const entry = { clients, unsub: () => {}, lastPayload: null };
    entry.unsub = docRef.onSnapshot(
      (snap) => {
        const payload = formatDocPayload(snap.exists, snap.exists ? snap.data() : null);
        entry.lastPayload = payload;
        for (const client of entry.clients) {
          try {
            client.write(`event: sync\ndata: ${payload}\n\n`);
          } catch {}
        }
      },
      (err) => {
        console.error(`Firestore snapshot error for room ${key}:`, err?.message || err);
        for (const client of entry.clients) {
          try {
            client.write(`event: sync_error\ndata: ${JSON.stringify({ message: 'Live stream interrupted' })}\n\n`);
          } catch {}
        }
      }
    );
    liveRooms.set(key, entry);
    room = entry;
  }

  room.clients.add(res);
  if (room.lastPayload) {
    res.write(`event: sync\ndata: ${room.lastPayload}\n\n`);
  }

  return () => {
    const current = liveRooms.get(key);
    if (!current) return;
    current.clients.delete(res);
    if (current.clients.size === 0) {
      try { current.unsub(); } catch {}
      liveRooms.delete(key);
    }
  };
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function validateHouseholdPayload(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid payload' };
  const weekStart = VALID_WEEK_STARTS.has(body.weekStart) ? body.weekStart : 'fri';
  const profileJson = typeof body.profileJson === 'string' ? body.profileJson : null;
  const weekJson = typeof body.weekJson === 'string' ? body.weekJson : null;
  const favoritesJson = typeof body.favoritesJson === 'string' ? body.favoritesJson : null;
  const checkedShoppingJson = typeof body.checkedShoppingJson === 'string' ? body.checkedShoppingJson : null;
  const customRecipesJson = typeof body.customRecipesJson === 'string' ? body.customRecipesJson : null;
  const updatedByClient = typeof body.updatedByClient === 'string' ? body.updatedByClient.slice(0, 64) : '';

  if (
    profileJson === null || profileJson.length > 4000 ||
    weekJson === null || weekJson.length > 16000 ||
    favoritesJson === null || favoritesJson.length > 8000 ||
    checkedShoppingJson === null || checkedShoppingJson.length > 12000 ||
    customRecipesJson === null || customRecipesJson.length > 60000
  ) {
    return { ok: false, error: 'Payload field missing or exceeds size limit' };
  }

  return {
    ok: true,
    docData: {
      weekStart,
      profileJson,
      weekJson,
      favoritesJson,
      checkedShoppingJson,
      customRecipesJson,
      updatedByClient,
      updatedAt: FieldValue.serverTimestamp()
    }
  };
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  if (pathname === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }

  // ---- One-tap recovery for any plan saved earlier in /mealPlans ----
  if (pathname === '/api/recover-legacy' && req.method === 'GET') {
    try {
      const snap = await db.collection('mealPlans').limit(10).get();
      let best = null;
      let bestMeals = 0;
      let bestUpdated = 0;
      snap.forEach(docSnap => {
        const d = docSnap.data();
        if (!d || !d.weekJson) return;
        try {
          const wk = JSON.parse(d.weekJson);
          if (!Array.isArray(wk)) return;
          const cnt = wk.reduce((s, day) => s + (day?.pickedMain ? 1 : 0) + (day?.pickedQuick ? 1 : 0), 0);
          const upd = d.updatedAt && typeof d.updatedAt.toMillis === 'function' ? d.updatedAt.toMillis() : 0;
          if (cnt > 0 && (cnt > bestMeals || (cnt === bestMeals && upd > bestUpdated))) {
            bestMeals = cnt;
            bestUpdated = upd;
            best = {
              weekStart: d.weekStart || 'fri',
              profileJson: d.profileJson || '{}',
              weekJson: d.weekJson || '[]',
              favoritesJson: d.favoritesJson || (Array.isArray(d.favorites) ? JSON.stringify(d.favorites) : '[]'),
              checkedShoppingJson: d.checkedShoppingJson || '{}',
              customRecipesJson: d.customRecipesJson || '[]'
            };
          }
        } catch {}
      });
      if (best) {
        sendJson(res, 200, { found: true, mealCount: bestMeals, data: best });
      } else {
        sendJson(res, 200, { found: false });
      }
    } catch (err) {
      console.error('Legacy recovery lookup failed:', err?.message || err);
      sendJson(res, 200, { found: false });
    }
    return;
  }

  // ---- Real-Time Household Sync API (Firestore Admin SDK + SSE) ----
  const streamMatch = pathname.match(/^\/api\/household\/([a-z0-9]+)\/stream$/);
  if (streamMatch && req.method === 'GET') {
    const key = streamMatch[1];
    if (!HOUSEHOLD_KEY_RE.test(key)) {
      sendJson(res, 400, { error: 'Invalid household key' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');

    const cleanup = subscribeClientToRoom(key, res);
    const heartbeat = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch {}
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      cleanup();
    });
    return;
  }

  const roomMatch = pathname.match(/^\/api\/household\/([a-z0-9]+)$/);
  if (roomMatch) {
    const key = roomMatch[1];
    if (!HOUSEHOLD_KEY_RE.test(key)) {
      sendJson(res, 400, { error: 'Invalid household key' });
      return;
    }

    if (req.method === 'GET') {
      try {
        const snap = await db.collection('households').doc(key).get();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(formatDocPayload(snap.exists, snap.exists ? snap.data() : null));
      } catch (err) {
        console.error('GET household failed:', err?.message || err);
        sendJson(res, 500, { error: 'Failed to load live plan' });
      }
      return;
    }

    if (req.method === 'PUT') {
      try {
        const body = await readJsonBody(req);
        const check = validateHouseholdPayload(body);
        if (!check.ok) {
          sendJson(res, 400, { error: check.error });
          return;
        }
        const docRef = db.collection('households').doc(key);
        const snap = await docRef.get();
        const writeObj = snap.exists
          ? check.docData
          : { ...check.docData, createdAt: FieldValue.serverTimestamp() };
        await docRef.set(writeObj, { merge: true });
        sendJson(res, 200, { ok: true });
      } catch (err) {
        if (err?.message === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
        if (err?.message === 'INVALID_JSON') {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        console.error('PUT household failed:', err?.message || err);
        sendJson(res, 500, { error: 'Failed to save live plan' });
      }
      return;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  // ---- Static PWA Files ----
  if (!ALLOWED_STATIC.has(pathname)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const filePath = path.join(__dirname, pathname.slice(1));
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath);
  const contentType = MIME[ext] || 'application/octet-stream';
  const cacheControl = (pathname === '/index.html' || pathname === '/sw.js')
    ? 'no-cache, must-revalidate'
    : 'public, max-age=86400';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff'
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`Whisk & Whimsy listening on http://localhost:${PORT}`);
});
