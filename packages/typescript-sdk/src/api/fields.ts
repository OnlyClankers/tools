import { SdkError } from '../errors.js';

/** The fields of an answer. A field that is missing or of another type is a `BadResponse`. */
interface Fields {
  readonly text: (name: string, shape: RegExp) => string;
  readonly integer: (name: string, least: number, most?: number) => number;
}

/** Reads an answer of the API without believing its form. `what` names it in the error. */
export function fieldsOf(body: unknown, what: string): Fields {
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Readonly<Record<string, unknown>>;
  const unusable = (name: string): SdkError =>
    new SdkError('BadResponse', `${what} has no usable \`${name}\``, { field: name });
  return {
    text(name, shape) {
      const value = fields[name];
      if (typeof value !== 'string' || !shape.test(value)) throw unusable(name);
      return value;
    },
    integer(name, least, most = Number.MAX_SAFE_INTEGER) {
      const value = fields[name];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < least || value > most) throw unusable(name);
      return value;
    },
  };
}
