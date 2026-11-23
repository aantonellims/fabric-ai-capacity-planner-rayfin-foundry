//-----------------------------------------------------------------------
// <copyright company="Microsoft Corporation">
//        Copyright (c) Microsoft Corporation.  All rights reserved.
//        Licensed under the MIT license. See LICENSE file in the project root for full license information.
// </copyright>
//-----------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { create, browserSession, functionsService, connectorsService, resolveRayfinConfig } = vi.hoisted(() => ({
  create: vi.fn(),
  browserSession: vi.fn((options: unknown) => ({ session: options })),
  functionsService: vi.fn(() => 'functions-service'),
  connectorsService: vi.fn((options: unknown) => ({ connectors: options })),
  resolveRayfinConfig: vi.fn(),
}));

vi.mock('@microsoft/rayfin-client', () => ({
  RayfinClient: { create },
  resolveRayfinConfig,
}));
vi.mock('@microsoft/rayfin-auth', () => ({ browserSession }));
vi.mock('@microsoft/rayfin-functions', () => ({ functionsService }));
vi.mock('@microsoft/rayfin-connectors', () => ({ connectorsService }));

describe('getRayfinClient', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_RAYFIN_API_URL', '');
    vi.stubEnv('VITE_RAYFIN_PUBLISHABLE_KEY', '');
    create.mockReset();
    create.mockImplementation(() => ({ composed: true }));
    resolveRayfinConfig.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not resolve configuration when imported', async () => {
    await import('./rayfin-client');
    expect(resolveRayfinConfig).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('shares initialization across concurrent service operations without portal configuration', async () => {
    resolveRayfinConfig.mockResolvedValue({
      baseUrl: 'https://backend.example.com',
      publishableKey: 'pk-example',
    });
    const { getRayfinClient } = await import('./rayfin-client');
    const [first, second] = await Promise.all([
      getRayfinClient(),
      getRayfinClient(),
    ]);
    expect(first).toBe(second);
    expect(await getRayfinClient()).toBe(first);
    expect(resolveRayfinConfig).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('surfaces a configuration failure and permits the operation to retry', async () => {
    const failure = new Error('Runtime configuration is unavailable');
    resolveRayfinConfig.mockRejectedValueOnce(failure).mockResolvedValueOnce({
      baseUrl: 'https://backend.example.com',
      publishableKey: 'pk-example',
    });
    const { getRayfinClient } = await import('./rayfin-client');
    await expect(getRayfinClient()).rejects.toBe(failure);
    expect(create).not.toHaveBeenCalled();
    await expect(getRayfinClient()).resolves.toBeDefined();
    expect(resolveRayfinConfig).toHaveBeenCalledTimes(2);
  });

  it('constructs the client from runtime config without build-time defaults', async () => {
    resolveRayfinConfig.mockResolvedValue({
      baseUrl: 'https://runtime.example.test/',
      publishableKey: 'pk-runtime',
      runtimeConfig: {
        apiUrl: 'https://runtime.example.test/',
        publishableKey: 'pk-runtime',
      },
    });

    const { getRayfinClient } = await import('./rayfin-client');

    await expect(getRayfinClient()).resolves.toBeDefined();
    expect(resolveRayfinConfig).toHaveBeenCalledWith(
      expect.objectContaining({ apiUrl: '', publishableKey: '' })
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://runtime.example.test/',
        publishableKey: 'pk-runtime',
      })
    );
  });

  it('registers a browser session with the functions and connectors services', async () => {
    resolveRayfinConfig.mockResolvedValue({
      baseUrl: 'https://backend.example.com',
      publishableKey: 'pk-example',
    });
    const { getRayfinClient } = await import('./rayfin-client');
    await getRayfinClient();

    expect(browserSession).toHaveBeenCalledWith({ storage: true });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { session: { storage: true } },
        services: {
          functions: 'functions-service',
          connectors: {
            connectors: expect.objectContaining({
              configs: expect.objectContaining({ fuamcore: expect.anything(), capacitymetrics: expect.anything() }),
              runtime: expect.objectContaining({ fuamcore: expect.anything() }),
            }),
          },
        },
      })
    );
  });

  it('reports missing configuration after runtime resolution', async () => {
    resolveRayfinConfig.mockResolvedValue({
      runtimeConfig: {},
    });

    const { getRayfinClient } = await import('./rayfin-client');

    await expect(getRayfinClient()).rejects.toThrow(
      'Missing required Rayfin configuration'
    );
    expect(create).not.toHaveBeenCalled();
  });
});
