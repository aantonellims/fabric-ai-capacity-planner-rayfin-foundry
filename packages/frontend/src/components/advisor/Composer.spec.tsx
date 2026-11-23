import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Composer } from './Composer';
import { createRef } from 'react';

function setup(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const inputRef = createRef<HTMLTextAreaElement>();
  const utils = render(
    <Composer
      busy={false}
      blocked={false}
      usage={{ inputTokens: 0, outputTokens: 0 }}
      inputRef={inputRef}
      onSend={onSend}
      onStop={onStop}
      {...props}
    />
  );
  const box = screen.getByRole('textbox', { name: 'Message the advisor' }) as HTMLTextAreaElement;
  const type = (text: string) => fireEvent.change(box, { target: { value: text } });
  return { ...utils, onSend, onStop, box, type, inputRef };
}

describe('Composer', () => {
  it('sends with the button and clears the box', () => {
    const t = setup();
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    t.type('How much capacity?');
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(t.onSend).toHaveBeenCalledWith('How much capacity?');
    expect(t.box.value).toBe('');
    expect(send).toBeDisabled();
  });

  it('sends with Enter and keeps Shift+Enter for new lines', () => {
    const t = setup();
    t.type('Line one');
    expect(fireEvent.keyDown(t.box, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(t.onSend).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(t.box, { key: 'Enter' })).toBe(false);
    expect(t.onSend).toHaveBeenCalledTimes(1);
    expect(t.onSend).toHaveBeenCalledWith('Line one');
    expect(t.box.value).toBe('');
  });

  it('does not send an empty message, or a Japanese character being composed', () => {
    const t = setup();
    fireEvent.keyDown(t.box, { key: 'Enter' });
    t.type('   ');
    fireEvent.keyDown(t.box, { key: 'Enter' });
    t.type('にほん');
    fireEvent.keyDown(t.box, { key: 'Enter', isComposing: true });
    expect(t.onSend).not.toHaveBeenCalled();
  });

  it('waits for the advisor to finish before sending another, and offers Stop meanwhile', () => {
    const t = setup({ busy: true });
    t.type('Another one');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(t.box, { key: 'Enter' });
    expect(t.onSend).not.toHaveBeenCalled();
    expect(t.box).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(t.onStop).toHaveBeenCalledTimes(1);
  });

  it('has no Stop button when the advisor is idle', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('is disabled while a card waits for a decision, and says why', () => {
    const t = setup({ blocked: true, busy: true });
    expect(t.box).toBeDisabled();
    expect(t.box).toHaveAttribute('placeholder', 'Decide on the card above first.');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  });

  it('shows how many tokens the conversation used', () => {
    const { rerender, inputRef } = setup();
    expect(screen.getByText('Enter sends, Shift+Enter adds a line.')).toBeInTheDocument();
    rerender(
      <Composer
        busy={false}
        blocked={false}
        usage={{ inputTokens: 12_345, outputTokens: 678 }}
        inputRef={inputRef}
        onSend={() => undefined}
        onStop={() => undefined}
      />
    );
    expect(screen.getByText('Tokens this conversation: 12,345 in · 678 out')).toBeInTheDocument();
  });

  it('keeps messages within what the function accepts', () => {
    const t = setup();
    expect(t.box).toHaveAttribute('maxlength', '8000');
  });

  it('hands the box to its owner for focus', () => {
    const t = setup();
    expect(t.inputRef.current).toBe(t.box);
  });
});
