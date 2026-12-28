import type { Tuple } from '@babylonjs/core';
import type { ClientActionMsg } from '@tt/actions';
import { ClientAction } from '@tt/actions';
import { Logger } from '@tt/logger';
import { Capability } from '@tt/rules';
import { can } from './actor-rules';
import type { Client } from '../rooms/client';
import type { ServerBase } from './actors';
import { dropActor } from './behaviors/card-deck';

export class ActionHandler {
  actors: ServerBase[] = [];
  client: Client;
  private readonly disconnected = new WeakSet<Client>();

  handleActions(actions: ClientActionMsg[], actors: ServerBase[], client: Client): Promise<void> {
    this.actors = actors;
    this.client = client;
    return Promise.all(actions.map(msg => Promise.resolve(this.handleAction(msg)))).then(() => undefined);
  }

  handleAction(msg: ClientActionMsg): void | Promise<void> {
    switch (msg.type) {
      case ClientAction.PICK_ACTOR:
        this.handlePickActor(msg.payload, msg.dragId);
        break;
      case ClientAction.RELEASE_ACTOR:
        if (msg.cancel) this.heldActor(msg.payload)?.release();
        else this.handleReleaseActor(msg.payload);
        break;
      case ClientAction.MOVE_ACTOR:
        this.handleMoveActor(msg.payload.guid, msg.payload.position);
        break;
      case ClientAction.PICK_ITEM:
        return this.handlePickItem(msg.payload, msg.dragId);
      case ClientAction.ROLL:
        this.handleRoll(msg.payload);
        break;
      case ClientAction.SHUFFLE:
        this.handleShuffle(msg.payload);
        break;
      case ClientAction.FLIP:
        this.handleFlip(msg.payload);
        break;
      case ClientAction.CW:
        this.handleRotateCW(msg.payload);
        break;
      case ClientAction.CCW:
        this.handleRotateCCW(msg.payload);
        break;
      case ClientAction.SET_PICK_HEIGHT:
        this.handleSetPickHeight(msg.payload);
        break;
      case ClientAction.SET_ROTATION_STEP:
        this.handleSetRotationStep(msg.payload);
        break;
    }
  }

  async handlePickItem(guid: string, dragId?: string): Promise<void> {
    const actor = this.containerTarget(guid);
    if (!actor || !can(actor, Capability.Container, { code: this.client.code })) return;
    try {
      // A reconnect has the same player code but a different connection and drag.
      const owner = this.client;
      const { code, pickHeight } = owner;
      const connected = () => !this.disconnected.has(owner);
      const drawn = await actor.pickItem(code, pickHeight, dragId, owner.connectionId, connected);
      if (drawn && drawn.dragId === dragId && this.ownsHold(drawn, owner)) {
        if (this.disconnected.has(owner)) drawn.release();
        else drawn.holdOwner = owner.connectionId;
      }
    } catch (error) {
      Logger.error(`Failed to draw from container ${guid}`, error);
    }
  }

  handlePickActor(guid: string, dragId?: string) {
    const actor = this.liveActor(guid);
    if (actor?.picked === null && can(actor, Capability.Pickable, { code: this.client.code })) {
      actor.pick(this.client.code, this.client.pickHeight, undefined, dragId);
      actor.holdOwner = this.client.connectionId;
    }
  }

  private liveActor(guid: string) {
    return this.actors.find(actor => actor.guid === guid && !actor.isDisposed());
  }

  private ownsHold(actor: ServerBase, client: Client) {
    // A surviving deck and a transferred card can both answer to the deck GUID.
    return actor.picked === client.code && (!actor.holdOwner || actor.holdOwner === client.connectionId);
  }

  private heldActor(guid: string) {
    return this.actors.find(
      a => !a.isDisposed() && this.ownsHold(a, this.client) && (a.guid === guid || a.heldFromGuid === guid),
    );
  }

  private containerTarget(guid: string) {
    // Until the spawn arrives, the drawer still addresses the deck. Resolve
    // their transferred hold first, even if other players can still draw from it.
    return this.heldActor(guid) ?? this.liveActor(guid);
  }

  private orientationTarget(guid: string) {
    // Hover commands may target an unheld actor. Only the current owner can
    // use a transferred hold, including commands sent with the old deck GUID.
    return this.heldActor(guid) ?? this.actors.find(a => a.guid === guid && !a.isDisposed() && a.picked === null);
  }

  handleReleaseActor(guid: string) {
    const actor = this.heldActor(guid);
    if (!actor || actor.releasePendingDraw()) return;
    dropActor(actor);
  }

  releaseHeld(client: Client, actors: ServerBase[]): void {
    this.disconnected.add(client);
    for (const actor of actors) {
      if (this.ownsHold(actor, client)) actor.release();
    }
  }

  handleMoveActor(guid: string, position: Tuple<number, 2>) {
    this.heldActor(guid)?.move(...position);
  }
  handleRoll(guid: string) {
    const actor = this.liveActor(guid);
    if (actor && can(actor, Capability.Rollable, { code: this.client.code })) actor.roll();
  }

  handleShuffle(guid: string) {
    const actor = this.containerTarget(guid);
    if (actor && can(actor, Capability.Shuffleable, { code: this.client.code })) actor.shuffle();
  }

  handleFlip(guid: string) {
    const actor = this.orientationTarget(guid);
    if (actor && can(actor, Capability.Flippable, { code: this.client.code })) actor.flip();
  }

  handleRotateCW(guid: string) {
    const actor = this.orientationTarget(guid);
    if (actor && can(actor, Capability.Rotatable, { code: this.client.code })) actor.rotateCW(this.client.rotationStep);
  }

  handleRotateCCW(guid: string) {
    const actor = this.orientationTarget(guid);
    if (actor && can(actor, Capability.Rotatable, { code: this.client.code }))
      actor.rotateCCW(this.client.rotationStep);
  }

  handleSetPickHeight(height: number) {
    this.client.pickHeight = height;
  }

  handleSetRotationStep(step: number) {
    this.client.rotationStep = step;
  }
}
