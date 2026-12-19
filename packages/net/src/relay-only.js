import Hyperswarm from 'hyperswarm';
import { checkBootstrap } from './bootstrap.js';
import { homeRouterSwarmOptions } from './home-router.js';
import BlindRelay from '../vendor/intercom-blind-relay/index.js';
import { loadOrCreateSwarmKeyPair } from './keys.js';

/** Limits for a relay that carries Relay audio and video for peers that cannot connect directly. The Intercom
 * defaults (8 MiB/s for all links together) suit chat and market data; one relayed video viewer needs ~0.2 MiB/s. */
export const MEDIA_RELAY_LIMITS = Object.freeze({
  maxClients: 4096,
  maxSessions: 2048,
  maxSessionsPerPeer: 64,
  maxPending: 2048,
  rateBytesPerSecond: 64 * 1024 * 1024,
  rateBurstBytes: 128 * 1024 * 1024,
});

/**
 * A blind relay without a Rocket node: no store, no channels. It keeps the data directory's Hyperswarm key, so
 * clients that list the relay key reach it unchanged, and forwards end-to-end encrypted links only.
 * @param {{dataDir: string, port?: number, limits?: object, bootstrap?: Array<string|{host: string, port: number}>,
 *   homeRouter?: boolean, createSwarm?: (options: object) => Hyperswarm}} options
 */
export async function startRelayOnly({ dataDir, port, bootstrap, limits = MEDIA_RELAY_LIMITS, homeRouter = false,
  createSwarm = options => new Hyperswarm(options) }) {
  checkBootstrap(bootstrap);
  const keyPair = loadOrCreateSwarmKeyPair(dataDir);
  const options = { keyPair, ...(port !== undefined && { port }), ...(bootstrap && { bootstrap }) };
  const swarm = createSwarm(homeRouterSwarmOptions(options, homeRouter));
  const relay = new BlindRelay({ swarm }, { ...limits, serve: true, relays: [] });
  try {
    await relay.start();
    await swarm.listen();
  } catch (error) {
    await relay.stop().catch(() => {});
    await swarm.destroy().catch(() => {});
    throw error;
  }
  let closed = null;
  return {
    key: keyPair.publicKey.toString('hex'),
    // HyperDHT binds a random port when the asked one is taken; report the one it really uses.
    port: () => swarm.dht.localAddress?.()?.port ?? null,
    swarm,
    stats: () => ({ ...relay.stats(), connections: swarm.connections.size }),
    close: () => closed ??= relay.stop().finally(() => swarm.destroy()),
  };
}
