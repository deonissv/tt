import { RoomPermissionsPanel } from './RoomPermissionsPanel';
import { Slider } from '../Slider';
import ExitToApp from '@mui/icons-material/ExitToApp';
import RoomPreferencesIcon from '@mui/icons-material/RoomPreferences';
import { AuthService } from '@services';
import { PICK_HIGHT, ROTATION_STEP } from '@tt/actors';
import type { RoomDto } from '@tt/dto';
import { radToDeg } from '@tt/utils';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

export interface HUDProps {
  room?: RoomDto;
  onCloseRoom: () => void;
  onSetPickHeight: (height: number) => void;
  onSetRotateStep: (step: number) => void;
}

export const HUD: React.FC<HUDProps> = ({ onCloseRoom, room, onSetPickHeight, onSetRotateStep }): React.ReactNode => {
  const navigate = useNavigate();
  const menu = useRef<HTMLDialogElement>(null);
  const [simOptions, setSimOptions] = useState(false);
  useEffect(() => {
    if (simOptions) menu.current?.showModal();
  }, [simOptions]);

  const [pickHeight, setPickHeight] = useState(PICK_HIGHT);
  const [rotateStep, setRotateStep] = useState(radToDeg(ROTATION_STEP));

  const showStopRoom = useMemo(() => {
    return !!room && AuthService.getJWT()?.sub === room.authorId;
  }, [room]);

  const toggleOptions = useCallback(() => {
    setSimOptions(prev => !prev);
  }, []);

  const onBgClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget) return;
      toggleOptions();
    },
    [toggleOptions],
  );

  const onLeaveRoom = useCallback(() => {
    void navigate('/games');
  }, [navigate]);

  const onSetPickHeightChange = useCallback(
    (value: number) => {
      setPickHeight(value);
      onSetPickHeight(value);
    },
    [setPickHeight, onSetPickHeight],
  );

  const onSetRotateStepChange = useCallback(
    (value: number) => {
      setRotateStep(value);
      onSetRotateStep(value);
    },
    [setRotateStep, onSetRotateStep],
  );

  return (
    <>
      <button
        type="button"
        aria-label="Open room menu"
        onClick={toggleOptions}
        className="z-20 fixed right-5 top-5 text-white rounded-lg outline outline-2 outline-offset-2 outline-transparent hover:outline-white focus-visible:outline-white"
      >
        <RoomPreferencesIcon fontSize="large" />
      </button>
      <button
        type="button"
        aria-label="Leave room"
        onClick={onLeaveRoom}
        className="z-20 fixed left-5 top-5 text-white rounded-lg outline outline-2 outline-offset-2 outline-transparent hover:outline-white focus-visible:outline-white"
      >
        <ExitToApp fontSize="large" />
      </button>
      {simOptions && (
        <dialog
          ref={menu}
          aria-label="Room menu"
          onCancel={() => setSimOptions(false)}
          className="z-20 fixed m-0 top-0 left-0 w-full max-w-none h-full max-h-none bg-transparent text-inherit open:flex justify-center items-center"
          onClick={onBgClick}
        >
          <div
            className="z-20 w-[500px] max-w-[95vw] max-h-[90vh] overflow-y-auto bg-light-blue"
            onKeyDown={event => {
              if (event.key === 'Escape') setSimOptions(false);
            }}
          >
            <button
              type="button"
              className="float-right p-3"
              onClick={toggleOptions}
              autoFocus
              aria-label="Close room menu"
            >
              Close
            </button>
            <h4 className="text-center !text-2xl !font-bold mb-6">Room menu</h4>
            <div className="w-full mb-5 p-3">
              <Slider
                min={0.3}
                max={3}
                step={0.1}
                label="Actor pick height"
                value={pickHeight}
                onChange={onSetPickHeightChange}
              />
              <Slider
                min={5}
                max={90}
                step={5}
                label="Actor rotate step"
                value={rotateStep}
                onChange={onSetRotateStepChange}
              />
            </div>
            {showStopRoom && room && <RoomPermissionsPanel room={room} />}
            {showStopRoom && (
              <button
                className="relative bottom-0 w-full bg-accent text-black hover:font-bold text-lg uppercase font-bold py-5 transition duration-300 ease-in-out shadow-md hover:shadow-xl"
                onClick={onCloseRoom}
              >
                Stop room
              </button>
            )}
          </div>
        </dialog>
      )}
    </>
  );
};
