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
