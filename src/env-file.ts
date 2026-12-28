import dotenv from "dotenv";

const loadedNames = new Set<string>();

/**
 * Loads a dotenv file (./.env by default) into process.env. Variables that are already set
 * keep their value. Returns the error when the file could not be read.
 */
export function loadEnvFile(path?: string): Error | undefined {
  const before = new Set(Object.keys(process.env));
  const { error } = dotenv.config(path ? { path } : undefined);
  loadedNames.clear();
  for (const name of Object.keys(process.env)) {
    if (!before.has(name)) loadedNames.add(name);
  }
  return error;
}

/** Whether the variable's value came from the env file rather than the shell. */
export function isFromEnvFile(name: string): boolean {
  return loadedNames.has(name);
}
