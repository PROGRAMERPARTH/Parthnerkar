import assert from 'node:assert/strict';
import test from 'node:test';
import { getPoolConfig, createStore, normalizeProficiency, normalizeHttpUrl } from '../db.js';

test('getPoolConfig disables SSL for local hosts and sslmode=disable', () => {
  assert.equal(getPoolConfig('postgresql://user:pass@localhost:5432/portfolio').ssl, false);
  assert.equal(getPoolConfig('postgresql://user:pass@127.0.0.1:5432/portfolio').ssl, false);
  assert.equal(
    getPoolConfig('postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=disable').ssl,
    false
  );
});

test('getPoolConfig configures SSL cleanly for hosted Postgres URLs', () => {
  const neon = getPoolConfig('postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require');
  assert.deepEqual(neon.ssl, { rejectUnauthorized: false });
  assert.equal(new URL(neon.connectionString).searchParams.has('sslmode'), false);

  const verifyFull = getPoolConfig('postgresql://user:pass@db.example.com/app?sslmode=verify-full');
  assert.equal(verifyFull.ssl, undefined);
  assert.equal(new URL(verifyFull.connectionString).searchParams.get('sslmode'), 'verify-full');
});

test('createStore selects postgres when DATABASE_URL is provided and file otherwise', () => {
  const fileStore = createStore({ databaseUrl: '', dbFile: 'data/database.json' });
  assert.equal(fileStore.type, 'file');

  const pgStore = createStore({
    databaseUrl: 'postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require',
    dbFile: 'data/database.json',
  });
  assert.equal(pgStore.type, 'postgres');
});

test('normalizers clamp proficiency and reject unsafe URLs', () => {
  assert.equal(normalizeProficiency(150), 100);
  assert.equal(normalizeProficiency(2), 10);
  assert.equal(normalizeProficiency('not-a-number', 75), 75);
  assert.equal(normalizeHttpUrl('https://example.com'), 'https://example.com/');
  assert.equal(normalizeHttpUrl(''), '');
  assert.throws(() => normalizeHttpUrl('javascript:alert(1)'));
});
