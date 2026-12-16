// server.js — FINAL VERCEL-COMPATIBLE VERSION (2025)
require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ——— DATABASE: Redis (Vercel KV / Upstash) or fallback to memory ———
// Serverless instances don't share memory, so the Yahoo login must live in
// Redis for every visitor to see it.
let store = { tokens: null, lastRefresh: 0 };
const REDIS_URL = process.env.KV_REDIS_URL || process.env.KV_URL || process.env.REDIS_URL;
const STORE_KEY = 'toiletbowl-db';
let redis = null;
let connecting = null;
let redisError = null; // last connection error, for /api/status
const redisUrlVar = ['KV_REDIS_URL', 'KV_URL', 'REDIS_URL'].find(k => process.env[k]) || null;
const redisScheme = REDIS_URL ? REDIS_URL.split(':')[0] : null;
const cleanError = err => String(err?.message || err).replace(/\/\/[^@\s]*@/g, '//***@');
if (!REDIS_URL) console.log('No Redis URL set (KV_REDIS_URL, KV_URL or REDIS_URL); login is kept in memory only');

// Connect lazily, inside a request. Connecting at startup doesn't work well on
// serverless: the instance can be frozen mid-connect and a failure would stick
// for the instance's whole life. Here every request retries if needed.
async function redisReady() {
  if (!REDIS_URL) return false;
  if (redis?.isReady) return true;
  if (!connecting) {
    connecting = (async () => {
      const { createClient } = require('redis');
      if (redis) redis.disconnect().catch(() => {});
      const client = createClient({
        url: REDIS_URL,
        socket: { connectTimeout: 5000, reconnectStrategy: retries => (retries > 2 ? false : 200) }
      });
      client.on('error', err => { redisError = cleanError(err); console.log('Redis Error:', redisError); });
      redis = client;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out connecting after 6s')), 6000);
      });
      try {
        await Promise.race([client.connect(), timeout]);
        redisError = null;
      } finally {
        clearTimeout(timer);
      }
    })().catch(err => {
      redisError = cleanError(err);
      console.log('Redis connect failed, using memory only:', redisError);
    }).finally(() => { connecting = null; });
  }
  await connecting;
  return Boolean(redis?.isReady);
}

// Re-read the store from Redis, so a login saved by another instance is seen.
async function loadStore() {
  if (!(await redisReady())) return;
  try {
    const data = await redis.get(STORE_KEY);
    if (data) store = JSON.parse(data);
  } catch (err) {
    console.log('Failed to load from Redis:', err.message);
  }
}

async function saveStore() {
  if (!(await redisReady())) return;
  try {
    await redis.set(STORE_KEY, JSON.stringify(store));
  } catch (err) {
    console.log('Failed to save to Redis:', err.message);
  }
}

// ——— TOKEN HELPERS ———
async function getAccessToken() {
  const now = Date.now();
  if (!store.tokens) await loadStore();
  if (store.tokens?.access_token && store.lastRefresh > now - 3500000) {
    return store.tokens.access_token;
  }
  const rt = store.tokens?.refresh_token;
  if (!rt) throw new Error("Not logged in");

  const auth = Buffer.from(`${process.env.YAHOO_CLIENT_ID}:${process.env.YAHOO_CLIENT_SECRET}`).toString('base64');
  const res = await axios.post('https://api.login.yahoo.com/oauth2/get_token', new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: rt
  }), {
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  });

  store.tokens = {
    access_token: res.data.access_token,
    refresh_token: res.data.refresh_token || rt
  };
  store.lastRefresh = now;
  await saveStore();
  return res.data.access_token;
}

// ——— ROUTES ———
// Yahoo only accepts the exact redirect URI registered on the app, so use a
// stable URL. VERCEL_URL changes with every deployment; the production
// domain (e.g. toiletbowl.vercel.app) does not. APP_URL overrides both.
const BASE_URL = process.env.APP_URL
  || (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`)
  || (process.env.VERCEL_URL && `https://${process.env.VERCEL_URL}`)
  || process.env.NGROK_URL
  || 'http://localhost:3000';

app.get('/login-popup', (req, res) => {
  const redirectUri = `${BASE_URL}/callback-popup`;
  const params = new URLSearchParams({
    client_id: process.env.YAHOO_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    state: 'toiletbowl2025'
  });
  const authUrl = `https://api.login.yahoo.com/oauth2/request_auth?${params}`;
  
  // Send the browser straight to Yahoo with an HTTP redirect, so it works
  // even where the page's script is blocked or delayed.
  res.redirect(302, authUrl);
});

app.get('/callback-popup', async (req, res) => {
  try {
    const code = req.query.code;
    if (!code) throw new Error("No code received");

    const auth = Buffer.from(`${process.env.YAHOO_CLIENT_ID}:${process.env.YAHOO_CLIENT_SECRET}`).toString('base64');
    const tokenRes = await axios.post('https://api.login.yahoo.com/oauth2/get_token', new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${BASE_URL}/callback-popup`
    }), {
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    });

    store.tokens = {
      access_token: tokenRes.data.access_token,
      refresh_token: tokenRes.data.refresh_token
    };
    store.lastRefresh = Date.now();
    // Non-secret facts about the login, shown by /api/status for diagnosis.
    store.lastLogin = {
      at: new Date().toISOString(),
      ok: true,
      responseFields: Object.keys(tokenRes.data),
      scope: tokenRes.data.scope ?? null
    };
    await saveStore();

    res.send(`<script>if(opener){opener.loginSuccess();window.close()}else{location='/'}</script>`);
  } catch (err) {
    console.error('Callback error:', err.message, err.response?.data);
    store.lastLogin = {
      at: new Date().toISOString(),
      ok: false,
      error: err.message,
      yahoo: err.response?.data ?? null
    };
    await saveStore();
    res.send(`<p style="font-family:sans-serif">Yahoo login failed. <a href="/">Back to the Toilet Bowl</a></p><script>if(opener){opener.loginFailed?.();window.close()}</script>`);
  }
});

// Only forward requests (and our Yahoo token) to the Yahoo Fantasy API.
function isAllowedYahooUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === 'https:' &&
    u.hostname === 'fantasysports.yahooapis.com' &&
    u.port === '' &&
    u.username === '' &&
    u.password === '' &&
    u.pathname.startsWith('/fantasy/v2/');
}

app.get('/api/yahoo', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "Missing url" });
  if (!isAllowedYahooUrl(url)) return res.status(400).json({ error: "URL not allowed" });

  try {
    const token = await getAccessToken();
    const response = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}` }
    });
    res.json(response.data);
  } catch (err) {
    console.error('Yahoo API error:', err.response?.data || err.message);
    // Pass Yahoo's own error details through so problems can be diagnosed.
    res.status(err.response?.status || 500).json({ error: err.message, yahoo: err.response?.data ?? null });
  }
});

// Quick health check: shows whether the login is stored somewhere shared.
app.get('/api/status', async (req, res) => {
  const redisConnected = await redisReady();
  if (!store.tokens) await loadStore();
  res.json({
    storage: redisConnected ? 'redis' : 'memory',
    redisConfigured: Boolean(REDIS_URL),
    redisUrlVar,
    redisScheme,
    redisError: redisConnected ? null : redisError,
    loggedIn: Boolean(store.tokens?.refresh_token),
    lastTokenRefresh: store.lastRefresh ? new Date(store.lastRefresh).toISOString() : null,
    lastLogin: store.lastLogin ?? null
  });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

module.exports = app;
