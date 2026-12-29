/* ============================================
   db.js — Persistent storage layer for Portfolio Builder
   Uses PostgreSQL when DATABASE_URL is set (Render / Neon / Supabase),
   and falls back to atomic local JSON file storage for local development.
   ============================================ */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import pg from 'pg';

const { Pool } = pg;

export function createItemId() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

export function normalizeProficiency(value, fallback = 80) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(100, Math.max(10, Math.round(num)));
}

export function normalizeHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Links must use an http:// or https:// URL.');
  }
  return url.href;
}

export function normalizeDatabaseShape(data) {
  return {
    skills: Array.isArray(data?.skills) ? data.skills : [],
    projects: Array.isArray(data?.projects) ? data.projects : [],
    certificates: Array.isArray(data?.certificates) ? data.certificates : [],
  };
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function isLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function getPoolConfig(connectionString) {
  const raw = String(connectionString || '').trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { connectionString: raw, ssl: { rejectUnauthorized: false } };
  }

  const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  if (sslMode === 'disable') {
    return { connectionString: raw, ssl: false };
  }
  if (sslMode === 'verify-full' || sslMode === 'verify-ca') {
    return { connectionString: raw };
  }
  if (isLocalHost(parsed.hostname) && !sslMode) {
    return { connectionString: raw, ssl: false };
  }

  // Render / Neon / Supabase URLs often include sslmode=require. Remove it when
  // passing explicit ssl options so pg does not treat it as verify-full with
  // provider-managed certificates.
  if (['require', 'prefer', 'allow'].includes(sslMode)) {
    parsed.searchParams.delete('sslmode');
  }
  return {
    connectionString: parsed.toString(),
    ssl: { rejectUnauthorized: false },
  };
}

function mapSkillRow(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    proficiency: Number(row.proficiency),
  };
}

function mapProjectRow(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || '',
    techStack: row.tech_stack || '',
    githubUrl: row.github_url || '',
    liveUrl: row.live_url || '',
  };
}

function mapCertificateRow(row) {
  return {
    id: row.id,
    title: row.title,
    issuer: row.issuer || '',
    date: row.date || '',
    fileUrl: row.file_url || '',
    description: row.description || '',
  };
}

function createFileStore(dbFile) {
  const resolvedFile = path.resolve(dbFile);
  const sessions = new Map();

  function readAllStrict() {
    if (!fs.existsSync(resolvedFile)) {
      const initial = { skills: [], projects: [], certificates: [] };
      fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });
      fs.writeFileSync(resolvedFile, JSON.stringify(initial, null, 2) + '\n', 'utf8');
      return initial;
    }
    const raw = fs.readFileSync(resolvedFile, 'utf8');
    if (!raw.trim()) {
      throw new Error('Database file is empty.');
    }
    return normalizeDatabaseShape(JSON.parse(raw));
  }

  function writeAll(data) {
    const payload = JSON.stringify(normalizeDatabaseShape(data), null, 2) + '\n';
    const tmpFile = `${resolvedFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });
      fs.writeFileSync(tmpFile, payload, 'utf8');

      // Retry briefly for transient Windows file locks (e.g. antivirus/indexing)
      let renamed = false;
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          fs.renameSync(tmpFile, resolvedFile);
          renamed = true;
          break;
        } catch (renameErr) {
          lastError = renameErr;
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(renameErr?.code)) {
            break;
          }
        }
      }

      if (!renamed) {
        console.warn('Atomic rename failed, falling back to direct write:', lastError?.message || lastError);
        fs.writeFileSync(resolvedFile, payload, 'utf8');
        if (fs.existsSync(tmpFile)) {
          try {
            fs.unlinkSync(tmpFile);
          } catch {
            // ignore temp cleanup failure
          }
        }
      }
    } catch (err) {
      if (fs.existsSync(tmpFile)) {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          // ignore temp cleanup failure
        }
      }
      throw err;
    }
  }

  return {
    type: 'file',

    async init() {
      if (!fs.existsSync(resolvedFile)) {
        readAllStrict();
      }
    },

    async close() {},

    async getAllData() {
      return readAllStrict();
    },

    async createSkill({ name, category, proficiency }) {
      const db = readAllStrict();
      const newSkill = {
        id: createItemId(),
        name,
        category,
        proficiency,
      };
      db.skills.push(newSkill);
      writeAll(db);
      return newSkill;
    },

    async updateSkill(id, patch) {
      const db = readAllStrict();
      const index = db.skills.findIndex((s) => String(s.id) === String(id));
      if (index === -1) return null;
      const existing = db.skills[index];
      const updated = {
        id: existing.id,
        name: patch.name !== undefined ? patch.name : existing.name,
        category: patch.category !== undefined ? patch.category : existing.category,
        proficiency: patch.proficiency !== undefined ? patch.proficiency : existing.proficiency,
      };
      db.skills[index] = updated;
      writeAll(db);
      return updated;
    },

    async deleteSkill(id) {
      const db = readAllStrict();
      const before = db.skills.length;
      db.skills = db.skills.filter((s) => String(s.id) !== String(id));
      if (db.skills.length === before) return false;
      writeAll(db);
      return true;
    },

    async createProject({ title, description, techStack, githubUrl, liveUrl }) {
      const db = readAllStrict();
      const newProject = {
        id: createItemId(),
        title,
        description,
        techStack,
        githubUrl,
        liveUrl,
      };
      db.projects.push(newProject);
      writeAll(db);
      return newProject;
    },

    async updateProject(id, patch) {
      const db = readAllStrict();
      const index = db.projects.findIndex((p) => String(p.id) === String(id));
      if (index === -1) return null;
      const existing = db.projects[index];
      const updated = {
        id: existing.id,
        title: patch.title !== undefined ? patch.title : existing.title,
        description: patch.description !== undefined ? patch.description : (existing.description || ''),
        techStack: patch.techStack !== undefined ? patch.techStack : (existing.techStack || ''),
        githubUrl: patch.githubUrl !== undefined ? patch.githubUrl : (existing.githubUrl || ''),
        liveUrl: patch.liveUrl !== undefined ? patch.liveUrl : (existing.liveUrl || ''),
      };
      db.projects[index] = updated;
      writeAll(db);
      return updated;
    },

    async deleteProject(id) {
      const db = readAllStrict();
      const before = db.projects.length;
      db.projects = db.projects.filter((p) => String(p.id) !== String(id));
      if (db.projects.length === before) return false;
      writeAll(db);
      return true;
    },

    async createCertificate({ title, issuer, date, fileUrl, description }) {
      const db = readAllStrict();
      const newCert = {
        id: createItemId(),
        title,
        issuer,
        date,
        fileUrl,
        description,
      };
      db.certificates.push(newCert);
      writeAll(db);
      return newCert;
    },

    async updateCertificate(id, patch) {
      const db = readAllStrict();
      const index = db.certificates.findIndex((c) => String(c.id) === String(id));
      if (index === -1) return null;
      const existing = db.certificates[index];
      const updated = {
        id: existing.id,
        title: patch.title !== undefined ? patch.title : existing.title,
        issuer: patch.issuer !== undefined ? patch.issuer : (existing.issuer || ''),
        date: patch.date !== undefined ? patch.date : (existing.date || ''),
        fileUrl: patch.fileUrl !== undefined ? patch.fileUrl : (existing.fileUrl || ''),
        description: patch.description !== undefined ? patch.description : (existing.description || ''),
      };
      db.certificates[index] = updated;
      writeAll(db);
      return updated;
    },

    async deleteCertificate(id) {
      const db = readAllStrict();
      const before = db.certificates.length;
      db.certificates = db.certificates.filter((c) => String(c.id) !== String(id));
      if (db.certificates.length === before) return false;
      writeAll(db);
      return true;
    },

    async createSession(token, expiresAtMs) {
      sessions.set(hashToken(token), expiresAtMs);
    },

    async hasValidSession(token) {
      if (!token) return false;
      const key = hashToken(token);
      const expiresAt = sessions.get(key);
      if (!expiresAt || expiresAt <= Date.now()) {
        sessions.delete(key);
        return false;
      }
      return true;
    },

    async deleteSession(token) {
      if (!token) return;
      sessions.delete(hashToken(token));
    },
  };
}

function createPostgresStore(connectionString) {
  const pool = new Pool({
    ...getPoolConfig(connectionString),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  return {
    type: 'postgres',

    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          category TEXT NOT NULL DEFAULT 'General',
          proficiency INTEGER NOT NULL DEFAULT 80,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          tech_stack TEXT NOT NULL DEFAULT '',
          github_url TEXT NOT NULL DEFAULT '',
          live_url TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS certificates (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          issuer TEXT NOT NULL DEFAULT '',
          date TEXT NOT NULL DEFAULT '',
          file_url TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS admin_sessions (
          token_hash TEXT PRIMARY KEY,
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);
      // Clean up expired sessions on startup
      await pool.query('DELETE FROM admin_sessions WHERE expires_at <= NOW();');
    },

    async close() {
      await pool.end();
    },

    async getAllData() {
      const [skillsRes, projectsRes, certsRes] = await Promise.all([
        pool.query('SELECT id, name, category, proficiency FROM skills ORDER BY created_at ASC, id ASC'),
        pool.query(
          'SELECT id, title, description, tech_stack, github_url, live_url FROM projects ORDER BY created_at ASC, id ASC'
        ),
        pool.query(
          'SELECT id, title, issuer, date, file_url, description FROM certificates ORDER BY created_at ASC, id ASC'
        ),
      ]);
      return {
        skills: skillsRes.rows.map(mapSkillRow),
        projects: projectsRes.rows.map(mapProjectRow),
        certificates: certsRes.rows.map(mapCertificateRow),
      };
    },

    async createSkill({ name, category, proficiency }) {
      const id = createItemId();
      const { rows } = await pool.query(
        'INSERT INTO skills (id, name, category, proficiency) VALUES ($1, $2, $3, $4) RETURNING id, name, category, proficiency',
        [id, name, category, proficiency]
      );
      return mapSkillRow(rows[0]);
    },

    async updateSkill(id, patch) {
      const { rows: existingRows } = await pool.query(
        'SELECT id, name, category, proficiency FROM skills WHERE id = $1',
        [String(id)]
      );
      if (existingRows.length === 0) return null;
      const existing = mapSkillRow(existingRows[0]);
      const next = {
        name: patch.name !== undefined ? patch.name : existing.name,
        category: patch.category !== undefined ? patch.category : existing.category,
        proficiency: patch.proficiency !== undefined ? patch.proficiency : existing.proficiency,
      };
      const { rows } = await pool.query(
        'UPDATE skills SET name = $2, category = $3, proficiency = $4 WHERE id = $1 RETURNING id, name, category, proficiency',
        [existing.id, next.name, next.category, next.proficiency]
      );
      return mapSkillRow(rows[0]);
    },

    async deleteSkill(id) {
      const result = await pool.query('DELETE FROM skills WHERE id = $1', [String(id)]);
      return result.rowCount > 0;
    },

    async createProject({ title, description, techStack, githubUrl, liveUrl }) {
      const id = createItemId();
      const { rows } = await pool.query(
        `INSERT INTO projects (id, title, description, tech_stack, github_url, live_url)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, title, description, tech_stack, github_url, live_url`,
        [id, title, description, techStack, githubUrl, liveUrl]
      );
      return mapProjectRow(rows[0]);
    },

    async updateProject(id, patch) {
      const { rows: existingRows } = await pool.query(
        'SELECT id, title, description, tech_stack, github_url, live_url FROM projects WHERE id = $1',
        [String(id)]
      );
      if (existingRows.length === 0) return null;
      const existing = mapProjectRow(existingRows[0]);
      const next = {
        title: patch.title !== undefined ? patch.title : existing.title,
        description: patch.description !== undefined ? patch.description : existing.description,
        techStack: patch.techStack !== undefined ? patch.techStack : existing.techStack,
        githubUrl: patch.githubUrl !== undefined ? patch.githubUrl : existing.githubUrl,
        liveUrl: patch.liveUrl !== undefined ? patch.liveUrl : existing.liveUrl,
      };
      const { rows } = await pool.query(
        `UPDATE projects
         SET title = $2, description = $3, tech_stack = $4, github_url = $5, live_url = $6
         WHERE id = $1
         RETURNING id, title, description, tech_stack, github_url, live_url`,
        [existing.id, next.title, next.description, next.techStack, next.githubUrl, next.liveUrl]
      );
      return mapProjectRow(rows[0]);
    },

    async deleteProject(id) {
      const result = await pool.query('DELETE FROM projects WHERE id = $1', [String(id)]);
      return result.rowCount > 0;
    },

    async createCertificate({ title, issuer, date, fileUrl, description }) {
      const id = createItemId();
      const { rows } = await pool.query(
        `INSERT INTO certificates (id, title, issuer, date, file_url, description)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, title, issuer, date, file_url, description`,
        [id, title, issuer, date, fileUrl, description]
      );
      return mapCertificateRow(rows[0]);
    },

    async updateCertificate(id, patch) {
      const { rows: existingRows } = await pool.query(
        'SELECT id, title, issuer, date, file_url, description FROM certificates WHERE id = $1',
        [String(id)]
      );
      if (existingRows.length === 0) return null;
      const existing = mapCertificateRow(existingRows[0]);
      const next = {
        title: patch.title !== undefined ? patch.title : existing.title,
        issuer: patch.issuer !== undefined ? patch.issuer : existing.issuer,
        date: patch.date !== undefined ? patch.date : existing.date,
        fileUrl: patch.fileUrl !== undefined ? patch.fileUrl : existing.fileUrl,
        description: patch.description !== undefined ? patch.description : existing.description,
      };
      const { rows } = await pool.query(
        `UPDATE certificates
         SET title = $2, issuer = $3, date = $4, file_url = $5, description = $6
         WHERE id = $1
         RETURNING id, title, issuer, date, file_url, description`,
        [existing.id, next.title, next.issuer, next.date, next.fileUrl, next.description]
      );
      return mapCertificateRow(rows[0]);
    },

    async deleteCertificate(id) {
      const result = await pool.query('DELETE FROM certificates WHERE id = $1', [String(id)]);
      return result.rowCount > 0;
    },

    async createSession(token, expiresAtMs) {
      await pool.query(
        `INSERT INTO admin_sessions (token_hash, expires_at)
         VALUES ($1, $2)
         ON CONFLICT (token_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [hashToken(token), new Date(expiresAtMs).toISOString()]
      );
    },

    async hasValidSession(token) {
      if (!token) return false;
      const key = hashToken(token);
      const { rows } = await pool.query(
        'SELECT expires_at FROM admin_sessions WHERE token_hash = $1',
        [key]
      );
      if (rows.length === 0) return false;
      if (new Date(rows[0].expires_at).getTime() <= Date.now()) {
        await pool.query('DELETE FROM admin_sessions WHERE token_hash = $1', [key]);
        return false;
      }
      return true;
    },

    async deleteSession(token) {
      if (!token) return;
      await pool.query('DELETE FROM admin_sessions WHERE token_hash = $1', [hashToken(token)]);
    },
  };
}

export function createStore({ databaseUrl, dbFile }) {
  const url = String(databaseUrl || '').trim();
  if (url) {
    return createPostgresStore(url);
  }
  return createFileStore(dbFile);
}
