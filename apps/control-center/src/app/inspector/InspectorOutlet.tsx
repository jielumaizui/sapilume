import { lazy, Suspense } from 'react';
import { useInspector } from '../../inspector/InspectorProvider';

const InspectorPanel = lazy(() =>
  import('./InspectorPanel').then((module) => ({ default: module.InspectorPanel })),
);

/** Keeps every Inspector implementation outside startup until one is requested. */
export function InspectorOutlet() {
  const { descriptor } = useInspector();
  if (descriptor === null) return null;
  return (
    <Suspense fallback={null}>
      <InspectorPanel />
    </Suspense>
  );
}
