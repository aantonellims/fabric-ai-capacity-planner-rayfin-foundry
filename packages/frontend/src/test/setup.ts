//-----------------------------------------------------------------------
// <copyright company="Microsoft Corporation">
//        Copyright (c) Microsoft Corporation.  All rights reserved.
//        Licensed under the MIT license. See LICENSE file in the project root for full license information.
// </copyright>
//-----------------------------------------------------------------------

import '@testing-library/jest-dom';
import { configure } from '@testing-library/react';
import { vi } from 'vitest';

import { scaled } from './timing';

// The specs render the whole planner and the advisor, so the default 1 s is too tight when the machine is busy (and on CI it is longer still: see ./timing).
configure({ asyncUtilTimeout: scaled(5_000) });

// No spec talks to the deployed backend. The reader of the capacity events asks it whether the app is connected to an
// accelerator, so by default it cannot ask; a spec that needs a connection sets its own answer.
vi.mock('@/lib/flow/events-source', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flow/events-source')>()),
  fetchEventsConnection: vi.fn(async () => ({ kind: 'unavailable' as const })),
  readOperationsFromAccelerator: vi.fn(async () => ({ ok: false as const, code: 'unavailable', message: 'There is no backend in a test.' })),
  measureClockOffsetMs: vi.fn(async () => null),
}));
