export class SourceMediaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceMediaValidationError';
  }
}

export class MediaLoudnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaLoudnessError';
  }
}

export class MediaDeliverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaDeliverableError';
  }
}
