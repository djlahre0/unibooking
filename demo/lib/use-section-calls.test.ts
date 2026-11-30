/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionResult } from './result';
import { useSectionCalls } from './use-section-calls';

afterEach(cleanup);

/** A call whose answer the test releases by hand. */
function pending() {
  let release!: (r: ActionResult) => void;
  const promise = new Promise<ActionResult>((resolve) => {
    release = resolve;
  });
  return { fn: () => promise, release };
}

describe('useSectionCalls', () => {
  it('keeps a section busy until its own call returns, whatever other sections do', async () => {
    const { result } = renderHook(() => useSectionCalls('square'));
    const create = pending();
    const search = pending();

    let creating!: Promise<void>;
    let searching!: Promise<void>;
    act(() => {
      creating = result.current.wrap('booking', create.fn, () => {});
    });
    expect(result.current.busy('booking')).toBe(true);

    // A second section starts, then finishes first. With one shared "loading"
    // slot this re-enabled the Create button while the create was in flight.
    act(() => {
      searching = result.current.wrap('avail', search.fn, () => {});
    });
    expect(result.current.busy('booking')).toBe(true);
    expect(result.current.busy('avail')).toBe(true);

    await act(async () => {
      search.release({ ok: true });
      await searching;
    });
    expect(result.current.busy('avail')).toBe(false);
    expect(result.current.busy('booking')).toBe(true);

    await act(async () => {
      create.release({ ok: true });
      await creating;
    });
    expect(result.current.busy('booking')).toBe(false);
  });

  it('hands the result to the setter and records how long the call took', async () => {
    const { result } = renderHook(() => useSectionCalls('square'));
    const setter = vi.fn();
    await act(async () => {
      await result.current.wrap('booking', async () => ({ ok: true, data: 1 }), setter);
    });
    expect(setter).toHaveBeenCalledWith({ ok: true, data: 1 });
    expect(result.current.elapsedMs.booking).toBeGreaterThanOrEqual(0);
  });

  it('turns a throw into an error result', async () => {
    const { result } = renderHook(() => useSectionCalls('square'));
    const setter = vi.fn();
    await act(async () => {
      await result.current.wrap(
        'booking',
        async () => {
          throw new Error('boom');
        },
        setter,
      );
    });
    expect(setter).toHaveBeenCalledWith({ ok: false, error: { message: 'Error: boom' } });
  });

  it('drops an answer that arrives after the provider changed', async () => {
    // Square's bookings must never appear under Acuity's heading.
    const { result, rerender } = renderHook(({ provider }) => useSectionCalls(provider), {
      initialProps: { provider: 'square' },
    });
    const list = pending();
    const setter = vi.fn();

    let listing!: Promise<void>;
    act(() => {
      listing = result.current.wrap('booking', list.fn, setter);
    });
    rerender({ provider: 'acuity' });
    await act(async () => {
      list.release({ ok: true, data: { bookings: ['square booking'] } });
      await listing;
    });

    expect(setter).not.toHaveBeenCalled();
    expect(result.current.busy('booking')).toBe(false);
  });
});
