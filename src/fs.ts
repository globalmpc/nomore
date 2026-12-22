// Errors that mean "this is not a readable path here" (a folder where a file was expected, a path through a file,
// a symlink loop, a name too long or with characters the OS rejects), as opposed to a real file or folder that could
// not be read (EACCES, EPERM, EIO, EMFILE, ESTALE, ...), which must stop the run.
const NOT_A_PATH = new Set(["EISDIR", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL"]);
export const isNotAPath = (error: unknown) => NOT_A_PATH.has((error as NodeJS.ErrnoException)?.code ?? "");

// Some inputs are optional, but a path we cannot read is not the same as a missing one.
export async function readIfPresent<T>(path: string, operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code === "ENOENT") return undefined;
    // Some read failures, such as EISDIR, omit the path.
    failure.path ??= path;
    throw failure;
  }
}
