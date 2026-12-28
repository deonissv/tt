export class ActorChangeJournal {
  private readonly changed = new Set<string>();

  mark(guid: string): void {
    this.changed.add(guid);
  }

  drain(): string[] {
    const drained = [...this.changed];
    this.changed.clear();
    return drained;
  }

  get size(): number {
    return this.changed.size;
  }
}
