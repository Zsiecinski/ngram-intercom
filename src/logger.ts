import { pino } from 'pino';

/** Minimal logger shape so library code and tests do not depend on pino directly. */
export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** JSON logs to stdout (journald on the VPS). Common secret-bearing keys are redacted as a backstop. */
export function createLogger(level = 'info'): Logger {
  return pino({
    level,
    redact: {
      paths: ['token', 'authorization', 'headers.authorization', 'body', 'text', '*.token', '*.authorization', '*.body'],
      censor: '[REDACTED]',
    },
  });
}
