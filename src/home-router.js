import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readConfig, writeConfig } from '../packages/social-addon/src/files.js';

export function rocketDataDir(data) {
  return resolve(data ?? process.env.ROCKET_DATA ?? join(homedir(), '.intercom-rocket'));
}

export function homeRouterSetting(dataDir, enable) {
  const config = readConfig(dataDir);
  if (enable !== undefined && enable !== config.homeRouter) writeConfig(dataDir, { ...config, homeRouter: enable });
  return { homeRouter: (enable ?? config.homeRouter) === true, appliesAfterRestart: true };
}
