export class LZMAError extends Error {
  readonly code: number;
  constructor(
    message: string,
    readonly errno: number,
  ) {
    super(message);
    this.code = errno;
    this.name = new.target.name;
  }
}

export class LZMAMemoryError extends LZMAError {
  constructor() {
    super('Cannot allocate memory', 5);
  }
}
export class LZMAMemoryLimitError extends LZMAError {
  constructor() {
    super('Memory usage limit was reached', 6);
  }
}
export class LZMAFormatError extends LZMAError {
  constructor() {
    super('File format not recognized', 7);
  }
}
export class LZMAOptionsError extends LZMAError {
  constructor(message = 'Invalid or unsupported options') {
    super(message, 8);
  }
}
export class LZMADataError extends LZMAError {
  constructor() {
    super('Data is corrupt', 9);
  }
}
export class LZMABufferError extends LZMAError {
  constructor() {
    super('No progress is possible', 10);
  }
}
export class LZMAProgrammingError extends LZMAError {
  constructor() {
    super('Programming error', 11);
  }
}
