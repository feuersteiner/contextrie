/** A repository-rooted file or directory path. Validate checks the target. */
export type ReferencePath = `/${string}`;

export interface Reference {
  path: ReferencePath;
  why?: string;
}

export interface FileMetadata {
  description: string;
  terms?: string[];
  references?: Reference[];
}

/** A relative child directory name ending in a slash. */
export type DirectoryPointer = `${string}/`;

/** Validate checks that the mapping has exactly one immediate file name. */
export type FileEntry = Record<string, string | FileMetadata>;

export type Entry = DirectoryPointer | FileEntry;
export type Entries = Entry[];

export interface DirectoryRecord {
  purpose: string;
  terms?: string[];
  references?: Reference[];
  entries: Entries;
}

/** Validate checks that each mapping has exactly one filename. */
export type MirrorSetting = Record<string, boolean>;

/** Validate enforces that mirror and ignore settings occur only in the root record. */
export interface RootRecord extends DirectoryRecord {
  mirror?: MirrorSetting[];
  ignore?: string[];
  /** Proposed, awaiting review: remembered destinations, from source id to a repository-rooted directory or file. */
  sources?: Record<string, ReferencePath>;
}
