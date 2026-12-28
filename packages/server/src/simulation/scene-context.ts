import { AsyncLocalStorage } from 'node:async_hooks';
import type { Scene } from '@babylonjs/core';
import { Loader } from '@tt/loader';

// Babylon defaults to the last created scene, which can belong to another room.
export const sceneContext = new AsyncLocalStorage<Scene>();
Loader.sceneProvider = () => sceneContext.getStore();
