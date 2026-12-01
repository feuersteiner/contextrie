export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** A command file under `cli/` exports `run`, which receives the arguments after the command name and returns the exit code. */
export interface CommandModule {
  run: (args: string[], io: CliIO) => number | Promise<number>;
}

export interface CommandRegistration {
  summary: string;
  load: () => Promise<CommandModule>;
}
