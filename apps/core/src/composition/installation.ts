export interface Installation {
  installationId: string;
  controlCenterPort: number;
  createdAtMs: number;
  dataGenerationId: string | null;
  activePairBindingId: string | null;
}

export interface InstallationRepository {
  get(): Installation | null;
  create(controlCenterPort: number, installationId?: string, createdAtMs?: number): Installation;
  updateDevelopmentControlCenterPort(controlCenterPort: number): void;
  bindActivePair(input: {
    installationId: string;
    controlCenterPort: number;
    dataGenerationId: string;
    activePairBindingId: string;
  }): void;
  assertActivePairBinding(input: {
    installationId: string;
    controlCenterPort: number;
    dataGenerationId: string;
    activePairBindingId: string;
  }): void;
}

export interface SettingsRepository {
  get(key: string): string | null;
  set(key: string, value: string): void;
}
