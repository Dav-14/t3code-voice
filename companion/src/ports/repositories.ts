export interface DirectoryCatalog {
  names(): string[];
  configuredPath(name: string): string | null;
  /** A server-only path. Missing or unavailable selections return null. */
  directory(name: string): Promise<string | null>;
}
