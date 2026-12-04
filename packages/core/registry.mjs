export class ConnectorRegistry {
  #entries = new Map();
  register(manifest, adapter) {
    if (!manifest || typeof manifest.id !== 'string' || !/^[a-z0-9-]+$/.test(manifest.id) || !['browser','server'].includes(manifest.environment) || manifest.version !== 1) throw new Error('Invalid connector manifest');
    if (this.#entries.has(manifest.id)) throw new Error('Duplicate connector');
    this.#entries.set(manifest.id, {manifest: Object.freeze({...manifest}), adapter});
  }
  list() { return [...this.#entries.values()].map(x => ({...x.manifest, available: typeof x.adapter?.execute === 'function'})); }
  async execute(id, input, context) {
    const entry = this.#entries.get(id);
    if (!entry || typeof entry.adapter?.execute !== 'function') throw new Error('Connector unavailable');
    if (!context?.actorId || context.environment !== entry.manifest.environment || !context.grants?.includes(id)) throw new Error('Access denied');
    return entry.adapter.execute(input, context);
  }
}
