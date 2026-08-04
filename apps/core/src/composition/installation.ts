export interface Installation {
  installationId: string;
  controlCenterPort: number;
  createdAtMs: number;
}

export interface InstallationRepository {
  get(): Installation | null;
  create(controlCenterPort: number, installationId?: string): Installation;
  updateControlCenterPort(controlCenterPort: number): void;
}

export interface SettingsRepository {
  get(key: string): string | null;
  set(key: string, value: string): void;
}
