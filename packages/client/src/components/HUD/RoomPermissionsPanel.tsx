import { useEffect, useState } from 'react';
import { RoomService } from '@services';
import { ROOM_PERMISSION_OPTIONS, type RoomPermissions } from '@tt/actions';
import type { RoomDto } from '@tt/dto';

export const RoomPermissionsPanel: React.FC<{ room: RoomDto }> = ({ room }) => {
  const [permissions, setPermissions] = useState<RoomPermissions>(room.permissions);
  const [busy, setBusy] = useState(true);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState('Loading permissions…');

  useEffect(() => {
    let active = true;
    void RoomService.getRoom(room.code)
      .then(current => {
        if (!active) return;
        setPermissions(current.permissions);
        setReady(true);
        setStatus('');
      })
      .catch(() => {
        if (active) setStatus('Could not load permissions. Close the menu and try again.');
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [room.code]);

  const save = async () => {
    setBusy(true);
    setStatus('Saving permissions…');
    try {
      const saved = await RoomService.updatePermissions(room.code, permissions);
      setPermissions(saved);
      setStatus('Permissions saved. Changes apply immediately.');
    } catch {
      setStatus('Could not save permissions. Your changes are still here. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="px-4 pb-4" aria-labelledby="room-permissions-title">
      <h5 id="room-permissions-title" className="text-xl font-bold">
        Player permissions
      </h5>
      <p className="text-sm mb-3">Choose what players can do. You always have full access.</p>
      <fieldset disabled={busy || !ready}>
        <legend className="sr-only">Allowed player actions</legend>
        {ROOM_PERMISSION_OPTIONS.map(({ key, label, description }) => (
          <label key={key} className="flex items-start gap-3 py-2 cursor-pointer">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4"
              checked={permissions?.[key] ?? true}
              onChange={event => {
                setPermissions(previous => ({ ...previous, [key]: event.target.checked }));
                setStatus('Unsaved changes');
              }}
            />
            <span>
              <span className="font-bold">{label}</span>
              <span className="block text-sm">{description}</span>
            </span>
          </label>
        ))}
        <p className="text-sm my-2">Drawing also requires moving objects to be allowed.</p>
        <button
          type="button"
          className="w-full bg-accent text-black font-bold p-3 disabled:opacity-50"
          onClick={() => void save()}
        >
          {busy && ready ? 'Saving…' : 'Save permissions'}
        </button>
      </fieldset>
      <p role="status" className="text-sm mt-2">
        {status}
      </p>
    </section>
  );
};
