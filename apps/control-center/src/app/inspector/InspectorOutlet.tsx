import { lazy, Suspense } from 'react';
import { useInspector } from '../../inspector/InspectorProvider';
import { inspectorDescriptorIdentity } from '../../inspector/inspector-model';
import { sessionCacheRevision, sessionInteractionRevision } from '../../session/session-state';
import { useSession } from '../../session/SessionProvider';

const InspectorPanel = lazy(() => import('./InspectorPanel').then((module) => ({ default: module.InspectorPanel })));

/** Keeps every Inspector implementation outside startup until one is requested. */
export function InspectorOutlet() {
  const { descriptor } = useInspector();
  const { session } = useSession();
  if (descriptor === null) return null;
  const revision =
    descriptor.kind === 'source'
      ? sessionCacheRevision(session, 'sources')
      : descriptor.kind === 'cognition-operation' || descriptor.kind === 'capability-execution'
        ? sessionCacheRevision(session, 'workshop')
        : descriptor.kind === 'cognition'
          ? sessionInteractionRevision(session, 'hive')
          : '';
  return (
    <Suspense fallback={null}>
      <InspectorPanel key={`${inspectorDescriptorIdentity(descriptor)}:${revision}`} />
    </Suspense>
  );
}
