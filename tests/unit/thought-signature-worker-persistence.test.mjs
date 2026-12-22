import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "9router-thinking-worker-"));
process.env.DATA_DIR = dataDir;
process.env.DB_TYPE = "sqlite";
delete process.env.DATABASE_URL;
delete process.env.DB_DRIVER;
delete process.env.WORKER_ROLE;
delete process.env.NINEROUTER_WORKER_ROLE;
delete process.env.SQLITE_MULTICORE;

const { getAdapter } = await import("../../src/lib/db/driver.js");
const { readThinking, writeThinking } = await import("../../src/lib/db/repos/thinkingRepo.js");
const db = await getAdapter();

beforeEach(() => {
  delete process.env.WORKER_ROLE;
  delete process.env.SQLITE_MULTICORE;
});

after(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("the control process can write and read thinking entries", () => {
  const change = { kind: "turn", id: "control", value: { signature: "control-signature" } };
  assert.equal(writeThinking([change]), true);
  assert.deepEqual(readThinking(change.kind, change.id), change.value);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM thinkingCache").n, 1);
});

test("SQLite multicore workers keep entries in memory and skip DB mutations", () => {
  process.env.WORKER_ROLE = "api";
  process.env.SQLITE_MULTICORE = "redis";
  const change = { kind: "turn", id: "worker", value: { signature: "worker-signature" } };
  const rowCount = db.get("SELECT COUNT(*) AS n FROM thinkingCache").n;
  assert.equal(writeThinking([change]), true);
  assert.deepEqual(readThinking(change.kind, change.id), change.value);
  assert.equal(writeThinking([{ ...change, value: null }]), true);
  assert.equal(readThinking(change.kind, change.id), null);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM thinkingCache").n, rowCount);
});
