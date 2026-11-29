import DHT from 'hyperdht';

let offset = 0;
export function localPort() {
  const port = 59850 + offset;
  offset = (offset + 1) % 50;
  return port;
}

export async function createTestnet(size = 3, { portFor = localPort } = {}) {
  const host = '127.0.0.1';
  const nodes = [];
  let bootstrap = [];
  const destroy = async () => {
    for (const node of nodes.reverse()) await node.destroy();
    nodes.length = 0;
  };
  try {
    for (let i = 0; i < size; i++) {
      const port = portFor(i);
      const node = new DHT({ ephemeral: false, firewalled: false, bootstrap, host, port });
      nodes.push(node);
      await node.fullyBootstrapped();
      if (!bootstrap.length) bootstrap = [{ host, port }];
    }
    return {
      bootstrap, destroy,
      createNode(options = {}) {
        const node = new DHT({ ...options, ephemeral: true, host, bootstrap, port: localPort() });
        nodes.push(node);
        return node;
      },
    };
  } catch (error) {
    await destroy();
    throw error;
  }
}
