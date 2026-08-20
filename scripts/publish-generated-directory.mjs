import { lstatSync, renameSync, rmSync } from 'node:fs';

function metadata(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Preserves the last complete generated directory until replacement is published. */
export function replaceGeneratedDirectory(staging, destination, backup) {
  if (metadata(staging)?.isDirectory() !== true || metadata(backup) !== null) {
    throw new Error('GENERATED_DIRECTORY_PUBLICATION_PRECONDITION_FAILED');
  }
  const previous = metadata(destination);
  if (previous !== null) {
    if (!previous.isDirectory() || previous.isSymbolicLink()) throw new Error('GENERATED_DIRECTORY_DESTINATION_INVALID');
    renameSync(destination, backup);
  }
  try {
    renameSync(staging, destination);
  } catch (error) {
    if (previous !== null && metadata(destination) === null) renameSync(backup, destination);
    throw error;
  }
  if (previous !== null) rmSync(backup, { recursive: true });
}
