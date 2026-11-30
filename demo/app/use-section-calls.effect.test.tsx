/** @vitest-environment jsdom */
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionResult } from '../lib/result';
import { useSectionCalls } from '../lib/use-section-calls';

afterEach(cleanup);

/** A tab that loads itself whenever the provider changes, the way the
 *  Capabilities and Clients tabs do: its effect runs in the same commit that
 *  changed the provider, and before any effect of the page that owns the hook. */
function AutoLoad({
  provider,
  wrap,
  onResult,
}: {
  provider: string;
  wrap: ReturnType<typeof useSectionCalls>['wrap'];
  onResult: (r: ActionResult) => void;
}) {
  useEffect(() => {
    void wrap('caps', async () => ({ ok: true, data: provider }), onResult);
  }, [provider, wrap, onResult]);
  return null;
}

function Page({ provider, onResult }: { provider: string; onResult: (r: ActionResult) => void }) {
  const { wrap } = useSectionCalls(provider);
  return <AutoLoad provider={provider} wrap={wrap} onResult={onResult} />;
}

describe('useSectionCalls with a tab that loads on provider change', () => {
  it('delivers the answer a child effect asked for under the new provider', async () => {
    const onResult = vi.fn();
    const { rerender } = render(<Page provider="square" onResult={onResult} />);
    await act(async () => {});
    expect(onResult).toHaveBeenLastCalledWith({ ok: true, data: 'square' });

    rerender(<Page provider="acuity" onResult={onResult} />);
    await act(async () => {});
    expect(onResult).toHaveBeenLastCalledWith({ ok: true, data: 'acuity' });
  });

  it('delivers the first load after the provider is restored on mount', async () => {
    // A reload hydrates with no provider, then the saved one arrives: the tab
    // that mounts for it loads straight away.
    const onResult = vi.fn();
    const { rerender } = render(<Page provider="" onResult={onResult} />);
    await act(async () => {});
    rerender(<Page provider="sample" onResult={onResult} />);
    await act(async () => {});
    expect(onResult).toHaveBeenLastCalledWith({ ok: true, data: 'sample' });
  });
});
