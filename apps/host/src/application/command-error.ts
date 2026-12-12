export class CommandError extends Error {
  readonly code: string;
  readonly result: Record<string, string> | null;
  constructor(code: string, message: string, result: Record<string, string> | null = null) {
    super(message);
    this.code = code;
    this.result = result;
  }
}
