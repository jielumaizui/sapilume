import { BrowserRouter } from 'react-router';
import { InspectorProvider } from '../inspector/InspectorProvider';
import { AppRouter } from './AppRouter';
import { InspectorOutlet } from './inspector/InspectorOutlet';

export function ApplicationWorkspace() {
  return (
    <BrowserRouter>
      <InspectorProvider>
        <AppRouter />
        <InspectorOutlet />
      </InspectorProvider>
    </BrowserRouter>
  );
}
