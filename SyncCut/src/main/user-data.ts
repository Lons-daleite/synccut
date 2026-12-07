import {existsSync} from 'node:fs';
import path from 'node:path';
import {legacyBrand} from '../shared/legacy-brand';

export function appEnvironment(key: string, env: NodeJS.ProcessEnv = process.env) {
 return env[`SYNCCUT_${key}`] ?? env[`${legacyBrand.toUpperCase()}_${key}`];
}

export function userDataPath(base: string, env: NodeJS.ProcessEnv = process.env) {
 const override = appEnvironment('USER_DATA', env);
 if (override) return path.resolve(override);
 const suffix = env.SYNCCUT_PROFILE === 'independent' ? '-Independent' : '';
 const current = path.resolve(base, 'SyncCut' + suffix);
 const previous = path.resolve(base, legacyBrand + suffix);
 return existsSync(current) || !existsSync(previous) ? current : previous;
}
