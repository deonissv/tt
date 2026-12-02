import { MessageChannel } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';

import { ClientAction } from '@tt/actions';

import { WorkerSimRoomHandle } from './worker-sim-room-handle';
import type { SimRoomCommand, SimRoomRequest } from './sim-room-protocol';

/**
 * Drives the main-thread worker bridge over a MessagePort pair — no thread
 * spawned. The far port plays the worker-side host per the protocol.
 */
describe('WorkerSimRoomHandle', () => {
  interface FakeWorker {
    handle: WorkerSimRoomHandle;
    received: SimRoomCommand[];
    workerSidePort: MessagePort;
  }

  function buildFakeWorker(): FakeWorker {
    const channel = new MessageChannel();
    const received: SimRoomCommand[] = [];
    const handle = new WorkerSimRoomHandle({
      postMessage: command => channel.port1.postMessage(command),
      on: (event: 'message' | 'error' | 'exit', listener: (data: SimRoomRequest) => void) => {
        interface LoosePort {
          on(event: string, listener: (...args: unknown[]) => void): unknown;
        }
        (channel.port1 as unknown as LoosePort).on(event, listener as (...args: unknown[]) => void);
      },
      terminate: () => {
        channel.port1.close();
        channel.port2.close();
        return Promise.resolve(0);
      },
    });
    channel.port2.on('message', (command: SimRoomCommand) => {
      received.push(command);
      if (command.kind === 'init') {
        channel.port2.postMessage({ kind: 'initialized' } satisfies SimRoomRequest);
      }
    });
    return { handle, received, workerSidePort: channel.port2 };
  }

  const alice = { userId: 1, username: 'alice', code: 'alice-code', roleId: 0 };

  it('resolves init when the worker reports initialized and forwards commands verbatim', async () => {
    const { handle, received } = buildFakeWorker();
    const requests: SimRoomRequest[] = [];
    handle.onRequest = request => requests.push(request);

    const init = handle.init({ kind: 'init', simSave: { actorStates: [] } });
    handle.clientJoined(alice);
    handle.clientMessage(alice.code, [{ type: ClientAction.CURSOR, payload: [1, 2] }]);
    handle.clientLeft(alice.code);
    handle.closeRoom();
    await init;

    expect(received.map(command => command.kind)).toEqual([
      'init',
      'client-joined',
      'client-message',
      'client-left',
      'close-room',
    ]);
    expect(received[1]).toEqual({ kind: 'client-joined', client: alice });
    expect(requests).toEqual([]);
    handle.dispose();
  });

  it('rejects init when the worker reports init-failed', async () => {
    const { handle, workerSidePort } = buildFakeWorker();
    workerSidePort.removeAllListeners('message');
    workerSidePort.on('message', () => {
      workerSidePort.postMessage({ kind: 'init-failed', message: 'havok exploded' });
    });

    await expect(handle.init({ kind: 'init' })).rejects.toThrow('havok exploded');
    handle.dispose();
  });

  it('caches the init promise so only one init command is sent', async () => {
    const { handle, received } = buildFakeWorker();

    await Promise.all([handle.init({ kind: 'init' }), handle.init({ kind: 'init' })]);

    expect(received.filter(command => command.kind === 'init').length).toBe(1);
    handle.dispose();
  });

  it('forwards host requests to onRequest', async () => {
    const { handle, workerSidePort } = buildFakeWorker();
    const requests: SimRoomRequest[] = [];
    handle.onRequest = request => requests.push(request);
    await handle.init({ kind: 'init' });

    workerSidePort.postMessage({
      kind: 'send-to',
      code: alice.code,
      msgs: [{ type: ClientAction.CLOSE, payload: null }],
    } satisfies SimRoomRequest);
    await vi.waitFor(() => expect(requests.length).toBe(1));

    expect(requests[0].kind).toBe('send-to');
    handle.dispose();
  });
});
