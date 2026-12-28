import { ClientAction } from '@tt/actions';
import type { SimulationCallbacks } from './Simulation';
import { SimulationRoom } from './SimulationRoom';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), getJWT: vi.fn(), init: vi.fn() }));

vi.mock('@services', () => ({
  RoomService: { connect: mocks.connect },
  AuthService: { getJWT: mocks.getJWT },
}));
vi.mock('./Simulation', () => ({ Simulation: { init: mocks.init } }));

afterEach(() => vi.resetAllMocks());

describe('SimulationRoom initialization cleanup', () => {
  it('closes a connection that resolves after the room was abandoned', async () => {
    const controller = new AbortController();
    const close = vi.fn();
    mocks.connect.mockImplementation(() => {
      controller.abort();
      return Promise.resolve([{ close }, {}]);
    });

    await expect(
      SimulationRoom.init({} as HTMLCanvasElement, 'room', vi.fn(), vi.fn(), vi.fn(), controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    expect(mocks.init).not.toHaveBeenCalled();
  });

  it('disposes the scene owning pending reveal retries on leaving the room', async () => {
    const dispose = vi.fn();
    mocks.connect.mockResolvedValue([{ close: vi.fn(), addEventListener: vi.fn() }, {}]);
    mocks.getJWT.mockReturnValue({ code: 'client' });
    mocks.init.mockResolvedValue({ start: vi.fn(), dispose });
    const [room] = await SimulationRoom.init({} as HTMLCanvasElement, 'room', vi.fn(), vi.fn(), vi.fn());
    room.destructor();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('closes the socket if simulation initialization fails', async () => {
    const close = vi.fn();
    mocks.connect.mockResolvedValue([{ close, addEventListener: vi.fn() }, {}]);
    mocks.getJWT.mockReturnValue({ code: 'client' });
    mocks.init.mockRejectedValue(new Error('initialization failed'));

    await expect(SimulationRoom.init({} as HTMLCanvasElement, 'room', vi.fn(), vi.fn(), vi.fn())).rejects.toThrow(
      'initialization failed',
    );
    expect(close).toHaveBeenCalledOnce();
  });
});

it.each(['before', 'after'])('discards a draw queued %s leaving a room on reconnect', async timing => {
  const send = vi.fn();
  const socket = () => ({ send, readyState: 1, OPEN: 1, close: vi.fn(), addEventListener: vi.fn() });
  mocks.connect.mockResolvedValueOnce([socket(), {}]).mockResolvedValueOnce([socket(), {}]);
  mocks.getJWT.mockReturnValue({ code: 'client' });
  mocks.init.mockResolvedValue({ start: vi.fn(), dispose: vi.fn(), getCursor: () => [0, 0] });
  const connect = () => SimulationRoom.init({} as HTMLCanvasElement, 'room', vi.fn(), vi.fn(), vi.fn());
  const [first] = await connect();
  const callbacks = mocks.init.mock.calls[0][2] as SimulationCallbacks;
  const draw = () =>
    callbacks.onPickItem({ guid: 'deck' } as Parameters<SimulationCallbacks['onPickItem']>[0], 'old/1');
  if (timing === 'before') draw();
  first.destructor();
  const [second] = await connect();
  try {
    if (timing === 'after') draw();
    second.sendUpdate();
    expect(send).toHaveBeenCalledWith(JSON.stringify([{ type: ClientAction.CURSOR, payload: [0, 0] }]));
  } finally {
    second.destructor();
  }
});
