import { useNavigate } from 'react-router';
import SettingsFeature from '../features/settings/SettingsPage';
import type { PageEntryProps } from './page-entry';

export default function SettingsPage({ eyebrow, title, displayTitle, gardenPath }: PageEntryProps) {
  const navigate = useNavigate();
  return (
    <SettingsFeature
      eyebrow={eyebrow}
      title={title}
      displayTitle={displayTitle}
      onOnboardingRestarted={() => navigate(gardenPath, { replace: true })}
    />
  );
}
