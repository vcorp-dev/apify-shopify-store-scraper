export class ShopifyScraperError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {number} statusCode
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, code = 'INTERNAL_ERROR', statusCode = 500, details = undefined) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;
    if (details !== undefined) {
      this.details = details;
    }
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        status: this.statusCode,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export class ValidationError extends ShopifyScraperError {
  constructor(message, details = undefined) {
    super(message, 'VALIDATION_ERROR', 400, details);
  }
}

export class UnauthorizedError extends ShopifyScraperError {
  constructor(message = 'Invalid or missing API key.') {
    super(message, 'UNAUTHORIZED', 401);
  }
}

export class PaymentRequiredError extends ShopifyScraperError {
  constructor(
    message = 'Apify Actor charge limit reached. Increase maxTotalChargeUsd to continue.',
    details = undefined,
  ) {
    super(message, 'PAYMENT_REQUIRED', 402, details);
  }
}

export class SsrfBlockedError extends ShopifyScraperError {
  constructor(message, details = undefined) {
    super(message, 'SSRF_BLOCKED', 403, details);
  }
}

export class PayloadTooLargeError extends ShopifyScraperError {
  constructor(message, details = undefined) {
    super(message, 'PAYLOAD_TOO_LARGE', 413, details);
  }
}

export class RateLimitedError extends ShopifyScraperError {
  constructor(message = 'Rate limit exceeded. Please slow down and try again.', details = undefined) {
    super(message, 'RATE_LIMITED', 429, details);
  }
}

export class BillingError extends ShopifyScraperError {
  constructor(message = 'Billing charge failed; failing closed to prevent unbilled delivery.', statusCode = 502, details = undefined) {
    super(message, 'BILLING_ERROR', statusCode, details);
  }
}

export class FetchError extends ShopifyScraperError {
  constructor(message, statusCode = 502, details = undefined) {
    super(message, 'FETCH_ERROR', statusCode, details);
  }
}
