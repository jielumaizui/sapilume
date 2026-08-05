import { useNavigate } from 'react-router';
import SettingsFeature from '../features/settings/SettingsPage';
import type { PageEntryProps } from './page-entry';

export default function SettingsPage({ eyebrow, title, gardenPath }: PageEntryProps) {
  const navigate = useNavigate();
  return (
    <SettingsFeature
      eyebrow={eyebrow}
      title={title}
      onOnboardingRestarted={() => navigate(gardenPath, { replace: true })}
    />
  );
}
