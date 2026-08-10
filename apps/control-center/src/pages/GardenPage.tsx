import { GardenExperience } from '../features/garden/GardenExperience';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

export default function GardenPage({ title }: PageEntryProps) {
  return (
    <div className={primitives.pageStack} data-page-stack>
      <GardenExperience eyebrow={title} />
    </div>
  );
}
