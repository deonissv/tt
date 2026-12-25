const assert = require('node:assert/strict');
const { on } = require('node:events');
const { join } = require('node:path');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');

for (const environment of ['test', 'production']) {
  test(`compiled simulation worker runs a room in ${environment}`, { timeout: 60000 }, async t => {
    const worker = new Worker(join(__dirname, '../../../build/sim-worker.js'), {
      env: { ...process.env, NODE_ENV: environment },
      workerData: { config: { roomId: 1, code: 'room', authorId: 1, savingDelay: 1000, stateTickDelay: 33 } },
    });
    t.after(() => worker.terminate());
    const messages = on(worker, 'message', { signal: t.signal, close: ['exit'] });
    async function receive(kind) {
      for (let event = await messages.next(); !event.done; event = await messages.next()) {
        const [message] = event.value;
        assert.notEqual(message.kind, 'init-failed', message.message);
        if (message.kind === kind) return message;
      }
      assert.fail(`Worker exited before ${kind}`);
    }

    worker.postMessage({ kind: 'init', simSave: { actorStates: [] } });
    await receive('initialized');
    const client = { userId: 1, username: 'alice', code: 'alice', roleId: 0 };
    worker.postMessage({ kind: 'client-joined', joinId: 1, client });
    assert.equal((await receive('state')).throughJoinId, 1);
    worker.postMessage({ kind: 'close-room' });
    assert.deepEqual((await receive('save-final-state')).save.actorStates, []);
    worker.postMessage({ kind: 'finalize-close' });
    await receive('close-room');
  });
}
