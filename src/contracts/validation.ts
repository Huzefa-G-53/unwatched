export type Parser<T> = (value: unknown, path: string) => T;

export function invalid(path: string, expected: string): never {
  throw new Error(`${path}: expected ${expected}`);
}

export const text: Parser<string> = (value, path) =>
  typeof value === 'string' && value.trim() !== '' ? value : invalid(path, 'a non-empty string');

export const bool: Parser<boolean> = (value, path) =>
  typeof value === 'boolean' ? value : invalid(path, 'a boolean');

export const nonNegative: Parser<number> = (value, path) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : invalid(path, 'a finite non-negative number');

export const count: Parser<number> = (value, path) => {
  const number = nonNegative(value, path);
  return Number.isSafeInteger(number) ? number : invalid(path, 'a non-negative safe integer');
};

export function bounded(parser: Parser<number>, min: number, max: number): Parser<number> {
  return (value, path) => {
    const number = parser(value, path);
    return number >= min && number <= max ? number : invalid(path, `a number between ${min} and ${max}`);
  };
}

export function matches(pattern: RegExp, expected: string): Parser<string> {
  return (value, path) => {
    const string = text(value, path);
    return pattern.test(string) ? string : invalid(path, expected);
  };
}

export function oneOf<const T extends string>(options: readonly T[]): Parser<T> {
  return (value, path) => options.find((option) => option === value) ?? invalid(path, options.join(' | '));
}

export function list<T>(parse: Parser<T>): Parser<T[]> {
  return (value, path) => {
    if (!Array.isArray(value)) return invalid(path, 'an array');
    return Array.from(value, (item: unknown, index) => parse(item, `${path}[${index}]`));
  };
}

export function nullable<T>(parse: Parser<T>): Parser<T | null> {
  return (value, path) => value === null ? null : parse(value, path);
}

export function record<T extends object>(fields: { [K in keyof T]-?: Parser<T[K]> }): Parser<T> {
  return (value, path) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid(path, 'an object');
    const input = value as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(fields, key)) throw new Error(`${path}: unexpected field ${JSON.stringify(key)}`);
    }
    const entries = Object.keys(fields).map((key) => {
      const parser = fields[key as keyof T];
      return [key, parser(Object.hasOwn(input, key) ? input[key] : undefined, `${path}.${key}`)] as const;
    });
    // Each own key was produced by its corresponding typed parser above.
    return Object.fromEntries(entries) as T;
  };
}

export const httpUrl: Parser<string> = (value, path) => {
  const string = text(value, path);
  const url = URL.parse(string);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return invalid(path, 'an HTTP(S) URL without embedded credentials');
  }
  return string;
};

export const timestamp: Parser<string> = (value, path) => {
  const string = text(value, path);
  const milliseconds = Date.parse(string);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === string
    ? string : invalid(path, 'a canonical UTC ISO timestamp');
};
