import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { INTERCOM_VERSION } from '../src/intercom/constants.js';

const base = { INTERCOM_TOKEN: 't', INTERCOM_APP_ID: 'a', HASH_SECRET: 's' };

describe('config', () => {
  it('applies defaults and always binds to loopback', () => {
    const c = loadConfig({ ...base, HOST: '0.0.0.0' });
    expect(c.host).toBe('127.0.0.1');
    expect(c.intercomRps).toBe(8);
    expect(c.intercomConcurrency).toBe(4);
    expect(c.retentionMonths).toBe(13);
    expect(c.intercomBaseUrl).toBe('https://api.intercom.io');
    expect(c.anthropicApiKey).toBeNull();
  });

  it('maps regions to base URLs', () => {
    expect(loadConfig({ ...base, INTERCOM_REGION: 'eu' }).intercomBaseUrl).toBe('https://api.eu.intercom.io');
    expect(loadConfig({ ...base, INTERCOM_REGION: 'AU' }).intercomBaseUrl).toBe('https://api.au.intercom.io');
    expect(() => loadConfig({ ...base, INTERCOM_REGION: 'mars' })).toThrow(ConfigError);
  });

  it('rejects missing or placeholder secrets unless told otherwise', () => {
    expect(() => loadConfig({})).toThrow(/INTERCOM_TOKEN/);
    expect(() => loadConfig({ ...base, HASH_SECRET: 'changeme' })).toThrow(/HASH_SECRET/);
    expect(loadConfig({}, { requireSecrets: false }).intercomToken).toBe('');
  });

  it('rejects out of range numbers', () => {
    expect(() => loadConfig({ ...base, INTERCOM_RPS: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, PORT: 'abc' })).toThrow(ConfigError);
  });

  it('pins the Intercom API version in one constant', () => {
    expect(INTERCOM_VERSION).toBe('2.18');
  });
});
