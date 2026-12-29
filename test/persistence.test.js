import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForServer(baseUrl, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server did not start at ${baseUrl} within ${timeoutMs}ms`);
}

function startServer({ port, dbFile, password, nodeEnv = 'production' }) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(port),
      DB_FILE: dbFile,
      DATABASE_URL: '',
      ADMIN_PASSWORD: password,
      NODE_ENV: nodeEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function stopServer(child) {
  if (!child || child.killed) return;
  await new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 2000);
  });
}

test('persists skills, projects, and certificates across restarts (including production HTTP cookie)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-persist-'));
  const dbFile = path.join(tmpDir, 'database.json');
  const password = 'test-strong-password-123';
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let server = startServer({ port, dbFile, password, nodeEnv: 'production' });
  try {
    await waitForServer(baseUrl);

    // Unauthenticated writes must be rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Python', category: 'Programming', proficiency: 90 }),
    });
    assert.equal(unauthRes.status, 401);

    // Login over plain HTTP even with NODE_ENV=production
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('portfolio_admin_session='));
    assert.ok(!/;\s*Secure\b/i.test(setCookie), 'HTTP response must not mark cookie Secure');
    const cookieHeader = setCookie.split(';')[0];

    // Verify /api/health reports file storage and /api/data is never cached
    const healthRes = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(healthRes.storage, 'file');
    const initialRes = await fetch(`${baseUrl}/api/data`);
    assert.equal(initialRes.status, 200);
    assert.equal(initialRes.headers.get('cache-control'), 'no-store');
    const initialData = await initialRes.json();
    assert.deepEqual(initialData, { skills: [], projects: [], certificates: [] });

    // Create previously filtered names (Python, Portfolio Builder, Deep Learning Specialization)
    const skillRes = await fetch(`${baseUrl}/api/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ name: 'Python', category: 'Programming', proficiency: 95 }),
    });
    assert.equal(skillRes.status, 201);
    const skill = await skillRes.json();

    const badProjectRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        title: 'Bad URL Project',
        description: 'Should be rejected',
        techStack: 'JS',
        githubUrl: 'javascript:alert(1)',
      }),
    });
    assert.equal(badProjectRes.status, 400);

    const projectRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        title: 'Portfolio Builder',
        description: 'My portfolio app',
        techStack: 'React, Node.js, Tailwind CSS',
        githubUrl: 'https://github.com/example/portfolio',
        liveUrl: 'https://example.com',
      }),
    });
    assert.equal(projectRes.status, 201);
    const project = await projectRes.json();

    const certRes = await fetch(`${baseUrl}/api/certificates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        title: 'Deep Learning Specialization',
        issuer: 'Coursera',
        description: 'Completed 5 courses',
        fileUrl: 'https://example.com/cert.pdf',
      }),
    });
    assert.equal(certRes.status, 201);
    const cert = await certRes.json();

    // Update all three records
    const updSkillRes = await fetch(`${baseUrl}/api/skills/${skill.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ proficiency: 98 }),
    });
    assert.equal(updSkillRes.status, 200);

    const updProjRes = await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ description: 'Updated portfolio description' }),
    });
    assert.equal(updProjRes.status, 200);

    const updCertRes = await fetch(`${baseUrl}/api/certificates/${cert.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ issuer: 'DeepLearning.AI' }),
    });
    assert.equal(updCertRes.status, 200);

    // Restart the server completely and verify persistence
    await stopServer(server);
    const restartPort = await getFreePort();
    const restartUrl = `http://127.0.0.1:${restartPort}`;
    server = startServer({ port: restartPort, dbFile, password, nodeEnv: 'production' });
    await waitForServer(restartUrl);

    const afterRestart = await (await fetch(`${restartUrl}/api/data`)).json();
    assert.equal(afterRestart.skills.length, 1);
    assert.equal(afterRestart.skills[0].name, 'Python');
    assert.equal(afterRestart.skills[0].proficiency, 98);
    assert.equal(afterRestart.projects.length, 1);
    assert.equal(afterRestart.projects[0].title, 'Portfolio Builder');
    assert.equal(afterRestart.projects[0].description, 'Updated portfolio description');
    assert.equal(afterRestart.certificates.length, 1);
    assert.equal(afterRestart.certificates[0].title, 'Deep Learning Specialization');
    assert.equal(afterRestart.certificates[0].issuer, 'DeepLearning.AI');

    // Re-login after restart and delete all three records
    const reloginRes = await fetch(`${restartUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const restartCookie = (reloginRes.headers.get('set-cookie') || '').split(';')[0];

    assert.equal(
      (await fetch(`${restartUrl}/api/skills/${skill.id}`, { method: 'DELETE', headers: { Cookie: restartCookie } })).status,
      200
    );
    assert.equal(
      (await fetch(`${restartUrl}/api/skills/${skill.id}`, { method: 'DELETE', headers: { Cookie: restartCookie } })).status,
      404
    );
    assert.equal(
      (await fetch(`${restartUrl}/api/projects/${project.id}`, { method: 'DELETE', headers: { Cookie: restartCookie } })).status,
      200
    );
    assert.equal(
      (await fetch(`${restartUrl}/api/certificates/${cert.id}`, { method: 'DELETE', headers: { Cookie: restartCookie } })).status,
      200
    );

    const finalData = await (await fetch(`${restartUrl}/api/data`)).json();
    assert.deepEqual(finalData, { skills: [], projects: [], certificates: [] });

    // Corrupt database file must fail safely with 500 rather than wiping data
    fs.writeFileSync(dbFile, '{corrupt json', 'utf8');
    const corruptGet = await fetch(`${restartUrl}/api/data`);
    assert.equal(corruptGet.status, 500);
    const corruptPost = await fetch(`${restartUrl}/api/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: restartCookie },
      body: JSON.stringify({ name: 'ShouldNotOverwrite' }),
    });
    assert.equal(corruptPost.status, 500);
    assert.equal(fs.readFileSync(dbFile, 'utf8'), '{corrupt json');
  } finally {
    await stopServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
