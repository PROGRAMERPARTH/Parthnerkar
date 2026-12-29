/* ============================================
   server.js — Express server for Portfolio Builder
   Serves API + Vite dev middleware (or production dist build)
   Uses PostgreSQL when DATABASE_URL is configured, otherwise
   falls back to local data/database.json for local development.
   ============================================ */

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import crypto from 'crypto';
import { createStore, normalizeProficiency, normalizeHttpUrl } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables relative to server.js (works from any cwd)
dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
const isDevelopment = process.argv.includes('--dev');
const PORT = process.env.PORT || (isDevelopment ? 5173 : 3000);
const SESSION_COOKIE = 'portfolio_admin_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const loginAttempts = new Map();

const DB_FILE = process.env.DB_FILE
  ? path.resolve(process.env.DB_FILE)
  : path.join(__dirname, 'data', 'database.json');

const store = createStore({
  databaseUrl: process.env.DATABASE_URL,
  dbFile: DB_FILE,
});

function shouldUseSecureCookie(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return req.secure || forwardedProto === 'https';
}

// ---------- Middleware ----------
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  next();
});

// Never cache API responses (prevents stale portfolio data or auth state)
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function getCookie(req, name) {
  const cookies = req.headers.cookie || '';
  const prefix = `${name}=`;
  const entry = cookies.split(';').map((item) => item.trim()).find((item) => item.startsWith(prefix));
  return entry ? decodeURIComponent(entry.slice(prefix.length)) : null;
}

async function hasValidSession(req) {
  const token = getCookie(req, SESSION_COOKIE);
  if (!token) return false;
  return store.hasValidSession(token);
}

function getClientKey(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function canAttemptLogin(req) {
  const key = getClientKey(req);
  const attempts = loginAttempts.get(key);
  if (!attempts || attempts.resetAt <= Date.now()) {
    loginAttempts.delete(key);
    return true;
  }
  return attempts.count < MAX_LOGIN_ATTEMPTS;
}

function recordFailedLogin(req) {
  const key = getClientKey(req);
  const current = loginAttempts.get(key);
  if (!current || current.resetAt <= Date.now()) {
    loginAttempts.set(key, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
    return;
  }
  current.count += 1;
}

function passwordMatches(password) {
  // ADMIN_PASSWORD stays server-side. VITE_ADMIN_PASSWORD is read only as a
  // backwards-compatible server fallback and is never sent to the client.
  const configuredPassword = process.env.ADMIN_PASSWORD || process.env.VITE_ADMIN_PASSWORD;
  if (!configuredPassword || typeof password !== 'string') return false;

  const expected = Buffer.from(configuredPassword);
  const received = Buffer.from(password);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

app.get('/api/auth/session', async (req, res) => {
  try {
    res.json({ authenticated: await hasValidSession(req) });
  } catch (err) {
    console.error('Error checking auth session:', err);
    res.json({ authenticated: false });
  }
});

app.post('/api/auth/login', async (req, res) => {
  if (!process.env.ADMIN_PASSWORD && !process.env.VITE_ADMIN_PASSWORD) {
    return res.status(503).json({ error: 'Admin authentication is not configured on the server.' });
  }
  if (!canAttemptLogin(req)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  if (!passwordMatches(req.body?.password)) {
    recordFailedLogin(req);
    return res.status(401).json({ error: 'Incorrect password.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  await store.createSession(token, Date.now() + SESSION_TTL_MS);
  loginAttempts.delete(getClientKey(req));
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: shouldUseSecureCookie(req),
    maxAge: SESSION_TTL_MS,
    path: '/',
  });
  return res.json({ authenticated: true });
});

app.post('/api/auth/logout', async (req, res) => {
  const token = getCookie(req, SESSION_COOKIE);
  if (token) await store.deleteSession(token);
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure: shouldUseSecureCookie(req),
    path: '/',
  });
  res.status(204).end();
});

// ---------- Health Check ----------
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    message: 'Portfolio Builder server is running!',
    storage: store.type,
    timestamp: new Date().toISOString(),
  });
});

async function requireAdmin(req, res, next) {
  try {
    if (await hasValidSession(req)) return next();
  } catch (err) {
    console.error('Session verification error:', err);
    return res.status(500).json({ error: 'Failed to verify authentication session.' });
  }

  const directPassword = req.headers['x-admin-password'] || req.body?.adminPassword;
  if (directPassword && passwordMatches(directPassword)) {
    return next();
  }

  return res.status(401).json({ error: 'Authentication required to modify portfolio data.' });
}

// Public endpoint: Fetch all portfolio data for any visitor
app.get('/api/data', async (req, res) => {
  try {
    const data = await store.getAllData();
    res.json(data);
  } catch (err) {
    console.error('Error reading portfolio data:', err);
    res.status(500).json({ error: 'Failed to read the server database.' });
  }
});

// ---------- Skills CRUD Endpoints ----------
app.post('/api/skills', requireAdmin, async (req, res) => {
  const { name, category, proficiency } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Skill name is required.' });
  }
  try {
    const created = await store.createSkill({
      name: name.trim(),
      category: typeof category === 'string' && category.trim() ? category.trim() : 'General',
      proficiency: normalizeProficiency(proficiency, 80),
    });
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating skill:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

app.put('/api/skills/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};
  const patch = {};

  if (body.name !== undefined) {
    const nextName = String(body.name).trim();
    if (!nextName) return res.status(400).json({ error: 'Skill name is required.' });
    patch.name = nextName;
  }
  if (typeof body.category === 'string' && body.category.trim()) {
    patch.category = body.category.trim();
  }
  if (body.proficiency !== undefined) {
    patch.proficiency = normalizeProficiency(body.proficiency, 80);
  }

  try {
    const updated = await store.updateSkill(id, patch);
    if (!updated) return res.status(404).json({ error: 'Skill not found.' });
    res.json(updated);
  } catch (err) {
    console.error('Error updating skill:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

app.delete('/api/skills/:id', requireAdmin, async (req, res) => {
  try {
    const deleted = await store.deleteSkill(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Skill not found.' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting skill:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

// ---------- Projects CRUD Endpoints ----------
app.post('/api/projects', requireAdmin, async (req, res) => {
  const { title, description, techStack, githubUrl, liveUrl } = req.body || {};
  if (!title || typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Project title is required.' });
  }
  let safeGithubUrl = '';
  let safeLiveUrl = '';
  try {
    safeGithubUrl = normalizeHttpUrl(githubUrl);
    safeLiveUrl = normalizeHttpUrl(liveUrl);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const created = await store.createProject({
      title: title.trim(),
      description: typeof description === 'string' ? description.trim() : '',
      techStack: typeof techStack === 'string' ? techStack.trim() : '',
      githubUrl: safeGithubUrl,
      liveUrl: safeLiveUrl,
    });
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating project:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

app.put('/api/projects/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};
  const patch = {};

  if (body.title !== undefined) {
    const nextTitle = String(body.title).trim();
    if (!nextTitle) return res.status(400).json({ error: 'Project title is required.' });
    patch.title = nextTitle;
  }
  if (body.description !== undefined) patch.description = String(body.description).trim();
  if (body.techStack !== undefined) patch.techStack = String(body.techStack).trim();
  try {
    if (body.githubUrl !== undefined) patch.githubUrl = normalizeHttpUrl(body.githubUrl);
    if (body.liveUrl !== undefined) patch.liveUrl = normalizeHttpUrl(body.liveUrl);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const updated = await store.updateProject(id, patch);
    if (!updated) return res.status(404).json({ error: 'Project not found.' });
    res.json(updated);
  } catch (err) {
    console.error('Error updating project:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

app.delete('/api/projects/:id', requireAdmin, async (req, res) => {
  try {
    const deleted = await store.deleteProject(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Project not found.' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting project:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

// ---------- Certificates CRUD Endpoints ----------
app.post('/api/certificates', requireAdmin, async (req, res) => {
  const { title, issuer, date, fileUrl, description } = req.body || {};
  if (!title || typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Certificate title is required.' });
  }
  let safeFileUrl = '';
  try {
    safeFileUrl = normalizeHttpUrl(fileUrl);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const created = await store.createCertificate({
      title: title.trim(),
      issuer: typeof issuer === 'string' ? issuer.trim() : '',
      date: typeof date === 'string' ? date.trim() : '',
      fileUrl: safeFileUrl,
      description: typeof description === 'string' ? description.trim() : '',
    });
    res.status(201).json(created);
  } catch (err) {
    console.error('Error creating certificate:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

app.put('/api/certificates/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};
  const patch = {};

  if (body.title !== undefined) {
    const nextTitle = String(body.title).trim();
    if (!nextTitle) return res.status(400).json({ error: 'Certificate title is required.' });
    patch.title = nextTitle;
  }
  if (body.issuer !== undefined) patch.issuer = String(body.issuer).trim();
  if (body.date !== undefined) patch.date = String(body.date).trim();
  if (body.description !== undefined) patch.description = String(body.description).trim();
  try {
    if (body.fileUrl !== undefined) patch.fileUrl = normalizeHttpUrl(body.fileUrl);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const updated = await store.updateCertificate(id, patch);
    if (!updated) return res.status(404).json({ error: 'Certificate not found.' });
    res.json(updated);
  } catch (err) {
    console.error('Error updating certificate:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

app.delete('/api/certificates/:id', requireAdmin, async (req, res) => {
  try {
    const deleted = await store.deleteCertificate(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Certificate not found.' });
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting certificate:', err);
    res.status(500).json({ error: 'Failed to save changes to the server database.' });
  }
});

// API routes must never fall through to the SPA document.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

if (isDevelopment) {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  // ---------- Serve static files from Vite build ----------
  app.use(express.static(path.join(__dirname, 'dist')));

  // ---------- Catch-all: serve index.html for SPA routing ----------
  app.get('/{*path}', (req, res) => {
    res.sendFile(path.join(__dirname, 'dist', 'index.html'));
  });
}

// Keep malformed requests and unexpected server errors from exposing Express
// development stack traces to API callers.
// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Invalid JSON payload.' });
  }
  console.error(error);
  return res.status(500).json({ error: 'Internal server error.' });
});

// ---------- Start server ----------
async function startServer() {
  try {
    await store.init();
  } catch (err) {
    console.error(`Failed to initialize ${store.type} storage:`, err);
    process.exit(1);
  }

  if (store.type === 'file' && process.env.RENDER) {
    console.warn(
      '⚠️  WARNING: Running on Render without DATABASE_URL. Local file storage resets when the service sleeps, restarts, or redeploys.'
    );
  }

  const server = app.listen(PORT, () => {
    console.log(`\n🚀 Portfolio Builder is live!`);
    console.log(`   Local:   http://localhost:${PORT}`);
    console.log(`   Health:  http://localhost:${PORT}/api/health`);
    console.log(`   Storage: ${store.type}\n`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer();
