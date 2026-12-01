import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import type { CursorsPld, DownloadProgressPld } from '@tt/actions';
import type { RoomDto } from '@tt/dto';
import { MimeResolver, MimeType } from '@tt/mime-resolver';
import type { Tuple } from '@tt/utils';
import { debounce, degToRad, getB64URL } from '@tt/utils';

import { HUD, ProgressLoader, Spinner, useToast } from '@components';
import { RoomService } from '@services';
import { Simulation, SimulationRoom } from '../../simulation';

import { Loader } from '@tt/loader';
import { Logger } from '@tt/logger';

export const Canvas: React.FC<{ roomCode: string }> = ({ roomCode }): React.ReactNode => {
  const { addToast } = useToast();
  const navigate = useNavigate();

  const simulationRoom = useRef<SimulationRoom>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const clientId = useRef<string>('');
  const screenCursors = useRef<CursorsPld>({});
  const simulation = useRef<Simulation>();
  const loaded = useRef(false);
  const [room, setRoom] = useState<RoomDto>();

  const [downloadProgress, setDownloadProgress] = useState<Tuple<number, 2> | null>(null);

  const [cursor, setCursor] = useState<[number, number]>([0, 0]);
  const [cursors, setCursors] = useState<CursorsPld>({});

  const onRoomClosed = useCallback(() => {
    addToast('Room has been closed');
    void navigate('/games');
  }, [addToast, navigate]);

  const onCloseRoom = useCallback(() => {
    simulationRoom.current?.closeRoom();
    onRoomClosed();
  }, [simulationRoom, onRoomClosed]);

  const updateCursors = useCallback(
    (cursor: Tuple<number, 2>, cursors: CursorsPld, screenCursors: React.MutableRefObject<CursorsPld>) => {
      const sim = simulation.current;
      if (sim instanceof Simulation) {
        screenCursors.current = Object.entries(cursors).reduce(
          (acc, [id, c]) => {
            const screenCursor = sim.getScreenCursor(c);
            acc[id] = screenCursor;
            return acc;
          },
          {
            [clientId.current]: cursor,
          },
        );
      }
    },
    [],
  );

  const onSetPickHeight = useMemo(
    () =>
      debounce((height: number) => {
        simulationRoom.current?.onSetPickHeight(height);
      }, 300),
    [],
  );

  const onSetRotateStep = useMemo(
    () =>
      debounce((step: number) => {
        simulationRoom.current?.onSetRotateStep(degToRad(step));
      }, 300),
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    let cleanup: (() => void) | undefined;
    const init = async (): Promise<[SimulationRoom, DownloadProgressPld] | null> => {
      RoomService.getRoom(roomCode)
        .then(r => {
          if (!controller.signal.aborted) setRoom(r);
        })
        .catch(_ => {
          addToast(`Failed to get room preview`);
          void navigate('/games');
          return null;
        });

      Loader.registerFileFetcher(
        Loader.cachedFileFetcher(async (url: string) => {
          const proxyRoom = /^\/proxy\/([^/]+)\//.exec(new URL(url, window.location.href).pathname)?.[1];
          if (proxyRoom && proxyRoom !== roomCode) return null;
          const response = await fetch(url, { signal: controller.signal });
          if (!response.ok) return null;
          const arrayBuffer = await response.arrayBuffer();

          const mime = MimeResolver.getMime(arrayBuffer) ?? MimeType.OBJ;
          const b64 = getB64URL(arrayBuffer);

          Logger.log(`Fetched file: ${url}`);
          return { url: b64, mime };
        }, controller.signal),
      );

      const rv = await SimulationRoom.init(
        canvas.current!,
        roomCode,
        setCursors,
        setDownloadProgress,
        onRoomClosed,
        controller.signal,
        message => addToast(message),
      ).catch(() => {
        if (controller.signal.aborted) return null;
        addToast(`Failed to initialize room`);
        void navigate('/games');
        return null;
      });

      // import('@babylonjs/inspector')
      //   .then(inspector => inspector.Inspector.Show(rv![0].simulation.scene, {}))
      //   .catch(e => {
      //     console.error(e);
      //   });

      return rv;
    };

    init()
      .then(rv => {
        if (!rv) return;
        const [sr, downloadProgress] = rv;
        if (controller.signal.aborted) {
          sr.destructor();
          return;
        }

        simulationRoom.current = sr;
        clientId.current = sr.clientId;
        simulation.current = sr.simulation;

        const handlePointerMove = () => {
          const screenCursor = [sr.simulation.scene.pointerX, sr.simulation.scene.pointerY] as Tuple<number, 2>;
          setCursor(screenCursor);
        };

        const handleMouseMove = () => {
          setCursor(sr.simulation.rawCursor);
        };

        canvas.current!.addEventListener('pointermove', handlePointerMove);
        canvas.current!.addEventListener('mousemove', handleMouseMove);

        loaded.current = true;

        if (downloadProgress && downloadProgress.succeeded !== downloadProgress.total) {
          addToast(
            `Failed to load ${downloadProgress.failed}/${downloadProgress.total} assets. Try to restart the room`,
          );
        }

        cleanup = () => {
          canvas.current?.removeEventListener('pointermove', handlePointerMove);
          canvas.current?.removeEventListener('mousemove', handleMouseMove);
          sr.destructor();
        };
      })
      .catch(() => addToast(`Failed to join room`));
    return () => {
      controller.abort();
      Loader.Assets.clear();
      cleanup?.();
    };
  }, [addToast, navigate, onRoomClosed, roomCode]);

  useEffect(() => {
    updateCursors(cursor, cursors, screenCursors);
  }, [updateCursors, cursor, cursors, screenCursors]);

  return (
    <div className="w-full h-screen m-0 p-0 !overflow-hidden">
      <HUD onCloseRoom={onCloseRoom} room={room} onSetPickHeight={onSetPickHeight} onSetRotateStep={onSetRotateStep} />
      <div>
        {Object.entries(screenCursors.current).map(([id, [x, y]]) => (
          <div
            key={id}
            className="w-3 h-3 bg-green-500 fixed pointer-events-none"
            style={{ left: `${x}px`, top: `${y}px`, backgroundColor: `#${id.substring(id.length - 6)}` }}
          ></div>
        ))}
      </div>
      <canvas ref={canvas} className="w-full h-full m-0 p-0 !overflow-hidden !border-none" />
      {!loaded.current && (
        <div className="absolute top-0 left-0 w-full h-full bg-[#33334c] flex justify-center content-center flex-wrap z-10">
          <div className="w-[500px] h-[200px]">
            <Spinner />
            {downloadProgress && (
              <ProgressLoader title={'Starting room'} loaded={downloadProgress[0]} total={downloadProgress[1]} />
            )}
          </div>
        </div>
      )}
    </div>
  );
};
