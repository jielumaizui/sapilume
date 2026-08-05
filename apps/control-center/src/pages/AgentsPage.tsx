import AgentsFeature from '../features/agents/AgentsPage';
import type { PageEntryProps } from './page-entry';

export default function AgentsPage({ eyebrow, title }: PageEntryProps) {
  return <AgentsFeature eyebrow={eyebrow} title={title} />;
}
