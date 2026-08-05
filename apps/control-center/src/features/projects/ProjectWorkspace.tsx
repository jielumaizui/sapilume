import { useState } from 'react';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/authenticated-client';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { createProject, renameProject, selectProject } from './api';
import styles from './projects.module.css';

type ProjectFailure = 'conflict' | 'invalid' | 'generic' | null;

function projectFailureOf(error: unknown): ProjectFailure {
  if (error instanceof ApiCommandError) {
    if (error.code === 'PROJECT_NAME_CONFLICT') {
      return 'conflict';
    }
    if (error.code === 'PROJECT_NAME_INVALID') {
      return 'invalid';
    }
  }
  return 'generic';
}

export function ProjectWorkspace({ locale }: { locale: Locale }) {
  const { session, replaceProjectCommand } = useSession();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ProjectFailure>(null);
  const [newName, setNewName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  if (session === null) {
    return null;
  }

  const runCommand = async (
    command: () => ReturnType<typeof createProject>,
    onSuccess?: () => void,
  ) => {
    setBusy(true);
    setFailure(null);
    try {
      replaceProjectCommand(await command());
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
    <section className={`surface-card ${styles.workspace ?? ''}`} aria-labelledby="projects-heading">
      <h2 id="projects-heading">{t('projectsTitle', locale)}</h2>
      {session.projects.length === 0 ? (
        <p className="hint">{t('projectsEmpty', locale)}</p>
      ) : null}
      <ul className={styles.list}>
        {session.projects.map((project) => {
          const isCurrent = project.projectId === session.userControl.defaultProjectId;
          const isRenaming = renamingId === project.projectId;
          return (
            <li key={project.projectId} className={styles.row}>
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
                        () => renameProject(project.projectId, renameDraft),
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
                  <span className={styles.name}>{project.name}</span>
                  {isCurrent ? (
                    <span className={styles.current}>{t('projectCurrent', locale)}</span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runCommand(() => selectProject(project.projectId))}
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
        className={styles.create}
        onSubmit={(event) => {
          event.preventDefault();
          void runCommand(() => createProject(newName), () => setNewName(''));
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
