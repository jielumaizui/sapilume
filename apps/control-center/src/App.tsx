import { useEffect, useState } from 'react';
import type { DataUsePermissionView } from '@sapilume/core/data-lifecycle-contract';
import type { BackupPreview } from '@sapilume/core/control-center-contract';
import {
  AGENT_CONNECTION_REASON_REGISTRY,
  AGENT_CONNECTION_STATE_TEXT,
  NEEDS_ATTENTION_REGISTRY,
  type AgentConnectionReasonEntry,
  type AgentListEntry,
} from '@sapilume/core/agent-connection-contract';
import type {
  AgentConnectionPreference,
  OnboardingStep,
  ProjectCommandResponse,
  ProjectState,
  UserControlState,
} from '@sapilume/core/user-control-contract';
import * as api from './api';
import type { AgentsCommandResponse, SessionInfo } from './api';
import { detectInitialLocale, STRINGS, translate as t, type Locale } from './i18n';

type ActiveOnboardingStep = Exclude<OnboardingStep, 'done'>;

function LanguageSwitch(props: {
  locale: Locale;
  disabled?: boolean;
  onSelect: (locale: Locale) => void;
}) {
  return (
    <div className="language-switch" role="group" aria-label={t('languageLabel', props.locale)}>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'zh' ? 'active' : ''}
        onClick={() => props.onSelect('zh')}
      >
        中文
      </button>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'en' ? 'active' : ''}
        onClick={() => props.onSelect('en')}
      >
        English
      </button>
    </div>
  );
}

function Onboarding(props: {
  locale: Locale;
  step: ActiveOnboardingStep;
  onAcknowledgeBookmark: () => Promise<void>;
  onSelectLocale: (locale: Locale) => Promise<void>;
  onFinish: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const { locale } = props;

  const runCommand = async (command: () => Promise<void>) => {
    setBusy(true);
    setCommandFailed(false);
    try {
      await command();
    } catch {
      setCommandFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const goToLanguageStep = () => void runCommand(props.onAcknowledgeBookmark);

  const selectLocale = (next: Locale) => void runCommand(() => props.onSelectLocale(next));

  const finish = () => void runCommand(props.onFinish);

  const error = commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null;

  if (props.step === 'bookmark') {
    return (
      <main className="card">
        <header className="home-header">
          <h1>{t('onboardingWelcomeTitle', locale)}</h1>
          <LanguageSwitch locale={locale} disabled={busy} onSelect={selectLocale} />
        </header>
        {/* The first confirmation always shows both languages at once. */}
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionZh.zh}</p>
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionEn.en}</p>
        {error}
        <button type="button" className="primary" disabled={busy} onClick={goToLanguageStep}>
          {STRINGS.bookmarkContinue.zh} / {STRINGS.bookmarkContinue.en}
        </button>
      </main>
    );
  }

  return (
    <main className="card">
      <h1>{t('chooseLanguageTitle', locale)}</h1>
      <LanguageSwitch locale={locale} disabled={busy} onSelect={selectLocale} />
      <p className="hint">{t('chooseLanguageHint', locale)}</p>
      {error}
      <button type="button" className="primary" disabled={busy} onClick={finish}>
        {t('finishOnboarding', locale)}
      </button>
    </main>
  );
}

type ProjectFailure = 'conflict' | 'invalid' | 'generic' | null;

function projectFailureOf(error: unknown): ProjectFailure {
  if (error instanceof api.ApiCommandError) {
    if (error.code === 'PROJECT_NAME_CONFLICT') {
      return 'conflict';
    }
    if (error.code === 'PROJECT_NAME_INVALID') {
      return 'invalid';
    }
  }
  return 'generic';
}

function ProjectsSection(props: {
  locale: Locale;
  projects: ProjectState[];
  currentProjectId: string | null;
  onCommand: (command: () => Promise<ProjectCommandResponse>) => Promise<void>;
}) {
  const { locale } = props;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ProjectFailure>(null);
  const [newName, setNewName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const runCommand = async (
    command: () => Promise<ProjectCommandResponse>,
    onSuccess?: () => void,
  ) => {
    setBusy(true);
    setFailure(null);
    try {
      await props.onCommand(command);
      onSuccess?.();
    } catch (error) {
      setFailure(projectFailureOf(error));
    } finally {
      setBusy(false);
    }
  };

  const failureMessage =
    failure === 'conflict'
      ? t('projectNameConflict', locale)
      : failure === 'invalid'
        ? t('projectNameInvalid', locale)
        : failure === 'generic'
          ? t('commandFailed', locale)
          : null;

  return (
    <section>
      <h2>{t('projectsTitle', locale)}</h2>
      {props.projects.length === 0 ? <p className="hint">{t('projectsEmpty', locale)}</p> : null}
      <ul className="project-list">
        {props.projects.map((project) => {
          const isCurrent = project.projectId === props.currentProjectId;
          const isRenaming = renamingId === project.projectId;
          return (
            <li key={project.projectId} className="project-row">
              {isRenaming ? (
                <>
                  <input
                    type="text"
                    value={renameDraft}
                    disabled={busy}
                    aria-label={t('projectRename', locale)}
                    onChange={(event) => setRenameDraft(event.target.value)}
                  />
                  <button
                    type="button"
                    disabled={busy || renameDraft.trim().length === 0}
                    onClick={() =>
                      void runCommand(
                        () => api.renameProject(project.projectId, renameDraft),
                        () => setRenamingId(null),
                      )
                    }
                  >
                    {t('projectRenameSave', locale)}
                  </button>
                  <button type="button" disabled={busy} onClick={() => setRenamingId(null)}>
                    {t('projectRenameCancel', locale)}
                  </button>
                </>
              ) : (
                <>
                  <span className="project-name">{project.name}</span>
                  {isCurrent ? (
                    <span className="project-current">{t('projectCurrent', locale)}</span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runCommand(() => api.selectProject(project.projectId))}
                    >
                      {t('projectSetCurrent', locale)}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setRenamingId(project.projectId);
                      setRenameDraft(project.name);
                    }}
                  >
                    {t('projectRename', locale)}
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      <form
        className="project-create"
        onSubmit={(event) => {
          event.preventDefault();
          void runCommand(() => api.createProject(newName), () => setNewName(''));
        }}
      >
        <input
          type="text"
          value={newName}
          disabled={busy}
          placeholder={t('projectCreatePlaceholder', locale)}
          aria-label={t('projectCreatePlaceholder', locale)}
          onChange={(event) => setNewName(event.target.value)}
        />
        <button type="submit" disabled={busy || newName.trim().length === 0}>
          {t('projectCreate', locale)}
        </button>
      </form>
      {failureMessage ? <p role="alert">{failureMessage}</p> : null}
    </section>
  );
}

const DATA_USE_LABELS = {
  NEW_CONVERSATION_CAPTURE: 'dataUseCapture',
  CONTEXT_DELIVERY: 'dataUseContext',
} as const;

function DataPrivacySection(props: { locale: Locale; dataUses: DataUsePermissionView[] }) {
  const { locale } = props;
  return (
    <section>
      <h2>{t('dataPrivacyTitle', locale)}</h2>
      <ul className="data-use-list">
        {props.dataUses.map((permission) => (
          <li key={permission.useKind} className="data-use-row">
            <span>{t(DATA_USE_LABELS[permission.useKind], locale)}</span>
            <span className={permission.state === 'granted' ? 'data-use-on' : 'data-use-off'}>
              {permission.state === 'granted'
                ? t('dataUseOn', locale)
                : t('dataUseOff', locale)}
            </span>
          </li>
        ))}
      </ul>
      <p className="hint">{t('dataUseHint', locale)}</p>
    </section>
  );
}

type BackupFailureKey =
  | 'commandFailed'
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'backupFailedArchiveInvalid'
  | 'backupFailedIncompatible'
  | 'backupFailedPath'
  | 'backupBusy'
  | 'backupRestoredReloadFailed';

function backupFailureKeyOf(error: unknown): BackupFailureKey {
  if (error instanceof api.ApiCommandError) {
    if (error.code === 'BACKUP_KEY_MISSING') {
      return 'backupFailedKeyMissing';
    }
    if (error.code === 'BACKUP_KEY_INVALID') {
      return 'backupFailedKeyInvalid';
    }
    if (error.code === 'BACKUP_OPERATION_IN_PROGRESS') {
      return 'backupBusy';
    }
    if (error.code === 'BACKUP_ARCHIVE_INVALID') {
      return 'backupFailedArchiveInvalid';
    }
    if (error.code === 'BACKUP_ARCHIVE_INCOMPATIBLE') {
      return 'backupFailedIncompatible';
    }
    if (error.code === 'BACKUP_PATH_INVALID') {
      return 'backupFailedPath';
    }
  }
  return 'commandFailed';
}

function BackupSection(props: { locale: Locale; onRestored: () => Promise<void> }) {
  const { locale } = props;
  const [busy, setBusy] = useState(false);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [createSupportWarning, setCreateSupportWarning] = useState(false);
  const [restorePath, setRestorePath] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [oldDataPreview, setOldDataPreview] = useState<BackupPreview | null>(null);
  const [failure, setFailure] = useState<BackupFailureKey | null>(null);
  const [restored, setRestored] = useState(false);

  const runCreate = async () => {
    setBusy(true);
    setFailure(null);
    setRestored(false);
    setCreateSupportWarning(false);
    try {
      const result = await api.createBackup();
      setCreatedPath(result.path);
      setCreateSupportWarning(result.supportWarning === 'ACTIVITY_LOG_WRITE_FAILED');
    } catch (error) {
      setFailure(backupFailureKeyOf(error));
    } finally {
      setBusy(false);
    }
  };

  const runRestore = async (confirmOldData: boolean) => {
    setBusy(true);
    setFailure(null);
    let restoreCommitted = false;
    try {
      await api.restoreBackup(restorePath.trim(), confirmOldData);
      restoreCommitted = true;
      await props.onRestored();
      setConfirming(false);
      setOldDataPreview(null);
      setCreatedPath(null);
      setRestored(true);
    } catch (error) {
      if (restoreCommitted) {
        // The restore committed server-side; only the state reload failed.
        setConfirming(false);
        setOldDataPreview(null);
        setFailure('backupRestoredReloadFailed');
      } else {
        const preview = api.backupPreviewOf(error);
        if (preview !== null && !confirmOldData) {
          setOldDataPreview(preview);
        } else {
          setFailure(backupFailureKeyOf(error));
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h2>{t('backupTitle', locale)}</h2>
      <button type="button" disabled={busy} onClick={() => void runCreate()}>
        {t('backupCreate', locale)}
      </button>
      {createdPath !== null ? (
        <p className="hint">
          {t('backupCreated', locale)}
          <code>{createdPath}</code>
        </p>
      ) : null}
      {createSupportWarning ? (
        <p role="alert">{t('backupActivityLogWarning', locale)}</p>
      ) : null}
      <form
        className="mapping-create"
        onSubmit={(event) => {
          event.preventDefault();
          if (restorePath.trim().length > 0) {
            setConfirming(true);
            setFailure(null);
            setRestored(false);
          }
        }}
      >
        <input
          type="text"
          value={restorePath}
          disabled={busy}
          placeholder={t('backupPathPlaceholder', locale)}
          aria-label={t('backupPathPlaceholder', locale)}
          onChange={(event) => setRestorePath(event.target.value)}
        />
        <button type="submit" disabled={busy || restorePath.trim().length === 0}>
          {t('backupRestore', locale)}
        </button>
      </form>
      {confirming && oldDataPreview === null ? (
        <div className="confirm-row">
          <p role="alert">{t('backupRestoreConfirm', locale)}</p>
          <button type="button" disabled={busy} onClick={() => void runRestore(false)}>
            {t('backupRestoreConfirmButton', locale)}
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      ) : null}
      {oldDataPreview !== null ? (
        <div className="confirm-row">
          <p role="alert">
            {t('backupRestoreOldDataWarning', locale)}{' '}
            {new Date(oldDataPreview.createdAtMs).toLocaleString()}
          </p>
          <button type="button" disabled={busy} onClick={() => void runRestore(true)}>
            {t('backupRestoreOldDataButton', locale)}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOldDataPreview(null);
              setConfirming(false);
            }}
          >
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      ) : null}
      {restored ? <p className="status-healthy">{t('backupRestored', locale)}</p> : null}
      {failure !== null ? <p role="alert">{t(failure, locale)}</p> : null}
      <p className="hint">{t('backupHint', locale)}</p>
    </section>
  );
}

function AgentsSection(props: {
  locale: Locale;
  agents: AgentListEntry[];
  projects: ProjectState[];
  onCommand: (command: () => Promise<AgentsCommandResponse>) => Promise<void>;
}) {
  const { locale } = props;
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);

  const runCommand = async (command: () => Promise<AgentsCommandResponse>) => {
    setBusy(true);
    setCommandFailed(false);
    try {
      await props.onCommand(command);
    } catch {
      setCommandFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (agent: AgentListEntry) => {
    const next: AgentConnectionPreference = agent.preference === 'enabled' ? 'disabled' : 'enabled';
    void runCommand(() => api.setAgentConnectionPreference(agent.agentRegistrationId, next));
  };

  const [mappingPath, setMappingPath] = useState('');
  const [mappingProjectId, setMappingProjectId] = useState('');

  const projectNameOf = (projectId: string): string =>
    props.projects.find((project) => project.projectId === projectId)?.name ?? projectId;

  const addMapping = (agentRegistrationId: string) => {
    const path = mappingPath.trim();
    if (path.length === 0 || mappingProjectId === '') {
      return;
    }
    void runCommand(async () => {
      const result = await api.addAgentProjectMapping(
        agentRegistrationId,
        'cwd',
        path,
        mappingProjectId,
      );
      setMappingPath('');
      return result;
    });
  };

  return (
    <section>
      <div className="home-header">
        <h2>{t('agentsTitle', locale)}</h2>
        <button
          type="button"
          disabled={busy}
          onClick={() => void runCommand(() => api.reprobeAgents())}
        >
          {t('agentsReprobe', locale)}
        </button>
      </div>
      <ul className="agent-list">
        {props.agents.map((agent) => {
          const enabled = agent.preference === 'enabled';
          const reason =
            agent.observed.reasonCode === null
              ? null
              : AGENT_CONNECTION_REASON_REGISTRY[agent.observed.reasonCode][locale];
          const stateText = AGENT_CONNECTION_STATE_TEXT[agent.observed.state][locale];
          const version = agent.observed.cliVersion ?? agent.observed.desktopVersion;
          return (
            <li key={agent.agentRegistrationId} className="agent-row">
              <div className="agent-row-header">
                <span className="agent-name">{agent.displayName}</span>
                {version !== null ? (
                  <span className="hint">
                    {t('agentInstalledVersion', locale)} {version}
                  </span>
                ) : null}
                <span className={enabled ? 'data-use-on' : 'data-use-off'}>
                  {enabled ? t('agentPreferenceOn', locale) : t('agentPreferenceOff', locale)}
                </span>
                <button type="button" disabled={busy} onClick={() => toggle(agent)}>
                  {enabled ? t('agentDisable', locale) : t('agentEnable', locale)}
                </button>
                {agent.observed.state === 'REBIND_REQUIRED' ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void runCommand(() => api.rebindAgent(agent.agentRegistrationId))
                    }
                  >
                    {t('agentRebind', locale)}
                  </button>
                ) : null}
                <label className="hint">
                  {t('agentDefaultProject', locale)}
                  <select
                    aria-label={t('agentDefaultProject', locale)}
                    value={agent.defaultProjectId ?? ''}
                    disabled={busy}
                    onChange={(event) =>
                      void runCommand(() =>
                        api.setAgentDefaultProject(
                          agent.agentRegistrationId,
                          event.target.value === '' ? null : event.target.value,
                        ),
                      )
                    }
                  >
                    <option value="">{t('agentNoDefaultProject', locale)}</option>
                    {props.projects.map((project) => (
                      <option key={project.projectId} value={project.projectId}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="agent-state">
                {reason === null ? stateText : `${stateText} · ${reason.title}`}
              </p>
              {agent.observed.pluginInstalled ? (
                <p className="hint">
                  {t('agentPluginVersion', locale)} {agent.observed.pluginVersion} ·{' '}
                  {agent.observed.mcpServerConfigured
                    ? t('agentMcpConfigured', locale)
                    : t('agentMcpMissing', locale)}
                </p>
              ) : null}
              {reason === null ? null : (
                <p className="hint">
                  {reason.impact} {reason.action}
                </p>
              )}
              <div className="agent-mappings">
                {agent.projectMappings.length === 0 ? null : (
                  <ul className="mapping-list">
                    {agent.projectMappings.map((mapping) => (
                      <li key={mapping.mappingId}>
                        <code>{mapping.key}</code> → {projectNameOf(mapping.projectId)}{' '}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void runCommand(() => api.removeAgentProjectMapping(mapping.mappingId))
                          }
                        >
                          {t('agentMappingRemove', locale)}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <form
                  className="mapping-create"
                  onSubmit={(event) => {
                    event.preventDefault();
                    addMapping(agent.agentRegistrationId);
                  }}
                >
                  <input
                    type="text"
                    value={mappingPath}
                    disabled={busy}
                    placeholder={t('agentMappingAddPlaceholder', locale)}
                    aria-label={t('agentMappingAddPlaceholder', locale)}
                    onChange={(event) => setMappingPath(event.target.value)}
                  />
                  <select
                    aria-label={t('agentMappingsTitle', locale)}
                    value={mappingProjectId}
                    disabled={busy}
                    onChange={(event) => setMappingProjectId(event.target.value)}
                  >
                    <option value="">{t('agentNoDefaultProject', locale)}</option>
                    {props.projects.map((project) => (
                      <option key={project.projectId} value={project.projectId}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                  <button type="submit" disabled={busy}>
                    {t('agentMappingAdd', locale)}
                  </button>
                </form>
                <p className="hint">{t('agentMappingHint', locale)}</p>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="hint">{t('agentPreferenceHint', locale)}</p>
      {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
    </section>
  );
}

function NeedsAttentionSection(props: {
  locale: Locale;
  issues: SessionInfo['needsAttention'];
  onDismiss: (issueId: string) => Promise<void>;
}) {
  const { locale } = props;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const dismiss = (issueId: string) => {
    setBusy(true);
    setFailed(false);
    void props
      .onDismiss(issueId)
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };
  return (
    <section>
      <h2>{t('needsAttentionTitle', locale)}</h2>
      {props.issues.length === 0 ? (
        <p className="hint">{t('needsAttentionEmpty', locale)}</p>
      ) : (
        <ul className="issue-list">
          {props.issues.map((issue) => {
            const entry =
              (NEEDS_ATTENTION_REGISTRY as Record<string, AgentConnectionReasonEntry>)[
                issue.code
              ]?.[locale];
            return (
              <li key={issue.issueId} className="issue-row">
                <span>
                  {entry
                    ? `${entry.title} · ${entry.impact} · ${entry.action}（${issue.detail}）`
                    : `${issue.code} · ${issue.detail}`}
                </span>
                <button type="button" disabled={busy} onClick={() => dismiss(issue.issueId)}>
                  {t('needsAttentionDismiss', locale)}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {failed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
    </section>
  );
}

function DiagnosticsSection(props: { locale: Locale; diagnostics: SessionInfo['diagnostics'] }) {
  const { locale, diagnostics } = props;
  return (
    <section>
      <h2>{t('diagnosticsTitle', locale)}</h2>
      <ul className="data-use-list">
        <li className="data-use-row">
          <span>{t('diagnosticsVersion', locale)}</span>
          <span>{diagnostics.coreVersion}</span>
        </li>
        <li className="data-use-row">
          <span>{t('diagnosticsPendingJobs', locale)}</span>
          <span>{diagnostics.pendingJobs}</span>
        </li>
        <li className="data-use-row">
          <span>{t('diagnosticsFailedJobs', locale)}</span>
          <span className={diagnostics.failedJobs > 0 ? 'status-attention' : undefined}>
            {diagnostics.failedJobs}
          </span>
        </li>
      </ul>
      {diagnostics.recentActivity.length === 0 ? null : (
        <ul className="issue-list">
          {diagnostics.recentActivity.map((entry) => (
            <li key={entry.entryId} className="issue-row">
              <span className="hint">
                {entry.kind} · {entry.summary}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Home(props: {
  locale: Locale;
  session: SessionInfo;
  onSelectLocale: (locale: Locale) => Promise<void>;
  onRerunOnboarding: () => Promise<void>;
  onProjectCommand: (command: () => Promise<ProjectCommandResponse>) => Promise<void>;
  onAgentCommand: (command: () => Promise<AgentsCommandResponse>) => Promise<void>;
  onDismissIssue: (issueId: string) => Promise<void>;
  onRestored: () => Promise<void>;
}) {
  const { locale, session } = props;
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const runCommand = (command: () => Promise<void>) => {
    setBusy(true);
    setCommandFailed(false);
    void command()
      .catch(() => setCommandFailed(true))
      .finally(() => setBusy(false));
  };
  const selectLocale = (next: Locale) => runCommand(() => props.onSelectLocale(next));
  return (
    <main className="card">
      <header className="home-header">
        <h1>{t('appName', locale)}</h1>
        <LanguageSwitch locale={locale} disabled={busy} onSelect={selectLocale} />
      </header>
      {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
      <section>
        <h2>{t('homeStatusTitle', locale)}</h2>
        {session.diagnostics.failedJobs > 0 || session.needsAttention.length > 0 ? (
          <p className="status-attention">{t('statusNeedsAttention', locale)}</p>
        ) : (
          <p className="status-healthy">{t('statusHealthy', locale)}</p>
        )}
      </section>
      <section>
        <h2>{t('homeAddressTitle', locale)}</h2>
        <p>
          <code>{session.controlCenterAddress}</code>
        </p>
        <p className="hint">{t('homeAddressHint', locale)}</p>
      </section>
      <ProjectsSection
        locale={locale}
        projects={session.projects}
        currentProjectId={session.userControl.defaultProjectId}
        onCommand={props.onProjectCommand}
      />
      <AgentsSection
        locale={locale}
        agents={session.agents}
        projects={session.projects}
        onCommand={props.onAgentCommand}
      />
      <DataPrivacySection locale={locale} dataUses={session.dataUses} />
      <BackupSection locale={locale} onRestored={props.onRestored} />
      <NeedsAttentionSection
        locale={locale}
        issues={session.needsAttention}
        onDismiss={props.onDismissIssue}
      />
      <DiagnosticsSection locale={locale} diagnostics={session.diagnostics} />
      <button type="button" disabled={busy} onClick={() => runCommand(props.onRerunOnboarding)}>
        {t('homeOnboardingRerun', locale)}
      </button>
    </main>
  );
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [suggestedLocale] = useState<Locale>(detectInitialLocale);
  const locale = session?.userControl.locale ?? suggestedLocale;

  useEffect(() => {
    api
      .fetchSession()
      .then(setSession)
      .catch(() => setFailed(true));
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const applyUserControl = (userControl: UserControlState): void => {
    setSession((current) => (current === null ? current : { ...current, userControl }));
  };

  const applyProjectCommand = (result: ProjectCommandResponse): void => {
    setSession((current) =>
      current === null
        ? current
        : { ...current, userControl: result.userControl, projects: result.projects },
    );
  };

  const selectLocale = async (next: Locale): Promise<void> => {
    applyUserControl(await api.chooseLocale(next));
  };

  const acknowledgeBookmark = async (): Promise<void> => {
    applyUserControl(await api.acknowledgeBookmark());
  };

  const finishOnboarding = async (): Promise<void> => {
    applyUserControl(await api.completeOnboarding(locale));
  };

  const restartOnboarding = async (): Promise<void> => {
    applyUserControl(await api.restartOnboarding());
  };

  const runProjectCommand = async (
    command: () => Promise<ProjectCommandResponse>,
  ): Promise<void> => {
    applyProjectCommand(await command());
  };

  const runAgentCommand = async (command: () => Promise<AgentsCommandResponse>): Promise<void> => {
    const result = await command();
    setSession((current) => (current === null ? current : { ...current, agents: result.agents }));
  };

  const dismissIssue = async (issueId: string): Promise<void> => {
    try {
      await api.dismissNeedsAttention(issueId);
    } catch (error) {
      // Already dismissed elsewhere is the same end state.
      if (!(error instanceof api.ApiCommandError && error.code === 'NEEDS_ATTENTION_NOT_FOUND')) {
        throw error;
      }
    }
    setSession((current) =>
      current === null
        ? current
        : {
            ...current,
            needsAttention: current.needsAttention.filter((issue) => issue.issueId !== issueId),
          },
    );
  };

  // After a restore the whole server-side state changed: reload everything.
  const reloadSession = async (): Promise<void> => {
    setSession(await api.fetchSession());
  };

  if (failed) {
    return <main className="card">{t('loadFailed', locale)}</main>;
  }
  if (!session) {
    return <main className="card">{t('loading', locale)}</main>;
  }
  if (session.userControl.onboardingStep !== 'done') {
    return (
      <Onboarding
        locale={locale}
        step={session.userControl.onboardingStep}
        onAcknowledgeBookmark={acknowledgeBookmark}
        onSelectLocale={selectLocale}
        onFinish={finishOnboarding}
      />
    );
  }
  return (
    <Home
      locale={locale}
      session={session}
      onSelectLocale={selectLocale}
      onRerunOnboarding={restartOnboarding}
      onProjectCommand={runProjectCommand}
      onAgentCommand={runAgentCommand}
      onDismissIssue={dismissIssue}
      onRestored={reloadSession}
    />
  );
}
