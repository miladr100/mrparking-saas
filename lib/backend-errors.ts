export class BackendConfigurationError extends Error {
  constructor(readonly variable: string, message: string) { super(message); }
}

export class BackendStageError extends Error {
  constructor(readonly stage: string, cause: unknown) {
    super("Backend stage failed", { cause });
  }
}

export async function backendStage<T>(stage: string, work: () => Promise<T>) {
  try { return await work(); }
  catch (error) { throw new BackendStageError(stage, error); }
}

const technicalCauses: Readonly<Record<string, string>> = {
  "13": "MongoDB operation not authorized", "18": "MongoDB authentication failed",
  "20": "MongoDB deployment does not support the requested transaction",
  "26": "MongoDB namespace not found", "85": "MongoDB index options conflict",
  "86": "MongoDB index key specifications conflict", "11000": "MongoDB unique index constraint failed",
  ECONNREFUSED: "MongoDB TCP connection refused", ETIMEDOUT: "MongoDB connection timed out",
  ENOTFOUND: "MongoDB DNS name not found", ECONNRESET: "MongoDB connection reset",
  CERT_HAS_EXPIRED: "MongoDB TLS certificate expired",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "MongoDB TLS certificate could not be verified",
  MongoServerSelectionError: "MongoDB server selection failed",
  MongoNetworkError: "MongoDB network operation failed",
  MongoNetworkTimeoutError: "MongoDB network operation timed out",
  MongoParseError: "MongoDB connection configuration could not be parsed",
  MongoServerError: "MongoDB rejected the operation",
};

export function reportBackendError(area: string, stage: string, error: unknown) {
  const stages = [stage];
  let root = error;
  while (root instanceof BackendStageError) {
    stages.push(root.stage);
    root = root.cause;
  }
  if (root instanceof BackendConfigurationError) {
    console.error("[parking.backend]", { area, stage: stages.join("."), code: "CONFIGURATION_ERROR",
      variable: root.variable, cause: root.message });
    return;
  }
  const entry = root as { name?: string; code?: string | number; cause?: { code?: string } } | null | undefined;
  const code = [entry?.code, entry?.cause?.code, entry?.name].map(String)
    .find((value) => Object.hasOwn(technicalCauses, value)) ??
    (typeof entry?.code === "number" && Number.isSafeInteger(entry.code) ? String(entry.code) : "BACKEND_ERROR");
  // Avoid raw driver messages and stacks. They can include hosts, connection strings or document values.
  console.error("[parking.backend]", { area, stage: stages.join("."), code,
    cause: technicalCauses[code] ?? "Unexpected error in backend operation" });
}

