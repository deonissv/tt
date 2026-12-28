import { ArcRotateCamera, KeyboardEventTypes, KeyboardInfo, NullEngine, Scene, Vector3 } from '@babylonjs/core';
import { CameraKeyboardMoveInput } from './cameraKeyboardMoveInput';

it('detaches keyboard controls and clears held movement when leaving a simulation', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const camera = new ArcRotateCamera('camera', 0, 1, 10, Vector3.Zero(), scene);
  const input = new CameraKeyboardMoveInput(1);
  camera.inputs.clear();
  camera.inputs.add(input);
  camera.inputs.attachElement();
  const key = new KeyboardInfo(KeyboardEventTypes.KEYDOWN, { code: 'KeyW' } as KeyboardEvent);
  scene.onKeyboardObservable.notifyObservers(key);
  input.checkInputs();
  expect(camera.target.x).toBe(-1);
  camera.detachControl();
  scene.onKeyboardObservable.notifyObservers(key);
  camera.inputs.attachElement();
  input.checkInputs();
  expect(camera.target.x).toBe(-1);
  scene.dispose();
  expect(scene.isDisposed).toBe(true);
  engine.dispose();
});
