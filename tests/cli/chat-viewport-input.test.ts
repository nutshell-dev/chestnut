import { describe, expect, it, vi } from 'vitest';
import { createTuiInputHandler, type InputHandlerDeps } from '../../src/viewport/chat-viewport-input.js';
import { VIEWPORT_AUDIT_EVENTS } from '../../src/viewport/viewport-audit-events.js';

const TRACE = '0123456789abcdef';

function createDeps(active = true, target: string | undefined = TRACE): InputHandlerDeps {
  const request = { target: target ?? '', generation: 1 };
  return {
    audit: { write: vi.fn() } as unknown as InputHandlerDeps['audit'],
    turnTracker: {
      isActive: vi.fn(() => active),
      currentTarget: vi.fn(() => target),
      requestInterrupt: vi.fn(() => active && target ? request : null),
      resolveInterrupt: vi.fn(),
      failInterrupt: vi.fn(),
    } as unknown as InputHandlerDeps['turnTracker'],
    mainUI: {
      enterPhase: vi.fn(),
      clearPreview: vi.fn(),
      appendToBuffer: vi.fn(),
      flushStreamingNormal: vi.fn(),
    } as unknown as InputHandlerDeps['mainUI'],
    editor: { getText: vi.fn(() => ''), setText: vi.fn() },
    requestRender: vi.fn(),
    resolveExit: vi.fn(),
    setShutdownReason: vi.fn(),
    submitInterruptTarget: vi.fn(() => Promise.resolve({ target: target ?? '', decision: 'accepted' })),
  };
}

describe('chat viewport Esc input', () => {
  it('submits only the copied visible target for an exact single-byte Esc', async () => {
    const deps = createDeps();

    expect(createTuiInputHandler(deps)('\x1b')).toEqual({ consume: true });

    expect(deps.turnTracker.requestInterrupt).toHaveBeenCalledWith('esc');
    expect(deps.submitInterruptTarget).toHaveBeenCalledWith(TRACE);
    await vi.waitFor(() => expect(deps.turnTracker.resolveInterrupt).toHaveBeenCalledWith(
      { target: TRACE, generation: 1 },
      'accepted',
    ));
    expect(deps.audit.write).toHaveBeenCalledWith(
      VIEWPORT_AUDIT_EVENTS.INTERRUPT_ESC,
      'pressed=true',
      'turn_active=true',
      `target=${TRACE}`,
    );
  });

  it('does not submit while no turn is active', () => {
    const deps = createDeps(false);

    expect(createTuiInputHandler(deps)('\x1b')).toEqual({ consume: true });

    expect(deps.mainUI.appendToBuffer).toHaveBeenCalledWith('当前没有活动轮次，无法中断。');
    expect(deps.submitInterruptTarget).not.toHaveBeenCalled();
    expect(deps.turnTracker.requestInterrupt).not.toHaveBeenCalled();
  });

  it('reports an active legacy turn without identity and does not submit', () => {
    const deps = createDeps();
    vi.mocked(deps.turnTracker.currentTarget).mockReturnValue(undefined);

    expect(createTuiInputHandler(deps)('\x1b')).toEqual({ consume: true });

    expect(deps.mainUI.appendToBuffer).toHaveBeenCalledWith('无法定位当前可见轮次，未提交中断。');
    expect(deps.submitInterruptTarget).not.toHaveBeenCalled();
    expect(deps.turnTracker.requestInterrupt).not.toHaveBeenCalled();
  });

  it.each(['\x1bf', '\x1bX', '中\x1b文'])(
    'does not treat meta/high-byte sequence %j as Esc',
    (data) => {
      const deps = createDeps();

      expect(createTuiInputHandler(deps)(data)).toBeUndefined();

      expect(deps.submitInterruptTarget).not.toHaveBeenCalled();
      expect(deps.turnTracker.requestInterrupt).not.toHaveBeenCalled();
      expect(deps.audit.write).not.toHaveBeenCalled();
    },
  );

  it('reports submission failure without claiming acceptance', async () => {
    const deps = createDeps();
    vi.mocked(deps.submitInterruptTarget).mockRejectedValue(new Error('disk full'));

    expect(createTuiInputHandler(deps)('\x1b')).toEqual({ consume: true });

    await vi.waitFor(() => expect(deps.turnTracker.failInterrupt).toHaveBeenCalledWith(
      { target: TRACE, generation: 1 },
      expect.objectContaining({ message: 'disk full' }),
    ));
    expect(deps.turnTracker.resolveInterrupt).not.toHaveBeenCalled();
    expect(deps.audit.write).toHaveBeenCalledWith(
      VIEWPORT_AUDIT_EVENTS.INTERRUPT_PERSIST_FAILED,
      'reason=disk full',
      `trace_id=${TRACE}`,
      'local_state=unconfirmed',
    );
  });

  it('does not let audit failure prevent submission or pending local state', () => {
    const deps = createDeps();
    vi.mocked(deps.audit.write).mockImplementation(() => {
      throw new Error('audit unavailable');
    });

    expect(createTuiInputHandler(deps)('\x1b')).toEqual({ consume: true });

    expect(deps.submitInterruptTarget).toHaveBeenCalledWith(TRACE);
    expect(deps.turnTracker.requestInterrupt).toHaveBeenCalledWith('esc');
  });

  it('preserves existing editor clearing and submit-independent draft behavior', () => {
    const deps = createDeps();
    const input = createTuiInputHandler(deps);

    expect(input('\x04')).toEqual({ consume: true });
    expect(input('\x0c')).toEqual({ consume: true });
    expect(deps.editor.setText).toHaveBeenNthCalledWith(1, '');
    expect(deps.editor.setText).toHaveBeenNthCalledWith(2, '');
    expect(deps.submitInterruptTarget).not.toHaveBeenCalled();
  });
});
