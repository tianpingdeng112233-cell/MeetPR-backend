export type ModelFailureReason = 'MODEL_BUSY' | 'OUTPUT_TOO_LONG' | 'BAD_OUTPUT' | 'REGION_SUSPECT';

/** Safe public model error: never retains provider errors, bodies or cell text. */
export class PlanImportModelError extends Error {
  constructor(
    readonly reason: ModelFailureReason,
    readonly providerStatus?: 401 | 402 | 403,
  ) {
    super('PARSE_FAILED');
  }
}

export class ModelTimeoutError extends PlanImportModelError {
  constructor() {
    super('MODEL_BUSY');
  }
}

export class ModelAttemptsExhaustedError extends PlanImportModelError {}

/** Shared by the HTTP adapter and orchestration; nested boundaries never multiply retries. */
export async function runModelCall<T>(
  call: () => Promise<T>,
  mode: 'legacy' | 'week' | 'day' = 'legacy',
): Promise<T> {
  let reason: ModelFailureReason = 'BAD_OUTPUT';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (
        error instanceof ModelAttemptsExhaustedError ||
        (error instanceof PlanImportModelError && error.providerStatus !== undefined)
      )
        throw error;
      reason = error instanceof PlanImportModelError ? error.reason : 'BAD_OUTPUT';
      if (mode === 'week') {
        if (
          error instanceof ModelTimeoutError ||
          reason === 'OUTPUT_TOO_LONG' ||
          reason === 'REGION_SUSPECT'
        )
          throw error;
        if (reason === 'MODEL_BUSY' && attempt === 0)
          await new Promise((resolve) => setTimeout(resolve, 2000));
      } else if (mode === 'day' && reason === 'MODEL_BUSY') throw error;
    }
  }
  throw new ModelAttemptsExhaustedError(reason);
}
