import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import App from '@/App';
import { forgetEventsConnection } from '@/hooks/use-events-connection';
import { fetchEventsConnection } from '@/lib/flow/events-source';
import { LIMITS } from '@/lib/planner/constants';
import { defaultScenario, serializeScenario } from '@/lib/planner/scenario';
import { fakeFlowServices } from '@/test/fake-flow';

// Charts are verified in the browser; here they only need to mount.
vi.mock('@microsoft/fabric-visuals', () => ({
  VegaVisual: () => <div data-testid="chart" />,
  useCssTheme: () => ({}),
}));

afterEach(() => {
  vi.mocked(fetchEventsConnection).mockReset();
  forgetEventsConnection();
});

/** The Load button reads a file the admin picks: whatever it holds, the page says what happened and goes on. */
async function load(file: File) {
  render(<App flowServices={fakeFlowServices()} />);
  fireEvent.change(await screen.findByLabelText('Load a scenario file'), { target: { files: [file] } });
}

const json = (text: string) => new File([text], 'scenario.json', { type: 'application/json' });

describe('loading a scenario file', () => {
  it('says that a file saved by the planner was loaded', async () => {
    await load(json(serializeScenario(defaultScenario())));
    expect(await screen.findByText('Scenario loaded.')).toBeInTheDocument();
  });

  it('refuses a file over the size limit from its size alone, before reading it', async () => {
    const huge = new File(['{}'], 'big.json', { type: 'application/json' });
    Object.defineProperty(huge, 'size', { value: LIMITS.maxScenarioFileBytes + 1 });
    const text = vi.spyOn(huge, 'text');
    await load(huge);
    expect(await screen.findByText(/too large to be a scenario/)).toBeInTheDocument();
    expect(text).not.toHaveBeenCalled();
  });

  it('says why a file with more profiles than the planner reads is refused', async () => {
    const file = JSON.parse(serializeScenario(defaultScenario()));
    file.profiles = Array.from({ length: LIMITS.maxProfiles + 1 }, (_, i) => ({ kind: 'parametric', id: `p${i}`, name: `p${i}`, daxCuMedian: 1 }));
    await load(json(JSON.stringify(file)));
    expect(await screen.findByText(/more than 100 cost profiles/)).toBeInTheDocument();
  });

  it('says that a file it cannot read could not be read, instead of failing without a word', async () => {
    const unreadable = new File(['{}'], 'scenario.json', { type: 'application/json' });
    vi.spyOn(unreadable, 'text').mockRejectedValue(new Error('the file changed on disk'));
    await load(unreadable);
    await waitFor(() => expect(screen.getByText(/could not be read/)).toBeInTheDocument());
  });
});
