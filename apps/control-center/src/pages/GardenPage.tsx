import { GardenExperience } from '../features/garden/GardenExperience';
import { ProjectWorkspace } from '../features/projects/ProjectWorkspace';
import { useSession } from '../session/SessionProvider';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

/** Page composition owns the only cross-feature Garden + Projects layout. */
export default function GardenPage({ title }: PageEntryProps) {
  const { session } = useSession();
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';

  return (
    <div className={primitives.pageStack} data-page-stack>
      <GardenExperience eyebrow={title} />
      <ProjectWorkspace locale={locale} />
    </div>
  );
}
