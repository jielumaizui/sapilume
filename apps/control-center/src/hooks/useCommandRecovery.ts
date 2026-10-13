import { useRef, useState } from 'react';
import { ApiCommandOutcomeUnknown, ApiRequestTimeout } from '../api/transport';

/** Retains the exact submitted closure until an uncertain response is recovered. */
export function useCommandRecovery() {
  const command = useRef<(() => Promise<void>) | null>(null);
  const [pending, setPending] = useState(false);
  const run = async (operation?: () => Promise<void>) => {
    command.current ??= operation ?? null;
    if (command.current === null) return;
    try {
      await command.current();
      command.current = null;
      setPending(false);
    } catch (error) {
      const unknown = error instanceof ApiCommandOutcomeUnknown || (error instanceof ApiRequestTimeout && error.outcomeMayBeCommitted);
      if (!unknown) command.current = null;
      setPending(unknown);
      throw error;
    }
  };
  return { pending, run };
}
