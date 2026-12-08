import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUILD_INFO } from '@rayfin-app/shared';

// The registration of the app's functions, read without the Rayfin host: each `udf.func(name, handler)` lands here.
const registered = vi.hoisted(() => new Map<string, (...args: any[]) => Promise<any>>());

vi.mock('@microsoft/fabric-user-data-functions', () => ({
  AudienceType: { Fabric: 'Fabric', AzureAI: 'AzureAI' },
  UserDataFunctions: class {
    func(name: string, handler: (...args: any[]) => Promise<any>) {
      registered.set(name, handler);
    }
  },
}));

const GUID = 'fab1c00d-0000-4000-8000-00000000000d';
const OTHER = 'fab1c014-0000-4000-8000-000000000014';
const URI = 'https://trd-0abc0abc0abc0abc0a.z7.kusto.fabric.microsoft.com';

/** A function context that holds only these secrets; one that is not there reads as undefined, like an unset secret. */
function context(secrets: Record<string, string>, tokens: Record<string, string> = { Fabric: 'token' }) {
  return { Tokens: tokens, getSecret: (name: string) => secrets[name] };
}

const ACCELERATOR = {
  CAPACITY_EVENTS_QUERY_URI: URI,
  CAPACITY_EVENTS_DATABASE: 'Capacity Utilization',
  CAPACITY_EVENTS_TENANT_ID: '11111111-2222-3333-4444-555555555555',
  CAPACITY_EVENTS_CLIENT_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  CAPACITY_EVENTS_CLIENT_SECRET: 'Zk8Q~fake-client_secret.value-123',
};

const call = async (name: string, ...args: unknown[]) => {
  const handler = registered.get(name);
  if (!handler) throw new Error(`${name} is not registered`);
  return handler(...args);
};

describe('the functions of the app', () => {
  const doFetch = vi.fn<typeof fetch>();

  beforeEach(async () => {
    vi.stubGlobal('fetch', doFetch);
    doFetch.mockReset();
    doFetch.mockRejectedValue(new Error('no network in this test'));
    if (registered.size === 0) await import('./function_app.js');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers the five that were there and the two that report how the app is set up', () => {
    expect([...registered.keys()].sort()).toEqual(
      ['agentTurn', 'allowedModels', 'buildInfo', 'capacityEventOperations', 'capacityEventsStatus', 'fabricIq', 'listCapacities'].sort()
    );
  });

  describe('allowedModels', () => {
    it('says which models the secret allows, in lower case: a list, every model, or none', async () => {
      expect(await call('allowedModels', context({ ALLOWED_MODEL_IDS: `${OTHER.toUpperCase()}, "${GUID}"` }))).toEqual({
        mode: 'list',
        ids: [OTHER, GUID].sort(),
      });
      expect(await call('allowedModels', context({ ALLOWED_MODEL_IDS: '*' }))).toEqual({ mode: 'all', ids: [] });
      expect(await call('allowedModels', context({ ALLOWED_MODEL_IDS: '"*"' }))).toEqual({ mode: 'all', ids: [] });
    });

    it('says not-configured when the secret is missing, blank or holds no id, and when reading it fails', async () => {
      for (const secrets of [{}, { ALLOWED_MODEL_IDS: '' }, { ALLOWED_MODEL_IDS: '  \r\n' }, { ALLOWED_MODEL_IDS: 'nonsense' }]) {
        expect(await call('allowedModels', context(secrets)), JSON.stringify(secrets)).toEqual({ mode: 'not-configured', ids: [] });
      }
      const failing = {
        Tokens: {},
        getSecret: () => {
          throw new Error('the secret store is not reachable');
        },
      };
      expect(await call('allowedModels', failing)).toEqual({ mode: 'not-configured', ids: [] });
    });

    it('reads nothing but that secret and calls nobody', async () => {
      const read: string[] = [];
      await call('allowedModels', { Tokens: {}, getSecret: (name: string) => (read.push(name), undefined) });
      expect(read).toEqual(['ALLOWED_MODEL_IDS']);
      expect(doFetch).not.toHaveBeenCalled();
    });
  });

  describe('fabricIq', () => {
    const request = { tool: 'GetSemanticModelSchema', argsJson: JSON.stringify({ artifactId: GUID }) };

    it('refuses every model, with the code not-configured, while the allow-list is not set, and sends nothing', async () => {
      for (const secrets of [{}, { ALLOWED_MODEL_IDS: '' }, { ALLOWED_MODEL_IDS: 'a typo' }]) {
        const result = await call('fabricIq', request, context(secrets));
        expect(result, JSON.stringify(secrets)).toMatchObject({ ok: false, code: 'not-configured' });
        expect(result.message).toMatch(/allow-list .* not set/);
        expect(result.message).toMatch(/deploy(ed)? .*again/s);
      }
      expect(doFetch).not.toHaveBeenCalled();
    });

    it('refuses a model that is not on the list with not-allowed wording, and lets a listed one through to Fabric IQ', async () => {
      const refused = await call('fabricIq', { ...request, argsJson: JSON.stringify({ artifactId: OTHER }) }, context({ ALLOWED_MODEL_IDS: GUID }));
      expect(refused).toMatchObject({ ok: false, code: 'bad_request' });
      expect(refused.message).toMatch(/not on the list of models this app may read/);
      expect(doFetch).not.toHaveBeenCalled();

      await call('fabricIq', request, context({ ALLOWED_MODEL_IDS: GUID }));
      expect(doFetch).toHaveBeenCalled();
    });

    it('lets every model through to Fabric IQ for the star', async () => {
      await call('fabricIq', { ...request, argsJson: JSON.stringify({ artifactId: OTHER }) }, context({ ALLOWED_MODEL_IDS: '*' }));
      expect(doFetch).toHaveBeenCalled();
    });
  });

  describe('capacityEventOperations', () => {
    const window = { fromUtc: new Date(Date.now() - 600_000).toISOString(), toUtc: new Date(Date.now() - 300_000).toISOString() };
    const request = { model: GUID, ...window };

    it('says the app is not connected when no accelerator is set, whatever the allow-list says', async () => {
      const result = await call('capacityEventOperations', request, context({ ALLOWED_MODEL_IDS: GUID }));
      expect(result).toMatchObject({ ok: false, code: 'not-configured' });
      expect(result.message).toMatch(/accelerator/);
    });

    it('refuses every model, with the code not-configured and the allow-list message, while the allow-list is not set, and signs in nowhere', async () => {
      for (const extra of [{}, { ALLOWED_MODEL_IDS: '' }, { ALLOWED_MODEL_IDS: 'a typo' }]) {
        const result = await call('capacityEventOperations', request, context({ ...ACCELERATOR, ...extra }));
        expect(result, JSON.stringify(extra)).toMatchObject({ ok: false, code: 'not-configured', operations: [] });
        expect(result.message).toMatch(/allow-list .* not set/);
      }
      expect(doFetch).not.toHaveBeenCalled();
    });

    it('refuses a model that is not on the list with not-allowed, before it signs in', async () => {
      const result = await call('capacityEventOperations', { ...request, model: OTHER }, context({ ...ACCELERATOR, ALLOWED_MODEL_IDS: GUID }));
      expect(result).toMatchObject({ ok: false, code: 'not-allowed' });
      expect(doFetch).not.toHaveBeenCalled();
    });

    it('signs in for a model on the list, with the one answer it gets from the database', async () => {
      doFetch.mockRejectedValue(new TypeError('fetch failed'));
      const result = await call('capacityEventOperations', request, context({ ...ACCELERATOR, ALLOWED_MODEL_IDS: GUID.toUpperCase() }));
      expect(result).toMatchObject({ ok: false, code: 'no-token' });
      expect(doFetch).toHaveBeenCalledTimes(1);
      expect(String(doFetch.mock.calls[0][0])).toContain('login.microsoftonline.com');
    });
  });

  describe('buildInfo', () => {
    it('answers with the version and the commit of BUILD_INFO, and nothing else', async () => {
      expect(await call('buildInfo')).toEqual({ version: BUILD_INFO.version, commit: BUILD_INFO.commit });
      expect(doFetch).not.toHaveBeenCalled();
    });
  });
});
