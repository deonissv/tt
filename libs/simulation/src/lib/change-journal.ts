/**
 * Container-level change tracking (phase-2 seam).
 *
 * Journals and dirty bookkeeping live in the sim container, never in persisted
 * data (constraint C2). Behavior functions mark the GUIDs they write; the room
 * loop drains the journal per tick to decide which actors need re-diffing.
 */
export class ActorChangeJournal {
  private readonly changed = new Set<string>();

  mark(guid: string): void {
    this.changed.add(guid);
  }

  /** Returns and clears every GUID marked since the last drain. */
  drain(): string[] {
    const drained = [...this.changed];
    this.changed.clear();
    return drained;
  }

  get size(): number {
    return this.changed.size;
  }
}
