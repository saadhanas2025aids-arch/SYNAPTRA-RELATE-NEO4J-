import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  checkpointRelateGraph,
  closeRelateGraph,
  getRelateHealth,
  initRelateGraph,
  readQuery,
  RELATE_UNIQUENESS_CONSTRAINTS,
  RelateError,
  resolveRelateDbPath,
  runWriteTransaction,
  writeQuery,
} from '../src/services/relateGraphService.js';

function makeTempDbDir(prefix = 'synaptra-relate-test-') {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'graph-store');
}

test('resolveRelateDbPath rejects :memory: for persistent storage', () => {
  assert.throws(() => resolveRelateDbPath(':memory:'), /disallowed/i);
});

test('Directory initialization creates all 13 uniqueness constraints and persists across process restart', async () => {
  const dbDir = makeTempDbDir();
  try {
    const info = await initRelateGraph({ dbPath: dbDir });
    assert.equal(info.dbPath, path.resolve(dbDir));
    assert.equal(info.constraintsCount, RELATE_UNIQUENESS_CONSTRAINTS.length);
    assert.equal(fs.existsSync(dbDir), true);

    // Verify parameterized CRUD & relationship creation
    await writeQuery('MERGE (p:Product {productId: $pid}) SET p.name = $name', {
      pid: 'PROD-TEST-1',
      name: 'Test Desk',
    });
    await writeQuery('MERGE (o:Order {orderId: $oid}) SET o.customer = $cust, o.status = $st', {
      oid: 'ORD-TEST-1',
      cust: 'Acme Exports',
      st: 'sourcing',
    });
    await writeQuery(
      'MATCH (o:Order {orderId: $oid}), (p:Product {productId: $pid}) MERGE (o)-[r:REQUIRES]->(p) SET r.quantity = $qty',
      { oid: 'ORD-TEST-1', pid: 'PROD-TEST-1', qty: 42 }
    );

    const readBack = await readQuery(
      'MATCH (o:Order {orderId: $oid})-[r:REQUIRES]->(p:Product) RETURN o.customer AS customer, p.name AS product, r.quantity AS qty',
      { oid: 'ORD-TEST-1' }
    );
    assert.equal(readBack.rows.length, 1);
    assert.equal(readBack.rows[0].customer, 'Acme Exports');
    assert.equal(readBack.rows[0].product, 'Test Desk');
    assert.equal(Number(readBack.rows[0].qty), 42);

    // Uniqueness constraint enforcement on duplicate CREATE
    await assert.rejects(
      () => writeQuery('CREATE (o:Order {orderId: $oid, customer: $cust})', { oid: 'ORD-TEST-1', cust: 'Dup' }),
      (err) => err instanceof RelateError
    );

    // Explicit transaction rollback leaves no partial writes
    await assert.rejects(
      () =>
        runWriteTransaction((conn) => {
          conn.query('MERGE (v:Vendor {vendorId: $vid}) SET v.name = $name', { vid: 'VND-ROLLBACK', name: 'Should Rollback' });
          throw new Error('Simulated mid-transaction failure');
        }),
      /Simulated mid-transaction failure/
    );
    const afterRollback = await readQuery('MATCH (v:Vendor {vendorId: $vid}) RETURN v', { vid: 'VND-ROLLBACK' });
    assert.equal(afterRollback.rows.length, 0);

    // Write serialization under concurrent promises
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        writeQuery('MERGE (m:Material {materialId: $mid}) SET m.onHand = $qty', {
          mid: 'MAT-CONCURRENT',
          qty: 100 + idx,
        })
      )
    );
    const matCount = await readQuery('MATCH (m:Material {materialId: $mid}) RETURN count(m) AS c', {
      mid: 'MAT-CONCURRENT',
    });
    assert.equal(Number(matCount.rows[0].c), 1);

    const health = await getRelateHealth();
    assert.equal(health.status, 'ok');
    assert.equal(health.constraintsCount, RELATE_UNIQUENESS_CONSTRAINTS.length);
    assert.ok(health.nodeCount >= 3);

    await checkpointRelateGraph();
    await closeRelateGraph();

    // Reopen in a completely fresh Node.js child process to prove disk persistence
    const verifyScript = `
      import { Database } from '@relate/relate';
      const db = Database.open(${JSON.stringify(dbDir)});
      const conn = db.connect();
      const res = conn.query('MATCH (o:Order {orderId: $oid})-[r:REQUIRES]->(p:Product) RETURN o.customer AS customer, p.name AS product, r.quantity AS qty', { oid: 'ORD-TEST-1' });
      console.log(JSON.stringify(res.rows));
      conn.close();
      db.close();
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', verifyScript], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..'),
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, `Child process failed: ${child.stderr}`);
    const parsedRows = JSON.parse(child.stdout.trim());
    assert.equal(parsedRows.length, 1);
    assert.equal(parsedRows[0].customer, 'Acme Exports');
    assert.equal(parsedRows[0].product, 'Test Desk');
    assert.equal(Number(parsedRows[0].qty), 42);
  } finally {
    await closeRelateGraph().catch(() => {});
    fs.rmSync(path.dirname(dbDir), { recursive: true, force: true });
  }
});
