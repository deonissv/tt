import { ServerAction } from '@tt/actions';
import { SimulationRoom } from './SimulationRoom';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), getJWT: vi.fn(), init: vi.fn() }));

vi.mock('@services', () => ({
  RoomService: { connect: mocks.connect },
  AuthService: { getJWT: mocks.getJWT },
}));
vi.mock('./Simulation', () => ({ Simulation: { init: mocks.init } }));

describe('SimulationRoom initialization cleanup', () => {
  afterEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
  });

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

describe('SimulationRoom permission denial feedback', () => {
  const progress = { total: 0, loaded: 0, succeeded: 0, failed: 0 };

  function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const socket = Object.assign(new EventTarget(), { close: vi.fn(), send: vi.fn(), OPEN: 1, readyState: 1 });
    const simulation = { start: vi.fn(), getCursor: vi.fn().mockReturnValue([0, 0]) };
    mocks.connect.mockResolvedValue([socket, { downloadProgress: progress }]);
    mocks.getJWT.mockReturnValue({ code: 'client' });
    mocks.init.mockResolvedValue(simulation);
    const deny = (message = 'The room owner has disabled this action.') =>
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify([{ type: ServerAction.PERMISSION_DENIED, payload: message }]),
        }),
      );
    return { socket, simulation, deny };
  }

  afterEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it('shows the server denial, throttles repeated frames, and shows a later denial', async () => {
    const { deny, socket } = setup();
    const show = vi.fn();
    const cursors = vi.fn();
    const [room] = await SimulationRoom.init(
      {} as HTMLCanvasElement,
      'room',
      cursors,
      vi.fn(),
      vi.fn(),
      undefined,
      show,
    );
    try {
      deny();
      expect(show).toHaveBeenCalledExactlyOnceWith('The room owner has disabled this action.');
      await vi.advanceTimersByTimeAsync(1_000);
      deny();
      expect(show).toHaveBeenCalledTimes(1);
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify([{ type: ServerAction.CURSORS, payload: { other: [1, 2] } }]),
        }),
      );
      expect(cursors).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_001);
      deny('A later denied action');
      expect(show).toHaveBeenLastCalledWith('A later denied action');
      expect(show).toHaveBeenCalledTimes(2);
    } finally {
      room.destructor();
    }
  });

  it('buffers denial frames received while the simulation is loading and flushes feedback once', async () => {
    const { simulation, deny } = setup();
    let loaded!: (value: typeof simulation) => void;
    mocks.init.mockReturnValue(
      new Promise(resolve => {
        loaded = resolve;
      }),
    );
    const show = vi.fn();
    const initializing = SimulationRoom.init(
      {} as HTMLCanvasElement,
      'room',
      vi.fn(),
      vi.fn(),
      vi.fn(),
      undefined,
      show,
    );
    await Promise.resolve();
    expect(mocks.init).toHaveBeenCalledOnce();
    deny();
    deny();
    expect(show).not.toHaveBeenCalled();
    loaded(simulation);
    const [room] = await initializing;
    try {
      expect(show).toHaveBeenCalledExactlyOnceWith('The room owner has disabled this action.');
      expect(simulation.start).toHaveBeenCalledOnce();
    } finally {
      room.destructor();
    }
  });

  it('supports callers without a denial callback', async () => {
    const { deny } = setup();
    const [room] = await SimulationRoom.init({} as HTMLCanvasElement, 'room', vi.fn(), vi.fn(), vi.fn());
    try {
      expect(() => deny()).not.toThrow();
    } finally {
      room.destructor();
    }
  });
});
