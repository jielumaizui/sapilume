import { useState } from 'react';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/transport';
import { userControlClient } from '../../api/user-control-client';
import { commandErrorText } from '../../api/command-error';
import { translate as t } from '../../i18n';
import primitives from '../../components/primitives.module.css';
import { useSession } from '../../session/SessionProvider';
import styles from './projects.module.css';

function projectFailureMessage(error: unknown, locale: Locale): string {
  if (error instanceof ApiCommandError) {
    if (error.code === 'PROJECT_NAME_CONFLICT') {
      return t('projectNameConflict', locale);
    }
    if (error.code === 'PROJECT_NAME_INVALID') {
      return t('projectNameInvalid', locale);
    }
  }
  return commandErrorText(error, locale);
}

export function ProjectWorkspace({ locale }: { locale: Locale }) {
  const { session, replaceProjectCommand } = useSession();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  if (session === null) {
    return null;
  }

  const runCommand = async (
    command: () => ReturnType<typeof userControlClient.createProject>,
    onSuccess?: () => void,
  ) => {
    setBusy(true);
    setFailure(null);
    try {
      replaceProjectCommand(await command());
      onSuccess?.();
    } catch (error) {
      setFailure(() => error);
    } finally {
      setBusy(false);
    }
  };

  const failureMessage = failure === null ? null : projectFailureMessage(failure, locale);

  return (
    <section
      className={`${primitives.surfaceCard} ${styles.workspace ?? ''}`}
      aria-labelledby="projects-heading"
    >
      <h2 id="projects-heading">{t('projectsTitle', locale)}</h2>
      {session.projects.length === 0 ? (
        <p className={primitives.hint}>{t('projectsEmpty', locale)}</p>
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
                        () => userControlClient.renameProject(project.projectId, renameDraft),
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
                      onClick={() =>
                        void runCommand(() => userControlClient.selectProject(project.projectId))
                      }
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
          void runCommand(() => userControlClient.createProject(newName), () => setNewName(''));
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
