export interface DiagRedactionOptions {
  readonly home?: string
  readonly username?: string
}

/** Returns masked text or throws DIAG_REDACTION_FAILED. */
export declare function redactDiagText(text: string, options?: DiagRedactionOptions): string
/** Throws DIAG_REDACTION_FAILED for an unmasked diagnostic pattern. */
export declare function assertDiagClean(text: string): void
