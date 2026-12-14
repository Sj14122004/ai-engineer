import pino, { type Logger } from "pino";

export type { Logger };

export function createLogger(options: { level: string; pretty: boolean }): Logger {
  return pino({
    level: options.level,
    // Never let secrets reach the logs.
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "accessToken",
        "access_token",
        "*.accessToken",
        "*.access_token",
        "client_secret",
      ],
      censor: "[REDACTED]",
    },
    transport: options.pretty ? { target: "pino-pretty" } : undefined,
  });
}
