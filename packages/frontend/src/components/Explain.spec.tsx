import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Explanation } from '@/lib/explain/types';
import { DataSourceContext } from '@/hooks/source.context';

import { Explain, InfoTip } from './Explain';

const TIP: Explanation = {
  kind: 'measured',
  what: 'Average cost of a query',
  source: 'The Capacity Metrics app, last 14 days.',
  how: '360 CU-s ÷ 873 queries',
  note: 'A model nobody queried has no history.',
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const settle = () => act(() => void vi.advanceTimersByTime(400));

describe('InfoTip', () => {
  it('is a button named after what it explains, with nothing shown until it is used', () => {
    render(<InfoTip tip={TIP} label="the average cost of a query" />);
    const button = screen.getByRole('button', { name: 'About the average cost of a query' });
    expect(button).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('says what the figure is, what kind it is, where it comes from and how it is calculated', () => {
    render(<InfoTip tip={TIP} label="the average cost of a query" />);
    const button = screen.getByRole('button', { name: /About/ });
    fireEvent.mouseEnter(button);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('Average cost of a query');
    expect(tooltip).toHaveTextContent('Measured');
    expect(tooltip).toHaveTextContent('Where it comes from');
    expect(tooltip).toHaveTextContent('The Capacity Metrics app, last 14 days.');
    expect(tooltip).toHaveTextContent('How it is calculated');
    expect(tooltip).toHaveTextContent('360 CU-s ÷ 873 queries');
    expect(tooltip).toHaveTextContent('A model nobody queried has no history.');
    expect(button).toHaveAttribute('aria-describedby', tooltip.id);
  });

  it('leaves out the calculation of a figure that is read as it is', () => {
    render(<InfoTip tip={{ kind: 'input', what: 'People a day', source: 'Your estimate.' }} label="people" />);
    fireEvent.focus(screen.getByRole('button'));
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('Your input');
    expect(tooltip).not.toHaveTextContent('How it is calculated');
  });

  it('puts the name of the data source in where an explanation says so', () => {
    const tip: Explanation = { kind: 'measured', what: 'Age', source: '{Source}: the newest reading.', note: 'Ask {source} again.' };
    const { unmount } = render(<InfoTip tip={tip} label="age" />);
    fireEvent.focus(screen.getByRole('button'));
    expect(screen.getByRole('tooltip')).toHaveTextContent('FUAM: the newest reading.');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Ask FUAM again.');
    unmount();

    render(
      <DataSourceContext.Provider value="capacity-metrics">
        <InfoTip tip={tip} label="age" />
      </DataSourceContext.Provider>
    );
    fireEvent.focus(screen.getByRole('button'));
    expect(screen.getByRole('tooltip')).toHaveTextContent('The Capacity Metrics app: the newest reading.');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Ask the Capacity Metrics app again.');
  });

  it('offers what the reader can do about it as a link that opens in another tab', () => {
    const href = 'https://app.fabric.microsoft.com/groups/fab1c001-0000-4000-8000-000000000001/pipelines/fab1c005-0000-4000-8000-000000000005';
    render(<InfoTip tip={{ ...TIP, action: { label: 'Refresh FUAM: open the pipeline and press Run', href } }} label="x" />);
    fireEvent.focus(screen.getByRole('button'));
    const link = screen.getByRole('link', { name: 'Refresh FUAM: open the pipeline and press Run' });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
  });

  it('has no link when there is nothing to do about it', () => {
    render(<InfoTip tip={TIP} label="x" />);
    fireEvent.focus(screen.getByRole('button'));
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('opens on keyboard focus and closes on blur', () => {
    render(<InfoTip tip={TIP} label="x" />);
    const button = screen.getByRole('button');
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.blur(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('closes a little after the pointer leaves, and stays while the pointer is on it', () => {
    render(<InfoTip tip={TIP} label="x" />);
    const button = screen.getByRole('button');
    fireEvent.mouseEnter(button);
    fireEvent.mouseLeave(button);
    fireEvent.mouseEnter(screen.getByRole('tooltip'));
    settle();
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.mouseLeave(screen.getByRole('tooltip'));
    settle();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('stays open once clicked, until clicked again, so a tap can read it', () => {
    render(<InfoTip tip={TIP} label="x" />);
    const button = screen.getByRole('button');
    // A tap sends the pointer events first: the explanation is already open when the click arrives.
    fireEvent.mouseEnter(button);
    fireEvent.click(button);
    fireEvent.mouseLeave(button);
    settle();
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.click(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('does not take the focus a press gives the button for a request to show it twice', () => {
    render(<InfoTip tip={TIP} label="x" />);
    const button = screen.getByRole('button');
    fireEvent.pointerDown(button);
    fireEvent.focus(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(button);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
  });

  it('closes on Escape without letting the key reach a panel around it', () => {
    const outer = vi.fn();
    render(
      <div onKeyDown={outer}>
        <InfoTip tip={TIP} label="x" />
      </div>
    );
    const button = screen.getByRole('button');
    fireEvent.focus(button);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(outer).not.toHaveBeenCalled();

    // With nothing open, Escape is the panel's.
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('closes on a press anywhere else, but not on the explanation itself', () => {
    render(
      <div>
        <InfoTip tip={TIP} label="x" />
        <p>Elsewhere</p>
      </div>
    );
    fireEvent.click(screen.getByRole('button'));
    fireEvent.pointerDown(screen.getByRole('tooltip'));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByText('Elsewhere'));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows one explanation at a time', () => {
    render(
      <div>
        <InfoTip tip={TIP} label="first" />
        <InfoTip tip={{ ...TIP, what: 'The other figure' }} label="second" />
      </div>
    );
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'About first' }));
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'About second' }));
    const open = screen.getAllByRole('tooltip');
    expect(open).toHaveLength(1);
    expect(open[0]).toHaveTextContent('The other figure');
  });

  it('is drawn on the page, not inside the element that holds the figure', () => {
    const { container } = render(
      <div style={{ overflow: 'hidden' }}>
        <InfoTip tip={TIP} label="x" />
      </div>
    );
    fireEvent.mouseEnter(screen.getByRole('button'));
    expect(container.contains(screen.getByRole('tooltip'))).toBe(false);
    expect(document.body.contains(screen.getByRole('tooltip'))).toBe(true);
  });
});

describe('Explain', () => {
  it('makes the figure itself the button that explains it', () => {
    render(
      <p>
        About <Explain tip={TIP}>0.41 CU-s</Explain> a query
      </p>
    );
    const figure = screen.getByRole('button', { name: '0.41 CU-s' });
    fireEvent.focus(figure);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Average cost of a query');
  });

  it('can leave the keyboard to the “i” beside it and still explain itself to a pointer', () => {
    render(<Explain tip={TIP} tabbable={false}>+80.1 CU</Explain>);
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.mouseEnter(screen.getByText('+80.1 CU'));
    expect(screen.getByRole('tooltip')).toHaveTextContent('360 CU-s ÷ 873 queries');
  });
});
