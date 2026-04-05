require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const app = express();
const PORT = 3000;
const DB_FILE = path.join(__dirname, 'db.json');

app.use(cors());
app.use(express.json());

const OAUTH_CLIENT = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  'https://qur-8.com/auth/callback'
);

// ── JSON "Database" ───────────────────────────────────────────────

function loadDB() {
  if (!fs.existsSync(DB_FILE)) return { curatorList: {}, curatedList: {}, watched: {}, tokens: {} };
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function saveDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function initCurator(db, user) {
  if (!db.curatorList[user]) db.curatorList[user] = { videos: [], subscribers: [] };
}

// ── Push video to all subscribers of a curator ────────────────────

function pushToSubscribers(db, curator, video) {
  const subscribers = db.curatorList[curator]?.subscribers || [];
  for (const sub of subscribers) {
    if (!db.curatedList[sub]) db.curatedList[sub] = [];
    const exists = db.curatedList[sub].find(v => v.video_id === video.video_id && v.curated_by === curator);
    if (!exists) {
      db.curatedList[sub].unshift({ ...video, curated_by: curator, pushed_at: Date.now() });
    }
  }
}

function removeFromSubscribers(db, curator, video_id) {
  const subscribers = db.curatorList[curator]?.subscribers || [];
  for (const sub of subscribers) {
    if (db.curatedList[sub]) {
      db.curatedList[sub] = db.curatedList[sub].filter(
        v => !(v.video_id === video_id && v.curated_by === curator)
      );
    }
  }
}

// ── Curator List endpoints ────────────────────────────────────────

// GET /curator?user=X — get a user's curator list (their Qurate playlist + subscribers)
app.get('/curator', (req, res) => {
  const { user } = req.query;
  if (!user) return res.status(400).json({ error: 'user required' });
  const db = loadDB();
  initCurator(db, user);
  res.json(db.curatorList[user]);
});

// POST /curator — add video to curator list  { user, video_id, title, channel }
app.post('/curator', (req, res) => {
  const { user, video_id, title, channel } = req.body;
  if (!user || !video_id) return res.status(400).json({ error: 'user and video_id required' });
  const db = loadDB();
  initCurator(db, user);

  const exists = db.curatorList[user].videos.find(v => v.video_id === video_id);
  if (!exists) {
    const video = { video_id, title: title || '', channel: channel || '', added_at: Date.now() };
    db.curatorList[user].videos.unshift(video);
    pushToSubscribers(db, user, video);
    saveDB(db);
  }
  res.json({ ok: true });
});

// DELETE /curator — remove video from curator list  { user, video_id }
app.delete('/curator', (req, res) => {
  const { user, video_id } = req.body;
  if (!user || !video_id) return res.status(400).json({ error: 'user and video_id required' });
  const db = loadDB();
  initCurator(db, user);
  db.curatorList[user].videos = db.curatorList[user].videos.filter(v => v.video_id !== video_id);
  removeFromSubscribers(db, user, video_id);
  saveDB(db);
  res.json({ ok: true });
});

// ── Subscribe endpoints ───────────────────────────────────────────

// POST /subscribe  { user, curator } — subscribe user to a curator
app.post('/subscribe', (req, res) => {
  const { user, curator } = req.body;
  if (!user || !curator) return res.status(400).json({ error: 'user and curator required' });
  const db = loadDB();
  initCurator(db, curator);

  if (!db.curatorList[curator].subscribers.includes(user)) {
    db.curatorList[curator].subscribers.push(user);

    // Push curator's existing videos to new subscriber's curatedList
    if (!db.curatedList[user]) db.curatedList[user] = [];
    for (const video of db.curatorList[curator].videos) {
      const exists = db.curatedList[user].find(v => v.video_id === video.video_id && v.curated_by === curator);
      if (!exists) {
        db.curatedList[user].push({ ...video, curated_by: curator, pushed_at: Date.now() });
      }
    }
    saveDB(db);
  }
  res.json({ ok: true });
});

// DELETE /subscribe  { user, curator } — unsubscribe
app.delete('/subscribe', (req, res) => {
  const { user, curator } = req.body;
  if (!user || !curator) return res.status(400).json({ error: 'user and curator required' });
  const db = loadDB();
  initCurator(db, curator);
  db.curatorList[curator].subscribers = db.curatorList[curator].subscribers.filter(s => s !== user);
  // Remove curator's videos from user's curatedList
  if (db.curatedList[user]) {
    db.curatedList[user] = db.curatedList[user].filter(v => v.curated_by !== curator);
  }
  saveDB(db);
  res.json({ ok: true });
});

// POST /subscribe/bulk  { user, curators: [...] } — subscribe to many at once
app.post('/subscribe/bulk', (req, res) => {
  const { user, curators } = req.body;
  if (!user || !Array.isArray(curators)) return res.status(400).json({ error: 'user and curators array required' });
  const db = loadDB();
  for (const curator of curators) {
    initCurator(db, curator);
    if (!db.curatorList[curator].subscribers.includes(user)) {
      db.curatorList[curator].subscribers.push(user);
    }
  }
  saveDB(db);
  res.json({ ok: true, count: curators.length });
});

// ── Curated List (feed) endpoints ─────────────────────────────────

// GET /curated?user=X — get videos pushed to this user, unwatched first
app.get('/curated', (req, res) => {
  const { user } = req.query;
  if (!user) return res.status(400).json({ error: 'user required' });
  const db = loadDB();
  const watchedSet = new Set(db.watched[user] || []);
  const all = db.curatedList[user] || [];
  const unwatched = all.filter(v => !watchedSet.has(v.video_id));
  res.json(unwatched);
});

// ── Watched endpoint ──────────────────────────────────────────────

// POST /watched  { user, video_id }
app.post('/watched', (req, res) => {
  const { user, video_id } = req.body;
  if (!user || !video_id) return res.status(400).json({ error: 'user and video_id required' });
  const db = loadDB();
  if (!db.watched[user]) db.watched[user] = [];
  if (!db.watched[user].includes(video_id)) {
    db.watched[user].push(video_id);
    saveDB(db);
  }
  res.json({ ok: true });
});

// ── OAuth Login ───────────────────────────────────────────────────

app.get('/login', (req, res) => {
  const { user } = req.query;
  if (!user) return res.status(400).send('user required');
  const url = OAUTH_CLIENT.generateAuthUrl({
    access_type: 'offline',
    scope: ['https://www.googleapis.com/auth/youtube.readonly'],
    state: user
  });
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  const { code, state: user } = req.query;
  if (!code || !user) return res.status(400).send('Missing code or user');
  try {
    const { tokens } = await OAUTH_CLIENT.getToken(code);
    const db = loadDB();
    if (!db.tokens) db.tokens = {};
    db.tokens[user] = tokens;
    saveDB(db);
    await syncYouTubeData(user, tokens);
    res.send(`<h2>Connected! Your YouTube data has been synced to Qr8.</h2><p>You can close this tab.</p>`);
  } catch (e) {
    res.status(500).send('Auth failed: ' + e.message);
  }
});

async function syncYouTubeData(user, tokens) {
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    'https://qur-8.com/auth/callback'
  );
  auth.setCredentials(tokens);
  const youtube = google.youtube({ version: 'v3', auth });

  // Sync subscriptions as curator subscriptions
  const subs = [];
  let pageToken = '';
  do {
    const r = await youtube.subscriptions.list({
      part: 'snippet', mine: true, maxResults: 50,
      ...(pageToken ? { pageToken } : {})
    });
    for (const item of r.data.items || []) subs.push(item.snippet.title);
    pageToken = r.data.nextPageToken || '';
  } while (pageToken);

  const db = loadDB();
  initCurator(db, user);

  // Subscribe user to all their YouTube subscriptions
  for (const curator of subs) {
    initCurator(db, curator);
    if (!db.curatorList[curator].subscribers.includes(user)) {
      db.curatorList[curator].subscribers.push(user);
    }
  }

  // Sync Qurate playlist into curatorList
  const playlists = await youtube.playlists.list({ part: 'snippet', mine: true, maxResults: 50 });
  const qurate = playlists.data.items?.find(p => p.snippet.title === 'Qurate');

  if (qurate) {
    const videos = [];
    let vPageToken = '';
    do {
      const r = await youtube.playlistItems.list({
        part: 'snippet', playlistId: qurate.id, maxResults: 50,
        ...(vPageToken ? { pageToken: vPageToken } : {})
      });
      for (const item of r.data.items || []) {
        const title = item.snippet.title;
        if (title === 'Deleted video' || title === 'Private video') continue;
        videos.push({
          video_id: item.snippet.resourceId.videoId,
          title,
          channel: item.snippet.videoOwnerChannelTitle || '',
          added_at: new Date(item.snippet.publishedAt).getTime()
        });
      }
      vPageToken = r.data.nextPageToken || '';
    } while (vPageToken);

    // Merge into curatorList
    const existingIds = new Set(db.curatorList[user].videos.map(v => v.video_id));
    for (const v of videos) {
      if (!existingIds.has(v.video_id)) {
        db.curatorList[user].videos.push(v);
        pushToSubscribers(db, user, v);
      }
    }
  }

  saveDB(db);
  console.log(`Synced ${subs.length} subscriptions and ${db.curatorList[user].videos.length} Qurate videos for ${user}`);
}

app.get('/sync', async (req, res) => {
  const { user } = req.query;
  if (!user) return res.status(400).json({ error: 'user required' });
  const db = loadDB();
  const tokens = db.tokens?.[user];
  if (!tokens) return res.status(401).json({ error: 'not logged in, visit /login?user=' + user });
  try {
    await syncYouTubeData(user, tokens);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Home page ─────────────────────────────────────────────────────

app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Cur-8</title>
  <style>
    body { margin: 0; background: #0f0f0f; color: #f1f1f1; font-family: sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .container { max-width: 600px; text-align: center; padding: 40px 20px; }
    h1 { font-size: 2.5rem; margin-bottom: 20px; }
    p { font-size: 1.2rem; line-height: 1.8; color: #aaa; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Hello, welcome to Cur-8.</h1>
    <p>The YouTube web extension that, instead of having suggestions being manipulated by an algorithm, suggestions are directly made by the people you trust.</p>
  </div>
</body>
</html>`);
});

// ── Start ─────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Qr8 server running on http://localhost:${PORT}`);
});
