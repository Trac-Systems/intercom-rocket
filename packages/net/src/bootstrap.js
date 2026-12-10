export const MAX_BOOTSTRAP = 32;

const portOkay = port => Number.isInteger(port) && port > 0 && port <= 65535;
const hostOkay = host => typeof host === 'string' && host.length > 0 && host.length <= 253 && !/[\s\u0000-\u001f]/u.test(host);

export function checkBootstrap(bootstrap) {
  if (bootstrap === undefined || bootstrap === false) return;
  if (!Array.isArray(bootstrap) || bootstrap.length > MAX_BOOTSTRAP) {
    throw new RangeError('Use at most 32 swarm bootstrap addresses');
  }
  for (const address of bootstrap) {
    if (typeof address === 'string' && address.length <= 259) {
      const match = /^([^:]+):(\d{1,5})$/u.exec(address);
      if (match && hostOkay(match[1]) && portOkay(Number(match[2]))) continue;
    } else if ((typeof address === 'number' && portOkay(address)) ||
        (address && typeof address === 'object' && hostOkay(address.host) && portOkay(address.port))) continue;
    throw new TypeError('Invalid swarm bootstrap address');
  }
}

export function splitOptions(values, max, label) {
  if (!values) return undefined;
  if (values.length > max) throw new RangeError('Use at most ' + max + ' ' + label);
  const items = [];
  for (const value of values) {
    const part = value.split(',', max + 1 - items.length);
    if (items.length + part.length > max) throw new RangeError('Use at most ' + max + ' ' + label);
    items.push(...part);
  }
  return items;
}
